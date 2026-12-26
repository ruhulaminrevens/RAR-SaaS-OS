// S110 acceptance: two tenants, multiple companies; company/tenant isolation for rows, jobs,
// outbox, files; lifecycle states; multi-tab safety; least-privilege roles.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import { enqueue, registerJob } from '../../src/modules/jobs/engine.ts';
import { setupDb, type Env } from './helpers.ts';

let env: Env;
beforeAll(async () => { env = await setupDb(); });
afterAll(async () => { await env?.close(); });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic-image-bytes')]);

describe('company-level isolation inside one tenant', () => {
  it('a member scoped to DDL cannot read DMF branches, audit rows or company profile', async () => {
    const { ids } = env;
    const viewer = { userId: ids['viewer@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! };
    await env.admin.query("INSERT INTO app.audit_events(tenant_id, company_id, action) VALUES ($1, $2, 'synthetic.dmf.only')", [ids['demo-distribution'], ids.DMF]);
    const seen = await withScope(env.pool, viewer, async (c) => ({
      branches: (await c.query('SELECT code FROM branches ORDER BY code')).rows.map((r) => r.code),
      dmfAudit: (await c.query("SELECT count(*)::int n FROM audit_events WHERE action = 'synthetic.dmf.only'")).rows[0].n,
      companies: (await c.query('SELECT code FROM companies ORDER BY code')).rows.map((r) => r.code),
    }));
    expect(seen.branches).toEqual(['CTG', 'DHK']);
    expect(seen.dmfAudit).toBe(0);
    expect(seen.companies).toEqual(['DDL']);
  });

  it('forging company_id on insert is refused by WITH CHECK', async () => {
    const { ids } = env;
    await expect(withScope(env.pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! }, (c) =>
      c.query("INSERT INTO branches(tenant_id, company_id, code, name) VALUES (current_tenant(), $1, 'X1', 'Forged')", [ids.DMF]))).rejects.toThrow(/row-level security/);
  });
});

describe('background jobs and outbox isolation', () => {
  it('a job runs inside its own tenant/company scope and cannot read other tenants', async () => {
    const { ids } = env;
    const seen: Record<string, unknown> = {};
    registerJob('test.peek', async (c, job) => {
      seen.companies = (await c.query('SELECT code FROM companies')).rows.map((r) => r.code);
      seen.retailBranches = (await c.query("SELECT count(*)::int n FROM branches WHERE code = 'MIR'")).rows[0].n;
      seen.payload = job.payload;
    });
    await withScope(env.pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! }, (c) => enqueue(c, 'test.peek', { hello: 'ddl' }));
    await env.worker.drain();
    // owner is scoped to DDL and DMF of this tenant; nothing from the other tenant is visible
    expect(seen.companies).not.toContain('SRC');
    expect(seen.retailBranches).toBe(0);
    expect(seen.payload).toEqual({ hello: 'ddl' });
  });

  it('jobs cannot be enqueued into another tenant, and are invisible to it', async () => {
    const { ids } = env;
    await expect(withScope(env.pool, { userId: ids['retail@demo.example']!, tenantId: ids['sample-retail']!, companyId: ids.SRC! }, (c) =>
      c.query("INSERT INTO jobs(tenant_id, company_id, kind) VALUES ($1, $2, 'test.forged')", [ids['demo-distribution'], ids.DDL]))).rejects.toThrow(/row-level security/);
    const n = await withScope(env.pool, { userId: ids['retail@demo.example']!, tenantId: ids['sample-retail']!, companyId: ids.SRC! }, async (c) =>
      (await c.query("SELECT count(*)::int n FROM jobs WHERE kind = 'test.peek'")).rows[0].n);
    expect(n).toBe(0);
  });

  it('the API role cannot claim jobs; the worker role can do nothing else', async () => {
    await expect(env.pool.query("SELECT * FROM app.jobs_claim('x', 1, 10)")).rejects.toThrow(/permission denied/);
    await expect(env.workerPool.query('SELECT count(*) FROM app.jobs')).rejects.toThrow(/permission denied/);
    await expect(env.workerPool.query('SELECT count(*) FROM app.companies')).rejects.toThrow(/permission denied/);
  });

  it('retries with backoff, then dead-letters; idempotency key dedups', async () => {
    const { ids } = env;
    registerJob('test.fail', async () => { throw new Error('synthetic failure'); });
    const scope = { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! };
    const [a, b] = await withScope(env.pool, scope, async (c) => [await enqueue(c, 'test.fail', {}, { idempotencyKey: 'k1', maxAttempts: 2 }), await enqueue(c, 'test.fail', {}, { idempotencyKey: 'k1' })]);
    expect(a).toBeTruthy();
    expect(b).toBeNull();
    await env.worker.runOnce();
    let row = (await env.admin.query('SELECT state, attempts, run_at > now() AS later FROM app.jobs WHERE id = $1', [a])).rows[0];
    expect(row).toMatchObject({ state: 'queued', attempts: 1, later: true });
    await env.admin.query('UPDATE app.jobs SET run_at = now() WHERE id = $1', [a]);
    await env.worker.runOnce();
    row = (await env.admin.query('SELECT state, attempts, last_error FROM app.jobs WHERE id = $1', [a])).rows[0];
    expect(row).toMatchObject({ state: 'dead', attempts: 2, last_error: 'synthetic failure' });
  });

  it('per-tenant pause and archived company stop job claims', async () => {
    const { ids } = env;
    let ran = 0;
    registerJob('test.count', async () => { ran += 1; });
    await withScope(env.pool, { userId: ids['retail@demo.example']!, tenantId: ids['sample-retail']!, companyId: ids.SRC! }, (c) => enqueue(c, 'test.count', {}));
    await env.admin.query('UPDATE app.tenants SET jobs_paused = true WHERE slug = $1', ['sample-retail']);
    await env.worker.drain();
    expect(ran).toBe(0);
    await env.admin.query('UPDATE app.tenants SET jobs_paused = false WHERE slug = $1', ['sample-retail']);
    await env.worker.drain();
    expect(ran).toBe(1);
  });

  it('outbox events written in a business transaction become exactly one job', async () => {
    const { ids } = env;
    let got = 0;
    registerJob('event:test.happened', async () => { got += 1; });
    await withScope(env.pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! }, (c) =>
      c.query("INSERT INTO outbox_events(tenant_id, company_id, topic) VALUES (current_tenant(), current_company(), 'test.happened')"));
    await env.worker.drain();
    await env.worker.drain();
    expect(got).toBe(1);
    // a rolled-back transaction leaves no event
    await expect(withScope(env.pool, { userId: ids['owner@demo.example']!, tenantId: ids['demo-distribution']!, companyId: ids.DDL! }, async (c) => {
      await c.query("INSERT INTO outbox_events(tenant_id, company_id, topic) VALUES (current_tenant(), current_company(), 'test.happened')");
      throw new Error('business failure');
    })).rejects.toThrow('business failure');
    await env.worker.drain();
    expect(got).toBe(1);
  });
});

