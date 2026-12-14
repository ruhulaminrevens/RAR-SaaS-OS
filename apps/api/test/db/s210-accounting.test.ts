// S210 accounting core: posting engine invariants, exact decimals, immutability, voucher numbering,
// maker-checker, reversal/amendment, opening balances, FX, GL/TB, period close/reopen, concurrency races,
// idempotency, cross-company/tenant isolation and reconciliation. Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let acc: Record<string, string>;
let tenant: string;
beforeAll(async () => {
  env = await setupDb();
  acc = Object.fromEntries((await env.admin.query('SELECT code, id FROM app.accounts WHERE company_id = $1', [env.ids.DDL])).rows.map((r) => [r.code, r.id]));
  tenant = (await env.admin.query("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'")).rows[0].id;
});
afterAll(async () => { await env?.close(); });
const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };
const party = async (code: string) => (await env.admin.query('SELECT id FROM app.parties WHERE code = $1', [code])).rows[0].id as string;
const line = (account: string, debit: string | null, credit: string | null, extra: object = {}) => ({ accountId: acc[account], ...(debit ? { debit } : {}), ...(credit ? { credit } : {}), ...extra });
const jv = (date: string, lines: object[], extra: object = {}) => ({ date, narration: 'Synthetic test journal', lines, ...extra });

async function postNew(c: Client, body: object) {
  const created = await c.post('/api/v1/accounting/journals', body);
  expect(created.statusCode, created.body).toBe(201);
  const posted = await c.post(`/api/v1/accounting/journals/${created.json().id}/actions/post`);
  return { id: created.json().id as string, res: posted };
}
/** An open transaction as rar_app scoped to DDL (for SQL-level and concurrency tests). */
async function scopedTx(userEmail = 'owner@demo.example'): Promise<pg.PoolClient> {
  const c = await env.pool.connect();
  await c.query('BEGIN');
  await c.query("SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.company_id', $3, true), set_config('search_path', 'app', true)",
    [env.ids[userEmail], tenant, env.ids.DDL]);
  return c;
}
const ddlScope = () => ({ userId: env.ids['owner@demo.example']!, tenantId: tenant, companyId: env.ids.DDL! });

