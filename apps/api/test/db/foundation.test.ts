// Integration tests against a real, disposable PostgreSQL database. Synthetic data only.
// TEST_MIGRATION_DATABASE_URL must point at a throwaway database: the suite drops schema "app".
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { migrate, resetDatabase, seed } from '@rar/db';
import { buildApp } from '../../src/app.ts';
import { withScope } from '../../src/db.ts';

process.env.NODE_ENV = 'test';
const adminUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rar_saas_test';
// rar_app is a cluster-level role shared by every database on the server, so reuse the dev password.
const appPassword = process.env.APP_DB_PASSWORD ?? 'rar_app_dev_only';
const appUrl = (() => { const u = new URL(adminUrl); u.username = 'rar_app'; u.password = appPassword; return u.toString(); })();
// Seed users get a fresh random password per run, so no credential literal lives in the repo.
const PASSWORD = `T-${randomBytes(12).toString('base64url')}`;

let pool: pg.Pool, admin: pg.Client, app: FastifyInstance;
const ids: Record<string, string> = {};

beforeAll(async () => {
  await resetDatabase(adminUrl);
  await migrate(adminUrl, appPassword, () => {});
  await seed(adminUrl, PASSWORD);
  admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  for (const r of (await admin.query('SELECT id, slug FROM app.tenants')).rows) ids[r.slug] = r.id;
  for (const r of (await admin.query('SELECT id, code FROM app.companies')).rows) ids[r.code] = r.id;
  for (const r of (await admin.query('SELECT id, email FROM app.users')).rows) ids[r.email] = r.id;
  pool = new pg.Pool({ connectionString: appUrl, max: 5 });
  app = await buildApp(pool, { databaseUrl: appUrl, port: 0, cookieSecure: false, sessionTtlHours: 1 });
});
afterAll(async () => { await app?.close(); await pool?.end(); await admin?.end(); });

/** Minimal cookie-aware client around fastify.inject. */
async function signIn(email: string, password = PASSWORD) {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  const jar = Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
  const post = (url: string, payload: object, csrf = jar.rar_csrf) =>
    app.inject({ method: 'POST', url, payload, headers: { cookie, ...(csrf ? { 'x-csrf-token': csrf } : {}) } });
  return { res, jar, get, post };
}

describe('database roles and RLS', () => {
  it('app role is not superuser, not owner, NOBYPASSRLS', async () => {
    const r = (await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'rar_app'")).rows[0];
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false });
    const owned = await admin.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname = 'app' AND tableowner = 'rar_app'");
    expect(owned.rows[0].n).toBe(0);
  });

  it('every app table has RLS enabled and forced, except sessions', async () => {
    const r = await admin.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'app'::regnamespace AND relkind = 'r' ORDER BY relname");
    for (const t of r.rows) {
      if (t.relname === 'sessions') continue;
      expect([t.relname, t.relrowsecurity, t.relforcerowsecurity]).toEqual([t.relname, true, true]);
    }
  });

  it('a tenant sees only its own companies, users and audit rows', async () => {
    const rows = await withScope(pool, { userId: ids['retail@demo.example']!, tenantId: ids['sample-retail']! }, async (c) => ({
      companies: (await c.query('SELECT code FROM companies ORDER BY code')).rows.map((r) => r.code),
      users: (await c.query('SELECT email FROM users ORDER BY email')).rows.map((r) => r.email),
      tenants: (await c.query('SELECT slug FROM tenants')).rows.map((r) => r.slug),
    }));
    expect(rows.companies).toEqual(['SRC']);
    expect(rows.tenants).toEqual(['sample-retail']);
    expect(rows.users).not.toContain('viewer@demo.example');
  });

  it('no scope means no tenant rows', async () => {
    const n = await withScope(pool, null, async (c) => (await c.query('SELECT count(*)::int n FROM companies')).rows[0].n);
    expect(n).toBe(0);
  });

  it('WITH CHECK blocks writing audit rows into another tenant', async () => {
    await expect(withScope(pool, { userId: ids['retail@demo.example']!, tenantId: ids['sample-retail']! }, (c) =>
      c.query('INSERT INTO audit_events(tenant_id, action) VALUES ($1, $2)', [ids['demo-distribution'], 'forged']))).rejects.toThrow(/row-level security/);
  });

  it('composite FK blocks a branch that points at another tenant\'s company', async () => {
    await expect(admin.query('INSERT INTO app.branches(tenant_id, company_id, code, name) VALUES ($1,$2,$3,$4)',
      [ids['sample-retail'], ids.DDL, 'X', 'Cross'])).rejects.toThrow(/foreign key/);
  });

  it('audit trail is append-only for the app role', async () => {
    await expect(withScope(pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']! }, (c) =>
      c.query('DELETE FROM audit_events'))).rejects.toThrow(/permission denied/);
  });

  it('app role cannot read password hashes', async () => {
    await expect(withScope(pool, { userId: ids['owner@demo.example']! }, (c) => c.query('SELECT password_hash FROM users'))).rejects.toThrow(/permission denied/);
  });

  it('scope does not leak to the next pooled transaction', async () => {
    await withScope(pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']! }, async () => {});
    const v = await withScope(pool, null, async (c) => (await c.query("SELECT current_setting('app.tenant_id', true) v")).rows[0].v);
    expect(v === '' || v === null).toBe(true);
  });
});

