import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { fromDb, invalid, notFound } from '../../lib/problem.ts';
import { optStr, uuid } from '../../lib/validate.ts';
import { decide } from './engine.ts';

export async function approvalsModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/approvals', async (req) => core.inWorkspace(req, async (w) => {
    w.require('command-center.approvals-inbox.read');
    const q = req.query as Record<string, unknown>;
    const state = typeof q.state === 'string' && ['pending', 'approved', 'rejected', 'executed', 'expired', 'failed', 'all'].includes(q.state) ? q.state : 'pending';
    const rows = (await w.c.query(
      `SELECT r.id, r.kind, r.target, r.summary, r.state, r.required_approvals AS "requiredApprovals", r.approvals_count AS "approvalsCount",
              r.created_at AS "createdAt", r.expires_at AS "expiresAt", r.approver_permission AS "approverPermission",
              r.requested_by = current_app_user() AS "mine", u.display_name AS "requestedBy",
              EXISTS (SELECT 1 FROM approval_decisions d WHERE d.tenant_id = r.tenant_id AND d.request_id = r.id AND d.decided_by = current_app_user()) AS "decidedByMe"
         FROM approval_requests r LEFT JOIN users u ON u.id = r.requested_by
        WHERE ($1 = 'all' OR r.state = $1) ORDER BY r.created_at DESC LIMIT 100`, [state])).rows;
    return { items: rows.map((r) => ({ ...r, canDecide: r.state === 'pending' && !r.mine && !r.decidedByMe && w.can(r.approverPermission) && new Date(r.expiresAt) > new Date() })) };
  }));

  app.post('/api/v1/approvals/:id/actions/decide', async (req) => core.inWorkspace(req, async (w) => {
    w.require('command-center.approvals-inbox.read');
    const id = uuid((req.params as Record<string, unknown>).id, 'id');
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.decision !== 'approve' && b.decision !== 'reject') throw invalid('decision must be approve or reject');
    try {
      const r = await decide(core, w.c, req, w.grants, id, b.decision, optStr(b.comment, 'comment', { max: 1000 }));
      if (!r) throw notFound();
      return r;
    } catch (e) {
      const p = fromDb(e);
      if (p?.code === 'self_approval') p.audit = { action: 'approval.decide', target: `approval:${id}` };
      throw p ?? e;
    }
  }));
}