describe('posting engine invariants', () => {
  it('posts a balanced journal with a gapless voucher number and shows it in GL and TB', async () => {
    const owner = await as('owner@demo.example');
    const { id, res } = await postNew(owner, jv('2026-07-05', [line('1110', '50000', null), line('3100', null, '50000')]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'posted', voucherNo: 'JV-FY2026-27-000001', totalBase: '50000.0000' });
    const j = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(j).toMatchObject({ state: 'posted', postedBy: 'Demo Owner', totals: { debit: '50000.0000', credit: '50000.0000', balanced: true } });
    const gl = (await owner.get(`/api/v1/accounting/general-ledger?accountId=${acc['1110']}&from=2026-07-01&to=2026-07-31`)).json();
    expect(gl).toMatchObject({ opening: '0', closing: '50000.0000', totalDebit: '50000.0000' });
    expect(gl.items[0]).toMatchObject({ voucherNo: 'JV-FY2026-27-000001', balance: '50000.0000' });
    const tb = (await owner.get('/api/v1/accounting/trial-balance?to=2026-07-31')).json();
    expect(tb.balanced).toBe(true);
    expect(tb.totals).toMatchObject({ debit: '50000.0000', credit: '50000.0000' });
  });

  it('refuses unbalanced, one-sided, float and over-precise amounts', async () => {
    const owner = await as('owner@demo.example');
    const { res } = await postNew(owner, jv('2026-07-06', [line('1110', '100.00', null), line('3100', null, '99.99')]));
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('journal_unbalanced');
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-06', [line('1110', '1', '1'), line('3100', null, '1')]))).json().errors[0].code).toBe('one_side');
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-06', [{ accountId: acc['1110'], debit: 0.1 }, line('3100', null, '0.10')]))).statusCode).toBe(400);
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-06', [line('1110', '1.005', null), line('3100', null, '1.005')]))).json().errors[0].code).toBe('precision');
    const single = await postNew(owner, jv('2026-07-06', [line('1110', '0', null), line('3100', null, '0')]).lines ? jv('2026-07-06', [line('1110', '5', null)]) : {});
    expect(single.res.json().code).toBe('journal_needs_two_lines');
  });

  it('adds decimals exactly (0.10 + 0.20 = 0.30) where floating point would not', async () => {
    const owner = await as('owner@demo.example');
    const { res } = await postNew(owner, jv('2026-07-07', [line('6400', '0.10', null), line('6400', '0.20', null), line('1110', null, '0.30')]));
    expect(res.json()).toMatchObject({ state: 'posted', totalBase: '0.3000' });
  });

  it('enforces account rules: control accounts need a party, cost-center accounts need one, inventory is engine-only', async () => {
    const owner = await as('owner@demo.example');
    expect((await postNew(owner, jv('2026-07-08', [line('1130', '10', null), line('4100', null, '10')]))).res.json().code).toBe('party_required');
    expect((await postNew(owner, jv('2026-07-08', [line('6100', '10', null), line('1110', null, '10')]))).res.json().code).toBe('cost_center_required');
    expect((await postNew(owner, jv('2026-07-08', [line('1140', '10', null), line('1110', null, '10')]))).res.json().code).toBe('inventory_account_engine_only');
    const cc = (await owner.get('/api/v1/cost-centers')).json().items.find((x: { code: string }) => x.code === 'HQ').id;
    const cust = await party('C-0001');
    expect((await postNew(owner, jv('2026-07-08', [line('1130', '1150.00', null, { partyId: cust }), line('4100', null, '1000.00'), line('2120', null, '150.00')]))).res.json().state).toBe('posted');
    expect((await postNew(owner, jv('2026-07-08', [line('6100', '25000', null, { costCenterId: cc }), line('1120', null, '25000')]))).res.json().state).toBe('posted');
    // a supplier not configured in this company cannot be used on a line
    const other = (await owner.post('/api/v1/parties', { code: 'V-7001', name: 'Unconfigured supplier', isSupplier: true })).json().id;
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-08', [line('2110', null, '5', { partyId: other }), line('6200', '5', null)]))).json().code).toBe('invalid_reference');
  });
});

describe('immutability of posted journals', () => {
  it('cannot be edited or deleted through the API or directly in the database', async () => {
    const owner = await as('owner@demo.example');
    const { id } = await postNew(owner, jv('2026-07-09', [line('6200', '3000', null), line('1110', null, '3000')]));
    const j = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect((await owner.put(`/api/v1/accounting/journals/${id}`, jv('2026-07-09', [line('6200', '1', null), line('1110', null, '1')]), { 'if-match': `"${j.version}"` })).json().code).toBe('journal_posted_immutable');
    expect((await owner.del(`/api/v1/accounting/journals/${id}`)).json().code).toBe('journal_posted_immutable');
    const attempts = [
      "UPDATE journals SET narration = 'tampered' WHERE id = $1",
      "UPDATE journal_lines SET debit = 1 WHERE journal_id = $1 AND debit > 0",
      'DELETE FROM journal_lines WHERE journal_id = $1',
      'DELETE FROM journals WHERE id = $1',
      "UPDATE journals SET state = 'draft' WHERE id = $1",
      "UPDATE journal_lines SET debit_base = 0 WHERE journal_id = $1",
    ];
    for (const sql of attempts) {
      await expect(withScope(env.pool, ddlScope(), (c) => c.query(sql, [id]))).rejects.toThrow(/JOURNAL_POSTED_IMMUTABLE|permission denied/);
    }
    // rar_app cannot fake a posted journal or a reversal, nor draw voucher numbers
    await expect(withScope(env.pool, ddlScope(), (c) => c.query(
      `INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, narration, state, created_by) VALUES (current_tenant(), current_company(), 'JV', '2026-07-09', 'BDT', 'x', 'posted', current_app_user())`)))
      .rejects.toThrow(/JOURNAL_ENGINE_ONLY|violates check/);
    await expect(withScope(env.pool, ddlScope(), (c) => c.query(
      `INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, narration, created_by) VALUES (current_tenant(), current_company(), 'RV', '2026-07-09', 'BDT', 'x', current_app_user())`)))
      .rejects.toThrow(/JOURNAL_ENGINE_ONLY/);
    await expect(withScope(env.pool, ddlScope(), (c) => c.query('UPDATE voucher_series SET next_number = 1'))).rejects.toThrow(/permission denied/);
    expect((await env.admin.query('SELECT narration FROM app.journals WHERE id = $1', [id])).rows[0].narration).toBe('Synthetic test journal');
  });

  it('a draft can be edited with If-Match and deleted; its lines are replaced atomically', async () => {
    const owner = await as('owner@demo.example');
    const d = (await owner.post('/api/v1/accounting/journals', jv('2026-07-10', [line('6300', '10', null), line('1110', null, '5')]))).json();
    const j = (await owner.get(`/api/v1/accounting/journals/${d.id}`)).json();
    expect(j.totals.balanced).toBe(false); // drafts may be unbalanced; posting is not
    expect((await owner.put(`/api/v1/accounting/journals/${d.id}`, jv('2026-07-10', [line('6300', '10', null), line('1110', null, '10')]))).statusCode).toBe(428);
    const put = await owner.put(`/api/v1/accounting/journals/${d.id}`, jv('2026-07-10', [line('6300', '10', null), line('1110', null, '10')]), { 'if-match': `"${j.version}"` });
    expect(put.statusCode).toBe(200);
    expect((await owner.put(`/api/v1/accounting/journals/${d.id}`, jv('2026-07-10', [line('6300', '9', null), line('1110', null, '9')]), { 'if-match': `"${j.version}"` })).statusCode).toBe(412);
    expect((await owner.del(`/api/v1/accounting/journals/${d.id}`)).statusCode).toBe(200);
    expect((await env.admin.query('SELECT count(*)::int n FROM app.journal_lines WHERE journal_id = $1', [d.id])).rows[0].n).toBe(0);
  });
});

