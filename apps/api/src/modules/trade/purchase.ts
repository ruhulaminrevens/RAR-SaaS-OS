// S300 Purchase API: purchase orders (draft, maker-checker approval, cancel, short close), goods receipts (partial,
// stock in at the PO price against GRNI), supplier bills (3-way match; Dr GRNI + input VAT, Cr AP), purchase returns
// (stock out; billed part as a debit note) and the three-way matching view. Every posting goes through the S230
// business posting engine in the same transaction as the document; quantity limits are enforced by migration 0014.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Core, WorkCtx } from '../../core/core.ts';
import { dec, toUnits } from '../../lib/decimal.ts';
import { domain, invalid, notFound, stale } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { db } from '../ledger/engine.ts';
import { body, date, history, idParam, ifMatch, oneOf, optDate, optUuid, paging, query, search } from '../masterdata/common.ts';
import { postBusinessEvent, registerReversalGuard, reverseOrRequestBusinessPosting, type FinancePostingLine } from '../posting/engine.ts';
import {
  activeWarehouseId, addDays, currencyDecimals, idemKey, isZero, lineAmounts, linkPosting, minQty, mulRound, need, nextNumber, orderQuantity,
  ORDER_UNIT, parseOrderLines, parseRefLines, priorByKey, refQuantity, subQty, sumMoney, taxRate, tradeItem, tradeParty, tradeSettings,
  type OrderUnit,
} from './common.ts';

const PO_LIST_STATES = ['all', 'draft', 'approved', 'closed', 'cancelled'] as const;

async function parseOrder(w: WorkCtx, b: Record<string, unknown>) {
  const supplier = await tradeParty(w.c, uuid(b.supplierId, 'supplierId'), 'supplier', 'supplierId');
  const warehouseId = await activeWarehouseId(w.c, uuid(b.warehouseId, 'warehouseId'), 'warehouseId');
  const orderDate = date(b.date, 'date');
  const expected = optDate(b.expectedDate, 'expectedDate');
  if (expected && expected < orderDate) throw invalid('expectedDate cannot be before the order date');
  const decimals = await currencyDecimals(w.c);
  const lines = [];
  for (const [i, l] of parseOrderLines(b.lines).entries()) {
    const item = await tradeItem(w.c, l.variantId, 'purchase', `lines[${i}].variantId`);
    if (l.unitPrice === null) throw invalid(`lines[${i}].unitPrice is required`, [{ path: `lines[${i}].unitPrice`, code: 'required', message: 'Enter the agreed price' }]);
    const rate = await taxRate(w.c, item.taxCodeId, orderDate);
    const q = await orderQuantity(w.c, l, `lines[${i}]`);
    lines.push({ ...l, ...q, unitPrice: l.unitPrice, taxCodeId: item.taxCodeId, ...lineAmounts(q.quantity, l.unitPrice, rate, decimals) });
  }
  return { supplierId: supplier.id, warehouseId, orderDate, expected, narration: str(b.narration, 'narration', { max: 500 }), lines,
    totals: { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) } };
}
type ParsedOrder = Awaited<ReturnType<typeof parseOrder>>;

