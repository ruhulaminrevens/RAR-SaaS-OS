// Report totals kept by the ledger (migration 0015) and survival of a database restart. Synthetic data only.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { createPool, isConnectionError, withScope } from '../../src/db.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let owner: Client;
let acc: Record<string, string>;
beforeAll(async () => {
  env = await setupDb();
  acc = Object.fromEntries((await env.admin.query('SELECT code, id FROM app.accounts WHERE company_id = $1', [env.ids.DDL])).rows.map((r) => [r.code, r.id]));
  owner = await env.signIn('owner@demo.example');
  await owner.enter('DDL');
});
afterAll(async () => { await env?.close(); });

const scope = async () => ({ userId: env.ids['owner@demo.example']!, companyId: env.ids.DDL!,
  tenantId: (await env.admin.query('SELECT tenant_id FROM app.companies WHERE id = $1', [env.ids.DDL])).rows[0].tenant_id as string });
async function draft(date: string, amount: string, debit = '1110', credit = '3100', extra: object = {}) {
  const r = await owner.post('/api/v1/accounting/journals', { date, narration: 'Synthetic daily totals', lines: [{ accountId: acc[debit], debit: amount, ...extra }, { accountId: acc[credit], credit: amount }] });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}
async function book(date: string, amount: string, debit?: string, credit?: string, extra?: object) {
  const id = await draft(date, amount, debit, credit, extra);
  const r = await owner.post(`/api/v1/accounting/journals/${id}/actions/post`);
  expect(r.json().state, r.body).toBe('posted');
  return id;
}
const day = async (date: string, code = '1110') => (await env.admin.query(
  `SELECT debit_base::text AS debit, credit_base::text AS credit, line_count::int AS n FROM app.account_daily_balances
    WHERE company_id = $1 AND account_id = $2 AND journal_date = $3`, [env.ids.DDL, acc[code], date])).rows[0];
const mismatches = async () => (await owner.get('/api/v1/accounting/reconcile')).json().items.filter((x: { problems: string }) => Number(x.problems) !== 0);

describe('daily totals', () => {
  it('drafts and journals waiting for approval are not in the totals; posting adds them once', async () => {
    const id = await draft('2026-08-03', '70.25');
    expect(await day('2026-08-03')).toBeUndefined();
    await Promise.all([1, 2, 3].map(() => owner.post(`/api/v1/accounting/journals/${id}/actions/post`)));
    expect(await day('2026-08-03')).toEqual({ debit: '70.2500', credit: '0.0000', n: 1 });
    // at the approval threshold the posting is rolled back to a savepoint and only submitted
    const big = await draft('2026-08-04', '100000');
    expect((await owner.post(`/api/v1/accounting/journals/${big}/actions/post`)).json().state).toBe('pending_approval');
    expect(await day('2026-08-04')).toBeUndefined();
    expect(await mismatches()).toEqual([]);
  });

  it('a reversal adds its mirror on its own date and leaves the original day unchanged', async () => {
    const id = await book('2026-08-05', '40');
    const r = await owner.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'Wrong amount', date: '2026-08-06' });
    expect(r.statusCode, r.body).toBe(200);
    expect(await day('2026-08-05')).toEqual({ debit: '40.0000', credit: '0.0000', n: 1 });
    expect(await day('2026-08-06')).toEqual({ debit: '0.0000', credit: '40.0000', n: 1 });
    const total = async (q: string) => (await owner.get(`/api/v1/accounting/journals?from=2026-08-05&to=2026-08-06${q}`)).json().total;
    expect([await total(''), await total('&state=posted'), await total('&state=reversed'), await total('&type=RV'), await total('&state=draft')]).toEqual([2, 1, 1, 1, 0]);
    expect(await mismatches()).toEqual([]);
  });

  it('parallel postings on the same accounts, also in opposite directions, neither deadlock nor lose an amount', async () => {
    const ids = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? draft('2026-08-07', '1.01') : draft('2026-08-07', '1.01', '3100', '1110'))));
    const res = await Promise.all(ids.map((id) => owner.post(`/api/v1/accounting/journals/${id}/actions/post`)));
    expect(res.map((r) => r.statusCode)).toEqual(ids.map(() => 200));
    expect(await day('2026-08-07')).toEqual({ debit: '12.1200', credit: '12.1200', n: 24 });
    expect(await mismatches()).toEqual([]);
  });

  it('two transactions that each book several journals in opposite order both commit', async () => {
    const s = await scope();
    const [a, b, c, d] = await Promise.all([draft('2026-08-10', '3', '1110', '3100'), draft('2026-08-11', '3', '1120', '3100'), draft('2026-08-11', '5', '1120', '3100'), draft('2026-08-10', '5', '1110', '3100')]);
    const both = (x: string, y: string) => withScope(env.pool, s, async (cl) => {
      await cl.query('SELECT voucher_no FROM ledger_post($1)', [x]);
      await cl.query('SELECT pg_sleep(0.05)');
      await cl.query('SELECT voucher_no FROM ledger_post($1)', [y]);
    });
    await Promise.all([both(a, b), both(c, d)]);
    expect([(await day('2026-08-10')).debit, (await day('2026-08-11', '1120')).debit]).toEqual(['8.0000', '8.0000']);
    expect(await mismatches()).toEqual([]);
  });

  it('the API role cannot change the totals, sees only its company, and a booking without scope cannot commit', async () => {
    const s = await scope();
    for (const sql of ['UPDATE account_daily_balances SET debit_base = 0', 'DELETE FROM account_daily_balances', 'UPDATE journal_daily_counts SET booked = 0',
      "INSERT INTO journal_daily_counts VALUES (current_tenant(), current_company(), '2026-08-01', 'JV', 1, 0)"]) {
      await expect(withScope(env.pool, s, (c) => c.query(sql)), sql).rejects.toMatchObject({ code: '42501' });
    }
    const other = await env.admin.query('SELECT id FROM app.companies WHERE tenant_id = $1 AND id <> $2 LIMIT 1', [s.tenantId, s.companyId]);
    const seen = await withScope(env.pool, { ...s, companyId: other.rows[0].id }, (c) => c.query('SELECT 1 FROM account_daily_balances WHERE company_id = $1', [s.companyId]));
    expect(seen.rowCount).toBe(0);
    const id = await draft('2026-08-12', '9');
    await expect(withScope(env.pool, s, async (c) => {
      await c.query('SELECT voucher_no FROM ledger_post($1)', [id]);
      await c.query("SELECT set_config('app.company_id', '', true)");
    })).rejects.toThrow();
    expect((await owner.get(`/api/v1/accounting/journals/${id}`)).json().state).toBe('draft');
  });

  it('reconcile reports totals that were tampered with', async () => {
    await env.admin.query("UPDATE app.account_daily_balances SET debit_base = debit_base + 1 WHERE company_id = $1 AND journal_date = '2026-08-07' AND account_id = $2", [env.ids.DDL, acc['1110']]);
    await env.admin.query("UPDATE app.journal_daily_counts SET booked = booked + 1 WHERE company_id = $1 AND journal_date = '2026-08-07'", [env.ids.DDL]);
    expect((await mismatches()).map((x: { check: string }) => x.check)).toEqual(['daily_balance_mismatch', 'daily_count_mismatch']);
    await env.admin.query("UPDATE app.account_daily_balances SET debit_base = debit_base - 1 WHERE company_id = $1 AND journal_date = '2026-08-07' AND account_id = $2", [env.ids.DDL, acc['1110']]);
    await env.admin.query("UPDATE app.journal_daily_counts SET booked = booked - 1 WHERE company_id = $1 AND journal_date = '2026-08-07'", [env.ids.DDL]);
    expect(await mismatches()).toEqual([]);
  });
});

