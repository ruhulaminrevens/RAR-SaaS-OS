import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { navigationFor } from '../../lib/permissions.ts';
import { str } from '../../lib/validate.ts';

// Global command search (S130). Every result source is filtered by permission, entitlement and RLS.
export async function searchModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/search', async (req) => core.inWorkspace(req, async (w) => {
    const q = str((req.query as Record<string, unknown>).q, 'q', { min: 1, max: 64 }).toLowerCase();
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const results: { type: string; title: string; subtitle?: string; link?: string; companyId?: string; tenantId?: string }[] = [];
    for (const m of navigationFor(w.grants, w.entitled)) {
      for (const i of m.items) {
        if (i.label.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)) results.push({ type: 'page', title: i.label, subtitle: m.name, link: i.route });
      }
    }
    for (const x of await core.workspacesOf(w.scope.userId)) {
      if (`${x.companyCode} ${x.companyName} ${x.tenantName}`.toLowerCase().includes(q)) {
        results.push({ type: 'company', title: x.companyName, subtitle: `${x.tenantName} · switch company`, companyId: x.companyId, tenantId: x.tenantId });
      }
    }
    if (w.can('access.users.read')) {
      const people = await w.c.query<{ display_name: string; email: string }>(
        `SELECT u.display_name, u.email FROM users u JOIN memberships m ON m.user_id = u.id
           JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
          WHERE u.display_name ILIKE $1 OR u.email ILIKE $1 ORDER BY u.display_name LIMIT 5`, [like]);
      for (const p of people.rows) results.push({ type: 'person', title: p.display_name, subtitle: p.email, link: '/access/users' });
    }
    if (w.can('organization.branches.read')) {
      const br = await w.c.query<{ code: string; name: string }>('SELECT code, name FROM branches WHERE name ILIKE $1 OR code ILIKE $1 ORDER BY code LIMIT 5', [like]);
      for (const b of br.rows) results.push({ type: 'branch', title: b.name, subtitle: b.code, link: '/organization/branches' });
    }
    return { query: q, results: results.slice(0, 20) };
  }, { allowWithoutMfa: true }));
}
