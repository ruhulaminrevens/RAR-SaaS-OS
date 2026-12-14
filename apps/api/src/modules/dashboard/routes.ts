import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { catalog, IMPLEMENTED_ROUTES, navigationFor } from '../../lib/permissions.ts';
import { deniedWithAudit } from '../../lib/problem.ts';

// Navigation and the Executive overview dashboard (S130). Only real, scoped figures.
export async function dashboardModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/navigation', async (req) => core.inWorkspace(req, async (w) => ({ modules: navigationFor(w.grants, w.entitled) })));

  app.get('/api/v1/me/permissions', async (req) => core.inWorkspace(req, async (w) => ({ grants: w.grants, entitled: [...w.entitled].sort() })));

  app.get('/api/v1/dashboards/executive-overview/metrics', async (req) => core.inWorkspace(req, async (w) => {
    if (!w.can('command-center.executive-overview.read')) throw deniedWithAudit('dashboard.read', 'executive-overview');
    const c = w.c;
    const one = async (sql: string) => Number((await c.query<{ n: string }>(sql)).rows[0]?.n ?? 0);
    const company = (await c.query(`SELECT code, legal_name AS "legalName", base_currency AS "baseCurrency", timezone, business_template AS "businessTemplate" FROM companies WHERE id = current_company()`)).rows[0];
    const metrics = [
      { key: 'companies', label: 'Companies you can access', value: await one(
        `SELECT count(*) n FROM membership_scopes ms JOIN memberships m ON m.tenant_id = ms.tenant_id AND m.id = ms.membership_id WHERE m.user_id = current_app_user() AND m.state = 'active'`),
        definition: 'Companies in this workspace where you have an active membership scope.', source: 'membership_scopes' },
      { key: 'branches', label: 'Branches', value: await one(`SELECT count(*) n FROM branches WHERE state = 'active'`),
        definition: 'Active branches of the selected company.', source: 'branches' },
      { key: 'members', label: 'People with access', value: await one(
        `SELECT count(DISTINCT m.user_id) n FROM membership_scopes ms JOIN memberships m ON m.tenant_id = ms.tenant_id AND m.id = ms.membership_id WHERE ms.company_id = current_company() AND m.state = 'active'`),
        definition: 'Active members scoped to the selected company.', source: 'memberships' },
      { key: 'pendingApprovals', label: 'Pending approvals', value: await one(`SELECT count(*) n FROM approval_requests WHERE state = 'pending' AND expires_at > now()`),
        definition: 'Requests in this company waiting for a checker.', source: 'approval_requests' },
      { key: 'activity7d', label: 'Audit events (7 days)', value: await one(`SELECT count(*) n FROM audit_events WHERE company_id = current_company() AND created_at > now() - interval '7 days'`),
        definition: 'Recorded actions in the selected company over the last 7 days.', source: 'audit_events' },
    ];
    const recent = (await c.query(
      `SELECT a.action, a.target, a.outcome, a.created_at AS "at", u.display_name AS "actor"
         FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.company_id = current_company() ORDER BY a.created_at DESC LIMIT 10`)).rows;
    const roles = (await c.query<{ code: string; name: string }>(
      `SELECT DISTINCT r.code, r.name FROM memberships m
         JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id AND (ra.company_id IS NULL OR ra.company_id = current_company())
         JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
        WHERE m.user_id = current_app_user() ORDER BY r.code`)).rows;
    const nav = navigationFor(w.grants, w.entitled);
    const phases = catalog.reduce<Record<string, number>>((acc, m) => ((acc[m.phase] = (acc[m.phase] ?? 0) + 1), acc), {});
    return {
      asOf: new Date().toISOString(), company, metrics, recent, roles,
      modules: { total: catalog.length, enabled: w.entitled.size, accessible: nav.length, implementedScreens: IMPLEMENTED_ROUTES.size, byPhase: phases },
      note: 'Business KPIs (sales, cash, stock) arrive with the ledger and inventory engines (S210/S220). Nothing here is sample data.',
    };
  }));
}
