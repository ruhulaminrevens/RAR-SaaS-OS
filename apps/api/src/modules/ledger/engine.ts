// S210 ledger application layer. The database engine (0007: ledger_* SECURITY DEFINER functions owned by
// rar_ledger, journal guards, deferred balance check) is the authority; this layer validates input with exact
// decimals, writes drafts, routes posting through maker-checker above the company threshold, and audits.
//
// S220+ contract: stock, sales and purchase engines call createJournal({ sourceType, sourceId, lines with
// variantId/quantity }) and postJournal(..., { engine: true }) inside their own transaction, so the stock
// movement and its accounting commit or roll back together. One live booking per (sourceType, sourceId).
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Core, WorkCtx } from '../../core/core.ts';
import { dec, sum, toUnits } from '../../lib/decimal.ts';
import { domain, fromDb, invalid, notFound, stale } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { createApproval, registerExecutor } from '../approvals/engine.ts';
import { date, optUuid } from '../masterdata/common.ts';

export const MAX_LINES = 500;

export interface LineInput {
  accountId: string; partyId: string | null; debit: string; credit: string; costCenterId: string | null;
  description: string | null; variantId: string | null; quantity: string | null; dimensions: Record<string, string>;
}
export interface JournalInput {
  voucherType: 'JV' | 'OB' | 'SI' | 'PI' | 'RC' | 'PM' | 'IV';
  date: string; currency: string; exchangeRate: string | null; narration: string;
  sourceType: string; sourceId: string | null; idempotencyKey: string | null; amends: string | null; lines: LineInput[];
}

export async function db<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw fromDb(e) ?? e; }
}

export async function currencyOf(c: pg.PoolClient, code: string) {
  const r = (await c.query<{ decimals: number }>('SELECT decimals FROM currencies WHERE code = $1', [code])).rows[0];
  if (!r) throw invalid(`Unknown currency ${code}`);
  return r.decimals;
}
export async function baseCurrency(c: pg.PoolClient) {
  return (await c.query<{ base_currency: string; decimals: number; threshold: string | null }>(
    `SELECT c.base_currency, cu.decimals, c.journal_approval_threshold::text AS threshold FROM companies c JOIN currencies cu ON cu.code = c.base_currency
      WHERE c.id = current_company()`)).rows[0]!;
}

/** Parses and validates a journal body: exact decimals at the currency's precision, one side per line. */
export async function parseJournal(c: pg.PoolClient, b: Record<string, unknown>, defaults: Partial<JournalInput> = {}): Promise<JournalInput> {
  const base = await baseCurrency(c);
  const currency = b.currency === undefined ? base.base_currency : str(b.currency, 'currency', { max: 3, pattern: /^[A-Z]{3}$/ });
  const scale = await currencyOf(c, currency);
  if (!Array.isArray(b.lines) || b.lines.length === 0) throw invalid('lines are required');
  if (b.lines.length > MAX_LINES) throw invalid(`At most ${MAX_LINES} lines`);
  const lines: LineInput[] = b.lines.map((raw, i) => {
    if (typeof raw !== 'object' || raw === null) throw invalid(`lines[${i}] must be an object`);
    const l = raw as Record<string, unknown>;
    const p = `lines[${i}]`;
    const debit = l.debit === undefined || l.debit === null || l.debit === '' ? '0' : dec(l.debit, `${p}.debit`, { scale });
    const credit = l.credit === undefined || l.credit === null || l.credit === '' ? '0' : dec(l.credit, `${p}.credit`, { scale });
    const d = toUnits(debit, scale); const cr = toUnits(credit, scale);
    if ((d > 0n) === (cr > 0n)) throw invalid(`${p}: enter either a debit or a credit amount`, [{ path: p, code: 'one_side', message: 'Enter either a debit or a credit' }]);
    const dims = l.dimensions ?? {};
    if (typeof dims !== 'object' || dims === null || Array.isArray(dims) || Object.keys(dims).length > 10) throw invalid(`${p}.dimensions must map dimension type ids to value ids`);
    const dimensions = Object.fromEntries(Object.entries(dims).map(([k, v]) => [uuid(k, `${p}.dimensions`), uuid(v, `${p}.dimensions.${k}`)]));
    return {
      accountId: uuid(l.accountId, `${p}.accountId`), partyId: optUuid(l.partyId, `${p}.partyId`), debit, credit,
      costCenterId: optUuid(l.costCenterId, `${p}.costCenterId`), description: optStr(l.description, `${p}.description`, { max: 300 }),
      variantId: optUuid(l.variantId, `${p}.variantId`),
      quantity: l.quantity === undefined || l.quantity === null ? null : dec(l.quantity, `${p}.quantity`, { scale: 6, allowNegative: true }),
      dimensions,
    };
  });
  const exchangeRate = currency === base.base_currency ? '1'
    : b.exchangeRate === undefined || b.exchangeRate === null || b.exchangeRate === '' ? null : dec(b.exchangeRate, 'exchangeRate', { scale: 10, positive: true });
  return {
    voucherType: defaults.voucherType ?? 'JV',
    date: date(b.date, 'date'), currency, exchangeRate,
    narration: str(b.narration, 'narration', { max: 500 }),
    sourceType: defaults.sourceType ?? 'manual', sourceId: defaults.sourceId ?? null,
    idempotencyKey: defaults.idempotencyKey ?? null, amends: defaults.amends ?? null, lines,
  };
}

