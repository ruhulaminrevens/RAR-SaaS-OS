// S230 finance and stock posting fixtures. Runs the reference synthetic scenario of docs/BUSINESS_WORKFLOWS.md
// (spec/fixtures/s230-reference-scenario.json) through the business posting engine: stock through the S220
// engine, accounting through the S210 engine, one transaction per event. Checks exact balances, profit and
// assets = liabilities + equity, stock = GL, replay without change, duplicate and conflicting sources, return
// at original cost, reversal, invalid stock, closed periods, cross-tenant ids and engine-only writes.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyChartTemplate, createFiscalYear } from '@rar/db';
import type { Core } from '../../src/core/core.ts';
import { withScope } from '../../src/db.ts';
import { parseEvent, postBusinessEvent, reverseBusinessPosting, type PostingResult } from '../../src/modules/posting/engine.ts';
import { setupDb, type Env } from './helpers.ts';

interface FixtureLine { quantity: string; unitCost?: string; returns?: string; offset: string }
interface FixtureFin { account: string; party?: 'customer' | 'supplier'; debit?: string; credit?: string }
interface FixtureEvent { sourceType: string; sourceRef: string; date: string; voucherType: string; narration: string; stock?: FixtureLine[]; finance?: FixtureFin[] }
interface Expected { balances: Record<string, string>; stock: { onHand: string; value: string }; profit: string; assets: string; liabilitiesPlusEquity: string }
const F = JSON.parse(readFileSync(new URL('../../../../spec/fixtures/s230-reference-scenario.json', import.meta.url), 'utf8')) as {
  company: { code: string; legalName: string; chartTemplate: string; fiscalYearStart: [number, number] };
  item: { code: string; name: string; valuation: string }; warehouse: string; parties: Record<'customer' | 'supplier', string>;
  classes: Record<'assets' | 'liabilities' | 'equity' | 'income' | 'expenses', string[]>;
  events: FixtureEvent[]; expected: Expected; return: { event: FixtureEvent; expected: Expected };
};

let env: Env;
let core: Core;
let tenant: string;
let company: string;
let owner: string;
let warehouse: string;
let variant: string;
const account: Record<string, string> = {};
const party: Record<string, string> = {};
const posted: Record<string, PostingResult> = {};