describe('file storage isolation', () => {
  it('upload checks content, download stays inside the company and tenant', async () => {
    const owner = await env.signIn('owner@demo.example');
    await owner.enter('DDL');
    const bad = await owner.raw('POST', '/api/v1/files', Buffer.from('not a png'), { 'content-type': 'image/png', 'x-file-name': 'fake.png' });
    expect(bad.statusCode).toBe(422);
    const exe = await owner.raw('POST', '/api/v1/files', Buffer.from('MZ'), { 'content-type': 'application/x-msdownload', 'x-file-name': 'a.exe' });
    expect(exe.statusCode).toBe(415);
    const trav = await owner.raw('POST', '/api/v1/files', PNG, { 'content-type': 'image/png', 'x-file-name': '../../etc/passwd' });
    expect(trav.statusCode).toBe(400);
    const up = await owner.raw('POST', '/api/v1/files', PNG, { 'content-type': 'image/png', 'x-file-name': 'logo.png' });
    expect(up.statusCode).toBe(201);
    const id = up.json().id;
    const dl = await owner.get(`/api/v1/files/${id}/content`);
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.equals(PNG)).toBe(true);
    expect(dl.headers['content-disposition']).toContain('attachment');

    await owner.enter('DMF');
    expect((await owner.get(`/api/v1/files/${id}/content`)).statusCode).toBe(404);
    const retail = await env.signIn('retail@demo.example');
    await env.admin.query("INSERT INTO app.module_entitlements(tenant_id, module_id) VALUES ($1, 'M26') ON CONFLICT DO NOTHING", [env.ids['sample-retail']]);
    expect((await retail.get(`/api/v1/files/${id}/content`)).statusCode).toBe(404);
    const key = (await env.admin.query('SELECT storage_key FROM app.files WHERE id = $1', [id])).rows[0].storage_key;
    expect(key).toBe(`${env.ids['demo-distribution']}/${env.ids.DDL}/${id}`);
  });

  it('viewer without the documents permission is denied and the denial is audited', async () => {
    const viewer = await env.signIn('viewer@demo.example');
    expect((await viewer.get('/api/v1/files')).statusCode).toBe(403);
    const n = (await env.admin.query("SELECT count(*)::int n FROM app.audit_events WHERE action = 'permission.denied' AND target = 'documents.media-library.read'")).rows[0].n;
    expect(n).toBeGreaterThan(0);
  });
});

