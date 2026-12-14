import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';

// Audit trail (S140): read, and verify the tamper-evident hash chain of the tenant.
export async function auditModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/audit-events', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.access-review.read');
    const q = req.query as Record<string, unknown>;
    const before = typeof q.before === 'string' && /^\d+$/.test(q.before) ? Number(q.before) : null;
    const limit = Math.min(Math.max(Number(q.limit) || 25, 1), 100);
    const rows = (await w.c.query(
      `SELECT a.seq, a.action, a.target, a.outcome, a.request_id AS "requestId", a.created_at AS "at", u.display_name AS actor, a.detail
         FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.seq IS NOT NULL AND ($1::bigint IS NULL OR a.seq < $1) ORDER BY a.seq DESC LIMIT $2`, [before, limit])).rows;
    return { items: rows, next: rows.length === limit ? rows[rows.length - 1].seq : null };
  }));

  app.get('/api/v1/audit-events/verify', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.access-review.read');
    const r = (await w.c.query<{ checked: string; first_broken: string | null }>('SELECT * FROM app.audit_verify()')).rows[0]!;
    return { checked: Number(r.checked), intact: r.first_broken === null, firstBroken: r.first_broken === null ? null : Number(r.first_broken) };
  }));
}