async function writeOrderLines(c: pg.PoolClient, id: string, o: ParsedOrder) {
  for (const [i, l] of o.lines.entries()) {
    await db(() => c.query(
      `INSERT INTO purchase_order_lines (tenant_id, company_id, order_id, line_no, variant_id, quantity, unit_price, tax_code_id, net, description, uom_id, entered_quantity)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, i + 1, l.variantId, l.quantity, l.unitPrice, l.taxCodeId, l.net, l.description, l.uomId, l.entered]));
  }
}

const PO_LINES = `SELECT l.id, l.line_no AS "lineNo", l.variant_id AS "variantId", v.sku, v.name, trim_scale(l.quantity)::text AS quantity,
    l.unit_price::text AS "unitPrice", l.net::text AS net, tc.code AS "taxCode", l.description,
    trim_scale(po_line_received(l.id))::text AS received,
    trim_scale(l.quantity - po_line_received(l.id))::text AS "openQuantity",
    l.uom_id AS "uomId", trim_scale(l.entered_quantity)::text AS "enteredQuantity", item_units(v.product_id, l.uom_id, l.quantity, l.entered_quantity) AS units
  FROM purchase_order_lines l JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  LEFT JOIN tax_codes tc ON tc.tenant_id = l.tenant_id AND tc.id = l.tax_code_id WHERE l.order_id = $1 ORDER BY l.line_no`;

const RECEIPT_LINES = `SELECT l.id, l.line_no AS "lineNo", l.order_line_id AS "orderLineId", l.variant_id AS "variantId", v.sku, v.name,
    trim_scale(l.quantity)::text AS quantity, l.unit_cost::text AS "unitCost", bl.value::text AS value,
    trim_scale(grn_line_billed(l.id))::text AS billed, trim_scale((grn_line_returned(l.id)).returned)::text AS returned,
    trim_scale(l.quantity - grn_line_billed(l.id) - ((grn_line_returned(l.id)).returned - (grn_line_returned(l.id)).credited))::text AS "openToBill",
    item_units(v.product_id, ol.uom_id, ol.quantity, ol.entered_quantity) AS units
  FROM goods_receipt_lines l JOIN purchase_order_lines ol ON ol.tenant_id = l.tenant_id AND ol.id = l.order_line_id
  JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  LEFT JOIN business_posting_lines bl ON bl.tenant_id = l.tenant_id AND bl.id = l.posting_line_id WHERE l.receipt_id = $1 ORDER BY l.line_no`;

/** Posting state of a document, as shown to users: a document whose posting was reversed is reversed. */
const DOC_STATE = `CASE WHEN bp.state = 'reversed' THEN 'reversed' ELSE 'posted' END`;

/** Reversal guards for purchase postings; registered with the event handlers so the approval executor sees them too. */
export function registerPurchaseGuards() {
  // A bill can be reversed (maker-checker at or above the threshold) unless goods were returned against it as a
  // debit note; the check runs again when an approved reversal is executed.
  registerReversalGuard('purchase_bill', async (c, p) => {
    // postings made directly through the engine (fixtures, integrations) have no bill and keep the engine's rules
    const bill = (await c.query<{ id: string }>('SELECT id FROM supplier_bills WHERE number = $1 AND posting_id = $2', [p.sourceRef, p.id])).rows[0];
    if (!bill) return;
    // lock the receipt lines first (same order as returns and new bills)
    await c.query(`SELECT 1 FROM goods_receipt_lines WHERE id IN (SELECT receipt_line_id FROM supplier_bill_lines WHERE bill_id = $1) ORDER BY id FOR UPDATE`, [bill.id]);
    const credited = (await c.query(
      `SELECT 1 FROM supplier_bill_lines bl JOIN purchase_return_lines rl ON rl.tenant_id = bl.tenant_id AND rl.receipt_line_id = bl.receipt_line_id
         JOIN purchase_returns r ON r.tenant_id = rl.tenant_id AND r.id = rl.return_id
        WHERE bl.bill_id = $1 AND rl.credited_quantity > 0 AND trade_live(r.posting_id) LIMIT 1`, [bill.id])).rowCount;
    if (credited) throw domain('bill_has_debit_notes', 'Goods were already returned against this bill as a debit note; it cannot be reversed');
  });
  for (const [t, table] of [['purchase_grn', 'goods_receipts'], ['purchase_return', 'purchase_returns']] as const) {
    registerReversalGuard(t, async (c, p) => {
      if (!(await c.query(`SELECT 1 FROM ${table} WHERE posting_id = $1`, [p.id])).rowCount) return;
      throw domain('trade_reversal_not_supported', 'Receipts and returns are corrected with a new return or receipt, not reversed');
    });
  }
}

export async function purchaseModule(app: FastifyInstance, { core }: { core: Core }) {
  // ---- settings -------------------------------------------------------------------------------------
  app.get('/api/v1/trade/settings', async (req) => core.inWorkspace(req, async (w) => {
    if (!w.can('purchase.purchase-orders.read') && !w.can('sales.sales-orders.read')) w.require('purchase.purchase-orders.read');
    const s = (await w.c.query(
      `SELECT s.grni_account_id AS "grniAccountId", s.input_tax_account_id AS "inputTaxAccountId", s.output_tax_account_id AS "outputTaxAccountId",
              s.purchase_variance_account_id AS "purchaseVarianceAccountId", s.version FROM trade_settings s`)).rows[0] ?? null;
    const accounts = (await w.c.query(`SELECT id, code, name, control_kind AS "controlKind" FROM accounts WHERE state = 'active' AND control_kind <> 'inventory' ORDER BY code`)).rows;
    return { settings: s, accounts, canManage: w.can('accounting.trade-settings.manage') };
  }));

  app.put('/api/v1/trade/settings', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.trade-settings.manage');
    const b = body(req);
    const ids = { grni: optUuid(b.grniAccountId, 'grniAccountId'), input: optUuid(b.inputTaxAccountId, 'inputTaxAccountId'),
      output: optUuid(b.outputTaxAccountId, 'outputTaxAccountId'), variance: optUuid(b.purchaseVarianceAccountId, 'purchaseVarianceAccountId') };
    for (const [k, v] of Object.entries(ids)) {
      if (!v) continue;
      const a = (await w.c.query<{ control_kind: string; state: string }>('SELECT control_kind, state FROM accounts WHERE id = $1', [v])).rows[0];
      if (!a) throw domain('invalid_reference', 'Account not found', k);
      if (a.state !== 'active' || a.control_kind === 'inventory' || a.control_kind === 'receivable' || a.control_kind === 'payable') {
        throw domain('invalid_trade_account', 'Use an active account that is not an inventory, receivable or payable control account', k);
      }
    }
    const before = (await w.c.query('SELECT grni_account_id, input_tax_account_id, output_tax_account_id, purchase_variance_account_id FROM trade_settings')).rows[0] ?? null;
    await db(() => w.c.query(
      `INSERT INTO trade_settings (tenant_id, company_id, grni_account_id, input_tax_account_id, output_tax_account_id, purchase_variance_account_id)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, company_id) DO UPDATE SET grni_account_id = EXCLUDED.grni_account_id, input_tax_account_id = EXCLUDED.input_tax_account_id,
         output_tax_account_id = EXCLUDED.output_tax_account_id, purchase_variance_account_id = EXCLUDED.purchase_variance_account_id, version = trade_settings.version + 1`,
      [ids.grni, ids.input, ids.output, ids.variance]));
    await core.audit(w.c, req, 'trade.settings.update', `company:${w.scope.companyId}`, { before, after: ids });
    return { state: 'saved' };
  }));

  // ---- lookups --------------------------------------------------------------------------------------
  app.get('/api/v1/purchase/suppliers', async (req) => core.inWorkspace(req, async (w) => {
    if (!w.can('purchase.suppliers.read') && !w.can('purchase.purchase-orders.read')) w.require('purchase.suppliers.read');
    const items = (await w.c.query(
      `SELECT p.id, p.code, p.name, pc.payment_terms_days AS "paymentTermsDays", pc.blocked FROM parties p
         JOIN party_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.party_id = p.id
        WHERE p.is_supplier AND p.state = 'active' AND ($1::text IS NULL OR p.code ILIKE $1 OR p.name ILIKE $1) ORDER BY p.code LIMIT 100`, [search(query(req))])).rows;
    return { items };
  }));

  // ---- purchase orders ------------------------------------------------------------------------------
  app.get('/api/v1/purchase/orders', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT o.id, o.number, o.order_date AS date, o.expected_date AS "expectedDate", o.state, p.code AS "supplierCode", p.name AS "supplierName",
              wh.code AS "warehouseCode", o.net_total::text AS "netTotal", o.tax_total::text AS "taxTotal", o.gross_total::text AS "grossTotal",
              (SELECT CASE WHEN sum(po_line_received(l.id)) = 0 THEN 'none' WHEN bool_and(po_line_received(l.id) >= l.quantity) THEN 'full' ELSE 'partial' END
                 FROM purchase_order_lines l WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id) AS received,
              u.display_name AS "createdBy", count(*) OVER () AS total
         FROM purchase_orders o JOIN parties p ON p.tenant_id = o.tenant_id AND p.id = o.supplier_id
         JOIN warehouses wh ON wh.tenant_id = o.tenant_id AND wh.id = o.warehouse_id LEFT JOIN users u ON u.id = o.created_by
        WHERE ($1 = 'all' OR o.state = $1) AND ($2::text IS NULL OR o.number ILIKE $2 OR p.name ILIKE $2 OR o.narration ILIKE $2)
        ORDER BY o.order_date DESC, o.number DESC LIMIT $3 OFFSET $4`,
      [oneOf(q.state, PO_LIST_STATES, 'state', 'all'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('purchase.purchase-orders.manage') } };
  }));

  app.get('/api/v1/purchase/orders/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.read');
    const id = idParam(req);
    const o = (await w.c.query(
      `SELECT o.id, o.number, o.supplier_id AS "supplierId", p.code AS "supplierCode", p.name AS "supplierName", o.warehouse_id AS "warehouseId",
              wh.code AS "warehouseCode", o.order_date AS date, o.expected_date AS "expectedDate", o.narration, o.state, o.net_total::text AS "netTotal",
              o.tax_total::text AS "taxTotal", o.gross_total::text AS "grossTotal", cu.display_name AS "createdBy", o.created_at AS "createdAt",
              au.display_name AS "approvedBy", o.approved_at AS "approvedAt", o.close_reason AS "closeReason", o.closed_at AS "closedAt", o.version,
              o.created_by = current_app_user() AS mine
         FROM purchase_orders o JOIN parties p ON p.tenant_id = o.tenant_id AND p.id = o.supplier_id
         JOIN warehouses wh ON wh.tenant_id = o.tenant_id AND wh.id = o.warehouse_id
         LEFT JOIN users cu ON cu.id = o.created_by LEFT JOIN users au ON au.id = o.approved_by WHERE o.id = $1`, [id])).rows[0];
    if (!o) throw notFound();
    const lines = (await w.c.query(PO_LINES, [id])).rows;
    const receipts = (await w.c.query(
      `SELECT r.id, r.number, r.receipt_date AS date, ${DOC_STATE} AS state, bp.stock_value::text AS value
         FROM goods_receipts r JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id WHERE r.order_id = $1 ORDER BY r.number`, [id])).rows;
    const anyReceived = lines.some((l) => !isZero(String(l.received)));
    const { mine, ...rest } = o;
    return {
      ...rest, lines, receipts, history: await history(w, `purchase-order:${id}`),
      can: {
        edit: o.state === 'draft' && w.can('purchase.purchase-orders.manage'),
        approve: o.state === 'draft' && !mine && w.can('purchase.purchase-orders.approve'),
        cancel: (o.state === 'draft' || (o.state === 'approved' && !anyReceived)) && w.can('purchase.purchase-orders.manage'),
        close: o.state === 'approved' && anyReceived && w.can('purchase.purchase-orders.manage'),
        receive: o.state === 'approved' && lines.some((l) => !isZero(String(l.openQuantity))) && w.can('purchase.goods-receipts.manage'),
      },
    };
  }));

  app.post('/api/v1/purchase/orders', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.manage');
    const o = await parseOrder(w, body(req));
    const number = await nextNumber(w.c, 'PO');
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO purchase_orders (tenant_id, company_id, number, supplier_id, warehouse_id, order_date, expected_date, narration, net_total, tax_total, gross_total, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, current_app_user()) RETURNING id`,
      [number, o.supplierId, o.warehouseId, o.orderDate, o.expected, o.narration, o.totals.net, o.totals.tax, o.totals.gross]))).rows[0]!;
    await writeOrderLines(w.c, r.id, o);
    await core.audit(w.c, req, 'purchase-order.create', `purchase-order:${r.id}`, { number, lines: o.lines.length, gross: o.totals.gross });
    reply.code(201);
    return { id: r.id, number, state: 'draft', totals: o.totals };
  }));

  app.put('/api/v1/purchase/orders/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.manage');
    const id = idParam(req); const version = ifMatch(req);
    const o = await parseOrder(w, body(req));
    const r = await db(() => w.c.query<{ version: number }>(
      `UPDATE purchase_orders SET supplier_id = $3, warehouse_id = $4, order_date = $5, expected_date = $6, narration = $7, net_total = $8, tax_total = $9, gross_total = $10
        WHERE id = $1 AND version = $2 RETURNING version`,
      [id, version, o.supplierId, o.warehouseId, o.orderDate, o.expected, o.narration, o.totals.net, o.totals.tax, o.totals.gross]));
    if (!r.rowCount) {
      if (!(await w.c.query('SELECT 1 FROM purchase_orders WHERE id = $1', [id])).rowCount) throw notFound();
      throw stale();
    }
    await db(() => w.c.query('DELETE FROM purchase_order_lines WHERE order_id = $1', [id]));
    await writeOrderLines(w.c, id, o);
    await core.audit(w.c, req, 'purchase-order.update', `purchase-order:${id}`, { lines: o.lines.length, gross: o.totals.gross });
    reply.header('etag', `"${r.rows[0]!.version}"`);
    return { id, version: r.rows[0]!.version, totals: o.totals };
  }));

  app.delete('/api/v1/purchase/orders/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.manage');
    const id = idParam(req);
    if (!(await w.c.query('SELECT 1 FROM purchase_orders WHERE id = $1', [id])).rowCount) throw notFound();
    await db(() => w.c.query('DELETE FROM purchase_order_lines WHERE order_id = $1', [id]));
    await db(() => w.c.query('DELETE FROM purchase_orders WHERE id = $1', [id]));
    await core.audit(w.c, req, 'purchase-order.delete', `purchase-order:${id}`);
    reply.code(204);
  }));

  app.post('/api/v1/purchase/orders/:id/actions/approve', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.approve');
    const id = idParam(req);
    const o = (await w.c.query<{ state: string; created_by: string; supplier_id: string; number: string; gross_total: string }>(
      'SELECT state, created_by, supplier_id, number, gross_total::text FROM purchase_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!o) throw notFound();
    if (o.state !== 'draft') throw domain('order_not_draft', 'Only a draft order can be approved');
    if (o.created_by === w.scope.userId) throw domain('self_approval', 'You cannot approve an order you created');
    await tradeParty(w.c, o.supplier_id, 'supplier', 'supplierId');   // still active, set up and not blocked
    await db(() => w.c.query("UPDATE purchase_orders SET state = 'approved', approved_by = current_app_user(), approved_at = now() WHERE id = $1", [id]));
    await core.audit(w.c, req, 'purchase-order.approve', `purchase-order:${id}`, { number: o.number, gross: o.gross_total });
    await core.emit(w.c, 'purchase.order.approved', { orderId: id, number: o.number });
    return { id, state: 'approved' };
  }));

  for (const action of ['cancel', 'close'] as const) {
    app.post(`/api/v1/purchase/orders/:id/actions/${action}`, async (req) => core.inWorkspace(req, async (w) => {
      w.require('purchase.purchase-orders.manage');
      const id = idParam(req);
      const reason = str(body(req).reason, 'reason', { min: 3, max: 300 });
      const o = (await w.c.query<{ state: string; number: string }>('SELECT state, number FROM purchase_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!o) throw notFound();
      // lock the lines so a concurrent receipt either finishes first or sees the new state
      const rec = (await w.c.query<{ r: string }>('SELECT coalesce(sum(po_line_received(id)), 0)::text AS r FROM (SELECT id FROM purchase_order_lines WHERE order_id = $1 FOR UPDATE) l', [id])).rows[0]!.r;
      const received = !isZero(rec);
      if (action === 'cancel' && !(o.state === 'draft' || (o.state === 'approved' && !received))) {
        throw domain('order_not_cancellable', received ? 'Goods were received on this order; close it instead' : 'This order is already closed or cancelled');
      }
      if (action === 'close' && !(o.state === 'approved' && received)) throw domain('order_not_closable', 'Only an approved order with receipts can be closed; cancel it otherwise');
      const state = action === 'cancel' ? 'cancelled' : 'closed';
      await db(() => w.c.query('UPDATE purchase_orders SET state = $2, closed_by = current_app_user(), closed_at = now(), close_reason = $3 WHERE id = $1', [id, state, reason]));
      await core.audit(w.c, req, `purchase-order.${action}`, `purchase-order:${id}`, { number: o.number, reason });
      return { id, state };
    }));
  }

  // ---- goods receipts -------------------------------------------------------------------------------
  app.post('/api/v1/purchase/orders/:id/actions/receive', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.goods-receipts.manage');
    const orderId = idParam(req);
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'goods_receipts', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const o = (await w.c.query<{ state: string; supplier_id: string; warehouse_id: string; number: string }>(
      'SELECT state, supplier_id, warehouse_id, number FROM purchase_orders WHERE id = $1 FOR SHARE', [orderId])).rows[0];
    if (!o) throw notFound();
    if (o.state !== 'approved') throw domain('purchase_order_not_open', 'Goods can be received only against an approved, open purchase order');
    const on = date(b.date, 'date');
    const warehouseId = b.warehouseId === undefined ? o.warehouse_id : await activeWarehouseId(w.c, uuid(b.warehouseId, 'warehouseId'), 'warehouseId');
    const grni = need((await tradeSettings(w.c)).grni, 'goods received not invoiced (GRNI)');
    const lines = [];
    for (const [i, l] of parseRefLines(b.lines, 'orderLineId').entries()) {
      const ol = (await w.c.query<OrderUnit & { unit_price: string; order_id: string }>(
        `SELECT ol.variant_id, ol.unit_price::text, ol.order_id, ${ORDER_UNIT} FROM purchase_order_lines ol WHERE ol.id = $1`, [l.ref])).rows[0];
      if (!ol || ol.order_id !== orderId) throw domain('invalid_reference', 'Order line not found on this order', `lines[${i}].orderLineId`);
      await tradeItem(w.c, ol.variant_id, 'purchase', `lines[${i}]`);
      lines.push({ orderLineId: l.ref, variantId: ol.variant_id, quantity: await refQuantity(w.c, ol, l, `lines[${i}]`), unitCost: ol.unit_price });
    }
    const number = await nextNumber(w.c, 'GRN');
    const narration = optStr(b.narration, 'narration', { max: 500 }) ?? `Goods received on ${o.number}`;
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO goods_receipts (tenant_id, company_id, number, order_id, supplier_id, warehouse_id, receipt_date, narration, supplier_delivery_ref, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, current_app_user()) RETURNING id`,
      [number, orderId, o.supplier_id, warehouseId, on, narration, optStr(b.supplierDeliveryRef, 'supplierDeliveryRef', { max: 100 }), key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO goods_receipt_lines (tenant_id, company_id, receipt_id, line_no, order_line_id, variant_id, quantity, unit_cost)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6)`, [r.id, i + 1, l.orderLineId, l.variantId, l.quantity, l.unitCost]));
    }
    const posted = await postBusinessEvent(core, w.c, req, {
      sourceType: 'purchase_grn', sourceRef: number, date: on, narration, voucherType: 'IV', finance: [],
      stock: lines.map((l) => ({ warehouseId, variantId: l.variantId, quantity: l.quantity, unitCost: l.unitCost, returnsLineId: null, offsetAccountId: grni })),
    });
    await linkPosting(w.c, 'goods_receipts', r.id, posted.postingId, 'goods_receipt_lines', 'receipt_id', posted.lines);
    await core.audit(w.c, req, 'goods-receipt.post', `goods-receipt:${r.id}`, { number, orderId, value: posted.stockValue, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'purchase.received', { receiptId: r.id, number, orderId, postingId: posted.postingId });
    reply.code(201);
    return { id: r.id, number, replay: false, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo, value: posted.stockValue };
  }));

  app.get('/api/v1/purchase/receipts', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.goods-receipts.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT r.id, r.number, r.receipt_date AS date, o.number AS "orderNumber", p.code AS "supplierCode", p.name AS "supplierName", wh.code AS "warehouseCode",
              ${DOC_STATE} AS state, bp.stock_value::text AS value, j.voucher_no AS "voucherNo", count(*) OVER () AS total
         FROM goods_receipts r JOIN purchase_orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
         JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.supplier_id JOIN warehouses wh ON wh.tenant_id = r.tenant_id AND wh.id = r.warehouse_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::uuid IS NULL OR r.supplier_id = $1) AND ($2::text IS NULL OR r.number ILIKE $2 OR o.number ILIKE $2 OR p.name ILIKE $2)
        ORDER BY r.receipt_date DESC, r.number DESC LIMIT $3 OFFSET $4`, [optUuid(q.supplierId, 'supplierId'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset };
  }));

  app.get('/api/v1/purchase/receipts/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.goods-receipts.read');
    const id = idParam(req);
    const r = (await w.c.query(
      `SELECT r.id, r.number, r.order_id AS "orderId", o.number AS "orderNumber", r.supplier_id AS "supplierId", p.code AS "supplierCode", p.name AS "supplierName",
              wh.code AS "warehouseCode", r.receipt_date AS date, r.narration, r.supplier_delivery_ref AS "supplierDeliveryRef", ${DOC_STATE} AS state,
              bp.stock_value::text AS value, bp.journal_id AS "journalId", j.voucher_no AS "voucherNo", u.display_name AS "createdBy", r.created_at AS "createdAt"
         FROM goods_receipts r JOIN purchase_orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
         JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.supplier_id JOIN warehouses wh ON wh.tenant_id = r.tenant_id AND wh.id = r.warehouse_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw notFound();
    return { ...r, lines: (await w.c.query(RECEIPT_LINES, [id])).rows,
      can: { bill: w.can('purchase.supplier-bills.manage'), return: w.can('purchase.purchase-returns.manage') } };
  }));

  // ---- three-way matching ---------------------------------------------------------------------------
  app.get('/api/v1/purchase/matching', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.three-way-matching.read');
    const q = query(req);
    const rows = (await w.c.query(
      `SELECT gl.id AS "receiptLineId", r.number AS "receiptNumber", r.receipt_date AS date, o.number AS "orderNumber", p.id AS "supplierId", p.code AS "supplierCode",
              v.sku, v.name, trim_scale(ol.quantity)::text AS ordered, ol.unit_price::text AS "orderPrice", trim_scale(gl.quantity)::text AS received,
              trim_scale(grn_line_billed(gl.id))::text AS billed, trim_scale((grn_line_returned(gl.id)).returned)::text AS returned,
              trim_scale(gl.quantity - grn_line_billed(gl.id) - ((grn_line_returned(gl.id)).returned - (grn_line_returned(gl.id)).credited))::text AS "openToBill",
              item_units(v.product_id, ol.uom_id, ol.quantity, ol.entered_quantity) AS units
         FROM goods_receipt_lines gl JOIN goods_receipts r ON r.tenant_id = gl.tenant_id AND r.id = gl.receipt_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id AND bp.state = 'posted'
         JOIN purchase_order_lines ol ON ol.tenant_id = gl.tenant_id AND ol.id = gl.order_line_id
         JOIN purchase_orders o ON o.tenant_id = ol.tenant_id AND o.id = ol.order_id
         JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.supplier_id JOIN product_variants v ON v.tenant_id = gl.tenant_id AND v.id = gl.variant_id
        WHERE ($1::uuid IS NULL OR r.supplier_id = $1)
          AND ($2 = 'all' OR gl.quantity - grn_line_billed(gl.id) - ((grn_line_returned(gl.id)).returned - (grn_line_returned(gl.id)).credited) > 0)
        ORDER BY r.receipt_date, r.number, gl.line_no LIMIT 500`,
      [optUuid(q.supplierId, 'supplierId'), oneOf(q.show, ['open', 'all'], 'show', 'open')])).rows;
    return { items: rows };
  }));

  // ---- supplier bills -------------------------------------------------------------------------------
  app.post('/api/v1/purchase/bills', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.supplier-bills.manage');
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'supplier_bills', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const supplier = await tradeParty(w.c, uuid(b.supplierId, 'supplierId'), 'supplier', 'supplierId');
    const supplierRef = str(b.supplierRef, 'supplierRef', { max: 100 });
    const on = date(b.date, 'date');
    // one live bill per supplier invoice number (serialized per supplier and number)
    await w.c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`bill:${w.scope.companyId}:${supplier.id}:${supplierRef.toLowerCase()}`]);
    const dup = (await w.c.query<{ number: string }>(
      `SELECT b.number FROM supplier_bills b JOIN business_postings bp ON bp.tenant_id = b.tenant_id AND bp.id = b.posting_id
        WHERE b.supplier_id = $1 AND lower(b.supplier_ref) = lower($2) AND bp.state = 'posted'`, [supplier.id, supplierRef])).rows[0];
    if (dup) throw domain('duplicate_supplier_bill', `Supplier invoice ${supplierRef} is already booked as ${dup.number}`);
    const s = await tradeSettings(w.c);
    const decimals = await currencyDecimals(w.c);
    const refs = parseRefLines(b.lines, 'receiptLineId');
    await w.c.query('SELECT 1 FROM goods_receipt_lines WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [refs.map((r) => r.ref)]);
    const lines = [];
    for (const [i, l] of refs.entries()) {
      const gl = (await w.c.query<OrderUnit & { unit_cost: string }>(
        `SELECT gl.variant_id, gl.unit_cost::text, ${ORDER_UNIT} FROM goods_receipt_lines gl
           JOIN purchase_order_lines ol ON ol.tenant_id = gl.tenant_id AND ol.id = gl.order_line_id WHERE gl.id = $1`, [l.ref])).rows[0];
      if (!gl) throw domain('invalid_reference', 'Receipt line not found', `lines[${i}].receiptLineId`);
      const raw = (b.lines as Record<string, unknown>[])[i]!;
      // the supplier's price: must equal the PO price (3-way match, checked again by the database)
      const unitPrice = raw.unitPrice === undefined ? gl.unit_cost : dec(raw.unitPrice, `lines[${i}].unitPrice`, { scale: 4 });
      const item = await tradeItem(w.c, gl.variant_id, 'purchase', `lines[${i}]`);
      const rate = await taxRate(w.c, item.taxCodeId, on);
      const quantity = await refQuantity(w.c, gl, l, `lines[${i}]`);
      lines.push({ receiptLineId: l.ref, variantId: gl.variant_id, sku: item.sku, quantity, unitPrice, taxCodeId: item.taxCodeId, rate,
        ...lineAmounts(quantity, unitPrice, rate, decimals) });
    }
    const totals = { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) };
    if (toUnits(totals.gross, decimals) === 0n) throw domain('zero_bill', 'A bill must have a value');
    const number = await nextNumber(w.c, 'BILL');
    const narration = optStr(b.narration, 'narration', { max: 500 }) ?? `Supplier bill ${supplierRef} from ${supplier.code}`;
    const dueDate = addDays(on, supplier.payment_terms_days);
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO supplier_bills (tenant_id, company_id, number, supplier_id, supplier_ref, bill_date, due_date, narration, net_total, tax_total, gross_total, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, current_app_user()) RETURNING id`,
      [number, supplier.id, supplierRef, on, dueDate, narration, totals.net, totals.tax, totals.gross, key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO supplier_bill_lines (tenant_id, company_id, bill_id, line_no, receipt_line_id, variant_id, quantity, unit_price, tax_code_id, tax_rate, net, tax, gross)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.id, i + 1, l.receiptLineId, l.variantId, l.quantity, l.unitPrice, l.taxCodeId, l.rate, l.net, l.tax, l.gross]));
    }
    const grni = need(s.grni, 'goods received not invoiced (GRNI)');
    const finance: FinancePostingLine[] = lines.filter((l) => toUnits(l.net, decimals) !== 0n)
      .map((l, i) => ({ accountId: grni, partyId: null, debit: l.net, credit: '0', description: `${number} line ${i + 1} ${l.sku}` }));
    if (toUnits(totals.tax, decimals) !== 0n) finance.push({ accountId: need(s.inputTax, 'input VAT'), partyId: null, debit: totals.tax, credit: '0', description: `${number} input VAT` });
    finance.push({ accountId: supplier.controlAccount, partyId: supplier.id, debit: '0', credit: totals.gross, description: `${number} ${supplierRef}` });
    const posted = await postBusinessEvent(core, w.c, req, { sourceType: 'purchase_bill', sourceRef: number, date: on, narration, voucherType: 'PI', stock: [], finance });
    await linkPosting(w.c, 'supplier_bills', r.id, posted.postingId, null, 'bill_id', []);
    await core.audit(w.c, req, 'supplier-bill.post', `supplier-bill:${r.id}`, { number, supplierRef, gross: totals.gross, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'invoice.posted', { kind: 'supplier_bill', billId: r.id, number, journalId: posted.journalId, total: totals.gross });
    reply.code(201);
    return { id: r.id, number, replay: false, dueDate, totals, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo };
  }));

  app.get('/api/v1/purchase/bills', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.supplier-bills.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT b.id, b.number, b.supplier_ref AS "supplierRef", b.bill_date AS date, b.due_date AS "dueDate", p.code AS "supplierCode", p.name AS "supplierName",
              b.net_total::text AS "netTotal", b.tax_total::text AS "taxTotal", b.gross_total::text AS "grossTotal", ${DOC_STATE} AS state, j.voucher_no AS "voucherNo",
              count(*) OVER () AS total
         FROM supplier_bills b JOIN parties p ON p.tenant_id = b.tenant_id AND p.id = b.supplier_id
         JOIN business_postings bp ON bp.tenant_id = b.tenant_id AND bp.id = b.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::text IS NULL OR b.number ILIKE $1 OR b.supplier_ref ILIKE $1 OR p.name ILIKE $1)
        ORDER BY b.bill_date DESC, b.number DESC LIMIT $2 OFFSET $3`, [search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('purchase.supplier-bills.manage') } };
  }));

  app.get('/api/v1/purchase/bills/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.supplier-bills.read');
    const id = idParam(req);
    const b = (await w.c.query(
      `SELECT b.id, b.number, b.supplier_ref AS "supplierRef", b.supplier_id AS "supplierId", p.code AS "supplierCode", p.name AS "supplierName", b.bill_date AS date,
              b.due_date AS "dueDate", b.narration, b.net_total::text AS "netTotal", b.tax_total::text AS "taxTotal", b.gross_total::text AS "grossTotal", ${DOC_STATE} AS state,
              bp.id AS "postingId", bp.journal_id AS "journalId", j.voucher_no AS "voucherNo", bp.reversal_journal_id AS "reversalJournalId", rj.voucher_no AS "reversalVoucherNo",
              bp.reversal_reason AS "reversalReason", u.display_name AS "createdBy", b.created_at AS "createdAt"
         FROM supplier_bills b JOIN parties p ON p.tenant_id = b.tenant_id AND p.id = b.supplier_id
         JOIN business_postings bp ON bp.tenant_id = b.tenant_id AND bp.id = b.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN journals rj ON rj.tenant_id = bp.tenant_id AND rj.id = bp.reversal_journal_id LEFT JOIN users u ON u.id = b.created_by WHERE b.id = $1`, [id])).rows[0];
    if (!b) throw notFound();
    const lines = (await w.c.query(
      `SELECT l.line_no AS "lineNo", l.receipt_line_id AS "receiptLineId", r.number AS "receiptNumber", o.number AS "orderNumber", v.sku, v.name,
              trim_scale(l.quantity)::text AS quantity, l.unit_price::text AS "unitPrice", trim_scale(l.tax_rate)::text AS "taxRate", l.net::text AS net, l.tax::text AS tax, l.gross::text AS gross,
              item_units(v.product_id, ol.uom_id, ol.quantity, ol.entered_quantity) AS units
         FROM supplier_bill_lines l JOIN goods_receipt_lines gl ON gl.tenant_id = l.tenant_id AND gl.id = l.receipt_line_id
         JOIN purchase_order_lines ol ON ol.tenant_id = gl.tenant_id AND ol.id = gl.order_line_id
         JOIN goods_receipts r ON r.tenant_id = gl.tenant_id AND r.id = gl.receipt_id JOIN purchase_orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
         JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id WHERE l.bill_id = $1 ORDER BY l.line_no`, [id])).rows;
    return { ...b, lines, history: await history(w, `supplier-bill:${id}`), can: { reverse: b.state === 'posted' && w.can('purchase.supplier-bills.reverse') } };
  }));

  app.post('/api/v1/purchase/bills/:id/actions/reverse', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.supplier-bills.reverse');
    const id = idParam(req);
    const b = body(req);
    const reason = str(b.reason, 'reason', { min: 3, max: 300 });
    const on = optDate(b.date, 'date');
    const bill = (await w.c.query<{ posting_id: string; number: string }>('SELECT posting_id, number FROM supplier_bills WHERE id = $1', [id])).rows[0];
    if (!bill) throw notFound();
    const r = await reverseOrRequestBusinessPosting(core, w.c, req, bill.posting_id, on, reason);
    await core.audit(w.c, req, r.state === 'reversed' ? 'supplier-bill.reverse' : 'supplier-bill.reverse-requested', `supplier-bill:${id}`, { number: bill.number, reason });
    if (r.state === 'pending_approval') reply.code(202);
    return { id, ...r };
  }));

  // ---- purchase returns -----------------------------------------------------------------------------
  app.post('/api/v1/purchase/returns', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-returns.manage');
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'purchase_returns', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const supplier = await tradeParty(w.c, uuid(b.supplierId, 'supplierId'), 'supplier', 'supplierId');
    const on = date(b.date, 'date');
    const reason = str(b.reason, 'reason', { min: 3, max: 300 });
    const s = await tradeSettings(w.c);
    const variance = need(s.purchaseVariance, 'purchase price variance');
    const grni = need(s.grni, 'goods received not invoiced (GRNI)');
    const decimals = await currencyDecimals(w.c);
    const refs = parseRefLines(b.lines, 'receiptLineId');
    // lock the receipt lines in id order (the same order the bill reversal guard uses)
    await w.c.query('SELECT 1 FROM goods_receipt_lines WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [refs.map((r) => r.ref)]);
    const lines = [];
    for (const [i, l] of refs.entries()) {
      const gl = (await w.c.query<OrderUnit & { unit_cost: string; warehouse_id: string; billed: string; credited: string; last_rate: string | null }>(
        `SELECT gl.variant_id, ${ORDER_UNIT}, gl.unit_cost::text, r.warehouse_id, grn_line_billed(gl.id)::text AS billed, (grn_line_returned(gl.id)).credited::text AS credited,
                (SELECT bl.tax_rate::text FROM supplier_bill_lines bl JOIN supplier_bills sb ON sb.tenant_id = bl.tenant_id AND sb.id = bl.bill_id
                  WHERE bl.receipt_line_id = gl.id AND trade_live(sb.posting_id) ORDER BY sb.bill_date DESC, sb.number DESC LIMIT 1) AS last_rate
           FROM goods_receipt_lines gl JOIN goods_receipts r ON r.tenant_id = gl.tenant_id AND r.id = gl.receipt_id
           JOIN purchase_order_lines ol ON ol.tenant_id = gl.tenant_id AND ol.id = gl.order_line_id WHERE gl.id = $1`, [l.ref])).rows[0];
      if (!gl) throw domain('invalid_reference', 'Receipt line not found', `lines[${i}].receiptLineId`);
      const item = await tradeItem(w.c, gl.variant_id, 'purchase', `lines[${i}]`);
      const quantity = await refQuantity(w.c, gl, l, `lines[${i}]`);
      const open = subQty(gl.billed, gl.credited);
      const credited = toUnits(open, 6) > 0n ? minQty(quantity, open) : '0';
      const rate = gl.last_rate ?? '0';
      lines.push({ receiptLineId: l.ref, variantId: gl.variant_id, sku: item.sku, warehouseId: gl.warehouse_id, quantity, credited, unitPrice: gl.unit_cost, rate,
        uncreditedValue: mulRound(subQty(quantity, credited), 6, gl.unit_cost, 4, decimals), ...lineAmounts(credited, gl.unit_cost, rate, decimals) });
    }
    const totals = { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) };
    const number = await nextNumber(w.c, 'PRT');
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO purchase_returns (tenant_id, company_id, number, supplier_id, return_date, reason, net_total, tax_total, gross_total, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, current_app_user()) RETURNING id`,
      [number, supplier.id, on, reason, totals.net, totals.tax, totals.gross, key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO purchase_return_lines (tenant_id, company_id, return_id, line_no, receipt_line_id, variant_id, quantity, credited_quantity, unit_price, tax_rate, net, tax, gross)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.id, i + 1, l.receiptLineId, l.variantId, l.quantity, l.credited, l.unitPrice, l.rate, l.net, l.tax, l.gross]));
    }
    // Stock goes out at its current cost against the variance account; the PO value comes back from GRNI (not yet
    // billed part) or from the supplier as a debit note (billed part), so the variance account keeps cost - price.
    const finance: FinancePostingLine[] = [];
    const unbilled = sumMoney(lines.map((l) => l.uncreditedValue), decimals);
    if (toUnits(unbilled, decimals) !== 0n) {
      finance.push({ accountId: grni, partyId: null, debit: unbilled, credit: '0', description: `${number} not yet billed` },
        { accountId: variance, partyId: null, debit: '0', credit: unbilled, description: `${number} PO value (not billed)` });
    }
    if (toUnits(totals.gross, decimals) !== 0n) {
      finance.push({ accountId: supplier.controlAccount, partyId: supplier.id, debit: totals.gross, credit: '0', description: `${number} debit note` });
      if (toUnits(totals.net, decimals) !== 0n) finance.push({ accountId: variance, partyId: null, debit: '0', credit: totals.net, description: `${number} PO value (billed)` });
      if (toUnits(totals.tax, decimals) !== 0n) finance.push({ accountId: need(s.inputTax, 'input VAT'), partyId: null, debit: '0', credit: totals.tax, description: `${number} input VAT` });
    }
    const posted = await postBusinessEvent(core, w.c, req, {
      sourceType: 'purchase_return', sourceRef: number, date: on, narration: `Return to ${supplier.code}: ${reason}`.slice(0, 500), voucherType: 'PI', finance,
      stock: lines.map((l) => ({ warehouseId: l.warehouseId, variantId: l.variantId, quantity: `-${l.quantity}`, unitCost: null, returnsLineId: null, offsetAccountId: variance })),
    });
    await linkPosting(w.c, 'purchase_returns', r.id, posted.postingId, 'purchase_return_lines', 'return_id', posted.lines);
    await core.audit(w.c, req, 'purchase-return.post', `purchase-return:${r.id}`, { number, debitNote: totals.gross, stockValue: posted.stockValue, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'purchase.returned', { returnId: r.id, number, postingId: posted.postingId });
    reply.code(201);
    return { id: r.id, number, replay: false, debitNote: totals, stockValue: posted.stockValue, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo };
  }));

  app.get('/api/v1/purchase/returns', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-returns.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT r.id, r.number, r.return_date AS date, r.reason, p.code AS "supplierCode", p.name AS "supplierName", r.gross_total::text AS "debitNote",
              bp.stock_value::text AS "stockValue", ${DOC_STATE} AS state, j.voucher_no AS "voucherNo", count(*) OVER () AS total
         FROM purchase_returns r JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.supplier_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::text IS NULL OR r.number ILIKE $1 OR p.name ILIKE $1 OR r.reason ILIKE $1)
        ORDER BY r.return_date DESC, r.number DESC LIMIT $2 OFFSET $3`, [search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('purchase.purchase-returns.manage') } };
  }));

  app.get('/api/v1/purchase/returns/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-returns.read');
    const id = idParam(req);
    const r = (await w.c.query(
      `SELECT r.id, r.number, r.return_date AS date, r.reason, r.supplier_id AS "supplierId", p.code AS "supplierCode", p.name AS "supplierName",
              r.net_total::text AS "netTotal", r.tax_total::text AS "taxTotal", r.gross_total::text AS "grossTotal", bp.stock_value::text AS "stockValue",
              ${DOC_STATE} AS state, bp.journal_id AS "journalId", j.voucher_no AS "voucherNo", u.display_name AS "createdBy", r.created_at AS "createdAt"
         FROM purchase_returns r JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.supplier_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw notFound();
    const lines = (await w.c.query(
      `SELECT l.line_no AS "lineNo", g.number AS "receiptNumber", v.sku, v.name, trim_scale(l.quantity)::text AS quantity, trim_scale(l.credited_quantity)::text AS "creditedQuantity",
              l.unit_price::text AS "unitPrice", l.net::text AS net, l.tax::text AS tax, l.gross::text AS gross, bl.value::text AS "stockValue",
              item_units(v.product_id, ol.uom_id, ol.quantity, ol.entered_quantity) AS units
         FROM purchase_return_lines l JOIN goods_receipt_lines gl ON gl.tenant_id = l.tenant_id AND gl.id = l.receipt_line_id
         JOIN purchase_order_lines ol ON ol.tenant_id = gl.tenant_id AND ol.id = gl.order_line_id
         JOIN goods_receipts g ON g.tenant_id = gl.tenant_id AND g.id = gl.receipt_id JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
         LEFT JOIN business_posting_lines bl ON bl.tenant_id = l.tenant_id AND bl.id = l.posting_line_id WHERE l.return_id = $1 ORDER BY l.line_no`, [id])).rows;
    return { ...r, lines };
  }));

  app.get('/api/v1/purchase/orders/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('purchase.purchase-orders.read');
    return { items: await history(w, `purchase-order:${idParam(req)}`) };
  }));
}