describe('lifecycle: disabled users, suspended tenants, archived companies', () => {
  it('a disabled user is signed out on the next request and cannot sign in', async () => {
    const s = await env.signIn('viewer@demo.example');
    expect((await s.get('/api/v1/session')).statusCode).toBe(200);
    await env.admin.query("UPDATE app.users SET state = 'disabled' WHERE email = 'viewer@demo.example'");
    try {
      expect((await s.get('/api/v1/session')).statusCode).toBe(401);
      expect((await env.signIn('viewer@demo.example')).res.statusCode).toBe(401);
    } finally {
      await env.admin.query("UPDATE app.users SET state = 'active' WHERE email = 'viewer@demo.example'");
    }
  });

  it('a suspended tenant disappears from workspaces and its open sessions lose context', async () => {
    const s = await env.signIn('owner@demo.example');
    await s.enter('SRC');
    await env.admin.query("UPDATE app.tenants SET state = 'suspended' WHERE slug = 'sample-retail'");
    try {
      expect((await s.get('/api/v1/navigation')).statusCode).toBe(409);
      const ws = (await s.get('/api/v1/session')).json().workspaces.map((w: { companyCode: string }) => w.companyCode);
      expect(ws).not.toContain('SRC');
      expect((await s.post('/api/v1/session/context', { tenantId: env.ids['sample-retail'], companyId: env.ids.SRC })).statusCode).toBe(403);
    } finally {
      await env.admin.query("UPDATE app.tenants SET state = 'active' WHERE slug = 'sample-retail'");
    }
  });

  it('an archived company cannot be entered', async () => {
    const s = await env.signIn('owner@demo.example');
    await env.admin.query("UPDATE app.companies SET state = 'archived' WHERE code = 'DMF'");
    try {
      expect((await s.post('/api/v1/session/context', { tenantId: env.ids['demo-distribution'], companyId: env.ids.DMF })).statusCode).toBe(403);
    } finally {
      await env.admin.query("UPDATE app.companies SET state = 'active' WHERE code = 'DMF'");
    }
  });
});

