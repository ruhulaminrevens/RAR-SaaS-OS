// S140 approval engine (maker-checker). Requests are company-scoped, immutable once created,
// and executed only after enough independent approvals, through the outbox + job engine.
import type pg from 'pg';
import type { FastifyRequest } from 'fastify';
import type { Core } from '../../core/core.ts';
import { canonical, sha256 } from '../../lib/crypto.ts';
import { can, type Grant } from '../../lib/permissions.ts';
import { Problem, deniedWithAudit, domain, fromDb } from '../../lib/problem.ts';

export interface ApprovalInput { kind: string; target: string; summary: string; payload: Record<string, unknown> }
export type Executor = (c: pg.PoolClient, payload: Record<string, unknown>, request: { id: string; requestedBy: string }) => Promise<void>;

/** Undo hook for a request that will never execute (rejected, expired, or refused by the business rules). */
export type Release = (c: pg.PoolClient, payload: Record<string, unknown>, request: { id: string; requestedBy: string; reason: string }) => Promise<void>;
const executors = new Map<string, Executor>();
const releases = new Map<string, Release>();
/** Modules register what happens when a request of their kind is approved, and optionally how to release it otherwise. */
export function registerExecutor(kind: string, fn: Executor, release?: Release) { executors.set(kind, fn); if (release) releases.set(kind, release); }
export const hasExecutor = (kind: string) => executors.has(kind);

/** Members of the current company who hold `permission` (excluding `except`). */
export async function membersWithPermission(c: pg.PoolClient, permission: string, except?: string): Promise<string[]> {
  const rows = (await c.query<{ user_id: string; permission: string; effect: 'allow' | 'deny' }>(
    `SELECT m.user_id, rp.permission, rp.effect
       FROM memberships m
       JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
       JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id AND (ra.company_id IS NULL OR ra.company_id = current_company())
       JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
      WHERE m.state = 'active'`)).rows;
  const byUser = new Map<string, Grant[]>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), { permission: r.permission, effect: r.effect }]);
  return [...byUser].filter(([u, g]) => u !== except && can(g, permission)).map(([u]) => u);
}

export async function createApproval(core: Core, c: pg.PoolClient, req: FastifyRequest, input: ApprovalInput): Promise<{ id: string; state: string }> {
  if (!hasExecutor(input.kind)) throw new Error(`no executor for ${input.kind}`);
  const policy = (await c.query<{ required_approvals: number; approver_permission: string; expires_hours: number }>(
    'SELECT required_approvals, approver_permission, expires_hours FROM approval_policies WHERE kind = $1', [input.kind])).rows[0];
  if (!policy) throw domain('no_approval_policy', 'This action needs an approval policy that is not configured', input.kind);
  const approvers = await membersWithPermission(c, policy.approver_permission, (await c.query<{ u: string }>('SELECT current_app_user() u')).rows[0]!.u);
  if (approvers.length < policy.required_approvals) {
    throw domain('no_independent_approver', 'No one else in this company can approve this. Add an approver first.');
  }
  const r = (await c.query<{ id: string }>(
    `INSERT INTO approval_requests (tenant_id, company_id, kind, target, summary, payload, payload_digest, requested_by, required_approvals, approver_permission, expires_at)
     VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, current_app_user(), $6, $7, now() + make_interval(hours => $8)) RETURNING id`,
    [input.kind, input.target, input.summary, JSON.stringify(input.payload), sha256(canonical(input.payload)), policy.required_approvals, policy.approver_permission, policy.expires_hours])).rows[0]!;
  for (const u of approvers) {
    await core.notify(c, u, { kind: 'approval.requested', title: 'Approval needed', body: input.summary, link: '/command-center/approvals-inbox' });
  }
  await core.audit(c, req, 'approval.requested', `approval:${r.id}`, { kind: input.kind, target: input.target });
  return { id: r.id, state: 'pending' };
}