beforeAll(async () => {
  env = await setupDb();
  core = (env.app as unknown as { core: Core }).core;
  const a = env.admin;
  tenant = env.ids['demo-distribution']!;
  owner = env.ids['owner@demo.example']!;
  // a fresh company, so balances are the scenario's own (set up by an administrator, as onboarding would)
  company = (await a.query(`INSERT INTO app.companies (tenant_id, code, legal_name, business_template) VALUES ($1, $2, $3, 'distribution') RETURNING id`,
    [tenant, F.company.code, F.company.legalName])).rows[0].id;
  env.ids[F.company.code] = company;
  await applyChartTemplate(a, tenant, company, F.company.chartTemplate);
  await createFiscalYear(a, tenant, company, ...F.company.fiscalYearStart);
  await a.query(`INSERT INTO app.membership_scopes (tenant_id, membership_id, company_id)
    SELECT $1, m.id, $2 FROM app.memberships m WHERE m.tenant_id = $1 AND m.user_id = $3`, [tenant, company, owner]);
  for (const r of (await a.query('SELECT id, code FROM app.accounts WHERE company_id = $1', [company])).rows) account[r.code] = r.id;
  for (const [role, code] of Object.entries(F.parties)) {
    party[role] = (await a.query('SELECT id FROM app.parties WHERE tenant_id = $1 AND code = $2', [tenant, code])).rows[0].id;
    await a.query(`INSERT INTO app.party_companies (tenant_id, company_id, party_id, receivable_account_id, payable_account_id) VALUES ($1, $2, $3, $4, $5)`,
      [tenant, company, party[role], role === 'customer' ? account['1130'] : null, role === 'supplier' ? account['2110'] : null]);
  }
  const pcs = (await a.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
  const product = (await a.query(`INSERT INTO app.products (tenant_id, code, name, kind, base_uom_id, track_inventory) VALUES ($1, $2, $3, 'goods', $4, true) RETURNING id`,
    [tenant, F.item.code, F.item.name, pcs])).rows[0].id;
  variant = (await a.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1, $2, $3, $4, true) RETURNING id`,
    [tenant, product, F.item.code, F.item.name])).rows[0].id;
  await a.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id, cogs_account_id, income_account_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [tenant, company, product, F.item.valuation, account['1140'], account['5100'], account['4100']]);
  warehouse = (await a.query(`INSERT INTO app.warehouses (tenant_id, company_id, code, name) VALUES ($1, $2, $3, 'Fixture main warehouse') RETURNING id`,
    [tenant, company, F.warehouse])).rows[0].id;
});
afterAll(async () => { await env?.close(); });

const scope = () => ({ userId: owner, tenantId: tenant, companyId: company });
const lineRef = (ref: string) => { const [src, no] = ref.split('#'); return posted[src!]!.lines.find((l) => l.lineNo === Number(no))!.lineId; };
const toEvent = (e: FixtureEvent) => parseEvent({
  sourceType: e.sourceType, sourceRef: e.sourceRef, date: e.date, narration: e.narration, voucherType: e.voucherType,
  stock: (e.stock ?? []).map((l) => ({ warehouseId: warehouse, variantId: variant, quantity: l.quantity, unitCost: l.unitCost ?? null,
    returnsLineId: l.returns ? lineRef(l.returns) : null, offsetAccountId: account[l.offset] })),
  finance: (e.finance ?? []).map((l) => ({ accountId: account[l.account], partyId: l.party ? party[l.party] : null, debit: l.debit, credit: l.credit })),
});
const post = (e: FixtureEvent) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, toEvent(e)));

/** Debit minus credit per account code, rounded to the currency's 2 decimals (all fixture amounts are whole minor units). */
async function balances() {
  const rows = (await env.admin.query(`SELECT a.code, round(coalesce(sum(l.debit_base - l.credit_base), 0), 2)::text AS b
      FROM app.accounts a LEFT JOIN app.journal_lines l ON l.account_id = a.id
      LEFT JOIN app.journals j ON j.id = l.journal_id
     WHERE a.company_id = $1 AND (j.id IS NULL OR j.state IN ('posted', 'reversed')) GROUP BY a.code`, [company])).rows;
  return Object.fromEntries(rows.map((r) => [r.code, r.b])) as Record<string, string>;
}
const cents = (s: string) => Math.round(Number(s) * 100);
const fmt = (n: number) => (n / 100).toFixed(2);
async function snapshot() {
  const b = await balances();
  const total = (codes: string[]) => codes.reduce((s, c) => s + cents(b[c] ?? '0'), 0);
  const st = (await env.admin.query('SELECT trim_scale(on_hand)::text AS q, value::numeric(20,2)::text AS v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2',
    [warehouse, variant])).rows[0] ?? { q: '0', v: '0.00' };
  const counts = (await env.admin.query(`SELECT (SELECT count(*) FROM app.journals WHERE company_id = $1)::int AS journals,
      (SELECT count(*) FROM app.stock_movements WHERE company_id = $1)::int AS movements,
      (SELECT count(*) FROM app.business_postings WHERE company_id = $1)::int AS postings`, [company])).rows[0];
  return {
    balances: b, stock: { onHand: st.q, value: st.v }, counts,
    profit: fmt(-(total(F.classes.income) + total(F.classes.expenses))),
    assets: fmt(total(F.classes.assets)),
    liabilitiesPlusEquity: fmt(-(total(F.classes.liabilities) + total(F.classes.equity) + total(F.classes.income) + total(F.classes.expenses))),
  };
}
async function expectState(x: Expected) {
  const s = await snapshot();
  for (const [code, v] of Object.entries(x.balances)) expect(s.balances[code], `account ${code}`).toBe(v);
  expect(s.stock).toEqual(x.stock);
  expect(s.profit).toBe(x.profit);
  expect(s.assets).toBe(x.assets);
  expect(s.liabilitiesPlusEquity).toBe(x.liabilitiesPlusEquity);
  expect(s.assets).toBe(s.liabilitiesPlusEquity);
  const tb = Object.values(s.balances).reduce((t, v) => t + cents(v), 0);
  expect(tb, 'trial balance').toBe(0);
  await reconcileOk();
  return s;
}
async function reconcileOk() {
  const rows = await withScope(env.pool, scope(), async (c) => (await c.query<{ check_name: string; problems: string; detail: string | null }>(
    'SELECT check_name, problems::text, detail FROM stock_reconcile()')).rows);
  expect(rows.filter((r) => Number(r.problems) !== 0)).toEqual([]);
  expect(rows.map((r) => r.check_name)).toContain('reversed_postings_without_reversal_journal');
}

describe('reference scenario (spec/fixtures/s230-reference-scenario.json)', () => {
  it('books every event through the engines and reconciles to the exact expected amounts', async () => {
    for (const e of F.events) {
      const r = await post(e);
      expect(r.replay, e.sourceRef).toBe(false);
      posted[e.sourceRef] = r;
    }
    expect(posted['GRN-0001']!.stockValue).toBe('5000.0000');
    expect(posted['SHP-0001']!.stockValue).toBe('-1000.0000');
    expect(posted['BILL-0001']!.stockValue).toBe('0.0000');
    // every event has exactly one posted journal, with a voucher number
    for (const e of F.events) expect(posted[e.sourceRef]!.voucherNo, e.sourceRef).toMatch(/\S/);
    const shp = (await env.admin.query(`SELECT j.source_type, j.source_id, j.voucher_type FROM app.journals j WHERE j.id = $1`, [posted['SHP-0001']!.journalId])).rows[0];
    expect(shp).toMatchObject({ source_type: 'inventory', source_id: `posting:${posted['SHP-0001']!.postingId}`, voucher_type: 'IV' });
    const bill = (await env.admin.query(`SELECT j.source_type, j.voucher_type FROM app.journals j WHERE j.id = $1`, [posted['BILL-0001']!.journalId])).rows[0];
    expect(bill).toEqual({ source_type: 'posting', voucher_type: 'PI' });
    await expectState(F.expected);
  });

  it('replaying every event changes nothing (same journals, movements and balances)', async () => {
    const before = await snapshot();
    for (const e of F.events) {
      const r = await post(e);
      expect(r.replay, e.sourceRef).toBe(true);
      expect(r.journalId).toBe(posted[e.sourceRef]!.journalId);
      expect(r.voucherNo).toBe(posted[e.sourceRef]!.voucherNo);
    }
    expect(await snapshot()).toEqual(before);
    await expectState(F.expected);
  });

  it('a duplicate receipt sent in parallel books once; the same source with other content is refused', async () => {
    const before = await snapshot();
    const grn = F.events.find((e) => e.sourceRef === 'GRN-0001')!;
    const rs = await Promise.all([post(grn), post(grn), post(grn)]);
    expect(rs.every((r) => r.replay && r.postingId === posted['GRN-0001']!.postingId)).toBe(true);
    await expect(post({ ...grn, stock: [{ quantity: '101', unitCost: '50', offset: '2150' }] })).rejects.toMatchObject({ code: 'posting_source_conflict' });
    await expect(post({ ...grn, narration: 'Edited narration' })).rejects.toMatchObject({ code: 'posting_source_conflict' });
    // a brand-new source posted three times at once: one booking, two replays
    const fresh: FixtureEvent = { sourceType: 'customer_receipt', sourceRef: 'RC-PAR', date: '2026-12-05', voucherType: 'RC', narration: 'Parallel retries',
      finance: [{ account: '1110', debit: '1.00' }, { account: '1130', party: 'customer', credit: '1.00' }] };
    const par = await Promise.all([post(fresh), post(fresh), post(fresh)]);
    expect(par.filter((r) => !r.replay)).toHaveLength(1);
    expect(new Set(par.map((r) => r.journalId)).size).toBe(1);
    const after = await snapshot();
    expect(after.counts.journals).toBe(before.counts.journals + 1);
    expect(after.balances['1110']).toBe('9001.00');
    // undo the extra receipt through its document, so the scenario continues from the reference state
    await withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, par[0]!.postingId, '2026-12-05', 'Synthetic retry test'));
    await expectState(F.expected);
  });

  it('the return comes back at the original cost and reconciles to the expected amounts', async () => {
    const r = await post(F.return.event);
    expect(r.replay).toBe(false);
    expect(r.stockValue).toBe('100.0000');
    posted[F.return.event.sourceRef] = r;
    await expectState(F.return.expected);
    expect((await post(F.return.event)).replay).toBe(true);
    // never more than was issued: 20 issued, 2 returned, 19 more is refused
    await expect(post({ ...F.return.event, sourceRef: 'RET-0002', finance: [], stock: [{ quantity: '19', returns: 'SHP-0001#1', offset: '5100' }] }))
      .rejects.toMatchObject({ code: 'posting_return_exceeds_issue' });
    // a receipt line cannot be "returned" as if it were an issue
    await expect(post({ ...F.return.event, sourceRef: 'RET-0003', finance: [], stock: [{ quantity: '1', returns: 'GRN-0001#1', offset: '5100' }] }))
      .rejects.toMatchObject({ code: 'posting_return_invalid' });
    await expectState(F.return.expected);
  });
});

describe('refusals leave no trace', () => {
  async function refused(e: FixtureEvent, code: RegExp) {
    const before = await snapshot();
    await expect(post(e)).rejects.toMatchObject({ code: expect.stringMatching(code) });
    expect(await snapshot()).toEqual(before);
  }

  it('invalid stock: issuing more than on hand books nothing', async () => {
    await refused({ sourceType: 'sales_shipment', sourceRef: 'SHP-BIG', date: '2026-12-08', voucherType: 'IV', narration: 'Too much',
      stock: [{ quantity: '-1000', offset: '5100' }] }, /^stock_insufficient$/);
  });

  it('an unbalanced event books neither stock nor journal', async () => {
    await refused({ sourceType: 'sales_invoice', sourceRef: 'INV-BAD', date: '2026-12-08', voucherType: 'SI', narration: 'Unbalanced',
      finance: [{ account: '1130', party: 'customer', debit: '100.00' }, { account: '4100', credit: '99.99' }],
      stock: [{ quantity: '-1', offset: '5100' }] }, /unbalanced|not_balanced/);
  });

  it('closed period and a date without a fiscal year are refused', async () => {
    const jul = (await env.admin.query("SELECT id FROM app.periods WHERE company_id = $1 AND start_date = '2026-07-01'", [company])).rows[0].id;
    await withScope(env.pool, scope(), (c) => c.query('SELECT ledger_close_period($1)', [jul]));
    await refused({ sourceType: 'purchase_grn', sourceRef: 'GRN-JUL', date: '2026-07-15', voucherType: 'IV', narration: 'Back-dated',
      stock: [{ quantity: '1', unitCost: '50', offset: '2150' }] }, /^period_closed$/);
    await refused({ sourceType: 'capital_contribution', sourceRef: 'CAP-JUL', date: '2026-07-15', voucherType: 'JV', narration: 'Back-dated',
      finance: [{ account: '1110', debit: '1.00' }, { account: '3100', credit: '1.00' }] }, /^period_closed$/);
    await refused({ sourceType: 'purchase_grn', sourceRef: 'GRN-2028', date: '2028-01-15', voucherType: 'IV', narration: 'No fiscal year',
      stock: [{ quantity: '1', unitCost: '50', offset: '2150' }] }, /^no_open_period$/);
  });

  it('ids of another tenant or company are refused', async () => {
    const other = env.ids['sample-retail']!;
    const otherParty = (await env.admin.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'C-0001'", [other])).rows[0].id;
    const otherWh = (await env.admin.query("SELECT id FROM app.warehouses WHERE company_id = $1 AND code = 'MAIN'", [env.ids.DDL])).rows[0].id;
    const otherAcc = (await env.admin.query("SELECT id FROM app.accounts WHERE company_id = $1 AND code = '4100'", [env.ids.DDL])).rows[0].id;
    const base = { sourceType: 'sales_invoice', date: '2026-12-08', voucherType: 'SI', narration: 'Cross-scope ids' };
    const tries = [
      { ...base, sourceRef: 'X-1', finance: [{ accountId: account['1130'], partyId: otherParty, debit: '10' }, { accountId: account['4100'], credit: '10' }] },
      { ...base, sourceRef: 'X-2', finance: [{ accountId: account['1130'], partyId: party.customer, debit: '10' }, { accountId: otherAcc, credit: '10' }] },
      { ...base, sourceRef: 'X-3', voucherType: 'IV', stock: [{ warehouseId: otherWh, variantId: variant, quantity: '-1', offsetAccountId: account['5100'] }] },
      { ...base, sourceRef: 'X-4', voucherType: 'IV', stock: [{ warehouseId: warehouse, variantId: variant, quantity: '1', unitCost: '1', offsetAccountId: otherAcc }] },
    ];
    for (const t of tries) {
      const before = await snapshot();
      const err = await withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(t))).then(() => null, (e: { code?: string; message?: string }) => e);
      expect(err?.code, t.sourceRef).toBe(t.sourceRef === 'X-4' ? 'posting_offset_account_invalid' : 'invalid_reference');
      expect(await snapshot()).toEqual(before);
    }
  });

  it('finance lines cannot touch inventory accounts; inventory is booked from stock lines only', async () => {
    await refused({ sourceType: 'purchase_bill', sourceRef: 'BILL-INV', date: '2026-12-08', voucherType: 'PI', narration: 'Direct inventory',
      finance: [{ account: '1140', debit: '10.00' }, { account: '2110', party: 'supplier', credit: '10.00' }] }, /^inventory_account_engine_only$/);
    await refused({ sourceType: 'purchase_grn', sourceRef: 'GRN-OFF', date: '2026-12-08', voucherType: 'IV', narration: 'Inventory offset',
      stock: [{ quantity: '1', unitCost: '1', offset: '1140' }] }, /^posting_offset_account_invalid$/);
  });
});

describe('reversal and engine-only writes', () => {
  it('reverses a receipt (stock and GL return to the reference state); an issue with live returns cannot be reversed', async () => {
    const grn: FixtureEvent = { sourceType: 'purchase_grn', sourceRef: 'GRN-0002', date: '2026-12-08', voucherType: 'IV', narration: 'Second receipt',
      stock: [{ quantity: '10', unitCost: '55.55', offset: '2150' }] };
    const r = await post(grn);
    expect(r.stockValue).toBe('555.5000');
    const rev = await withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, r.postingId, null, 'Received in error'));
    expect(rev?.voucherNo).toMatch(/\S/);
    await expectState(F.return.expected);
    await expect(withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, r.postingId, null, 'Again')))
      .rejects.toMatchObject({ code: 'posting_already_reversed' });
    // the reversed source stays taken: a replay returns it, it is not booked again
    expect((await post(grn)).replay).toBe(true);
    await expect(withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, posted['SHP-0001']!.postingId, null, 'Wrong shipment')))
      .rejects.toMatchObject({ code: 'posting_has_returns' });
    // the journal of a business posting cannot be reversed from Accounting
    const client = await env.signIn('owner@demo.example');
    await client.enter(F.company.code);
    const res = await client.post(`/api/v1/accounting/journals/${posted['BILL-0001']!.journalId}/actions/reverse`, { reason: 'Try from accounting' });
    expect(res.json().code).toBe('engine_journal');
    await expectState(F.return.expected);
  });

  it('rar_app cannot write postings or call the stock internals directly', async () => {
    const sqls = [
      `INSERT INTO business_postings (tenant_id, company_id, source_type, source_ref, posting_date, narration, fingerprint, created_by)
         VALUES (current_tenant(), current_company(), 'purchase_grn', 'X', '2026-12-08', 'x', repeat('a', 64), current_app_user())`,
      `UPDATE business_postings SET state = 'reversed', reversed_at = now()`,
      `UPDATE business_posting_lines SET value = 0`,
      `DELETE FROM business_posting_lines`,
      `SELECT stock_in('${warehouse}', '${variant}', '2026-12-08', 1, 1, 'receipt_in', 'posting', gen_random_uuid(), gen_random_uuid())`,
    ];
    for (const sql of sqls) await expect(withScope(env.pool, scope(), (c) => c.query(sql)), sql.slice(0, 50)).rejects.toThrow(/permission denied/);
  });

  it('another company of the tenant sees none of these postings', async () => {
    const n = await withScope(env.pool, { userId: owner, tenantId: tenant, companyId: env.ids.DDL! }, async (c: pg.PoolClient) =>
      (await c.query('SELECT count(*)::int AS n FROM business_postings')).rows[0].n);
    expect(n).toBe(0);
    await reconcileOk();
  });
});