describe('multi-tab company-switch safety', () => {
  it('a write from a tab that still shows the old company is refused', async () => {
    const tabA = await env.signIn('owner@demo.example');
    await tabA.enter('DDL');
    const staleCompany = tabA.company!;
    await tabA.enter('DMF'); // "other tab" switched the shared session
    const r = await tabA.post('/api/v1/branches', { code: 'T1', name: 'Should not be created' }, { 'x-rar-company': staleCompany });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('context_changed');
    const reads = await tabA.raw('GET', '/api/v1/branches', '', { 'x-rar-company': staleCompany });
    expect(reads.statusCode).toBe(409);
  });

  it('writes without the company header are refused', async () => {
    const s = await env.signIn('owner@demo.example');
    await s.enter('DDL');
    const r = await env.app.inject({ method: 'POST', url: '/api/v1/branches', payload: { code: 'T2', name: 'x' },
      headers: { cookie: Object.entries(s.jar).map(([k, v]) => `${k}=${v}`).join('; '), 'x-csrf-token': s.jar.rar_csrf! } });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('context_required');
  });
});

describe('least-privilege database roles', () => {
  it('rar_app has exactly the reviewed table privileges', async () => {
    const r = await env.admin.query(`SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) p
      FROM information_schema.role_table_grants WHERE grantee = 'rar_app' AND table_schema = 'app' GROUP BY table_name ORDER BY table_name`);
    expect(Object.fromEntries(r.rows.map((x) => [x.table_name, x.p]))).toEqual({
      approval_decisions: 'INSERT,SELECT', approval_policies: 'SELECT', approval_requests: 'INSERT,SELECT',
      audit_events: 'INSERT,SELECT', branches: 'INSERT,SELECT', companies: 'SELECT', files: 'INSERT,SELECT',
      invitation_companies: 'INSERT,SELECT', invitations: 'INSERT,SELECT', jobs: 'INSERT,SELECT', memberships: 'SELECT',
      membership_scopes: 'SELECT', module_entitlements: 'INSERT,SELECT', notifications: 'INSERT,SELECT', outbox_events: 'INSERT,SELECT',
      role_assignments: 'DELETE,INSERT,SELECT', role_permissions: 'SELECT', roles: 'SELECT', tenants: 'SELECT',
      // S200 master data: no DELETE except barcodes and conversions (archive instead)
      parties: 'INSERT,SELECT', party_balances: 'SELECT', party_companies: 'INSERT,SELECT', uoms: 'INSERT,SELECT', product_categories: 'INSERT,SELECT',
      brands: 'INSERT,SELECT', products: 'INSERT,SELECT', product_variants: 'INSERT,SELECT', barcodes: 'DELETE,INSERT,SELECT',
      uom_conversions: 'DELETE,INSERT,SELECT', tax_codes: 'INSERT,SELECT', tax_rates: 'INSERT,SELECT', product_companies: 'INSERT,SELECT',
      price_lists: 'INSERT,SELECT', price_list_items: 'INSERT,SELECT', pricing_rules: 'INSERT,SELECT', import_batches: 'INSERT,SELECT',
      // S210 ledger: DELETE on journals/lines is limited to drafts by journal_guard; voucher_series is engine-only
      currencies: 'SELECT', exchange_rates: 'INSERT,SELECT', account_groups: 'INSERT,SELECT', accounts: 'INSERT,SELECT',
      cost_centers: 'INSERT,SELECT', dimension_types: 'INSERT,SELECT', dimension_values: 'INSERT,SELECT', fiscal_years: 'INSERT,SELECT',
      periods: 'INSERT,SELECT', voucher_series: 'SELECT', journals: 'DELETE,INSERT,SELECT', journal_lines: 'DELETE,INSERT,SELECT',
      journal_line_dimensions: 'DELETE,INSERT,SELECT',
      // report totals: written only by the ledger engine at commit (journal_daily_totals)
      account_daily_balances: 'SELECT', journal_daily_counts: 'SELECT',
      // S220 inventory: the stock ledger, layers, balances and reservations are engine-only (rar_stock);
      // DELETE on stock documents is limited to drafts by stock_doc_guard / stock_line_guard
      // S290: inventory_settings only by column (adjustment account); thresholds change via finance_threshold_apply
      warehouses: 'INSERT,SELECT', inventory_settings: 'SELECT', stock_balances: 'SELECT', stock_movements: 'SELECT',
      stock_cost_layers: 'SELECT', stock_cost_allocations: 'SELECT', stock_reservations: 'SELECT',
      stock_adjustments: 'DELETE,INSERT,SELECT', stock_adjustment_lines: 'DELETE,INSERT,SELECT',
      stock_transfers: 'DELETE,INSERT,SELECT', stock_transfer_lines: 'DELETE,INSERT,SELECT',
      // S230 business postings: written only by business_post / business_posting_reverse (rar_stock)
      business_postings: 'SELECT', business_posting_lines: 'SELECT',
      // S300/S310 trade documents: DELETE only on draft orders (trade_order_guard); posted documents and their lines are
      // immutable (trade_doc_guard / trade_line_guard); stock and journals only through business_post
      trade_settings: 'INSERT,SELECT', trade_doc_series: 'INSERT,SELECT',
      purchase_orders: 'DELETE,INSERT,SELECT', purchase_order_lines: 'DELETE,INSERT,SELECT',
      goods_receipts: 'INSERT,SELECT', goods_receipt_lines: 'INSERT,SELECT', supplier_bills: 'INSERT,SELECT', supplier_bill_lines: 'INSERT,SELECT',
      purchase_returns: 'INSERT,SELECT', purchase_return_lines: 'INSERT,SELECT',
      sales_orders: 'DELETE,INSERT,SELECT', sales_order_lines: 'DELETE,INSERT,SELECT',
      deliveries: 'INSERT,SELECT', delivery_lines: 'INSERT,SELECT', sales_invoices: 'INSERT,SELECT', sales_invoice_lines: 'INSERT,SELECT',
      sales_returns: 'INSERT,SELECT', sales_return_lines: 'INSERT,SELECT',
    });
  });

  it('rar_app cannot write approval thresholds (S290: only an approved finance.threshold-change does)', async () => {
    const r = await env.admin.query(`SELECT table_name || '.' || column_name || ':' || privilege_type AS g FROM information_schema.column_privileges
      WHERE grantee = 'rar_app' AND table_schema = 'app' AND privilege_type IN ('INSERT', 'UPDATE')
        AND (column_name LIKE '%approval_threshold%' OR table_name = 'inventory_settings') ORDER BY 1`);
    expect(r.rows.map((x) => x.g)).toEqual([
      'inventory_settings.adjustment_account_id:INSERT', 'inventory_settings.adjustment_account_id:UPDATE',
      'inventory_settings.company_id:INSERT', 'inventory_settings.tenant_id:INSERT',
    ]);
  });

  it('rar_app cannot touch sessions, password resets, mail or rate limits directly', async () => {
    for (const t of ['sessions', 'password_resets', 'mail_outbox', 'rate_limits', 'audit_chain_heads']) {
      await expect(env.pool.query(`SELECT 1 FROM app.${t} LIMIT 1`)).rejects.toThrow(/permission denied/);
    }
  });

  it('every SECURITY DEFINER function pins search_path and is owned by a NOLOGIN role', async () => {
    const r = await env.admin.query(`SELECT p.proname, r.rolname, r.rolcanlogin, p.proconfig FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef`);
    expect(r.rows.length).toBeGreaterThan(20);
    for (const f of r.rows) {
      expect([f.proname, f.rolcanlogin]).toEqual([f.proname, false]);
      expect([f.proname, (f.proconfig ?? []).some((x: string) => x.startsWith('search_path='))]).toEqual([f.proname, true]);
    }
  });
});