describe('periods: close, reopen and races', () => {
  it('refuses posting into a closed period until it is reopened with a reason', async () => {
    const owner = await as('owner@demo.example');
    const fy = (await owner.get('/api/v1/accounting/fiscal-years')).json().items[0];
    const aug = fy.periods.find((p: { number: number }) => p.number === 2);
    const draft = (await owner.post('/api/v1/accounting/journals', jv('2026-08-15', [line('6300', '700', null), line('1110', null, '700')]))).json();
    const closed = await owner.post(`/api/v1/accounting/periods/${aug.id}/actions/close`);
    expect(closed.statusCode).toBe(200);
    expect(closed.json().reconcile.every((r: { problems: string }) => Number(r.problems) === 0)).toBe(true);
    expect((await owner.post(`/api/v1/accounting/periods/${aug.id}/actions/close`)).json().code).toBe('period_already_closed');
    expect((await owner.post(`/api/v1/accounting/journals/${draft.id}/actions/post`)).json().code).toBe('period_closed');
    expect((await owner.post(`/api/v1/accounting/periods/${aug.id}/actions/reopen`, {})).statusCode).toBe(400);
    const accountant = await as('accountant@demo.example');
    expect((await accountant.post(`/api/v1/accounting/periods/${aug.id}/actions/reopen`, { reason: 'Late supplier bill' })).statusCode).toBe(200);
    expect((await owner.post(`/api/v1/accounting/journals/${draft.id}/actions/post`)).json().state).toBe('posted');
    const hist = (await env.admin.query("SELECT action, detail FROM app.audit_events WHERE target = $1 ORDER BY created_at", [`period:${aug.id}`])).rows;
    expect(hist.map((h) => h.action)).toEqual(['period.close', 'period.reopen']);
    expect(hist[1].detail.reason).toBe('Late supplier bill');
    expect((await env.admin.query('SELECT reopen_count FROM app.periods WHERE id = $1', [aug.id])).rows[0].reopen_count).toBe(1);
  });

  it('a close that starts while a posting is in flight waits for it, and a later posting is refused', async () => {
    const owner = await as('owner@demo.example');
    const sep = (await owner.get('/api/v1/accounting/fiscal-years')).json().items[0].periods.find((p: { number: number }) => p.number === 3);
    const d1 = (await owner.post('/api/v1/accounting/journals', jv('2026-09-02', [line('6300', '1', null), line('1110', null, '1')]))).json().id;
    const d2 = (await owner.post('/api/v1/accounting/journals', jv('2026-09-03', [line('6300', '2', null), line('1110', null, '2')]))).json().id;
    const poster = await scopedTx();
    const closer = await scopedTx();
    try {
      await poster.query('SELECT * FROM ledger_post($1)', [d1]); // holds FOR SHARE on the period
      let closeDone = false;
      const close = closer.query('SELECT ledger_close_period($1)', [sep.id]).then(() => { closeDone = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(closeDone).toBe(false); // blocked by the in-flight posting
      await poster.query('COMMIT');
      await close;
      await closer.query('COMMIT');
    } finally { poster.release(); closer.release(); }
    expect((await env.admin.query('SELECT state FROM app.journals WHERE id = $1', [d1])).rows[0].state).toBe('posted');
    expect((await owner.post(`/api/v1/accounting/journals/${d2}/actions/post`)).json().code).toBe('period_closed');
  });

  it('a posting that starts while a close is in flight waits, then sees the period closed', async () => {
    const owner = await as('owner@demo.example');
    const oct = (await owner.get('/api/v1/accounting/fiscal-years')).json().items[0].periods.find((p: { number: number }) => p.number === 4);
    const d = (await owner.post('/api/v1/accounting/journals', jv('2026-10-02', [line('6300', '3', null), line('1110', null, '3')]))).json().id;
    const closer = await scopedTx();
    const poster = await scopedTx();
    let err: Error | null = null;
    try {
      await closer.query('SELECT ledger_close_period($1)', [oct.id]); // holds FOR UPDATE
      const post = poster.query('SELECT * FROM ledger_post($1)', [d]).catch((e) => { err = e; });
      await new Promise((r) => setTimeout(r, 300));
      await closer.query('COMMIT');
      await post;
      await poster.query('ROLLBACK');
    } finally { poster.release(); closer.release(); }
    expect(err).toMatchObject({ message: 'PERIOD_CLOSED' });
    expect((await env.admin.query('SELECT state FROM app.journals WHERE id = $1', [d])).rows[0].state).toBe('draft');
    await owner.post(`/api/v1/accounting/periods/${oct.id}/actions/reopen`, { reason: 'Test cleanup' });
  });

  it('a fiscal year closes only when all its periods are closed', async () => {
    const owner = await as('owner@demo.example', 'DMF');
    const fy = (await owner.get('/api/v1/accounting/fiscal-years')).json().items[0];
    expect((await owner.post(`/api/v1/accounting/fiscal-years/${fy.id}/actions/close`)).json().code).toBe('fiscal_year_has_open_periods');
    expect((await owner.post('/api/v1/accounting/fiscal-years', { startYear: 2027, startMonth: 7 })).statusCode).toBe(201);
    expect((await owner.post('/api/v1/accounting/fiscal-years', { startYear: 2027, startMonth: 7 })).json().code).toMatch(/duplicate|overlap/);
  });
});

describe('concurrency and idempotency', () => {
  it('posting the same journal twice in parallel books it exactly once', async () => {
    const owner = await as('owner@demo.example');
    const d = (await owner.post('/api/v1/accounting/journals', jv('2026-07-12', [line('6400', '45', null), line('1110', null, '45')]))).json().id;
    const results = await Promise.all([1, 2, 3].map(() => owner.post(`/api/v1/accounting/journals/${d}/actions/post`)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'journal_already_posted')).toBe(true);
  });

  it('parallel postings get unique, gapless voucher numbers', async () => {
    const owner = await as('owner@demo.example');
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push((await owner.post('/api/v1/accounting/journals', jv('2026-07-13', [line('6400', `${i + 1}`, null), line('1110', null, `${i + 1}`)]))).json().id);
    const res = await Promise.all(ids.map((id) => owner.post(`/api/v1/accounting/journals/${id}/actions/post`)));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    const nos = (await env.admin.query("SELECT voucher_no FROM app.journals WHERE company_id = $1 AND voucher_type = 'JV' AND voucher_no IS NOT NULL ORDER BY voucher_no", [env.ids.DDL])).rows.map((r) => Number(r.voucher_no.split('-').pop()));
    expect(nos).toEqual(nos.map((_, i) => i + 1));
    const rec = (await owner.get('/api/v1/accounting/reconcile')).json();
    expect(rec.ok).toBe(true);
  });

  it('an Idempotency-Key returns the first journal, also under parallel retries', async () => {
    const owner = await as('owner@demo.example');
    const body = jv('2026-07-14', [line('6500', '99.50', null), line('1110', null, '99.50')]);
    const res = await Promise.all([1, 2, 3].map(() => owner.post('/api/v1/accounting/journals', body, { 'idempotency-key': 'jv-retry-key-0001' })));
    expect(new Set(res.map((r) => r.json().id)).size).toBe(1);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
    expect((await env.admin.query("SELECT count(*)::int n FROM app.journals WHERE idempotency_key = 'jv-retry-key-0001'")).rows[0].n).toBe(1);
  });

  it('one live booking per source document (duplicate financial posting is refused)', async () => {
    const make = (c: pg.PoolClient) => c.query(
      `WITH j AS (INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, narration, source_type, source_id, created_by)
                  VALUES (current_tenant(), current_company(), 'SI', '2026-07-15', 'BDT', 'Invoice INV-1', 'sales_invoice', 'INV-1', current_app_user()) RETURNING id)
       INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, debit, credit)
       SELECT current_tenant(), current_company(), j.id, n, CASE n WHEN 1 THEN $1::uuid ELSE $2::uuid END, CASE n WHEN 1 THEN 10 ELSE 0 END, CASE n WHEN 2 THEN 10 ELSE 0 END
         FROM j, generate_series(1, 2) n RETURNING journal_id`, [acc['1110'], acc['4100']]);
    await withScope(env.pool, ddlScope(), async (c) => { const id = (await make(c)).rows[0].journal_id; await c.query('SELECT ledger_post($1)', [id]); });
    await expect(withScope(env.pool, ddlScope(), async (c) => { const id = (await make(c)).rows[0].journal_id; await c.query('SELECT ledger_post($1)', [id]); }))
      .rejects.toThrow(/journals_one_booking_per_source/);
  });
});

describe('isolation', () => {
  it('cannot use another company\'s accounts or see another company\'s or tenant\'s journals', async () => {
    const owner = await as('owner@demo.example');
    const dmfCash = (await env.admin.query("SELECT id FROM app.accounts WHERE company_id = $1 AND code = '1110'", [env.ids.DMF])).rows[0].id;
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-16', [{ accountId: dmfCash, debit: '1' }, line('3100', null, '1')]))).json().code).toBe('invalid_reference');
    const ddlJournal = (await env.admin.query('SELECT id FROM app.journals WHERE company_id = $1 LIMIT 1', [env.ids.DDL])).rows[0].id;
    await owner.enter('DMF');
    expect((await owner.get(`/api/v1/accounting/journals/${ddlJournal}`)).statusCode).toBe(404);
    expect((await owner.post(`/api/v1/accounting/journals/${ddlJournal}/actions/reverse`, { reason: 'cross company' })).json().code).toBe('journal_not_found');
    expect((await owner.get('/api/v1/accounting/journals')).json().total).toBe(0);
    const retail = await as('retail@demo.example', 'SRC');
    expect((await retail.get(`/api/v1/accounting/journals/${ddlJournal}`)).statusCode).toBe(404);
    // engine functions cannot be pointed at another company's rows either
    await expect(withScope(env.pool, { ...ddlScope(), companyId: env.ids.DMF }, (c) => c.query('SELECT ledger_post($1)', [ddlJournal]))).rejects.toThrow(/JOURNAL_NOT_FOUND|NOT_A_MEMBER|SCOPE/);
  });

  it('only permitted roles can read, create, post and reverse', async () => {
    const viewer = await as('viewer@demo.example');
    expect((await viewer.get('/api/v1/accounting/journals')).statusCode).toBe(403);
    expect((await viewer.get('/api/v1/accounting/trial-balance')).statusCode).toBe(403);
    expect((await viewer.post('/api/v1/accounting/journals', jv('2026-07-16', [line('6200', '1', null), line('1110', null, '1')]))).statusCode).toBe(403);
    const admin = await as('admin@demo.example');
    expect((await admin.get('/api/v1/accounting/accounts')).statusCode).toBe(403);
    expect((await admin.get('/api/v1/cost-centers')).statusCode).toBe(200);
  });
});

describe('maker-checker approval', () => {
  it('journals at or above the threshold need an independent approver; the checker posts them', async () => {
    const accountant = await as('accountant@demo.example');
    const { id, res } = await postNew(accountant, jv('2026-07-20', [line('1120', '150000', null), line('3100', null, '150000')]));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ state: 'pending_approval', totalBase: '150000.0000' });
    // frozen while waiting, and no voucher number yet
    const j = (await accountant.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(j).toMatchObject({ state: 'pending_approval', voucherNo: null });
    expect((await accountant.put(`/api/v1/accounting/journals/${id}`, jv('2026-07-20', [line('1120', '1', null), line('3100', null, '1')]), { 'if-match': `"${j.version}"` })).json().code).toBe('journal_locked_for_approval');
    expect((await accountant.post(`/api/v1/accounting/journals/${id}/actions/recall`)).json().code).toBe('approval_pending');
    // the maker cannot approve their own journal
    expect((await accountant.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    // a period with journals waiting for approval cannot close
    const jul = (await accountant.get('/api/v1/accounting/fiscal-years')).json().items[0].periods[0];
    expect((await accountant.post(`/api/v1/accounting/periods/${jul.id}/actions/close`)).json().code).toBe('period_has_pending_approvals');
    const owner = await as('owner@demo.example');
    expect((await owner.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    const posted = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(posted).toMatchObject({ state: 'posted', createdBy: 'Demo Accountant', postedBy: 'Demo Owner' });
    expect(posted.voucherNo).toMatch(/^JV-FY2026-27-\d{6}$/);
    expect((await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [res.json().approvalId])).rows[0].state).toBe('executed');
  });

  it('a rejected journal returns to draft for the maker', async () => {
    const accountant = await as('accountant@demo.example');
    const { id, res } = await postNew(accountant, jv('2026-07-21', [line('1120', '200000', null), line('3100', null, '200000')]));
    const owner = await as('owner@demo.example');
    await owner.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'reject', comment: 'Wrong bank' });
    const j = (await accountant.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(j).toMatchObject({ state: 'draft', voucherNo: null, approvalRequestId: null });
    expect(j.lines.every((l: { debitBase: string | null }) => l.debitBase === null)).toBe(true);
  });

  it('an approved journal that can no longer post (period closed meanwhile) fails cleanly and returns to draft', async () => {
    const accountant = await as('accountant@demo.example');
    const { id, res } = await postNew(accountant, jv('2026-11-05', [line('1120', '300000', null), line('3100', null, '300000')]));
    const owner = await as('owner@demo.example');
    await owner.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'approve' });
    // close November directly in the database between approval and execution (simulates the race)
    await env.admin.query("UPDATE app.periods SET state = 'closed', closed_at = now() WHERE company_id = $1 AND start_date = '2026-11-01'", [env.ids.DDL]);
    await env.worker.drain();
    expect((await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [res.json().approvalId])).rows[0].state).toBe('failed');
    expect((await env.admin.query('SELECT state FROM app.journals WHERE id = $1', [id])).rows[0].state).toBe('draft');
    const n = (await env.admin.query("SELECT title FROM app.notifications WHERE user_id = $1 AND kind = 'approval.failed'", [env.ids['accountant@demo.example']])).rows;
    expect(n.length).toBe(1);
    await env.admin.query("UPDATE app.periods SET state = 'open', closed_at = NULL WHERE company_id = $1 AND start_date = '2026-11-01'", [env.ids.DDL]);
  });
});

