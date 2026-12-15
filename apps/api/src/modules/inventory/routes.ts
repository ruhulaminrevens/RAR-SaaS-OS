// S220 inventory API: warehouses, settings, item lookup, availability, stock ledger, valuation and its
// reconciliation to the GL, reservations, stock adjustments (incl. opening stock, maker-checker, reversal)
// and inter-warehouse transfers (dispatch -> in transit -> receive).
import type { FastifyInstance } from 'fastify';
import type { Core, WorkCtx } from '../../core/core.ts';
import { cmp, fromUnits, optDec, sum, toUnits } from '../../lib/decimal.ts';
import { domain, invalid, notFound, stale } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { body, date, diff, history, idParam, ifMatch, oneOf, optDate, optUuid, paging, query, search } from '../masterdata/common.ts';
import { db, requestReversal, requestThresholdChange, reversalNeedsApproval } from '../ledger/engine.ts';
import { activeWarehouse, parseStockLines, postAdjustment, reverseAdjustment, stockItem, toBaseQuantity, type StockLineInput } from './engine.ts';

const CODE = /^[A-Z0-9][A-Z0-9-]{0,19}$/;
const KEY = /^[\w-]{8,100}$/;
const WAREHOUSE = `w.id, w.code, w.name, w.branch_id AS "branchId", b.code AS "branchCode", w.address, w.state, w.version`;

const idemKey = (h: unknown) => (typeof h === 'string' ? str(h, 'Idempotency-Key', { max: 100, min: 8, pattern: KEY }) : null);

