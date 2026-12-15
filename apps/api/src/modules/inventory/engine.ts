// S220 inventory application layer. The database engine (0008: stock_* SECURITY DEFINER functions owned by
// rar_stock, append-only movements, FIFO layers, weighted average, reservations, period lock) is the authority.
// This layer validates input with exact decimals and units, writes drafts, books each stock document and its
// journal in ONE transaction (S210 contract: sourceType 'inventory', engine posting), routes large adjustments
// through maker-checker and audits every step.
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Core, WorkCtx } from '../../core/core.ts';
import { dec, fromUnits, toUnits } from '../../lib/decimal.ts';
import { domain, invalid, notFound } from '../../lib/problem.ts';
import { optStr, uuid } from '../../lib/validate.ts';
import { createApproval, registerExecutor } from '../approvals/engine.ts';
import { baseCurrency, createJournal, db, postJournal, type LineInput } from '../ledger/engine.ts';

export const MAX_STOCK_LINES = 200;

export interface StockLineInput { variantId: string; uomId: string; enteredQuantity: string; quantity: string; unitCost: string | null; description: string | null }

interface ItemRow { variant_id: string; sku: string; name: string; base_uom_id: string; base_uom: string; kind: string; track: boolean; configured: boolean }

/** Stock item facts for the current company; refuses services, untracked goods and products without inventory accounts. */
export async function stockItem(c: pg.PoolClient, variantId: string, path = 'variantId'): Promise<ItemRow> {
  const r = (await c.query<ItemRow>(
    `SELECT v.id AS variant_id, v.sku, v.name, p.base_uom_id, u.code AS base_uom, p.kind, p.track_inventory AS track,
            (pc.inventory_account_id IS NOT NULL) AS configured
       FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
       JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id
       LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.product_id = p.id
      WHERE v.id = $1`, [variantId])).rows[0];
  if (!r) throw domain('invalid_reference', 'Item not found', path);
  if (r.kind !== 'goods' || !r.track) throw domain('stock_item_not_tracked', 'This item is not stock-tracked', r.sku);
  if (!r.configured) throw domain('stock_item_not_configured', 'Set the inventory account of this product for this company first', r.sku);
  return r;
}

/**
 * Converts an entered quantity into the variant's base unit. The entered quantity may have at most the
 * unit's decimals; the converted quantity must be exact at 6 decimals (never silently rounded).
 */
export async function toBaseQuantity(c: pg.PoolClient, item: ItemRow, uomId: string | null, raw: unknown, path: string, o: { allowNegative: boolean }) {
  const uom = uomId ?? item.base_uom_id;
  const u = (await c.query<{ decimals: number; code: string }>('SELECT decimals, code FROM uoms WHERE id = $1', [uom])).rows[0];
  if (!u) throw domain('invalid_reference', 'Unit not found', `${path}.uomId`);
  const entered = dec(raw, `${path}.quantity`, { scale: u.decimals, allowNegative: o.allowNegative });
  if (toUnits(entered, 6) === 0n) throw invalid(`${path}.quantity must not be zero`, [{ path: `${path}.quantity`, code: 'zero', message: 'Enter a quantity' }]);
  if (uom === item.base_uom_id) return { uomId: uom, entered, quantity: entered };
  const r = (await c.query<{ q: string | null; exact: boolean | null }>(
    `SELECT round(x, 6)::text AS q, x = round(x, 6) AS exact
       FROM (SELECT uom_convert($1::numeric, $2, $3, (SELECT product_id FROM product_variants WHERE id = $4)) AS x) s`,
    [entered, uom, item.base_uom_id, item.variant_id])).rows[0]!;
  if (r.q === null) throw domain('no_uom_conversion', `No conversion from ${u.code} to ${item.base_uom} for ${item.sku}`);
  if (!r.exact) throw domain('uom_conversion_inexact', `${entered} ${u.code} is not a whole number of ${item.base_uom} at 6 decimals`);
  return { uomId: uom, entered, quantity: r.q };
}