describe('reversal, amendment and opening balances', () => {
  it('reverses with a mirror journal; reversals cannot be reversed or repeated', async () => {
    const owner = await as('owner@demo.example');
    const { id } = await postNew(owner, jv('2026-07-22', [line('6200', '12000', null), line('1120', null, '12000')]));
    expect((await owner.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'x' })).statusCode).toBe(400);
    const r = await owner.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'Duplicate rent entry', date: '2026-07-23' });
    expect(r.statusCode).toBe(200);
    expect(r.json().voucherNo).toBe('RV-FY2026-27-000001');
    expect((await owner.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'again' })).json().code).toBe('journal_already_reversed');
    expect((await owner.post(`/api/v1/accounting/journals/${r.json().reversalId}/actions/reverse`, { reason: 'undo' })).json().code).toBe('reversal_of_reversal');
    const gl = (await owner.get(`/api/v1/accounting/general-ledger?accountId=${acc['6200']}&from=2026-07-22&to=2026-07-23`)).json();
    expect(gl.totalDebit).toBe(gl.totalCredit); // the reversal nets the rent to zero for those days
    expect(gl.closing).toBe(gl.opening);
    const orig = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(orig).toMatchObject({ state: 'reversed', reversedBy: r.json().reversalId });
  });

  it('amends by reversing and opening a linked corrected draft', async () => {
    const owner = await as('owner@demo.example');
    const { id } = await postNew(owner, jv('2026-07-24', [line('6300', '800', null), line('1110', null, '800')]));
    const a = await owner.post(`/api/v1/accounting/journals/${id}/actions/amend`, { reason: 'Wrong amount' });
    expect(a.statusCode).toBe(201);
    const draft = (await owner.get(`/api/v1/accounting/journals/${a.json().draftId}`)).json();
    expect(draft).toMatchObject({ state: 'draft', amends: id });
    expect(draft.lines).toHaveLength(2);
    const fixed = jv('2026-07-24', [line('6300', '850', null), line('1110', null, '850')]);
    expect((await owner.put(`/api/v1/accounting/journals/${draft.id}`, fixed, { 'if-match': `"${draft.version}"` })).statusCode).toBe(200);
    expect((await owner.post(`/api/v1/accounting/journals/${draft.id}/actions/post`)).json().state).toBe('posted');
  });

  it('opening balances post as an OB voucher with the difference to opening balance equity', async () => {
    const owner = await as('owner@demo.example', 'DMF');
    const dmf = Object.fromEntries((await env.admin.query('SELECT code, id FROM app.accounts WHERE company_id = $1', [env.ids.DMF])).rows.map((r) => [r.code, r.id]));
    const inv = await owner.post('/api/v1/accounting/opening-balances', { date: '2026-07-01', lines: [{ accountId: dmf['1140'], debit: '10' }] });
    expect(inv.json().code).toBe('inventory_account_engine_only');
    const ob = await owner.post('/api/v1/accounting/opening-balances', {
      date: '2026-07-01', lines: [{ accountId: dmf['1110'], debit: '25000.00' }, { accountId: dmf['1120'], debit: '475000.00' }, { accountId: dmf['2130'], credit: '30000.00' }],
    }, { 'idempotency-key': 'opening-dmf-0001' });
    expect(ob.statusCode).toBe(201);
    expect(ob.json()).toMatchObject({ state: 'posted', voucherNo: 'OB-FY2026-27-000001', totalBase: '500000.0000' });
    const again = await owner.post('/api/v1/accounting/opening-balances', { date: '2026-07-01', lines: [{ accountId: dmf['1110'], debit: '25000.00' }] }, { 'idempotency-key': 'opening-dmf-0001' });
    expect(again.json()).toMatchObject({ replay: true, voucherNo: 'OB-FY2026-27-000001' });
    const tb = (await owner.get('/api/v1/accounting/trial-balance')).json();
    expect(tb.balanced).toBe(true);
    expect(tb.items.find((x: { code: string }) => x.code === '3300').closing).toBe('-470000.0000');
  });
});