describe('general ledger pages', () => {
  it('every page size, offset and start date gives the same rows and running balances as one full read', async () => {
    const gl = async (q: string) => (await owner.get(`/api/v1/accounting/general-ledger?accountId=${acc['1110']}${q}`)).json();
    const full = await gl('&limit=500');
    expect(full.items.length).toBe(full.total);
    expect(full.total).toBeGreaterThan(25);
    expect(Number(full.items.at(-1).balance)).toBe(Number(full.closing));
    for (const limit of [1, 7, 10]) {
      const rows = [];
      for (let offset = 0; offset < full.total; offset += limit) rows.push(...(await gl(`&limit=${limit}&offset=${offset}`)).items);
      expect(rows).toEqual(full.items);
    }
    const from = await gl('&from=2026-08-07&limit=5&offset=3');
    const start = full.items.findIndex((r: { date: string }) => r.date >= '2026-08-07');
    expect(from.items).toEqual(full.items.slice(start + 3, start + 8));
    expect(Number(from.opening)).toBe(Number(full.items[start - 1].balance));
    expect(await gl('&offset=9999')).toMatchObject({ items: [], total: full.total, closing: full.closing });
  });
});

describe('database restart', () => {
  it('a dropped idle or checked-out connection is reported, not fatal, and the next request works', async () => {
    const lost: string[] = [];
    const pool = createPool({ connectionString: env.config.databaseUrl, max: 2 }, (e) => lost.push(e.message));
    const kill = (pid: number) => env.admin.query('SELECT pg_terminate_backend($1)', [pid]);
    const pid = async (c: pg.PoolClient) => (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p as number;
    const busy = await pool.connect();
    const idle = await pool.connect();
    const pids = [await pid(busy), await pid(idle)];
    idle.release();
    for (const p of pids) await kill(p);
    await expect.poll(() => lost.length).toBeGreaterThanOrEqual(2);
    const e = await busy.query('SELECT 1').catch((x: Error) => x);
    expect(isConnectionError(e), String(e)).toBe(true);
    busy.release();
    expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    // a query that was running when the connection was cut
    const running = pool.query('SELECT pg_sleep(10), pg_backend_pid()').catch((x: Error) => x);
    await expect.poll(async () => (await env.admin.query("SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(10)%' AND state = 'active' AND pid <> pg_backend_pid()")).rowCount).toBe(1);
    await kill((await env.admin.query("SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(10)%' AND state = 'active'")).rows[0].pid);
    expect(isConnectionError(await running)).toBe(true);
    await pool.end();
  });

  it('while the database is down the API answers 503 with a retry hint', async () => {
    const pool = createPool({ connectionString: 'postgres://rar_app:x@127.0.0.1:1/none', max: 1 }, () => {});
    const app = await buildApp(pool, env.config);
    const r = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(r.statusCode).toBe(503);
    expect(r.json().code).toBe('database_unavailable');
    expect(r.headers['retry-after']).toBe('2');
    await app.close();
    await pool.end();
  });
});