/** Exact totals in transaction currency (strings). */
export function totals(lines: LineInput[], scale: number) {
  const debit = sum(lines.map((l) => l.debit), scale); const credit = sum(lines.map((l) => l.credit), scale);
  return { debit, credit, balanced: toUnits(debit, scale) === toUnits(credit, scale) };
}

async function resolveRate(c: pg.PoolClient, j: JournalInput): Promise<string> {
  if (j.exchangeRate) return j.exchangeRate;
  const r = (await c.query<{ r: string | null }>('SELECT fx_rate($1, $2)::text AS r', [j.currency, j.date])).rows[0]!.r;
  if (!r) throw domain('no_exchange_rate', `No ${j.currency} exchange rate on or before ${j.date}. Enter a rate or add one.`);
  return r;
}

async function writeLines(c: pg.PoolClient, journalId: string, lines: LineInput[]) {
  for (const [i, l] of lines.entries()) {
    const id = (await db(() => c.query<{ id: string }>(
      `INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, party_id, debit, credit, cost_center_id, description, variant_id, quantity)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [journalId, i + 1, l.accountId, l.partyId, l.debit, l.credit, l.costCenterId, l.description, l.variantId, l.quantity]))).rows[0]!.id;
    for (const [type, value] of Object.entries(l.dimensions)) {
      await db(() => c.query('INSERT INTO journal_line_dimensions (tenant_id, company_id, line_id, type_id, value_id) VALUES (current_tenant(), current_company(), $1, $2, $3)', [id, type, value]));
    }
  }
}

/** Creates a draft. With an idempotency key, a repeat returns the first journal (replay: true). */
export async function createJournal(c: pg.PoolClient, j: JournalInput): Promise<{ id: string; replay: boolean }> {
  const rate = await resolveRate(c, j);
  const r = (await db(() => c.query<{ id: string }>(
    `INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, exchange_rate, narration, source_type, source_id, idempotency_key, amends, created_by)
     VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, current_app_user())
     ON CONFLICT (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
    [j.voucherType, j.date, j.currency, rate, j.narration, j.sourceType, j.sourceId, j.idempotencyKey, j.amends]))).rows[0];
  if (!r) {
    const prior = (await c.query<{ id: string }>('SELECT id FROM journals WHERE idempotency_key = $1', [j.idempotencyKey])).rows[0];
    if (!prior) throw notFound();
    return { id: prior.id, replay: true };
  }
  await writeLines(c, r.id, j.lines);
  return { id: r.id, replay: false };
}

/** Replaces a draft's header and lines (the journal guard refuses anything that is not a draft). */
export async function replaceDraft(c: pg.PoolClient, id: string, version: number, j: JournalInput) {
  const rate = await resolveRate(c, j);
  const r = await db(() => c.query(
    `UPDATE journals SET journal_date = $3, currency = $4, exchange_rate = $5, narration = $6 WHERE id = $1 AND version = $2 RETURNING id`,
    [id, version, j.date, j.currency, rate, j.narration]));
  if (!r.rowCount) {
    const st = (await c.query<{ state: string }>('SELECT state FROM journals WHERE id = $1', [id])).rows[0];
    if (!st) throw notFound();
    if (st.state !== 'draft') throw fromDb(new Error(st.state === 'pending_approval' ? 'JOURNAL_LOCKED_FOR_APPROVAL' : 'JOURNAL_POSTED_IMMUTABLE'))!;
    throw stale();
  }
  await db(() => c.query('DELETE FROM journal_lines WHERE journal_id = $1', [id]));
  await writeLines(c, id, j.lines);
}