describe('foreign currency', () => {
  it('converts once per line, books rounding to the FX account and keeps base balanced', async () => {
    const owner = await as('owner@demo.example');
    // three USD lines of 10.01 at 120.5 => 1206.205 each -> rounded half-up 1206.21; credit 30.03 -> 3618.615 -> 3618.62
    const { id, res } = await postNew(owner, jv('2026-07-25', [line('6500', '10.01', null), line('6500', '10.01', null), line('6500', '10.01', null), line('2130', null, '30.03')], { currency: 'USD' }));
    expect(res.json().state).toBe('posted');
    const j = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(j.exchangeRate).toMatch(/^120\.5/);
    const sys = j.lines.find((l: { isSystem: boolean }) => l.isSystem);
    expect(sys).toMatchObject({ accountCode: '4900', debit: '0.0000', credit: '0.0000', debitBase: '0.0000', creditBase: '0.0100' });
    expect(j.totals.debitBase).toBe(j.totals.creditBase);
    // no rate on or before the date -> refused; explicit rate accepted
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-25', [line('6500', '1', null), line('2130', null, '1')], { currency: 'EUR' }))).json().code).toBe('no_exchange_rate');
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-25', [line('6500', '1', null), line('2130', null, '1')], { currency: 'EUR', exchangeRate: '131.25' }))).statusCode).toBe(201);
    expect((await owner.post('/api/v1/accounting/exchange-rates', { currency: 'USD', date: '2026-07-01', rate: '121' })).json().code).toBe('duplicate_rate');
    expect((await owner.post('/api/v1/accounting/journals', jv('2026-07-25', [line('6500', '1.001', null), line('2130', null, '1.001')], { currency: 'USD' }))).json().errors[0].code).toBe('precision');
  });

  it('base currency and valuation method lock once the ledger is used', async () => {
    const owner = await as('owner@demo.example');
    const s = (await owner.get('/api/v1/company/settings')).json();
    expect((await owner.patch('/api/v1/company/settings', { baseCurrency: 'USD' }, { 'if-match': `"${s.version}"` })).json().code).toBe('base_currency_locked');
  });
});