async function writeAdjustmentLines(w: WorkCtx, id: string, lines: StockLineInput[]) {
  for (const [i, l] of lines.entries()) {
    await db(() => w.c.query(
      `INSERT INTO stock_adjustment_lines (tenant_id, company_id, adjustment_id, line_no, variant_id, uom_id, entered_quantity, quantity, unit_cost, description)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, i + 1, l.variantId, l.uomId, l.enteredQuantity, l.quantity, l.unitCost, l.description]));
  }
}
async function writeTransferLines(w: WorkCtx, id: string, lines: StockLineInput[]) {
  for (const [i, l] of lines.entries()) {
    await db(() => w.c.query(
      `INSERT INTO stock_transfer_lines (tenant_id, company_id, transfer_id, line_no, variant_id, uom_id, entered_quantity, quantity)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6)`,
      [id, i + 1, l.variantId, l.uomId, l.enteredQuantity, l.quantity]));
  }
}

async function parseAdjustment(w: WorkCtx, b: Record<string, unknown>) {
  const warehouseId = uuid(b.warehouseId, 'warehouseId');
  await activeWarehouse(w.c, warehouseId, 'warehouseId');
  const reason = oneOf(b.reason, ['opening', 'count', 'damage', 'expiry', 'loss', 'found', 'other'], 'reason');
  const lines = await parseStockLines(w.c, b.lines, 'adjustment');
  if (reason === 'opening' && lines.some((l) => l.quantity.startsWith('-'))) throw domain('opening_stock_in_only', 'Opening stock can only add quantities');
  return { warehouseId, reason, date: date(b.date, 'date'), narration: str(b.narration, 'narration', { max: 500 }), lines };
}
async function parseTransfer(w: WorkCtx, b: Record<string, unknown>) {
  const from = uuid(b.fromWarehouseId, 'fromWarehouseId'); const to = uuid(b.toWarehouseId, 'toWarehouseId');
  if (from === to) throw domain('same_warehouse', 'Choose two different warehouses');
  await activeWarehouse(w.c, from, 'fromWarehouseId'); await activeWarehouse(w.c, to, 'toWarehouseId');
  return { from, to, date: date(b.date, 'date'), narration: str(b.narration, 'narration', { max: 500 }), lines: await parseStockLines(w.c, b.lines, 'transfer') };
}

const ADJ_LINES = `SELECT l.line_no AS "lineNo", l.variant_id AS "variantId", v.sku, v.name, l.uom_id AS "uomId", u.code AS uom,
    trim_scale(l.entered_quantity)::text AS "enteredQuantity", trim_scale(l.quantity)::text AS quantity, bu.code AS "baseUom",
    trim_scale(l.unit_cost)::text AS "unitCost", l.value::text AS value, l.description
  FROM stock_adjustment_lines l JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id JOIN uoms bu ON bu.tenant_id = p.tenant_id AND bu.id = p.base_uom_id
  JOIN uoms u ON u.tenant_id = l.tenant_id AND u.id = l.uom_id WHERE l.adjustment_id = $1 ORDER BY l.line_no`;
const TRF_LINES = `SELECT l.line_no AS "lineNo", l.variant_id AS "variantId", v.sku, v.name, l.uom_id AS "uomId", u.code AS uom,
    trim_scale(l.entered_quantity)::text AS "enteredQuantity", trim_scale(l.quantity)::text AS quantity, bu.code AS "baseUom", l.value::text AS value
  FROM stock_transfer_lines l JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id JOIN uoms bu ON bu.tenant_id = p.tenant_id AND bu.id = p.base_uom_id
  JOIN uoms u ON u.tenant_id = l.tenant_id AND u.id = l.uom_id WHERE l.transfer_id = $1 ORDER BY l.line_no`;

export async function inventoryModule(app: FastifyInstance, { core }: { core: Core }) {
  // ---- warehouses ---------------------------------------------------------------------------------
  app.get('/api/v1/inventory/warehouses', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.warehouses.read');
    const q = query(req);
    const items = (await w.c.query(
      `SELECT ${WAREHOUSE},
              coalesce((SELECT sum(value) FROM stock_balances s WHERE s.tenant_id = w.tenant_id AND s.warehouse_id = w.id), 0)::text AS "stockValue",
              (SELECT count(*) FROM stock_balances s WHERE s.tenant_id = w.tenant_id AND s.warehouse_id = w.id AND s.on_hand > 0)::int AS "itemsInStock"
         FROM warehouses w LEFT JOIN branches b ON b.tenant_id = w.tenant_id AND b.id = w.branch_id
        WHERE ($1::text IS NULL OR w.code ILIKE $1 OR w.name ILIKE $1) AND ($2 = 'all' OR w.state = $2) ORDER BY w.code`,
      [search(q), oneOf(q.state, ['active', 'archived', 'all'], 'state', 'all')])).rows;
    const branches = (await w.c.query("SELECT id, code, name FROM branches WHERE company_id = current_company() AND state = 'active' ORDER BY code")).rows;
    return { items, branches, canManage: w.can('inventory.warehouses.manage') };
  }));

  app.post('/api/v1/inventory/warehouses', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.warehouses.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(
      `INSERT INTO warehouses (tenant_id, company_id, code, name, branch_id, address) VALUES (current_tenant(), current_company(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING id, code, name, branch_id AS "branchId", address, state, version`,
      [str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 100 }), optUuid(b.branchId, 'branchId'), optStr(b.address, 'address', { max: 500 })]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This warehouse code already exists');
    await core.audit(w.c, req, 'warehouse.create', `warehouse:${r.id}`, { code: r.code, name: r.name });
    reply.code(201); return r;
  }));

  app.patch('/api/v1/inventory/warehouses/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.warehouses.manage');
    const id = idParam(req); const version = ifMatch(req); const b = body(req);
    const before = (await w.c.query(`SELECT ${WAREHOUSE} FROM warehouses w LEFT JOIN branches b ON b.tenant_id = w.tenant_id AND b.id = w.branch_id WHERE w.id = $1`, [id])).rows[0];
    if (!before) throw notFound();
    if (before.version !== version) throw stale();
    const next = {
      name: b.name === undefined ? before.name : str(b.name, 'name', { max: 100 }),
      branchId: b.branchId === undefined ? before.branchId : optUuid(b.branchId, 'branchId'),
      address: b.address === undefined ? before.address : optStr(b.address, 'address', { max: 500 }),
      state: b.state === undefined ? before.state : oneOf(b.state, ['active', 'archived'], 'state'),
    };
    if (next.state === 'archived' && before.state === 'active') {
      const busy = (await w.c.query<{ stock: boolean; res: boolean; trf: boolean; drafts: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM stock_balances WHERE warehouse_id = $1 AND on_hand > 0) AS stock,
                EXISTS (SELECT 1 FROM stock_reservations WHERE warehouse_id = $1 AND state = 'active') AS res,
                EXISTS (SELECT 1 FROM stock_transfers WHERE (from_warehouse_id = $1 OR to_warehouse_id = $1) AND state IN ('draft', 'in_transit')) AS trf,
                EXISTS (SELECT 1 FROM stock_adjustments WHERE warehouse_id = $1 AND state IN ('draft', 'pending_approval')) AS drafts`, [id])).rows[0]!;
      if (busy.stock || busy.res || busy.trf || busy.drafts) {
        throw domain('warehouse_in_use', 'Move or adjust the stock and finish open documents before archiving this warehouse',
          [busy.stock && 'stock on hand', busy.res && 'active reservations', busy.trf && 'open transfers', busy.drafts && 'open adjustments'].filter(Boolean).join(', '));
      }
    }
    const r = await db(() => w.c.query('UPDATE warehouses SET name = $2, branch_id = $3, address = $4, state = $5 WHERE id = $1 AND version = $6 RETURNING version',
      [id, next.name, next.branchId, next.address, next.state, version]));
    if (!r.rowCount) throw stale();
    await core.audit(w.c, req, 'warehouse.update', `warehouse:${id}`, { changed: diff(before, next) });
    reply.header('etag', `"${r.rows[0].version}"`);
    return { id, ...next, version: r.rows[0].version };
  }));

  app.get('/api/v1/inventory/warehouses/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.warehouses.read');
    return { items: await history(w, `warehouse:${idParam(req)}`) };
  }));

  // ---- settings -----------------------------------------------------------------------------------
  app.get('/api/v1/inventory/settings', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.valuation.read');
    const s = (await w.c.query(`SELECT s.adjustment_account_id AS "adjustmentAccountId", a.code AS "adjustmentAccountCode", a.name AS "adjustmentAccountName",
        s.adjustment_approval_threshold::text AS "adjustmentApprovalThreshold", s.version
      FROM inventory_settings s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.adjustment_account_id`)).rows[0] ?? null;
    const accounts = (await w.c.query(`SELECT id, code, name FROM accounts WHERE state = 'active' AND control_kind = 'none' AND nature IN ('expense', 'income') ORDER BY code`)).rows;
    return { settings: s, accounts, canManage: w.can('inventory.valuation.manage') };
  }));

  app.put('/api/v1/inventory/settings', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.valuation.manage');
    const b = body(req);
    const account = optUuid(b.adjustmentAccountId, 'adjustmentAccountId');
    const threshold = optDec(b.adjustmentApprovalThreshold, 'adjustmentApprovalThreshold', { scale: 4 });
    if (account) {
      const a = (await w.c.query<{ control_kind: string; nature: string; state: string }>('SELECT control_kind, nature, state FROM accounts WHERE id = $1', [account])).rows[0];
      if (!a) throw domain('invalid_reference', 'Account not found');
      if (a.control_kind !== 'none' || !['expense', 'income'].includes(a.nature) || a.state !== 'active') {
        throw domain('invalid_adjustment_account', 'Use an active income or expense account that is not a control account');
      }
    }
    const before = (await w.c.query<{ adjustmentAccountId: string | null; adjustmentApprovalThreshold: string | null }>(
      'SELECT adjustment_account_id AS "adjustmentAccountId", adjustment_approval_threshold::text AS "adjustmentApprovalThreshold" FROM inventory_settings')).rows[0]
      ?? { adjustmentAccountId: null, adjustmentApprovalThreshold: null };
    if (account !== before.adjustmentAccountId) {
      await db(() => w.c.query(
        `INSERT INTO inventory_settings (tenant_id, company_id, adjustment_account_id) VALUES (current_tenant(), current_company(), $1)
         ON CONFLICT (tenant_id, company_id) DO UPDATE SET adjustment_account_id = EXCLUDED.adjustment_account_id`, [account]));
      await core.audit(w.c, req, 'inventory.settings.update', `company:${w.scope.companyId}`, { changed: diff(before, { ...before, adjustmentAccountId: account }) });
    }
    const prev = before.adjustmentApprovalThreshold;
    const same = (prev === null && threshold === null) || (prev !== null && threshold !== null && cmp(prev, threshold, 4) === 0);
    if (same) return { adjustmentAccountId: account, adjustmentApprovalThreshold: prev, state: 'saved' };
    // S290: thresholds change only through an independent approval; only finance controllers/owners may propose
    w.require('finance-controls.thresholds.propose');
    reply.code(202);
    return { adjustmentAccountId: account, adjustmentApprovalThreshold: prev, ...(await requestThresholdChange(core, w.c, req, 'stock_adjustment', prev, threshold)) };
  }));

  // ---- item lookup (for document forms) -----------------------------------------------------------
  app.get('/api/v1/inventory/items', async (req) => core.inWorkspace(req, async (w) => {
    if (!w.can('inventory.availability.read') && !w.can('inventory.adjustments.read') && !w.can('inventory.transfers.read')) w.require('inventory.availability.read');
    const q = query(req);
    const items = (await w.c.query(
      `SELECT v.id, v.sku, v.name, p.base_uom_id AS "baseUomId", u.code AS "baseUom", pc.valuation_method AS "valuationMethod",
              (pc.inventory_account_id IS NOT NULL) AS configured,
              (SELECT json_agg(json_build_object('id', x.id, 'code', x.code) ORDER BY x.code) FROM uoms x WHERE x.tenant_id = p.tenant_id AND (x.id = p.base_uom_id OR EXISTS (
                 SELECT 1 FROM uom_conversions c WHERE c.tenant_id = p.tenant_id AND (c.product_id IS NULL OR c.product_id = p.id)
                    AND ((c.from_uom_id = x.id AND c.to_uom_id = p.base_uom_id) OR (c.to_uom_id = x.id AND c.from_uom_id = p.base_uom_id))))) AS uoms
         FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
         JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id
         LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.product_id = p.id
        WHERE p.kind = 'goods' AND p.track_inventory AND v.state = 'active' AND p.state = 'active'
          AND ($1::text IS NULL OR v.sku ILIKE $1 OR v.name ILIKE $1 OR EXISTS (SELECT 1 FROM barcodes bc WHERE bc.tenant_id = v.tenant_id AND bc.variant_id = v.id AND bc.barcode = $2))
        ORDER BY v.sku LIMIT 50`, [search(q), typeof q.q === 'string' ? q.q.trim() : null])).rows;
    return { items };
  }));

  // ---- availability -------------------------------------------------------------------------------
  app.get('/api/v1/inventory/availability', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.availability.read');
    const q = query(req);
    const { limit, offset } = paging(q, 50);
    const rows = (await w.c.query(
      `SELECT b.warehouse_id AS "warehouseId", wh.code AS "warehouseCode", b.variant_id AS "variantId", v.sku, v.name, u.code AS uom,
              trim_scale(b.on_hand)::text AS "onHand", trim_scale(r.reserved)::text AS reserved, trim_scale(b.on_hand - r.reserved)::text AS available,
              b.value::text AS value, CASE WHEN b.on_hand > 0 THEN trim_scale(round(b.value / b.on_hand, 6))::text END AS "unitCost",
              pc.valuation_method AS "valuationMethod", trim_scale(pc.reorder_level)::text AS "reorderLevel",
              (pc.reorder_level IS NOT NULL AND b.on_hand - r.reserved <= pc.reorder_level) AS "belowReorder", count(*) OVER () AS total
         FROM stock_balances b JOIN warehouses wh ON wh.tenant_id = b.tenant_id AND wh.id = b.warehouse_id
         JOIN product_variants v ON v.tenant_id = b.tenant_id AND v.id = b.variant_id JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
         JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id
         LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = b.company_id AND pc.product_id = p.id
         CROSS JOIN LATERAL (SELECT stock_reserved(b.warehouse_id, b.variant_id) AS reserved) r
        WHERE ($1::uuid IS NULL OR b.warehouse_id = $1) AND ($2::text IS NULL OR v.sku ILIKE $2 OR v.name ILIKE $2)
          AND ($3 OR b.on_hand > 0 OR r.reserved > 0)
        ORDER BY v.sku, wh.code LIMIT $4 OFFSET $5`,
      [optUuid(q.warehouseId, 'warehouseId'), search(q), q.all === 'true', limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset };
  }));

  // ---- stock ledger -------------------------------------------------------------------------------
  app.get('/api/v1/inventory/stock-ledger', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.stock-ledger.read');
    const q = query(req);
    const variantId = uuid(q.variantId, 'variantId');
    const warehouseId = optUuid(q.warehouseId, 'warehouseId');
    const from = optDate(q.from, 'from'); const to = optDate(q.to, 'to');
    const item = (await w.c.query(`SELECT v.sku, v.name, u.code AS uom FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
      JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id WHERE v.id = $1`, [variantId])).rows[0];
    if (!item) throw notFound();
    const open = (await w.c.query<{ q: string; v: string }>(
      `SELECT trim_scale(coalesce(sum(quantity), 0))::text AS q, coalesce(sum(value), 0)::text AS v FROM stock_movements
        WHERE variant_id = $1 AND ($2::uuid IS NULL OR warehouse_id = $2) AND $3::date IS NOT NULL AND movement_date < $3`, [variantId, warehouseId, from])).rows[0]!;
    const items = (await w.c.query(
      `SELECT m.id, m.seq, m.movement_date AS date, m.kind, wh.code AS "warehouseCode", trim_scale(m.quantity)::text AS quantity, m.value::text AS value,
              m.doc_type AS "docType", m.doc_id AS "docId", m.reversal_of IS NOT NULL AS "isReversal",
              trim_scale($4::numeric + sum(m.quantity) OVER w)::text AS "balanceQuantity", ($5::numeric + sum(m.value) OVER w)::text AS "balanceValue",
              u.display_name AS "createdBy", m.created_at AS "createdAt"
         FROM stock_movements m JOIN warehouses wh ON wh.tenant_id = m.tenant_id AND wh.id = m.warehouse_id
         LEFT JOIN users u ON u.id = m.created_by
        WHERE m.variant_id = $1 AND ($2::uuid IS NULL OR m.warehouse_id = $2) AND ($3::date IS NULL OR m.movement_date >= $3) AND ($6::date IS NULL OR m.movement_date <= $6)
        WINDOW w AS (ORDER BY m.movement_date, m.seq ROWS UNBOUNDED PRECEDING)
        ORDER BY m.movement_date, m.seq LIMIT 2000`, [variantId, warehouseId, from, open.q, open.v, to])).rows;
    const last = items.at(-1);
    return { item, opening: { quantity: open.q, value: open.v }, items,
      closing: { quantity: last?.balanceQuantity ?? open.q, value: last?.balanceValue ?? open.v } };
  }));

  // ---- valuation and reconciliation ---------------------------------------------------------------
  app.get('/api/v1/inventory/valuation', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.valuation.read');
    const items = (await w.c.query(
      `SELECT v.id AS "variantId", v.sku, v.name, u.code AS uom, pc.valuation_method AS "valuationMethod", a.code AS "inventoryAccount",
              trim_scale(sum(b.on_hand))::text AS "onHand", sum(b.value)::text AS value,
              CASE WHEN sum(b.on_hand) > 0 THEN trim_scale(round(sum(b.value) / sum(b.on_hand), 6))::text END AS "unitCost"
         FROM stock_balances b JOIN product_variants v ON v.tenant_id = b.tenant_id AND v.id = b.variant_id
         JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id
         LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = b.company_id AND pc.product_id = p.id
         LEFT JOIN accounts a ON a.tenant_id = pc.tenant_id AND a.id = pc.inventory_account_id
        GROUP BY v.id, v.sku, v.name, u.code, pc.valuation_method, a.code HAVING sum(b.on_hand) > 0 ORDER BY v.sku`)).rows;
    const inTransit = (await w.c.query<{ v: string }>("SELECT coalesce(sum(total_value), 0)::text AS v FROM stock_transfers WHERE state = 'in_transit'")).rows[0]!.v;
    const gl = (await w.c.query<{ v: string }>(
      `SELECT coalesce(sum(l.debit_base) - sum(l.credit_base), 0)::text AS v FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
         JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id WHERE j.state IN ('posted', 'reversed') AND a.control_kind = 'inventory'`)).rows[0]!.v;
    const inStock = sum(items.map((i) => String(i.value)), 4);
    const total = toUnits(inStock, 4) + toUnits(inTransit, 4);
    const diffUnits = total - toUnits(gl, 4);
    const base = (await w.c.query<{ c: string }>('SELECT base_currency AS c FROM companies WHERE id = current_company()')).rows[0]!.c;
    return { currency: base, items, totals: { inStock, inTransit: fromUnits(toUnits(inTransit, 4), 4), total: fromUnits(total, 4),
      generalLedger: fromUnits(toUnits(gl, 4), 4), difference: fromUnits(diffUnits, 4), reconciled: diffUnits === 0n } };
  }));

  app.get('/api/v1/inventory/reconcile', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.valuation.read');
    const checks = (await w.c.query('SELECT check_name AS "check", problems::text AS problems, detail FROM stock_reconcile()')).rows;
    return { checks, ok: checks.every((c) => Number(c.problems) === 0) };
  }));

  // ---- reservations -------------------------------------------------------------------------------
  app.get('/api/v1/inventory/reservations', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.reservations.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const st = oneOf(q.state, ['active', 'released', 'expired', 'all'], 'state', 'active');
    const rows = (await w.c.query(
      `SELECT r.id, r.warehouse_id AS "warehouseId", wh.code AS "warehouseCode", r.variant_id AS "variantId", v.sku, v.name, trim_scale(r.quantity)::text AS quantity,
              r.source_type AS "sourceType", r.source_ref AS "sourceRef", r.note, r.expires_at AS "expiresAt",
              CASE WHEN r.state = 'active' AND r.expires_at <= now() THEN 'expired' ELSE r.state END AS state,
              r.created_at AS "createdAt", cu.display_name AS "createdBy", r.released_at AS "releasedAt", r.release_reason AS "releaseReason", count(*) OVER () AS total
         FROM stock_reservations r JOIN warehouses wh ON wh.tenant_id = r.tenant_id AND wh.id = r.warehouse_id
         JOIN product_variants v ON v.tenant_id = r.tenant_id AND v.id = r.variant_id LEFT JOIN users cu ON cu.id = r.created_by
        WHERE ($1 = 'all' OR ($1 = 'active' AND r.state = 'active' AND (r.expires_at IS NULL OR r.expires_at > now()))
               OR ($1 = 'expired' AND r.state = 'active' AND r.expires_at <= now()) OR ($1 = 'released' AND r.state = 'released'))
          AND ($2::text IS NULL OR v.sku ILIKE $2 OR v.name ILIKE $2 OR r.source_ref ILIKE $2)
        ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`, [st, search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, canManage: w.can('inventory.reservations.manage') };
  }));

  app.post('/api/v1/inventory/reservations', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.reservations.manage');
    const b = body(req);
    const warehouseId = uuid(b.warehouseId, 'warehouseId');
    await activeWarehouse(w.c, warehouseId, 'warehouseId');
    const item = await stockItem(w.c, uuid(b.variantId, 'variantId'));
    const qty = await toBaseQuantity(w.c, item, optUuid(b.uomId, 'uomId'), b.quantity, 'reservation', { allowNegative: false });
    let expires: string | null = null;
    if (b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== '') {
      if (typeof b.expiresAt !== 'string' || Number.isNaN(Date.parse(b.expiresAt))) throw invalid('expiresAt must be a date and time');
      expires = new Date(b.expiresAt).toISOString();
    }
    const sourceType = b.sourceType === undefined ? 'manual' : str(b.sourceType, 'sourceType', { max: 30, min: 3, pattern: /^[a-z_]{3,30}$/ });
    const sourceRef = str(b.sourceRef, 'sourceRef', { max: 100 });
    const id = (await db(() => w.c.query<{ id: string }>('SELECT stock_reserve($1, $2, $3, $4, $5, $6, $7) AS id',
      [warehouseId, item.variant_id, qty.quantity, sourceType, sourceRef, expires, optStr(b.note, 'note', { max: 300 })]))).rows[0]!.id;
    await core.audit(w.c, req, 'stock-reservation.create', `stock-reservation:${id}`, { sku: item.sku, quantity: qty.quantity, warehouseId, sourceType, sourceRef, expiresAt: expires });
    await core.emit(w.c, 'inventory.reserved', { reservationId: id, sourceType, sourceRef, quantity: qty.quantity });
    reply.code(201);
    return { id, quantity: qty.quantity, state: 'active' };
  }));

  app.post('/api/v1/inventory/reservations/:id/actions/release', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.reservations.manage');
    const id = idParam(req);
    const reason = str(body(req).reason, 'reason', { max: 300, min: 3 });
    await db(() => w.c.query('SELECT stock_release($1, $2)', [id, reason]));
    await core.audit(w.c, req, 'stock-reservation.release', `stock-reservation:${id}`, { reason });
    await core.emit(w.c, 'inventory.released', { reservationId: id });
    return { id, state: 'released' };
  }));

  // ---- adjustments (incl. opening stock) ----------------------------------------------------------
  app.get('/api/v1/inventory/adjustments', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT a.id, a.adjustment_date AS date, a.reason, a.narration, a.state, a.total_value::text AS "totalValue", wh.code AS "warehouseCode",
              j.voucher_no AS "voucherNo", (SELECT count(*) FROM stock_adjustment_lines l WHERE l.tenant_id = a.tenant_id AND l.adjustment_id = a.id)::int AS lines,
              u.display_name AS "createdBy", a.created_at AS "createdAt", count(*) OVER () AS total
         FROM stock_adjustments a JOIN warehouses wh ON wh.tenant_id = a.tenant_id AND wh.id = a.warehouse_id
         LEFT JOIN journals j ON j.tenant_id = a.tenant_id AND j.id = a.journal_id LEFT JOIN users u ON u.id = a.created_by
        WHERE ($1 = 'all' OR a.state = $1) AND ($2::text IS NULL OR a.narration ILIKE $2 OR j.voucher_no ILIKE $2)
        ORDER BY a.adjustment_date DESC, a.created_at DESC LIMIT $3 OFFSET $4`,
      [oneOf(q.state, ['all', 'draft', 'pending_approval', 'posted', 'reversed'], 'state', 'all'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset,
      can: { create: w.can('inventory.adjustments.manage') } };
  }));

  app.get('/api/v1/inventory/adjustments/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.read');
    const id = idParam(req);
    const a = (await w.c.query(
      `SELECT a.id, a.warehouse_id AS "warehouseId", wh.code AS "warehouseCode", a.adjustment_date AS date, a.reason, a.narration, a.state,
              a.total_value::text AS "totalValue", a.journal_id AS "journalId", j.voucher_no AS "voucherNo", a.reversal_journal_id AS "reversalJournalId",
              rj.voucher_no AS "reversalVoucherNo", a.approval_request_id AS "approvalRequestId", a.reversal_date AS "reversalDate", a.reversal_reason AS "reversalReason",
              cu.display_name AS "createdBy", a.created_at AS "createdAt", pu.display_name AS "postedBy", a.posted_at AS "postedAt", a.version,
              a.created_by = current_app_user() AS mine
         FROM stock_adjustments a JOIN warehouses wh ON wh.tenant_id = a.tenant_id AND wh.id = a.warehouse_id
         LEFT JOIN journals j ON j.tenant_id = a.tenant_id AND j.id = a.journal_id LEFT JOIN journals rj ON rj.tenant_id = a.tenant_id AND rj.id = a.reversal_journal_id
         LEFT JOIN users cu ON cu.id = a.created_by LEFT JOIN users pu ON pu.id = a.posted_by WHERE a.id = $1`, [id])).rows[0];
    if (!a) throw notFound();
    const lines = (await w.c.query(ADJ_LINES, [id])).rows;
    const approval = a.approvalRequestId ? (await w.c.query('SELECT id, state, expires_at AS "expiresAt" FROM approval_requests WHERE id = $1', [a.approvalRequestId])).rows[0] ?? null : null;
    const { mine, ...rest } = a;
    return {
      ...rest, lines, approval, history: await history(w, `stock-adjustment:${id}`),
      can: {
        edit: a.state === 'draft' && w.can('inventory.adjustments.manage'),
        post: a.state === 'draft' && w.can('inventory.adjustments.manage'),
        reverse: a.state === 'posted' && w.can('inventory.adjustments.reverse'),
        recall: a.state === 'pending_approval' && mine && approval !== null && (approval.state !== 'pending' || new Date(approval.expiresAt) <= new Date()),
      },
    };
  }));

  app.post('/api/v1/inventory/adjustments', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.manage');
    const key = idemKey(req.headers['idempotency-key']);
    if (key) {
      const prior = (await w.c.query<{ id: string }>('SELECT id FROM stock_adjustments WHERE idempotency_key = $1', [key])).rows[0];
      if (prior) { reply.code(200); return { id: prior.id, replay: true }; }
    }
    const a = await parseAdjustment(w, body(req));
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO stock_adjustments (tenant_id, company_id, warehouse_id, adjustment_date, reason, narration, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, current_app_user())
       ON CONFLICT (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
      [a.warehouseId, a.date, a.reason, a.narration, key]))).rows[0];
    if (!r) { // a concurrent request with the same key won
      reply.code(200);
      return { id: (await w.c.query<{ id: string }>('SELECT id FROM stock_adjustments WHERE idempotency_key = $1', [key])).rows[0]!.id, replay: true };
    }
    await writeAdjustmentLines(w, r.id, a.lines);
    await core.audit(w.c, req, 'stock-adjustment.create', `stock-adjustment:${r.id}`, { reason: a.reason, lines: a.lines.length, warehouseId: a.warehouseId });
    reply.code(201);
    return { id: r.id, replay: false };
  }));

  app.put('/api/v1/inventory/adjustments/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.manage');
    const id = idParam(req); const version = ifMatch(req);
    const a = await parseAdjustment(w, body(req));
    const r = await db(() => w.c.query('UPDATE stock_adjustments SET warehouse_id = $3, adjustment_date = $4, reason = $5, narration = $6 WHERE id = $1 AND version = $2 RETURNING version',
      [id, version, a.warehouseId, a.date, a.reason, a.narration]));
    if (!r.rowCount) {
      if (!(await w.c.query('SELECT 1 FROM stock_adjustments WHERE id = $1', [id])).rowCount) throw notFound();
      throw stale();
    }
    await db(() => w.c.query('DELETE FROM stock_adjustment_lines WHERE adjustment_id = $1', [id]));
    await writeAdjustmentLines(w, id, a.lines);
    await core.audit(w.c, req, 'stock-adjustment.update', `stock-adjustment:${id}`, { lines: a.lines.length });
    reply.header('etag', `"${r.rows[0].version}"`);
    return { id, version: r.rows[0].version };
  }));

  app.delete('/api/v1/inventory/adjustments/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.manage');
    const id = idParam(req);
    if (!(await w.c.query('SELECT 1 FROM stock_adjustments WHERE id = $1', [id])).rowCount) throw notFound();
    await db(() => w.c.query('DELETE FROM stock_adjustment_lines WHERE adjustment_id = $1', [id]));
    await db(() => w.c.query('DELETE FROM stock_adjustments WHERE id = $1', [id]));
    await core.audit(w.c, req, 'stock-adjustment.delete', `stock-adjustment:${id}`);
    reply.code(204);
  }));

  app.post('/api/v1/inventory/adjustments/:id/actions/post', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.manage');
    const r = await postAdjustment(core, w, req, idParam(req));
    if (r.state === 'pending_approval') reply.code(202);
    return r;
  }));

  app.post('/api/v1/inventory/adjustments/:id/actions/recall', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.manage');
    const id = idParam(req);
    const a = (await w.c.query<{ state: string; created_by: string; approval_request_id: string | null }>('SELECT state, created_by, approval_request_id FROM stock_adjustments WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!a) throw notFound();
    if (a.state !== 'pending_approval') throw domain('stock_not_pending', 'Only an adjustment waiting for approval can be recalled');
    if (a.created_by !== w.scope.userId) throw domain('not_maker', 'Only the maker can recall an adjustment');
    const ap = (await w.c.query<{ state: string; expired: boolean }>('SELECT state, expires_at <= now() AS expired FROM approval_requests WHERE id = $1', [a.approval_request_id])).rows[0];
    if (ap && ap.state === 'pending' && !ap.expired) throw domain('approval_pending', 'The approval is still open; ask the approver to reject it first');
    await w.c.query('SELECT stock_adjustment_recall($1)', [id]);
    await core.audit(w.c, req, 'stock-adjustment.recalled', `stock-adjustment:${id}`, { approvalState: ap?.state ?? null });
    return { id, state: 'draft' };
  }));

  app.post('/api/v1/inventory/adjustments/:id/actions/reverse', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.reverse');
    const b = body(req);
    const id = idParam(req);
    const on = optDate(b.date, 'date');
    const reason = str(b.reason, 'reason', { max: 300, min: 3 });
    // S290: at or above a threshold the reversal needs an independent approver (ledger_reverse enforces it)
    const a = (await w.c.query<{ journal_id: string | null; state: string }>('SELECT journal_id, state FROM stock_adjustments WHERE id = $1', [id])).rows[0];
    if (a?.state === 'posted' && a.journal_id && (await reversalNeedsApproval(w.c, a.journal_id)).need) {
      reply.code(202);
      return requestReversal(core, w.c, req, 'inventory.adjustment-reverse', a.journal_id, { adjustmentId: id, date: on, reason }, 'stock adjustment');
    }
    return reverseAdjustment(core, w, req, id, on, reason);
  }));

  // ---- transfers ----------------------------------------------------------------------------------
  app.get('/api/v1/inventory/transfers', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT t.id, t.transfer_date AS date, t.receive_date AS "receiveDate", t.narration, t.state, t.total_value::text AS "totalValue",
              f.code AS "fromCode", d.code AS "toCode", (SELECT count(*) FROM stock_transfer_lines l WHERE l.tenant_id = t.tenant_id AND l.transfer_id = t.id)::int AS lines,
              u.display_name AS "createdBy", count(*) OVER () AS total
         FROM stock_transfers t JOIN warehouses f ON f.tenant_id = t.tenant_id AND f.id = t.from_warehouse_id
         JOIN warehouses d ON d.tenant_id = t.tenant_id AND d.id = t.to_warehouse_id LEFT JOIN users u ON u.id = t.created_by
        WHERE ($1 = 'all' OR t.state = $1) AND ($2::text IS NULL OR t.narration ILIKE $2)
        ORDER BY t.transfer_date DESC, t.created_at DESC LIMIT $3 OFFSET $4`,
      [oneOf(q.state, ['all', 'draft', 'in_transit', 'received'], 'state', 'all'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('inventory.transfers.manage') } };
  }));

  app.get('/api/v1/inventory/transfers/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.read');
    const id = idParam(req);
    const t = (await w.c.query(
      `SELECT t.id, t.from_warehouse_id AS "fromWarehouseId", f.code AS "fromCode", t.to_warehouse_id AS "toWarehouseId", d.code AS "toCode",
              t.transfer_date AS date, t.receive_date AS "receiveDate", t.narration, t.state, t.total_value::text AS "totalValue",
              cu.display_name AS "createdBy", du.display_name AS "dispatchedBy", t.dispatched_at AS "dispatchedAt",
              ru.display_name AS "receivedBy", t.received_at AS "receivedAt", t.version
         FROM stock_transfers t JOIN warehouses f ON f.tenant_id = t.tenant_id AND f.id = t.from_warehouse_id
         JOIN warehouses d ON d.tenant_id = t.tenant_id AND d.id = t.to_warehouse_id
         LEFT JOIN users cu ON cu.id = t.created_by LEFT JOIN users du ON du.id = t.dispatched_by LEFT JOIN users ru ON ru.id = t.received_by WHERE t.id = $1`, [id])).rows[0];
    if (!t) throw notFound();
    const m = w.can('inventory.transfers.manage');
    return { ...t, lines: (await w.c.query(TRF_LINES, [id])).rows, history: await history(w, `stock-transfer:${id}`),
      can: { edit: t.state === 'draft' && m, dispatch: t.state === 'draft' && m, receive: t.state === 'in_transit' && m } };
  }));

  app.post('/api/v1/inventory/transfers', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.manage');
    const key = idemKey(req.headers['idempotency-key']);
    if (key) {
      const prior = (await w.c.query<{ id: string }>('SELECT id FROM stock_transfers WHERE idempotency_key = $1', [key])).rows[0];
      if (prior) { reply.code(200); return { id: prior.id, replay: true }; }
    }
    const t = await parseTransfer(w, body(req));
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO stock_transfers (tenant_id, company_id, from_warehouse_id, to_warehouse_id, transfer_date, narration, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, current_app_user())
       ON CONFLICT (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
      [t.from, t.to, t.date, t.narration, key]))).rows[0];
    if (!r) { reply.code(200); return { id: (await w.c.query<{ id: string }>('SELECT id FROM stock_transfers WHERE idempotency_key = $1', [key])).rows[0]!.id, replay: true }; }
    await writeTransferLines(w, r.id, t.lines);
    await core.audit(w.c, req, 'stock-transfer.create', `stock-transfer:${r.id}`, { from: t.from, to: t.to, lines: t.lines.length });
    reply.code(201);
    return { id: r.id, replay: false };
  }));

  app.put('/api/v1/inventory/transfers/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.manage');
    const id = idParam(req); const version = ifMatch(req);
    const t = await parseTransfer(w, body(req));
    const r = await db(() => w.c.query('UPDATE stock_transfers SET from_warehouse_id = $3, to_warehouse_id = $4, transfer_date = $5, narration = $6 WHERE id = $1 AND version = $2 RETURNING version',
      [id, version, t.from, t.to, t.date, t.narration]));
    if (!r.rowCount) {
      if (!(await w.c.query('SELECT 1 FROM stock_transfers WHERE id = $1', [id])).rowCount) throw notFound();
      throw stale();
    }
    await db(() => w.c.query('DELETE FROM stock_transfer_lines WHERE transfer_id = $1', [id]));
    await writeTransferLines(w, id, t.lines);
    await core.audit(w.c, req, 'stock-transfer.update', `stock-transfer:${id}`, { lines: t.lines.length });
    reply.header('etag', `"${r.rows[0].version}"`);
    return { id, version: r.rows[0].version };
  }));

  app.delete('/api/v1/inventory/transfers/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.manage');
    const id = idParam(req);
    if (!(await w.c.query('SELECT 1 FROM stock_transfers WHERE id = $1', [id])).rowCount) throw notFound();
    await db(() => w.c.query('DELETE FROM stock_transfer_lines WHERE transfer_id = $1', [id]));
    await db(() => w.c.query('DELETE FROM stock_transfers WHERE id = $1', [id]));
    await core.audit(w.c, req, 'stock-transfer.delete', `stock-transfer:${id}`);
    reply.code(204);
  }));

  app.post('/api/v1/inventory/transfers/:id/actions/dispatch', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.manage');
    const id = idParam(req);
    const value = (await db(() => w.c.query<{ v: string }>('SELECT stock_transfer_dispatch($1)::text AS v', [id]))).rows[0]!.v;
    await core.audit(w.c, req, 'stock-transfer.dispatch', `stock-transfer:${id}`, { value });
    await core.emit(w.c, 'inventory.transfer.dispatched', { transferId: id });
    return { id, state: 'in_transit', totalValue: value };
  }));

  app.post('/api/v1/inventory/transfers/:id/actions/receive', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.manage');
    const id = idParam(req);
    const on = optDate(body(req).date, 'date');
    const value = (await db(() => w.c.query<{ v: string }>('SELECT stock_transfer_receive($1, $2)::text AS v', [id, on]))).rows[0]!.v;
    await core.audit(w.c, req, 'stock-transfer.receive', `stock-transfer:${id}`, { value, date: on });
    await core.emit(w.c, 'inventory.transfer.received', { transferId: id });
    return { id, state: 'received', totalValue: value };
  }));

  app.get('/api/v1/inventory/transfers/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.transfers.read');
    return { items: await history(w, `stock-transfer:${idParam(req)}`) };
  }));
  app.get('/api/v1/inventory/adjustments/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('inventory.adjustments.read');
    return { items: await history(w, `stock-adjustment:${idParam(req)}`) };
  }));
}
