// S130 (settings, templates, modules, search, notifications), S140 (audit chain, approval state machine)
// and API security regression. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupDb, type Env } from './helpers.ts';

let env: Env;
beforeAll(async () => { env = await setupDb(); });
afterAll(async () => { await env?.close(); });
const ddl = async (email: string) => { const c = await env.signIn(email); await c.enter('DDL'); return c; };

describe('company settings', () => {
  it('requires If-Match, rejects stale versions, validates input and audits a before/after diff', async () => {
    const owner = await ddl('owner@demo.example');
    const get = await owner.get('/api/v1/company/settings');
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ code: 'DDL', canEdit: true });
    const v = get.json().version;
    expect((await owner.patch('/api/v1/company/settings', { tradeName: 'Demo' })).statusCode).toBe(428);
    expect((await owner.patch('/api/v1/company/settings', { timezone: 'Mars/Base' }, { 'if-match': `"${v}"` })).statusCode).toBe(400);
    expect((await owner.patch('/api/v1/company/settings', { fiscalYearStartMonth: 13 }, { 'if-match': `"${v}"` })).statusCode).toBe(400);
    const ok = await owner.patch('/api/v1/company/settings', { tradeName: 'Demo Trade', locale: 'bn', timezone: 'Asia/Dhaka' }, { 'if-match': `"${v}"` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers.etag).toBe(`"${v + 1}"`);
    expect((await owner.patch('/api/v1/company/settings', { tradeName: 'Lost update' }, { 'if-match': `"${v}"` })).statusCode).toBe(412);
    const a = (await env.admin.query("SELECT detail FROM app.audit_events WHERE action = 'company.settings.update' ORDER BY seq DESC LIMIT 1")).rows[0].detail;
    expect(a.changed.tradeName).toEqual({ from: null, to: 'Demo Trade' });
    expect(a.changed.locale).toEqual({ from: 'en', to: 'bn' });
  });

  it('users without the permission can neither read nor change settings, and the change never reaches another company', async () => {
    const viewer = await env.signIn('viewer@demo.example');
    expect((await viewer.get('/api/v1/company/settings')).statusCode).toBe(403);
    expect((await viewer.patch('/api/v1/company/settings', { tradeName: 'x' }, { 'if-match': '"1"' })).statusCode).toBe(403);
    const dmf = (await env.admin.query("SELECT trade_name FROM app.companies WHERE code = 'DMF'")).rows[0].trade_name;
    expect(dmf).toBeNull();
  });

  it('branches are created per company and duplicates are refused', async () => {
    const owner = await ddl('owner@demo.example');
    expect((await owner.post('/api/v1/branches', { code: 'ctg', name: 'Bad code' })).statusCode).toBe(400);
    expect((await owner.post('/api/v1/branches', { code: 'SYL', name: 'Sylhet' })).statusCode).toBe(201);
    expect((await owner.post('/api/v1/branches', { code: 'SYL', name: 'Again' })).json().code).toBe('duplicate_code');
    await owner.enter('DMF');
    expect((await owner.get('/api/v1/branches')).json().items.some((b: { code: string }) => b.code === 'SYL')).toBe(false);
  });
});

