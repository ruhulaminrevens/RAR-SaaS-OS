import pg from 'pg';
import { readFileSync } from 'node:fs';
import { hashPassword } from './password.ts';

const TEMPLATES = (JSON.parse(readFileSync(new URL('../../../spec/business-templates.json', import.meta.url), 'utf8')) as { templates: { id: string; modules: string[] }[] }).templates;

/**
 * Synthetic demo data only (see AGENTS.md: no real customer data).
 * Runs on the admin connection; idempotent by natural keys.
 */
export const SEED = {
  tenants: [
    { slug: 'demo-distribution', name: 'Demo Distribution Group', companies: [
      { code: 'DDL', legal_name: 'Demo Distribution Ltd', template: 'distribution', branches: [['DHK', 'Dhaka HQ'], ['CTG', 'Chattogram Depot']] },
      { code: 'DMF', legal_name: 'Demo Manufacturing Ltd', template: 'manufacturing', branches: [['GZP', 'Gazipur Factory']] },
    ] },
    { slug: 'sample-retail', name: 'Sample Retail Co', companies: [
      { code: 'SRC', legal_name: 'Sample Retail Company', template: 'retail', branches: [['MIR', 'Mirpur Outlet']] },
    ] },
  ],
  roles: [
    { code: 'owner', name: 'Owner', privileged: true, permissions: ['*'] },
    { code: 'admin', name: 'Administrator', privileged: true, permissions: ['command-center.*', 'organization.*', 'access.*', 'addons.*', 'documents.*'] },
    { code: 'accountant', name: 'Accountant', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.finance-dashboard.read', 'accounting.*', 'treasury.*', 'invoicing.*', 'reports.*'] },
    { code: 'viewer', name: 'Viewer', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.personal-workspace.read'] },
  ],
  users: [
    { email: 'owner@demo.example', name: 'Demo Owner', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'owner' },
      { tenant: 'sample-retail', companies: ['SRC'], role: 'accountant' },
    ] },
    { email: 'viewer@demo.example', name: 'Demo Viewer', grants: [
      { tenant: 'demo-distribution', companies: ['DDL'], role: 'viewer' },
    ] },
    { email: 'retail@demo.example', name: 'Retail Owner', grants: [
      { tenant: 'sample-retail', companies: ['SRC'], role: 'owner' },
    ] },
    { email: 'admin@demo.example', name: 'Demo Admin', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'admin' },
    ] },
  ],
  /** Maker-checker policies (S140): who may approve which privileged action. */
  approvalPolicies: [
    { kind: 'access.invitation', approver: 'access.invitations.approve', required: 1 },
    { kind: 'access.role-grant', approver: 'access.roles.approve', required: 1 },
  ],
} as const;

export async function seed(adminUrl: string, password: string): Promise<void> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    const one = async <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => (await c.query<T>(sql, params)).rows[0]!;
    const userIds = new Map<string, string>();
    for (const u of SEED.users) {
      const row = await one<{ id: string }>(
        `INSERT INTO app.users(email, display_name, password_hash) VALUES ($1,$2,$3)
         ON CONFLICT (lower(email)) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
        [u.email, u.name, await hashPassword(password)]);
      userIds.set(u.email, row.id);
    }
    for (const t of SEED.tenants) {
      const tenant = await one<{ id: string }>(
        // MFA enforcement is off in the synthetic dev seed so a fresh checkout can sign in; tests turn it on.
        `INSERT INTO app.tenants(slug, name, enforce_mfa_privileged) VALUES ($1,$2,false) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [t.slug, t.name]);
      const companyIds = new Map<string, string>();
      for (const co of t.companies) {
        const row = await one<{ id: string }>(
          `INSERT INTO app.companies(tenant_id, code, legal_name, business_template) VALUES ($1,$2,$3,$4)
           ON CONFLICT (tenant_id, code) DO UPDATE SET legal_name = EXCLUDED.legal_name RETURNING id`, [tenant.id, co.code, co.legal_name, co.template]);
        const tpl = TEMPLATES.find((x) => x.id === co.template);
        for (const m of tpl?.modules ?? []) {
          await c.query('INSERT INTO app.module_entitlements(tenant_id, module_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tenant.id, m]);
        }
        companyIds.set(co.code, row.id);
        for (const [code, name] of co.branches) {
          await c.query(`INSERT INTO app.branches(tenant_id, company_id, code, name) VALUES ($1,$2,$3,$4)
            ON CONFLICT (tenant_id, company_id, code) DO NOTHING`, [tenant.id, row.id, code, name]);
        }
      }
      const roleIds = new Map<string, string>();
      for (const r of SEED.roles) {
        const row = await one<{ id: string }>(
          `INSERT INTO app.roles(tenant_id, code, name, is_privileged) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name, is_privileged = EXCLUDED.is_privileged RETURNING id`,
          [tenant.id, r.code, r.name, r.privileged]);
        roleIds.set(r.code, row.id);
        for (const perm of r.permissions) {
          await c.query(`INSERT INTO app.role_permissions(tenant_id, role_id, permission) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [tenant.id, row.id, perm]);
        }
      }
      for (const p of SEED.approvalPolicies) {
        await c.query(`INSERT INTO app.approval_policies(tenant_id, kind, approver_permission, required_approvals) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [tenant.id, p.kind, p.approver, p.required]);
      }
      for (const u of SEED.users) {
        for (const g of u.grants) {
          if (g.tenant !== t.slug) continue;
          const m = await one<{ id: string }>(
            `INSERT INTO app.memberships(tenant_id, user_id) VALUES ($1,$2)
             ON CONFLICT (tenant_id, user_id) DO UPDATE SET state = 'active' RETURNING id`, [tenant.id, userIds.get(u.email)]);
          for (const code of g.companies) {
            await c.query(`INSERT INTO app.membership_scopes(tenant_id, membership_id, company_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
              [tenant.id, m.id, companyIds.get(code)]);
          }
          await c.query(`INSERT INTO app.role_assignments(tenant_id, membership_id, role_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [tenant.id, m.id, roleIds.get(g.role)]);
        }
      }
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}