/** Parses stock document lines. Adjustments: signed quantity, unit cost required for stock in. Transfers: positive. */
export async function parseStockLines(c: pg.PoolClient, raw: unknown, kind: 'adjustment' | 'transfer'): Promise<StockLineInput[]> {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('lines are required');
  if (raw.length > MAX_STOCK_LINES) throw invalid(`At most ${MAX_STOCK_LINES} lines`);
  const out: StockLineInput[] = [];
  for (const [i, x] of raw.entries()) {
    if (typeof x !== 'object' || x === null) throw invalid(`lines[${i}] must be an object`);
    const l = x as Record<string, unknown>;
    const p = `lines[${i}]`;
    const item = await stockItem(c, uuid(l.variantId, `${p}.variantId`), `${p}.variantId`);
    const q = await toBaseQuantity(c, item, l.uomId === undefined || l.uomId === null || l.uomId === '' ? null : uuid(l.uomId, `${p}.uomId`), l.quantity, p,
      { allowNegative: kind === 'adjustment' });
    const incoming = !q.entered.startsWith('-');
    let unitCost: string | null = null;
    if (kind === 'adjustment' && incoming) {
      if (l.unitCost === undefined || l.unitCost === null || l.unitCost === '') {
        throw invalid(`${p}.unitCost is required for stock coming in`, [{ path: `${p}.unitCost`, code: 'required', message: 'Enter the unit cost' }]);
      }
      unitCost = dec(l.unitCost, `${p}.unitCost`, { scale: 6 });
    }
    out.push({ variantId: item.variant_id, uomId: q.uomId, enteredQuantity: q.entered, quantity: q.quantity, unitCost,
      description: optStr(l.description, `${p}.description`, { max: 300 }) });
  }
  return out;
}

export async function activeWarehouse(c: pg.PoolClient, id: string, path: string) {
  const w = (await c.query<{ state: string; code: string }>('SELECT state, code FROM warehouses WHERE id = $1', [id])).rows[0];
  if (!w) throw domain('invalid_reference', 'Warehouse not found', path);
  if (w.state !== 'active') throw domain('warehouse_archived', 'This warehouse is archived', w.code);
  return w;
}

interface Booked { line_no: number; variant_id: string; quantity: string; value: string; inventory_account: string; offset_account: string }

/**
 * Books an adjustment: stock movements in the database engine, then the IV journal through the ledger engine,
 * then the link. One transaction: any refusal rolls back stock and accounting together.
 */
async function book(core: Core, c: pg.PoolClient, req: FastifyRequest | null, id: string) {
  const rows = (await db(() => c.query<Booked>(
    'SELECT line_no, variant_id, quantity::text, value::text, inventory_account, offset_account FROM stock_adjustment_post($1)', [id]))).rows;
  const a = (await c.query<{ adjustment_date: string; narration: string; reason: string; total_value: string }>(
    `SELECT adjustment_date::text, narration, reason, total_value::text FROM stock_adjustments WHERE id = $1`, [id])).rows[0]!;
  const lines: LineInput[] = [];
  const blank = { partyId: null, costCenterId: null, dimensions: {} };
  for (const r of rows) {
    const v = toUnits(r.value, 4);
    if (v === 0n) continue;
    const amount = r.value.replace('-', '');
    const desc = `Stock ${a.reason} line ${r.line_no}`;
    const inv = { ...blank, accountId: r.inventory_account, variantId: r.variant_id, quantity: r.quantity, description: desc };
    const off = { ...blank, accountId: r.offset_account, variantId: null, quantity: null, description: desc };
    if (v > 0n) lines.push({ ...inv, debit: amount, credit: '0' }, { ...off, debit: '0', credit: amount });
    else lines.push({ ...off, debit: amount, credit: '0' }, { ...inv, debit: '0', credit: amount });
  }
  let journal: { id: string; voucherNo: string } | null = null;
  if (lines.length) {
    const base = await baseCurrency(c);
    const j = await createJournal(c, {
      voucherType: 'IV', date: a.adjustment_date, currency: base.base_currency, exchangeRate: '1', narration: a.narration,
      sourceType: 'inventory', sourceId: `adjustment:${id}`, idempotencyKey: null, amends: null, lines,
    });
    const posted = await postJournal(core, { c } as WorkCtx, req, j.id, { engine: true });
    if (posted.state !== 'posted') throw new Error('engine posting must not need approval');
    await db(() => c.query('SELECT stock_link_journal($1, $2, false)', [id, j.id]));
    journal = { id: j.id, voucherNo: posted.voucherNo };
  }
  const gross = rows.reduce((s, r) => s + (toUnits(r.value, 4) < 0n ? -toUnits(r.value, 4) : toUnits(r.value, 4)), 0n);
  return { totalValue: a.total_value, gross, journal, lines: rows.length };
}