describe('chart of accounts and reconciliation', () => {
  it('protects accounts in use and system accounts', async () => {
    const owner = await as('owner@demo.example');
    const list = (await owner.get('/api/v1/accounting/accounts')).json();
    const cash = list.accounts.find((a: { code: string }) => a.code === '1110');
    expect((await owner.patch(`/api/v1/accounting/accounts/${cash.id}`, { controlKind: 'receivable' }, { 'if-match': `"${cash.version}"` })).json().code).toBe('account_in_use');
    expect((await owner.patch(`/api/v1/accounting/accounts/${cash.id}`, { state: 'archived' }, { 'if-match': `"${cash.version}"` })).json().code).toBe('account_has_balance');
    const fx = list.accounts.find((a: { code: string }) => a.code === '4900');
    expect((await owner.patch(`/api/v1/accounting/accounts/${fx.id}`, { state: 'archived' }, { 'if-match': `"${fx.version}"` })).json().code).toBe('system_account');
    expect((await owner.post('/api/v1/accounting/chart/apply-template', { template: 'bd-trading' })).json().code).toBe('chart_not_empty');
    const grp = list.groups.find((g: { code: string }) => g.code === '6000');
    const created = await owner.post('/api/v1/accounting/accounts', { groupId: grp.id, code: '6600', name: 'Repairs' });
    expect(created.json()).toMatchObject({ nature: 'expense', allowManual: true });
    const renamed = await owner.patch(`/api/v1/accounting/accounts/${created.json().id}`, { name: 'Repairs and maintenance' }, { 'if-match': `"${created.json().version}"` });
    expect(renamed.statusCode).toBe(200);
    expect((await owner.get(`/api/v1/accounting/accounts/${created.json().id}/history`)).json().items[0].detail.changed.name.to).toBe('Repairs and maintenance');
  });

  it('every reconciliation check reports zero and the trial balance balances in every company', async () => {
    for (const co of ['DDL', 'DMF']) {
      const owner = await as('owner@demo.example', co);
      const rec = (await owner.get('/api/v1/accounting/reconcile')).json();
      expect(rec.items.filter((r: { problems: string }) => Number(r.problems) !== 0)).toEqual([]);
      expect((await owner.get('/api/v1/accounting/trial-balance')).json().balanced).toBe(true);
    }
  });
});
