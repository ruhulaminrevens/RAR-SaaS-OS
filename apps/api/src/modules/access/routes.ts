// Access module (S120): members of the current company, invitations, role grants with
// maker-checker for privileged roles, suspension and session revocation.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Core } from '../../core/core.ts';
import { sha256, token } from '../../lib/crypto.ts';
import { domain, forbidden, notFound } from '../../lib/problem.ts';
import { email as emailField, uuid, uuidList } from '../../lib/validate.ts';
import { createApproval, registerExecutor } from '../approvals/engine.ts';

const INVITE_TTL_DAYS = 7;

export async function accessModule(app: FastifyInstance, { core }: { core: Core }) {
  const inviteLink = (raw: string) => `${core.config.publicBaseUrl}/invite#token=${raw}`;

  /** Issues a fresh token for an invitation, queues the e-mail, returns the link (shown once). */
  async function activateInvitation(c: pg.PoolClient, id: string): Promise<string> {
    const raw = token();
    await c.query(`UPDATE invitations SET state = 'active', token_hash = $2 WHERE id = $1 AND state IN ('active', 'pending_approval')`, [id, sha256(raw)]);
    await c.query('SELECT app.invitation_mail($1, $2)', [id, inviteLink(raw)]);
    return inviteLink(raw);
  }

  registerExecutor('access.invitation', async (c, payload) => { await activateInvitation(c, String(payload.invitationId)); });
  registerExecutor('access.role-grant', async (c, payload) => {
    await c.query(`INSERT INTO role_assignments (tenant_id, membership_id, role_id) VALUES (current_tenant(), $1, $2) ON CONFLICT DO NOTHING`,
      [payload.membershipId, payload.roleId]);
  });

  app.get('/api/v1/roles', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.roles.read');
    return { items: (await w.c.query('SELECT id, code, name, is_privileged AS "privileged" FROM roles ORDER BY name')).rows };
  }));

  app.get('/api/v1/members', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.users.read');
    const rows = (await w.c.query(
      `SELECT m.id AS "membershipId", u.id AS "userId", u.display_name AS "displayName", u.email, m.state,
              coalesce(json_agg(json_build_object('id', r.id, 'code', r.code, 'name', r.name)) FILTER (WHERE r.id IS NOT NULL), '[]') AS roles
         FROM memberships m
         JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
         JOIN users u ON u.id = m.user_id
         LEFT JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id AND (ra.company_id IS NULL OR ra.company_id = current_company())
         LEFT JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
        GROUP BY m.tenant_id, m.id, u.id ORDER BY u.display_name`)).rows;
    return { items: rows.map((r) => ({ ...r, you: r.userId === w.scope.userId })),
      can: { invite: w.can('access.invitations.create'), assign: w.can('access.roles.assign'), admin: w.can('access.memberships.admin'), revoke: w.can('access.sessions.admin') } };
  }));

  /** Role grant: direct for ordinary roles, maker-checker for privileged ones. Never on yourself. */
  app.post('/api/v1/members/:id/roles', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('access.roles.assign');
    const membershipId = uuid((req.params as Record<string, unknown>).id, 'id');
    const roleId = uuid((req.body as Record<string, unknown> | undefined)?.roleId, 'roleId');
    const m = (await w.c.query<{ user_id: string; name: string }>(
      `SELECT m.user_id, u.display_name AS name FROM memberships m JOIN users u ON u.id = m.user_id
        JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company() WHERE m.id = $1`, [membershipId])).rows[0];
    const role = (await w.c.query<{ name: string; is_privileged: boolean }>('SELECT name, is_privileged FROM roles WHERE id = $1', [roleId])).rows[0];
    if (!m || !role) throw notFound();
    if (m.user_id === w.scope.userId) throw forbidden('You cannot change your own roles');
    if (role.is_privileged) {
      const a = await createApproval(core, w.c, req, { kind: 'access.role-grant', target: `membership:${membershipId}`, summary: `Give ${m.name} the ${role.name} role`, payload: { membershipId, roleId } });
      reply.code(202); return { status: 'pending_approval', approvalId: a.id }; // sent after COMMIT
    }
    await w.c.query('INSERT INTO role_assignments (tenant_id, membership_id, role_id) VALUES (current_tenant(), $1, $2) ON CONFLICT DO NOTHING', [membershipId, roleId]);
    await core.audit(w.c, req, 'role.grant', `membership:${membershipId}`, { role: role.name });
    reply.code(201); return { status: 'granted' }; // sent after COMMIT
  }));

  app.delete('/api/v1/members/:id/roles/:roleId', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('access.roles.assign');
    const p = req.params as Record<string, unknown>;
    const membershipId = uuid(p.id, 'id'), roleId = uuid(p.roleId, 'roleId');
    const m = (await w.c.query<{ user_id: string }>('SELECT user_id FROM memberships WHERE id = $1', [membershipId])).rows[0];
    if (!m) throw notFound();
    if (m.user_id === w.scope.userId) throw forbidden('You cannot change your own roles');
    const r = await w.c.query('DELETE FROM role_assignments WHERE membership_id = $1 AND role_id = $2', [membershipId, roleId]);
    if (!r.rowCount) throw notFound();
    await core.audit(w.c, req, 'role.revoke', `membership:${membershipId}`, { roleId });
    reply.code(204); return null; // sent after COMMIT
  }));

  app.post('/api/v1/members/:id/actions/:verb', async (req, reply) => core.inWorkspace(req, async (w) => {
    const { id, verb } = req.params as { id: string; verb: string };
    const membershipId = uuid(id, 'id');
    const m = (await w.c.query<{ user_id: string; state: string }>(
      `SELECT m.user_id, m.state FROM memberships m JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company() WHERE m.id = $1`, [membershipId])).rows[0];
    if (!m) throw notFound();
    if (m.user_id === w.scope.userId) throw forbidden('You cannot do this to your own account');
    if (verb === 'suspend' || verb === 'restore') {
      w.require('access.memberships.admin');
      await w.c.query('UPDATE memberships SET state = $2 WHERE id = $1', [membershipId, verb === 'suspend' ? 'suspended' : 'active']);
      if (verb === 'suspend') await w.c.query('SELECT app.session_revoke_member($1)', [m.user_id]);
      await core.audit(w.c, req, `membership.${verb}`, `membership:${membershipId}`);
      return { state: verb === 'suspend' ? 'suspended' : 'active' };
    }
    if (verb === 'revoke-sessions') {
      w.require('access.sessions.admin');
      const n = (await w.c.query<{ n: number }>('SELECT app.session_revoke_member($1) AS n', [m.user_id])).rows[0]!.n;
      await core.audit(w.c, req, 'membership.revoke-sessions', `membership:${membershipId}`, { revoked: n });
      return { revoked: n };
    }
    throw notFound();
  }));

  // ---- invitations -------------------------------------------------------------------------------
  app.get('/api/v1/invitations', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.invitations.read');
    const rows = (await w.c.query(
      `SELECT i.id, i.email, i.state, i.expires_at AS "expiresAt", i.created_at AS "createdAt", r.name AS role, u.display_name AS "invitedBy"
         FROM invitations i JOIN roles r ON r.tenant_id = i.tenant_id AND r.id = i.role_id JOIN users u ON u.id = i.invited_by
        WHERE EXISTS (SELECT 1 FROM invitation_companies ic WHERE ic.tenant_id = i.tenant_id AND ic.invitation_id = i.id AND ic.company_id = current_company())
        ORDER BY i.created_at DESC LIMIT 100`)).rows;
    return { items: rows, canCreate: w.can('access.invitations.create') };
  }));

  app.post('/api/v1/invitations', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('access.invitations.create');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = emailField(b.email);
    const roleId = uuid(b.roleId, 'roleId');
    const companyIds = b.companyIds === undefined ? [w.scope.companyId] : uuidList(b.companyIds, 'companyIds');
    const role = (await w.c.query<{ name: string; is_privileged: boolean }>('SELECT name, is_privileged FROM roles WHERE id = $1', [roleId])).rows[0];
    if (!role) throw notFound();
    // The inviter can only grant access to companies they can access themselves.
    const mine = new Set((await core.workspacesOf(w.scope.userId)).filter((x) => x.tenantId === w.scope.tenantId).map((x) => x.companyId));
    if (companyIds.some((c) => !mine.has(c))) throw forbidden('You can only invite people to companies you have access to');
    const already = await w.c.query(`SELECT 1 FROM invitations WHERE lower(email) = $1 AND state IN ('active', 'pending_approval') AND expires_at > now()`, [email]);
    if (already.rowCount) throw domain('invitation_exists', 'There is already an open invitation for this email');
    const inv = (await w.c.query<{ id: string }>(
      `INSERT INTO invitations (tenant_id, email, role_id, token_hash, state, invited_by, expires_at)
       VALUES (current_tenant(), $1, $2, $3, $4, current_app_user(), now() + make_interval(days => $5)) RETURNING id`,
      [email, roleId, sha256(token()), role.is_privileged ? 'pending_approval' : 'active', INVITE_TTL_DAYS])).rows[0]!;
    for (const c of companyIds) await w.c.query('INSERT INTO invitation_companies (tenant_id, invitation_id, company_id) VALUES (current_tenant(), $1, $2)', [inv.id, c]);
    await core.audit(w.c, req, 'invitation.create', `invitation:${inv.id}`, { email, role: role.name, privileged: role.is_privileged });
    if (role.is_privileged) {
      const a = await createApproval(core, w.c, req, { kind: 'access.invitation', target: `invitation:${inv.id}`, summary: `Invite ${email} as ${role.name}`, payload: { invitationId: inv.id } });
      await w.c.query('UPDATE invitations SET approval_request_id = $2 WHERE id = $1', [inv.id, a.id]);
      reply.code(202); return { id: inv.id, state: 'pending_approval', approvalId: a.id }; // sent after COMMIT
    }
    const link = await activateInvitation(w.c, inv.id);
    reply.code(201); return { id: inv.id, state: 'active', acceptUrl: link }; // sent after COMMIT
  }));

  app.post('/api/v1/invitations/:id/actions/:verb', async (req) => core.inWorkspace(req, async (w) => {
    w.require('access.invitations.create');
    const { id, verb } = req.params as { id: string; verb: string };
    const invId = uuid(id, 'id');
    const inv = (await w.c.query<{ state: string }>('SELECT state FROM invitations WHERE id = $1 FOR UPDATE', [invId])).rows[0];
    if (!inv) throw notFound();
    if (verb === 'revoke') {
      if (!['active', 'pending_approval'].includes(inv.state)) throw domain('invitation_closed', 'This invitation is no longer open');
      await w.c.query(`UPDATE invitations SET state = 'revoked' WHERE id = $1`, [invId]);
      await core.audit(w.c, req, 'invitation.revoke', `invitation:${invId}`);
      return { state: 'revoked' };
    }
    if (verb === 'resend') {
      if (inv.state !== 'active') throw domain('invitation_not_active', 'Only active invitations can be resent');
      const link = await activateInvitation(w.c, invId);
      await core.audit(w.c, req, 'invitation.resend', `invitation:${invId}`);
      return { state: 'active', acceptUrl: link };
    }
    throw notFound();
  }));

}