describe('templates and module entitlements', () => {
  it('lists templates and marks the applied one', async () => {
    const owner = await ddl('owner@demo.example');
    const t = (await owner.get('/api/v1/business-templates')).json();
    expect(t.items.find((x: { applied: boolean }) => x.applied).id).toBe('distribution');
  });

  it('enforces the dependency graph in both directions and keeps core modules on', async () => {
    const owner = await ddl('owner@demo.example');
    const missing = await owner.post('/api/v1/modules/M04/actions/enable');
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toMatchObject({ code: 'missing_dependencies', detail: 'M27' });
    const deps = await owner.post('/api/v1/modules/M05/actions/disable');
    expect(deps.json().code).toBe('has_dependents');
    expect((await owner.post('/api/v1/modules/M01/actions/disable')).json().code).toBe('core_module');
    expect((await owner.post('/api/v1/modules/M30/actions/enable')).statusCode).toBe(404);
    expect((await owner.post('/api/v1/modules/M27/actions/enable')).json().enabled).toBe(true);
    expect((await owner.post('/api/v1/modules/M04/actions/enable')).json().enabled).toBe(true);
  });

  it('disabling a module removes it from navigation and blocks its routes', async () => {
    const owner = await ddl('owner@demo.example');
    expect((await owner.post('/api/v1/modules/M04/actions/disable')).statusCode).toBe(200);
    expect((await owner.post('/api/v1/modules/M26/actions/disable')).statusCode).toBe(200);
    const nav = (await owner.get('/api/v1/navigation')).json();
    expect(JSON.stringify(nav)).not.toContain('/documents/');
    const files = await owner.get('/api/v1/files');
    expect(files.statusCode).toBe(403);
    
    expect((await owner.post('/api/v1/modules/M26/actions/enable')).statusCode).toBe(200);
    expect((await owner.get('/api/v1/files')).statusCode).toBe(200);
  });

  it('applying a template only adds modules and is recorded on the company', async () => {
    const retail = await env.signIn('retail@demo.example');
    const r = await retail.post('/api/v1/company/actions/apply-template', { template: 'services' });
    expect(r.statusCode).toBe(200);
    expect(r.json().enabledModules).toEqual(expect.arrayContaining(['M17', 'M18', 'M19', 'M24']));
    const row = (await env.admin.query("SELECT business_template FROM app.companies WHERE code = 'SRC'")).rows[0];
    expect(row.business_template).toBe('services');
    const stillOn = (await env.admin.query("SELECT count(*)::int n FROM app.module_entitlements WHERE tenant_id = $1 AND module_id = 'M20' AND enabled", [env.ids['sample-retail']])).rows[0].n;
    expect(stillOn).toBe(1);
  });
});

describe('screens that list data', () => {
  it('members, roles, invitations, approvals, modules and audit lists load for an owner', async () => {
    const owner = await ddl('owner@demo.example');
    for (const url of ['/api/v1/members', '/api/v1/roles', '/api/v1/invitations', '/api/v1/approvals?state=all', '/api/v1/modules', '/api/v1/audit-events', '/api/v1/business-templates', '/api/v1/branches', '/api/v1/files', '/api/v1/notifications', '/api/v1/me/sessions']) {
      const r = await owner.get(url);
      expect(r.statusCode, url).toBe(200);
    }
    const members = (await owner.get('/api/v1/members')).json();
    expect(members.items.find((m: { you: boolean }) => m.you).roles.map((r: { name: string }) => r.name)).toContain('Owner');
  });
});

describe('global search and notification center', () => {
  it('returns only what the user may see, and treats wildcards as text', async () => {
    const owner = await ddl('owner@demo.example');
    const r = (await owner.get('/api/v1/search?q=demo')).json();
    const types = new Set(r.results.map((x: { type: string }) => x.type));
    expect(types.has('person')).toBe(true);
    expect(r.results.some((x: { subtitle?: string }) => x.subtitle === 'retail@demo.example')).toBe(false); // other tenant
    expect((await owner.get('/api/v1/search?q=%25')).json().results.filter((x: { type: string }) => x.type === 'person')).toHaveLength(0);
    expect((await owner.get(`/api/v1/search?q=${encodeURIComponent("' OR 1=1 --")}`)).statusCode).toBe(200);
    expect((await owner.get('/api/v1/search?q=')).statusCode).toBe(400);
    const viewer = await env.signIn('viewer@demo.example');
    expect((await viewer.get('/api/v1/search?q=demo')).json().results.some((x: { type: string }) => x.type === 'person')).toBe(false);
  });

  it('shows each user only their own notifications and marks them read', async () => {
    const [owner, admin] = [env.ids['owner@demo.example'], env.ids['admin@demo.example']];
    await env.admin.query(`INSERT INTO app.notifications (tenant_id, company_id, user_id, kind, title) VALUES
      ($1, $2, $3, 'test', 'For owner'), ($1, $2, $4, 'test', 'For admin'), ($1, $5, $3, 'test', 'Owner in DMF')`,
      [env.ids['demo-distribution'], env.ids.DDL, owner, admin, env.ids.DMF]);
    const s = await ddl('owner@demo.example');
    const list = (await s.get('/api/v1/notifications')).json();
    expect(list.items.map((n: { title: string }) => n.title)).toEqual(['For owner']);
    expect(list.unread).toBe(1);
    const adminNote = (await env.admin.query("SELECT id FROM app.notifications WHERE title = 'For admin'")).rows[0].id;
    expect((await s.post(`/api/v1/notifications/${adminNote}/actions/read`)).statusCode).toBe(404);
    expect((await s.post('/api/v1/notifications/actions/read-all')).json().marked).toBe(1);
    expect((await s.get('/api/v1/notifications?unread=1')).json().items).toHaveLength(0);
    expect((await env.admin.query("SELECT read_at FROM app.notifications WHERE title = 'Owner in DMF'")).rows[0].read_at).toBeNull();
  });
});