export type PostResult =
  | { state: 'posted'; voucherNo: string; totalBase: string; periodId: string }
  | { state: 'pending_approval'; approvalId: string; totalBase: string };

/**
 * Posts a draft. The engine validates and books it inside a savepoint first (a dry run when approval is
 * needed), so a journal is only sent for approval if it would post. At or above the company threshold
 * the journal is frozen (pending_approval) and an independent approver must approve it.
 */
export async function postJournal(core: Core, w: WorkCtx, req: FastifyRequest | null, id: string, o: { engine?: boolean } = {}): Promise<PostResult> {
  const j = (await w.c.query<{ state: string; narration: string; voucher_type: string; currency: string }>(
    'SELECT state, narration, voucher_type, currency FROM journals WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!j) throw notFound();
  if (j.state === 'pending_approval') throw domain('journal_pending_approval', 'This journal is already waiting for approval');
  const base = await baseCurrency(w.c);
  await w.c.query('SAVEPOINT ledger_post');
  const res = (await db(() => w.c.query<{ voucher_no: string; period_id: string; total_base: string }>(
    'SELECT voucher_no, period_id, total_base::text AS total_base FROM ledger_post($1)', [id]))).rows[0]!;
  const needsApproval = !o.engine && base.threshold !== null && toUnits(res.total_base, 4) >= toUnits(base.threshold, 4);
  if (!needsApproval) {
    await w.c.query('RELEASE SAVEPOINT ledger_post');
    await core.audit(w.c, req, 'journal.post', `journal:${id}`, { voucherNo: res.voucher_no, totalBase: res.total_base, currency: base.base_currency });
    await core.emit(w.c, 'ledger.journal.posted', { journalId: id, voucherNo: res.voucher_no });
    return { state: 'posted', voucherNo: res.voucher_no, totalBase: res.total_base, periodId: res.period_id };
  }
  await w.c.query('ROLLBACK TO SAVEPOINT ledger_post');
  const approval = await createApproval(core, w.c, req!, {
    kind: 'ledger.journal-post', target: `journal:${id}`,
    summary: `Post ${j.voucher_type} "${j.narration.slice(0, 80)}" for ${base.base_currency} ${res.total_base}`,
    payload: { journalId: id, totalBase: res.total_base },
  });
  await db(() => w.c.query('SELECT ledger_submit($1, $2)', [id, approval.id]));
  await core.audit(w.c, req, 'journal.submit', `journal:${id}`, { approvalId: approval.id, totalBase: res.total_base, threshold: base.threshold });
  return { state: 'pending_approval', approvalId: approval.id, totalBase: res.total_base };
}

/** Maker-checker executor: runs in the approver's scope after approval; posted_by is the approver. */
export function registerLedgerExecutor(core: Core) {
  registerExecutor('ledger.journal-post', async (c, payload, request) => {
    const id = String(payload.journalId);
    const j = (await c.query<{ state: string; approval_request_id: string | null }>('SELECT state, approval_request_id FROM journals WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!j || j.state !== 'pending_approval' || j.approval_request_id !== request.id) throw domain('journal_changed', 'The journal is no longer waiting for this approval');
    const res = (await db(() => c.query<{ voucher_no: string; total_base: string }>('SELECT voucher_no, total_base::text AS total_base FROM ledger_post($1)', [id]))).rows[0]!;
    if (toUnits(res.total_base, 4) !== toUnits(String(payload.totalBase), 4)) throw domain('journal_changed', 'The posted total differs from the approved total');
    await core.audit(c, null, 'journal.post', `journal:${id}`, { voucherNo: res.voucher_no, totalBase: res.total_base, approvalId: request.id, requestedBy: request.requestedBy });
    await core.emit(c, 'ledger.journal.posted', { journalId: id, voucherNo: res.voucher_no });
  }, async (c, payload, request) => {
    const id = String(payload.journalId);
    const j = (await c.query<{ approval_request_id: string | null }>('SELECT approval_request_id FROM journals WHERE id = $1', [id])).rows[0];
    if (j?.approval_request_id === request.id) {
      await c.query('SELECT ledger_recall($1)', [id]);
      await core.audit(c, null, 'journal.recalled', `journal:${id}`, { approvalId: request.id, reason: request.reason });
    }
  });
}