/** Records a decision. Self-approval, closed and expired requests are refused by the database. */
export async function decide(core: Core, c: pg.PoolClient, req: FastifyRequest, grants: Grant[], id: string, decision: 'approve' | 'reject', comment: string | null) {
  const r = (await c.query<{ kind: string; summary: string; requested_by: string; approver_permission: string; required_approvals: number; approvals_count: number; state: string; expires_at: Date; payload: Record<string, unknown> }>(
    'SELECT kind, summary, requested_by, approver_permission, required_approvals, approvals_count, state, expires_at, payload FROM approval_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!r) return null;
  if (!can(grants, r.approver_permission)) {
    throw deniedWithAudit('approval.decide', `approval:${id}`, 'You do not hold the approval permission for this request');
  }
  if (r.state === 'pending' && r.expires_at <= new Date()) {
    await c.query("UPDATE approval_requests SET state = 'expired', decided_at = now() WHERE id = $1", [id]);
  }
  await c.query('INSERT INTO approval_decisions (tenant_id, company_id, request_id, decided_by, decision, comment) VALUES (current_tenant(), current_company(), $1, current_app_user(), $2, $3)',
    [id, decision, comment]);
  let state = 'pending';
  if (decision === 'reject') {
    state = 'rejected';
    await c.query("UPDATE approval_requests SET state = 'rejected', decided_at = now() WHERE id = $1", [id]);
    await releases.get(r.kind)?.(c, r.payload, { id, requestedBy: r.requested_by, reason: 'rejected' });
    await core.notify(c, r.requested_by, { kind: 'approval.rejected', title: 'Request rejected', body: r.summary, link: '/command-center/approvals-inbox' });
  } else {
    const count = r.approvals_count + 1;
    state = count >= r.required_approvals ? 'approved' : 'pending';
    await c.query('UPDATE approval_requests SET approvals_count = $2, state = $3, decided_at = CASE WHEN $3 = \'approved\' THEN now() ELSE NULL END WHERE id = $1', [id, count, state]);
    if (state === 'approved') await core.emit(c, 'approval.approved', { requestId: id });
  }
  await core.audit(c, req, `approval.${decision}`, `approval:${id}`, { kind: r.kind, state });
  return { id, state };
}

/** Job handler for event:approval.approved — verifies the digest, runs the executor, records the outcome. */
export async function executeApproved(core: Core, c: pg.PoolClient, requestId: string) {
  const r = (await c.query<{ kind: string; summary: string; payload: Record<string, unknown>; payload_digest: string; requested_by: string; state: string }>(
    'SELECT kind, summary, payload, payload_digest, requested_by, state FROM approval_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0];
  if (!r || r.state !== 'approved') return; // already executed or not approved: idempotent no-op
  if (sha256(canonical(r.payload)) !== r.payload_digest) {
    await c.query("UPDATE approval_requests SET state = 'failed' WHERE id = $1", [requestId]);
    await core.audit(c, null, 'approval.execute', `approval:${requestId}`, { reason: 'digest_mismatch' }, 'failure');
    return;
  }
  const fn = executors.get(r.kind);
  if (!fn) throw new Error(`no executor for ${r.kind}`);
  // A business-rule refusal (closed period, archived account, ...) is final: mark the request failed,
  // release the held work and tell the requester. Infrastructure errors still throw, so the job retries.
  await c.query('SAVEPOINT approval_execute');
  try {
    await fn(c, r.payload, { id: requestId, requestedBy: r.requested_by });
  } catch (e) {
    const p = e instanceof Problem ? e : fromDb(e);
    if (!p) throw e;
    await c.query('ROLLBACK TO SAVEPOINT approval_execute');
    await c.query("UPDATE approval_requests SET state = 'failed' WHERE id = $1", [requestId]);
    await releases.get(r.kind)?.(c, r.payload, { id: requestId, requestedBy: r.requested_by, reason: p.code });
    await core.notify(c, r.requested_by, { kind: 'approval.failed', title: 'Approved request could not be applied', body: `${r.summary}: ${p.message}`, link: '/command-center/approvals-inbox' });
    await core.audit(c, null, 'approval.execute', `approval:${requestId}`, { kind: r.kind, reason: p.code, detail: p.detail ?? null }, 'failure');
    return;
  }
  await c.query("UPDATE approval_requests SET state = 'executed' WHERE id = $1", [requestId]);
  await core.notify(c, r.requested_by, { kind: 'approval.executed', title: 'Request approved and applied', body: r.summary, link: '/command-center/approvals-inbox' });
  await core.audit(c, null, 'approval.execute', `approval:${requestId}`, { kind: r.kind });
}