describe('S140 audit chain and approval state machine', () => {
  it('the audit chain verifies, and detects tampering even by the table owner', async () => {
    const owner = await ddl('owner@demo.example');
    const ok = (await owner.get('/api/v1/audit-events/verify')).json();
    expect(ok.intact).toBe(true);
    expect(ok.checked).toBeGreaterThan(3);
    await expect(env.pool.query("UPDATE app.audit_events SET action = 'x'")).rejects.toThrow(/permission denied/);
    const victim = (await env.admin.query('SELECT seq FROM app.audit_events WHERE tenant_id = $1 AND seq = 2', [env.ids['demo-distribution']])).rows[0].seq;
    await env.admin.query("UPDATE app.audit_events SET target = 'forged' WHERE tenant_id = $1 AND seq = $2", [env.ids['demo-distribution'], victim]);
    const bad = (await owner.get('/api/v1/audit-events/verify')).json();
    expect(bad).toMatchObject({ intact: false, firstBroken: 2 });
    // another tenant's chain is unaffected
    const retail = await env.signIn('retail@demo.example');
    expect((await retail.get('/api/v1/audit-events/verify')).json().intact).toBe(true);
  });

  it('approval requests only move along allowed transitions', async () => {
    const t = env.ids['demo-distribution'];
    const id = (await env.admin.query(`INSERT INTO app.approval_requests (tenant_id, company_id, kind, target, summary, payload, payload_digest, requested_by, required_approvals, approver_permission, expires_at)
      VALUES ($1, $2, 'test.noop', 'test:1', 'state machine check', '{}', repeat('0', 64), $3, 1, 'access.roles.approve', now() + interval '1 day') RETURNING id`,
      [t, env.ids.DDL, env.ids['admin@demo.example']])).rows[0].id;
    await expect(env.admin.query("UPDATE app.approval_requests SET state = 'executed' WHERE id = $1", [id])).rejects.toThrow(/APPROVAL_BAD_TRANSITION/);
    await env.admin.query("UPDATE app.approval_requests SET state = 'cancelled' WHERE id = $1", [id]);
    await expect(env.admin.query("UPDATE app.approval_requests SET state = 'pending' WHERE id = $1", [id])).rejects.toThrow(/APPROVAL_BAD_TRANSITION/);
  });
});

describe('API security regression', () => {
  it('sends security headers and never caches API responses', async () => {
    const r = await env.app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('rejects writes without the CSRF token and with a forged one', async () => {
    const s = await ddl('owner@demo.example');
    const cookie = Object.entries(s.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const noCsrf = await env.app.inject({ method: 'POST', url: '/api/v1/branches', payload: { code: 'X1', name: 'x' }, headers: { cookie, 'x-rar-company': s.company! } });
    expect(noCsrf.statusCode).toBe(403);
    const forged = await env.app.inject({ method: 'POST', url: '/api/v1/branches', payload: { code: 'X1', name: 'x' }, headers: { cookie, 'x-csrf-token': 'forged', 'x-rar-company': s.company! } });
    expect(forged.statusCode).toBe(403);
  });

  it('errors are problem+json without stack traces or SQL', async () => {
    const s = await ddl('owner@demo.example');
    const r = await s.get('/api/v1/jobs/not-a-uuid');
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.body).not.toMatch(/at .*\.ts|SELECT .* FROM|stack/i);
    const big = await s.raw('POST', '/api/v1/branches', '{"code":', { 'content-type': 'application/json' });
    expect(big.statusCode).toBe(400);
    expect(big.body).not.toMatch(/stack/i);
  });

  it('a session cookie from one user cannot be used with another company id header to cross tenants', async () => {
    const s = await ddl('owner@demo.example');
    s.company = env.ids.SRC!; // owner is only an accountant there, and has no context there
    const r = await s.get('/api/v1/company/settings');
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('context_changed');
  });
});