describe('login and session', () => {
  it('rejects a wrong password with a generic message', async () => {
    const { res } = await signIn('owner@demo.example', 'wrong-password-123');
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('invalid_credentials');
    const unknown = await signIn('nobody@demo.example', 'wrong-password-123');
    expect(unknown.res.json().code).toBe('invalid_credentials');
  });

  it('sets an httpOnly session cookie and never returns the token in the body', async () => {
    const { res } = await signIn('owner@demo.example');
    expect(res.statusCode).toBe(200);
    const sessionCookie = res.cookies.find((c) => c.name === 'rar_session')!;
    expect(sessionCookie.httpOnly).toBe(true);
    expect(sessionCookie.sameSite).toBe('Lax');
    expect(res.body).not.toContain(sessionCookie.value);
    expect(res.json().workspaces.map((w: { companyCode: string }) => w.companyCode).sort()).toEqual(['DDL', 'DMF', 'SRC']);
    expect(res.json().context).toBeNull();
  });

  it('auto-selects the only workspace for single-company users', async () => {
    const { res } = await signIn('viewer@demo.example');
    expect(res.json().context.companyCode).toBe('DDL');
  });

  it('requires sign-in for workspace routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/navigation' });
    expect(res.statusCode).toBe(401);
  });

  it('requires a CSRF token on state-changing requests', async () => {
    const s = await signIn('owner@demo.example');
    const res = await s.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DDL }, '');
    expect(res.statusCode).toBe(403);
  });

  it('logout revokes the session server-side', async () => {
    const s = await signIn('viewer@demo.example');
    expect((await s.post('/api/v1/auth/logout', {})).statusCode).toBe(204);
    expect((await s.get('/api/v1/session')).statusCode).toBe(401);
  });

  it('rate-limits repeated failed logins', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await signIn('retail@demo.example', 'not-the-password')).res.statusCode;
    expect(last).toBe(429);
  });
});

