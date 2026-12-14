// S002 real PostgreSQL validation. Synthetic data only; never point at a production database.
// ADMIN_DATABASE_URL: superuser on a disposable database (creates schema "spike" and two roles).
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const adminUrl = process.env.ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rar_spike';
const appSecret = randomBytes(18).toString('base64url'); // fresh per run, never stored
const appUrl = (() => { const u = new URL(adminUrl); u.username = 'rar_spike_app'; u.password = appSecret; return u.toString(); })();

const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
await admin.query(`ALTER ROLE rar_spike_app PASSWORD ${admin.escapeLiteral(appSecret)}`);
const pool = new pg.Pool({ connectionString: appUrl, max: 20 });

const T1 = { tenant: 'T1', company: 'C1' }, T2 = { tenant: 'T2', company: 'C2' };
async function inScope(scope, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (scope) await c.query("SELECT set_config('app.tenant_id',$1,true), set_config('app.company_id',$2,true)", [scope.tenant, scope.company]);
    await c.query('SET LOCAL search_path = spike');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const lines = (pairs) => JSON.stringify(pairs.map(([account, amount]) => ({ account, amount: String(amount) })));
const post = (scope, source, pairs, stock = 0) => inScope(scope, async (c) => (await c.query('SELECT post_entry($1,$2::jsonb,$3) r', [source, lines(pairs), stock])).rows[0].r);
const bal = (scope, account) => inScope(scope, async (c) => BigInt((await c.query('SELECT coalesce(sum(balance_minor),0) b FROM account_balance WHERE account=$1', [account])).rows[0].b));
const qty = (scope) => inScope(scope, async (c) => BigInt((await c.query('SELECT coalesce(sum(quantity),0) q FROM stock_balance')).rows[0].q));
const entries = (scope) => inScope(scope, async (c) => Number((await c.query('SELECT count(*) n FROM journal_entry')).rows[0].n));
const fails = async (p, msg) => { try { await p; return false; } catch (e) { return e.message === msg ? true : (() => { throw e; })(); } };

const results = [];
async function check(name, fn) {
  const t = Date.now();
  try { if ((await fn()) !== true) throw new Error('assertion false'); results.push({ name, status: 'PASS', ms: Date.now() - t }); }
  catch (e) { results.push({ name, status: 'FAIL', reason: String(e.message ?? e) }); }
}

// Same fixture as accounting-spike.mjs (minor units: 100 = BDT 1.00).
await check('App role is not owner, not superuser, NOBYPASSRLS', async () => {
  const r = (await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='rar_spike_app'")).rows[0];
  const owns = (await admin.query("SELECT count(*) n FROM pg_tables WHERE schemaname='spike' AND tableowner='rar_spike_app'")).rows[0].n;
  return r.rolsuper === false && r.rolbypassrls === false && owns === '0';
});
await check('Opening and purchase receipts/bill', async () => {
  for (const [s, l, q] of [['opening', [['Cash', 1000000], ['Equity', -1000000]]], ['grn', [['Inventory', 500000], ['GRNI', -500000]], 100], ['bill', [['GRNI', 500000], ['AP', -500000]]]]) await post(T1, s, l, q ?? 0);
  return (await bal(T1, 'GRNI')) === 0n && (await bal(T1, 'AP')) === -500000n && (await qty(T1)) === 100n;
});
await check('Ship, invoice, collect, pay and reconcile', async () => {
  await post(T1, 'ship', [['COGS', 100000], ['Inventory', -100000]], -20);
  await post(T1, 'invoice', [['AR', 160000], ['Revenue', -160000]]);
  await post(T1, 'collect', [['Cash', 100000], ['AR', -100000]]);
  await post(T1, 'pay', [['AP', 200000], ['Cash', -200000]]);
  return (await bal(T1, 'Cash')) === 900000n && (await bal(T1, 'AR')) === 60000n && (await bal(T1, 'AP')) === -300000n && (await bal(T1, 'Inventory')) === 400000n && (await qty(T1)) === 80n;
});
await check('Retry exact command has no side effects', async () => {
  const n = await entries(T1);
  return (await post(T1, 'pay', [['AP', 200000], ['Cash', -200000]])) === 'duplicate' && (await entries(T1)) === n && (await bal(T1, 'Cash')) === 900000n;
});
await check('Same source changed payload rejected', () => fails(post(T1, 'pay', [['AP', 200000], ['Cash', -200000]], 1), 'IDEMPOTENCY'));
await check('Unbalanced journal rejected atomically', async () => {
  const n = await entries(T1);
  return (await fails(post(T1, 'bad', [['Cash', 100], ['AR', -99]]), 'UNBALANCED')) && (await entries(T1)) === n && (await bal(T1, 'Cash')) === 900000n;
});
await check('Single-line journal rejected', () => fails(post(T1, 'single', [['Cash', 100]]), 'UNBALANCED'));
await check('Negative stock rejected without ledger mutation', async () => {
  const n = await entries(T1);
  return (await fails(post(T1, 'oversell', [['COGS', 100], ['Inventory', -100]], -81), 'NEGATIVE_STOCK')) && (await entries(T1)) === n && (await qty(T1)) === 80n && (await bal(T1, 'Inventory')) === 400000n;
});
await check('RLS: other tenant sees zero rows of T1', async () => (await entries(T2)) === 0 && (await bal(T2, 'Cash')) === 0n);
await check('RLS: no scope set returns zero rows and posting denied', async () =>
  (await inScope(null, async (c) => Number((await c.query('SELECT count(*) n FROM journal_line')).rows[0].n))) === 0 && (await fails(post(null, 'x', [['Cash', 1], ['AR', -1]]), 'SCOPE')));
await check('RLS WITH CHECK: direct insert into another tenant denied', () =>
  inScope(T2, (c) => c.query("INSERT INTO journal_entry(tenant_id,company_id,source,fingerprint) VALUES ('T1','C1','forged','x')")).then(() => false, (e) => /row-level security/.test(e.message)));
await check('Composite FK: company of another tenant cannot be referenced', () =>
  inScope({ tenant: 'T2', company: 'C1' }, (c) => c.query("INSERT INTO journal_entry(tenant_id,company_id,source,fingerprint) VALUES ('T2','C1','fk','x')")).then(() => false, (e) => /foreign key/.test(e.message)));
await check('Append-only: app role cannot UPDATE or DELETE ledger lines', async () => {
  const u = await inScope(T1, (c) => c.query("UPDATE journal_line SET amount_minor=1")).then(() => false, (e) => /permission denied/.test(e.message));
  const d = await inScope(T1, (c) => c.query('DELETE FROM journal_entry')).then(() => false, (e) => /permission denied/.test(e.message));
  return u && d;
});
await check('Same source allowed in distinct scope', async () => (await post(T2, 'opening', [['Cash', 100], ['Equity', -100]])) === 'posted' && (await bal(T2, 'Cash')) === 100n && (await bal(T1, 'Cash')) === 900000n);
await check('Pooled connection does not leak scope to next transaction', async () => {
  await inScope(T1, async () => {});
  const leaked = await inScope(null, async (c) => (await c.query("SELECT current_setting('app.tenant_id', true) v")).rows[0].v);
  return leaked === null || leaked === '';
});
await check('Concurrent duplicate posts (20x same source): exactly one posted', async () => {
  const n = await entries(T1);
  const r = await Promise.all(Array.from({ length: 20 }, () => post(T1, 'race-dup', [['Cash', 500], ['AR', -500]])));
  return r.filter((x) => x === 'posted').length === 1 && r.filter((x) => x === 'duplicate').length === 19 && (await entries(T1)) === n + 1;
});
await check('Concurrent oversell (30x -5 against 80 units): stock never negative, exactly 16 succeed', async () => {
  const r = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => post(T1, `race-ship-${i}`, [['COGS', 25000], ['Inventory', -25000]], -5)));
  const ok = r.filter((x) => x.status === 'fulfilled').length;
  const bad = r.filter((x) => x.status === 'rejected' && x.reason.message !== 'NEGATIVE_STOCK').length;
  return ok === 16 && bad === 0 && (await qty(T1)) === 0n && (await bal(T1, 'Inventory')) === 0n;
});
await check('Closed period denies new posting', async () => {
  await admin.query("UPDATE spike.company SET closed=true WHERE tenant_id='T1' AND id='C1'");
  return fails(post(T1, 'late', [['Cash', 100], ['AR', -100]]), 'CLOSED');
});
await check('Trial balance sums to zero per company', async () => {
  const r = await admin.query('SELECT tenant_id, company_id, sum(amount_minor) s FROM spike.journal_line GROUP BY 1,2');
  return r.rows.length === 2 && r.rows.every((x) => x.s === '0');
});

const server = (await admin.query('SHOW server_version')).rows[0].server_version;
await pool.end(); await admin.end();
const evidence = { date: new Date().toISOString(), task: 'S002', environment: `PostgreSQL ${server}; Node ${process.version}`, command: 'npm test (engineering/phase0/pg)', results };
if (process.env.WRITE_EVIDENCE) await writeFile(new URL('./pg-evidence.json', import.meta.url), JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence, null, 2));
if (results.some((x) => x.status !== 'PASS')) process.exitCode = 1;