export type AdjustmentPostResult =
  | { state: 'posted'; totalValue: string; journalId: string | null; voucherNo: string | null }
  | { state: 'pending_approval'; approvalId: string; totalValue: string };

/** Posts a draft adjustment, or sends it for approval when its gross value reaches the company threshold. */
export async function postAdjustment(core: Core, w: WorkCtx, req: FastifyRequest, id: string): Promise<AdjustmentPostResult> {
  const a = (await w.c.query<{ state: string; narration: string; threshold: string | null }>(
    `SELECT a.state, a.narration, s.adjustment_approval_threshold::text AS threshold
       FROM stock_adjustments a LEFT JOIN inventory_settings s ON s.tenant_id = a.tenant_id AND s.company_id = a.company_id
      WHERE a.id = $1 FOR UPDATE OF a`, [id])).rows[0];
  if (!a) throw notFound();
  if (a.state === 'pending_approval') throw domain('stock_pending_approval', 'This adjustment is already waiting for approval');
  await w.c.query('SAVEPOINT stock_post');
  const res = await book(core, w.c, req, id);
  const needsApproval = a.threshold !== null && res.gross >= toUnits(a.threshold, 4);
  if (!needsApproval) {
    await w.c.query('RELEASE SAVEPOINT stock_post');
    await core.audit(w.c, req, 'stock-adjustment.post', `stock-adjustment:${id}`, { totalValue: res.totalValue, voucherNo: res.journal?.voucherNo ?? null });
    await core.emit(w.c, 'inventory.adjustment.posted', { adjustmentId: id, journalId: res.journal?.id ?? null });
    return { state: 'posted', totalValue: res.totalValue, journalId: res.journal?.id ?? null, voucherNo: res.journal?.voucherNo ?? null };
  }
  // the dry run proved it would book (stock available, period open, accounts valid); now freeze it for the checker
  await w.c.query('ROLLBACK TO SAVEPOINT stock_post');
  const base = await baseCurrency(w.c);
  const gross = fromUnits(res.gross, 4);
  const approval = await createApproval(core, w.c, req, {
    kind: 'inventory.adjustment-post', target: `stock-adjustment:${id}`,
    summary: `Post stock adjustment "${a.narration.slice(0, 80)}" worth ${base.base_currency} ${res.totalValue} (gross ${gross})`,
    payload: { adjustmentId: id, totalValue: res.totalValue },
  });
  await db(() => w.c.query('SELECT stock_adjustment_submit($1, $2)', [id, approval.id]));
  await core.audit(w.c, req, 'stock-adjustment.submit', `stock-adjustment:${id}`, { approvalId: approval.id, totalValue: res.totalValue, threshold: a.threshold });
  return { state: 'pending_approval', approvalId: approval.id, totalValue: res.totalValue };
}

