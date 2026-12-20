// S230 business posting engine (application layer). Purchase, Sales, Cash & Bank and Manufacturing documents
// (S300+) book through postBusinessEvent: ONE transaction books the stock lines through the S220 engine
// (business_post, owned by rar_stock) and ONE journal through the S210 engine, or nothing at all.
//
// Contract
//  * A posting is identified by (sourceType, sourceRef), e.g. ('purchase_grn', 'GRN-0001'). Posting it again
//    with the same content is a replay: nothing changes and the first result is returned. The same source with
//    different content is refused (posting_source_conflict).
//  * Stock lines: quantity signed in the item's base unit; + with unitCost = receipt, + with returnsLineId =
//    return at the cost of that issue, - = issue at current cost (FIFO / weighted average). Each stock line
//    adds a pair to the journal: inventory account of the item vs. the line's offset account.
//  * Finance lines are fixed amounts (AR, AP, revenue, cash, tax ...). They may not touch inventory accounts.
//  * The journal must balance; the ledger engine refuses it otherwise and everything rolls back.
//  * There is no HTTP route that posts an arbitrary event: only document modules call this.
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Core, WorkCtx } from '../../core/core.ts';
import { dec, toUnits } from '../../lib/decimal.ts';
import { domain, invalid, notFound } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { registerExecutor } from '../approvals/engine.ts';
import { baseCurrency, createJournal, db, postJournal, requestReversal, reversalNeedsApproval, type JournalInput, type LineInput } from '../ledger/engine.ts';
import { date, optUuid } from '../masterdata/common.ts';

export const MAX_POSTING_LINES = 500;

export interface StockPostingLine { warehouseId: string; variantId: string; quantity: string; unitCost: string | null; returnsLineId: string | null; offsetAccountId: string }
export interface FinancePostingLine { accountId: string; partyId: string | null; debit: string; credit: string; description: string | null }
export interface BusinessEvent {
  sourceType: string; sourceRef: string; date: string; narration: string; voucherType: JournalInput['voucherType'];
  stock: StockPostingLine[]; finance: FinancePostingLine[];
}
export interface PostingResult {
  postingId: string; replay: boolean; journalId: string | null; voucherNo: string | null; stockValue: string;
  lines: { lineNo: number; lineId: string; variantId: string; quantity: string; value: string }[];
}

/** Validates an event (exact decimals, ids, sizes). Pure: no database access. */
export function parseEvent(raw: Record<string, unknown>): BusinessEvent {
  const stockRaw = raw.stock ?? [];
  const finRaw = raw.finance ?? [];
  if (!Array.isArray(stockRaw) || !Array.isArray(finRaw)) throw invalid('stock and finance must be lists');
  if (stockRaw.length + finRaw.length === 0) throw invalid('A posting needs at least one line');
  if (stockRaw.length + finRaw.length > MAX_POSTING_LINES) throw invalid(`At most ${MAX_POSTING_LINES} lines`);
  const vt = String(raw.voucherType ?? 'JV');
  if (!['JV', 'SI', 'PI', 'RC', 'PM', 'IV'].includes(vt)) throw invalid('voucherType is not allowed for business postings');
  const stock = stockRaw.map((l: Record<string, unknown>, i): StockPostingLine => {
    const p = `stock[${i}]`;
    const quantity = dec(l.quantity, `${p}.quantity`, { scale: 6, allowNegative: true });
    if (toUnits(quantity, 6) === 0n) throw invalid(`${p}.quantity must not be zero`);
    const returnsLineId = optUuid(l.returnsLineId, `${p}.returnsLineId`);
    const unitCost = l.unitCost === undefined || l.unitCost === null ? null : dec(l.unitCost, `${p}.unitCost`, { scale: 6 });
    if (quantity.startsWith('-') && (unitCost !== null || returnsLineId !== null)) throw invalid(`${p}: an issue takes its cost from stock`);
    if (!quantity.startsWith('-') && (unitCost === null) === (returnsLineId === null)) throw invalid(`${p}: a receipt needs unitCost, a return needs returnsLineId`);
    return { warehouseId: uuid(l.warehouseId, `${p}.warehouseId`), variantId: uuid(l.variantId, `${p}.variantId`), quantity, unitCost, returnsLineId,
      offsetAccountId: uuid(l.offsetAccountId, `${p}.offsetAccountId`) };
  });
  const finance = finRaw.map((l: Record<string, unknown>, i): FinancePostingLine => {
    const p = `finance[${i}]`;
    const debit = l.debit === undefined ? '0' : dec(l.debit, `${p}.debit`, { scale: 4 });
    const credit = l.credit === undefined ? '0' : dec(l.credit, `${p}.credit`, { scale: 4 });
    if ((toUnits(debit, 4) === 0n) === (toUnits(credit, 4) === 0n)) throw invalid(`${p}: exactly one of debit or credit`);
    return { accountId: uuid(l.accountId, `${p}.accountId`), partyId: optUuid(l.partyId, `${p}.partyId`), debit, credit,
      description: optStr(l.description, `${p}.description`, { max: 300 }) };
  });
  return {
    sourceType: str(raw.sourceType, 'sourceType', { min: 3, max: 30, pattern: /^[a-z][a-z_]{2,29}$/ }),
    sourceRef: str(raw.sourceRef, 'sourceRef', { min: 1, max: 100 }),
    date: date(raw.date, 'date'),
    narration: str(raw.narration, 'narration', { min: 1, max: 500 }),
    voucherType: vt as JournalInput['voucherType'], stock, finance,
  };
}