describe('multi-company workspace', () => {
  it('switches between companies and tenants the user belongs to', async () => {
    const s = await signIn('owner@demo.example');
    const a = await s.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DMF });
    expect(a.statusCode).toBe(200);
    expect(a.json().context.companyCode).toBe('DMF');
    const b = await s.post('/api/v1/session/context', { tenantId: ids['sample-retail'], companyId: ids.SRC });
    expect(b.json().context.tenantSlug).toBe('sample-retail');
  });

  it('refuses a company outside the membership scope, and a mismatched tenant/company pair', async () => {
    const s = await signIn('viewer@demo.example');
    expect((await s.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DMF })).statusCode).toBe(403);
    expect((await s.post('/api/v1/session/context', { tenantId: ids['sample-retail'], companyId: ids.SRC })).statusCode).toBe(403);
    const owner = await signIn('owner@demo.example');
    expect((await owner.post('/api/v1/session/context', { tenantId: ids['sample-retail'], companyId: ids.DDL })).statusCode).toBe(403);
  });

  it('audits the context switch in the target tenant', async () => {
    const r = await admin.query("SELECT count(*)::int n FROM app.audit_events WHERE action = 'session.context.switch' AND tenant_id = $1", [ids['sample-retail']]);
    expect(r.rows[0].n).toBeGreaterThan(0);
  });

  it('removing a membership scope cuts access on the next request', async () => {
    const s = await signIn('owner@demo.example');
    await s.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DMF });
    expect((await s.get('/api/v1/navigation')).statusCode).toBe(200);
    const m = (await admin.query('SELECT id FROM app.memberships WHERE tenant_id = $1 AND user_id = $2', [ids['demo-distribution'], ids['owner@demo.example']])).rows[0].id;
    await admin.query('DELETE FROM app.membership_scopes WHERE membership_id = $1 AND company_id = $2', [m, ids.DMF]);
    try {
      expect((await s.get('/api/v1/navigation')).statusCode).toBe(403);
    } finally {
      await admin.query('INSERT INTO app.membership_scopes(tenant_id, membership_id, company_id) VALUES ($1,$2,$3)', [ids['demo-distribution'], m, ids.DMF]);
    }
  });
});

describe('navigation and dashboard', () => {
  it('navigation is filtered by role', async () => {
    const owner = await signIn('owner@demo.example');
    await owner.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DDL });
    const viewer = await signIn('viewer@demo.example');
    const ownerNav = (await owner.get('/api/v1/navigation')).json().modules;
    const viewerNav = (await viewer.get('/api/v1/navigation')).json().modules;
    expect(ownerNav.length).toBe(29);
    expect(viewerNav.map((m: { id: string }) => m.id)).toEqual(['M01']);
    expect(viewerNav[0].items.map((i: { route: string }) => i.route)).toEqual(['/command-center/executive-overview', '/command-center/personal-workspace']);
  });

  it('dashboard metrics are real counts scoped to the selected company', async () => {
    const s = await signIn('owner@demo.example');
    await s.post('/api/v1/session/context', { tenantId: ids['demo-distribution'], companyId: ids.DDL });
    const body = (await s.get('/api/v1/dashboards/executive-overview/metrics')).json();
    const m = Object.fromEntries(body.metrics.map((x: { key: string; value: number }) => [x.key, x.value]));
    expect(body.company.code).toBe('DDL');
    expect(m).toMatchObject({ companies: 2, branches: 2, members: 2 });
    expect(body.recent.every((r: { actor: string }) => typeof r.actor === 'string')).toBe(true);
    await s.post('/api/v1/session/context', { tenantId: ids['sample-retail'], companyId: ids.SRC });
    const retail = (await s.get('/api/v1/dashboards/executive-overview/metrics')).json();
    expect(retail.company.code).toBe('SRC');
    expect(Object.fromEntries(retail.metrics.map((x: { key: string; value: number }) => [x.key, x.value]))).toMatchObject({ companies: 1, branches: 1, members: 2 });
    expect(retail.roles.map((r: { code: string }) => r.code)).toEqual(['accountant']);
  });

  it('dashboard denies roles without the permission and audits the denial', async () => {
    const flip = (effect: string) => admin.query("UPDATE app.role_permissions rp SET effect = $2 FROM app.roles r WHERE r.tenant_id = rp.tenant_id AND r.id = rp.role_id AND r.tenant_id = $1 AND r.code = 'viewer' AND rp.permission = 'command-center.executive-overview.read'", [ids['demo-distribution'], effect]);
    await flip('deny');
    try {
      const v = await signIn('viewer@demo.example');
      expect((await v.get('/api/v1/dashboards/executive-overview/metrics')).statusCode).toBe(403);
      const denied = await admin.query("SELECT count(*)::int n FROM app.audit_events WHERE action = 'dashboard.read' AND outcome = 'denied'");
      expect(denied.rows[0].n).toBeGreaterThan(0);
    } finally {
      await flip('allow');
    }
  });

  it('API errors are problem+json and never include stack traces', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).not.toMatch(/at .*\.ts:\d+/);
  });
});