/** Reverses a posted adjustment: mirror stock movements and the ledger reversal, in one transaction. */
export async function reverseAdjustment(core: Core, w: WorkCtx, req: FastifyRequest | null, id: string, on: string | null, reason: string) {
  const journalId = (await db(() => w.c.query<{ j: string | null }>('SELECT stock_adjustment_reverse($1, $2, $3) AS j', [id, on, reason]))).rows[0]!.j;
  let reversal: { id: string; voucherNo: string } | null = null;
  if (journalId) {
    const d = (await w.c.query<{ d: string }>('SELECT reversal_date::text AS d FROM stock_adjustments WHERE id = $1', [id])).rows[0]!.d;
    const rid = (await db(() => w.c.query<{ r: string }>('SELECT ledger_reverse($1, $2, $3) AS r', [journalId, d, reason]))).rows[0]!.r;
    await db(() => w.c.query('SELECT stock_link_journal($1, $2, true)', [id, rid]));
    const vno = (await w.c.query<{ v: string }>('SELECT voucher_no AS v FROM journals WHERE id = $1', [rid])).rows[0]!.v;
    reversal = { id: rid, voucherNo: vno };
    await core.audit(w.c, req, 'journal.reverse', `journal:${journalId}`, { reversalId: rid, voucherNo: vno, reason, source: `stock-adjustment:${id}` });
  }
  await core.audit(w.c, req, 'stock-adjustment.reverse', `stock-adjustment:${id}`, { reason, reversalJournalId: reversal?.id ?? null, voucherNo: reversal?.voucherNo ?? null });
  await core.emit(w.c, 'inventory.adjustment.reversed', { adjustmentId: id, reversalJournalId: reversal?.id ?? null });
  return { id, state: 'reversed', reversalJournalId: reversal?.id ?? null, voucherNo: reversal?.voucherNo ?? null };
}

/** Maker-checker executor: runs in the approver's scope; refuses if the value changed since approval. */
export function registerInventoryExecutor(core: Core) {
  // S290: an approved reversal of a large adjustment, performed by the approver
  registerExecutor('inventory.adjustment-reverse', async (c, payload) => {
    await reverseAdjustment(core, { c } as WorkCtx, null, String(payload.adjustmentId), (payload.date as string | null) ?? null, String(payload.reason));
  });
  registerExecutor('inventory.adjustment-post', async (c, payload, request) => {
    const id = String(payload.adjustmentId);
    const a = (await c.query<{ state: string; approval_request_id: string | null }>('SELECT state, approval_request_id FROM stock_adjustments WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!a || a.state !== 'pending_approval' || a.approval_request_id !== request.id) throw domain('adjustment_changed', 'The adjustment is no longer waiting for this approval');
    const res = await book(core, c, null, id);
    if (toUnits(res.totalValue, 4) !== toUnits(String(payload.totalValue), 4)) {
      throw domain('adjustment_changed', 'The stock value changed since approval; submit the adjustment again', `approved ${String(payload.totalValue)}, now ${res.totalValue}`);
    }
    await core.audit(c, null, 'stock-adjustment.post', `stock-adjustment:${id}`, { totalValue: res.totalValue, voucherNo: res.journal?.voucherNo ?? null, approvalId: request.id, requestedBy: request.requestedBy });
    await core.emit(c, 'inventory.adjustment.posted', { adjustmentId: id, journalId: res.journal?.id ?? null });
  }, async (c, payload, request) => {
    const id = String(payload.adjustmentId);
    const a = (await c.query<{ approval_request_id: string | null }>('SELECT approval_request_id FROM stock_adjustments WHERE id = $1', [id])).rows[0];
    if (a?.approval_request_id === request.id) {
      await c.query('SELECT stock_adjustment_recall($1)', [id]);
      await core.audit(c, null, 'stock-adjustment.recalled', `stock-adjustment:${id}`, { approvalId: request.id, reason: request.reason });
    }
  });
}