/** sha256 of the canonical content: a replay must carry exactly the same content. */
export function fingerprint(e: BusinessEvent): string {
  const canon = JSON.stringify([e.date, e.narration, e.voucherType,
    e.stock.map((l) => [l.warehouseId, l.variantId, l.quantity, l.unitCost, l.returnsLineId, l.offsetAccountId]),
    e.finance.map((l) => [l.accountId, l.partyId, l.debit, l.credit, l.description])]);
  return createHash('sha256').update(canon).digest('hex');
}

async function result(c: pg.PoolClient, postingId: string, replay: boolean): Promise<PostingResult> {
  const p = (await c.query<{ journal_id: string | null; voucher_no: string | null; stock_value: string }>(
    `SELECT p.journal_id, j.voucher_no, p.stock_value::text AS stock_value FROM business_postings p
       LEFT JOIN journals j ON j.tenant_id = p.tenant_id AND j.id = p.journal_id WHERE p.id = $1`, [postingId])).rows[0];
  if (!p) throw notFound();
  const lines = (await c.query<{ line_no: number; id: string; variant_id: string; quantity: string; value: string }>(
    'SELECT line_no, id, variant_id, quantity::text, value::text FROM business_posting_lines WHERE posting_id = $1 ORDER BY line_no', [postingId])).rows;
  return { postingId, replay, journalId: p.journal_id, voucherNo: p.voucher_no, stockValue: p.stock_value,
    lines: lines.map((l) => ({ lineNo: l.line_no, lineId: l.id, variantId: l.variant_id, quantity: l.quantity, value: l.value })) };
}

/**
 * Books a business event: stock (business_post) and its journal in the caller's transaction. A replay of the
 * same content returns the first result without any change.
 */
export async function postBusinessEvent(core: Core, c: pg.PoolClient, req: FastifyRequest | null, e: BusinessEvent): Promise<PostingResult> {
  if (e.finance.length) {
    const inv = (await c.query<{ code: string }>(
      `SELECT code FROM accounts WHERE id = ANY($1::uuid[]) AND control_kind = 'inventory'`, [e.finance.map((l) => l.accountId)])).rows[0];
    if (inv) throw domain('inventory_account_engine_only', 'Inventory accounts are booked from stock lines only', inv.code);
  }
  const stockJson = JSON.stringify(e.stock.map((l) => ({ warehouseId: l.warehouseId, variantId: l.variantId, quantity: l.quantity,
    unitCost: l.unitCost, returnsLineId: l.returnsLineId, offsetAccountId: l.offsetAccountId })));
  const r = (await db(() => c.query<{ posting_id: string; replay: boolean }>(
    'SELECT posting_id, replay FROM business_post($1, $2, $3, $4, $5, $6::jsonb)',
    [e.sourceType, e.sourceRef, e.date, e.narration, fingerprint(e), stockJson]))).rows[0]!;
  if (r.replay) return result(c, r.posting_id, true);

  const booked = (await c.query<{ line_no: number; variant_id: string; quantity: string; value: string; inventory_account_id: string; offset_account_id: string }>(
    `SELECT line_no, variant_id, quantity::text, value::text, inventory_account_id, offset_account_id
       FROM business_posting_lines WHERE posting_id = $1 ORDER BY line_no`, [r.posting_id])).rows;
  const blank = { costCenterId: null, dimensions: {} };
  const lines: LineInput[] = e.finance.map((l) => ({ ...blank, accountId: l.accountId, partyId: l.partyId, debit: l.debit, credit: l.credit,
    description: l.description, variantId: null, quantity: null }));
  for (const b of booked) {
    const v = toUnits(b.value, 4);
    if (v === 0n) continue;
    const amount = b.value.replace('-', '');
    const desc = `${e.sourceType} ${e.sourceRef} line ${b.line_no}`;
    const inv = { ...blank, partyId: null, accountId: b.inventory_account_id, variantId: b.variant_id, quantity: b.quantity, description: desc };
    const off = { ...blank, partyId: null, accountId: b.offset_account_id, variantId: null, quantity: null, description: desc };
    if (v > 0n) lines.push({ ...inv, debit: amount, credit: '0' }, { ...off, debit: '0', credit: amount });
    else lines.push({ ...off, debit: amount, credit: '0' }, { ...inv, debit: '0', credit: amount });
  }
  if (lines.length) {
    const hasStock = booked.some((b) => toUnits(b.value, 4) !== 0n);
    const base = await baseCurrency(c);
    const j = await createJournal(c, {
      voucherType: e.voucherType, date: e.date, currency: base.base_currency, exchangeRate: '1', narration: e.narration,
      sourceType: hasStock ? 'inventory' : 'posting', sourceId: hasStock ? `posting:${r.posting_id}` : r.posting_id,
      idempotencyKey: null, amends: null, lines,
    });
    const posted = await postJournal(core, { c } as WorkCtx, req, j.id, { engine: true });
    if (posted.state !== 'posted') throw new Error('engine posting must not need approval');
    await db(() => c.query('SELECT business_posting_link_journal($1, $2, false)', [r.posting_id, j.id]));
  }
  const res = await result(c, r.posting_id, false);
  await core.audit(c, req, 'business-posting.post', `posting:${r.posting_id}`,
    { sourceType: e.sourceType, sourceRef: e.sourceRef, stockValue: res.stockValue, voucherNo: res.voucherNo });
  await core.emit(c, 'posting.booked', { postingId: r.posting_id, sourceType: e.sourceType, sourceRef: e.sourceRef, journalId: res.journalId });
  return res;
}

/**
 * S300/S310: document modules may refuse or prepare the reversal of their postings (for example a bill whose goods
 * were already returned against it). The guard runs inside the reversal transaction, on the direct path and on the
 * approved-request path alike, and may lock the document rows it checks.
 */
export type ReversalGuard = (c: pg.PoolClient, posting: { id: string; sourceRef: string }) => Promise<void>;
const reversalGuards = new Map<string, ReversalGuard>();
export function registerReversalGuard(sourceType: string, fn: ReversalGuard) { reversalGuards.set(sourceType, fn); }

/** Reverses a posting: stock at the original values and the journal (ledger_reverse), in one transaction. */
export async function reverseBusinessPosting(core: Core, c: pg.PoolClient, req: FastifyRequest | null, id: string, on: string | null, reason: string) {
  const src = (await c.query<{ source_type: string; source_ref: string }>('SELECT source_type, source_ref FROM business_postings WHERE id = $1', [id])).rows[0];
  const guard = src && reversalGuards.get(src.source_type);
  if (guard) await guard(c, { id, sourceRef: src.source_ref });
  const journalId = (await db(() => c.query<{ j: string | null }>('SELECT business_posting_reverse($1, $2, $3) AS j', [id, on, reason]))).rows[0]!.j;
  let reversal: { id: string; voucherNo: string } | null = null;
  if (journalId) {
    const d = (await c.query<{ d: string }>('SELECT reversal_date::text AS d FROM business_postings WHERE id = $1', [id])).rows[0]!.d;
    const rid = (await db(() => c.query<{ r: string }>('SELECT ledger_reverse($1, $2, $3) AS r', [journalId, d, reason]))).rows[0]!.r;
    await db(() => c.query('SELECT business_posting_link_journal($1, $2, true)', [id, rid]));
    const vno = (await c.query<{ v: string }>('SELECT voucher_no AS v FROM journals WHERE id = $1', [rid])).rows[0]!.v;
    reversal = { id: rid, voucherNo: vno };
  }
  await core.audit(c, req, 'business-posting.reverse', `posting:${id}`, { reason, reversalJournalId: reversal?.id ?? null, voucherNo: reversal?.voucherNo ?? null });
  await core.emit(c, 'posting.reversed', { postingId: id, reversalJournalId: reversal?.id ?? null });
  return reversal;
}

/**
 * S290: the reversal entry point for callers. At or above the journal threshold (original
 * absolute base value) a reversal needs an independent approver; ledger_reverse refuses it
 * otherwise, so this either reverses now or files an approval request for 'posting.reverse'.
 */
export async function reverseOrRequestBusinessPosting(core: Core, c: pg.PoolClient, req: FastifyRequest | null, id: string, on: string | null, reason: string) {
  const p = (await c.query<{ journal_id: string | null; state: string }>('SELECT journal_id, state FROM business_postings WHERE id = $1', [id])).rows[0];
  if (p?.state === 'posted' && p.journal_id && (await reversalNeedsApproval(c, p.journal_id)).need) {
    return requestReversal(core, c, req, 'posting.reverse', p.journal_id, { postingId: id, date: on, reason }, 'business posting');
  }
  return { state: 'reversed' as const, reversal: await reverseBusinessPosting(core, c, req, id, on, reason) };
}

/** Approved large reversal of a business posting, performed by the approver. */
export function registerPostingExecutor(core: Core) {
  registerExecutor('posting.reverse', async (c, payload) => {
    await reverseBusinessPosting(core, c, null, String(payload.postingId), (payload.date as string | null) ?? null, String(payload.reason));
  });
}
