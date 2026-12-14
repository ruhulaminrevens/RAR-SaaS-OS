// S120 acceptance: MFA (TOTP + recovery codes, enforcement for privileged roles), invitations,
// password reset, maker-checker for privileged access, device sessions, shared rate limiting.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpNow } from '../../src/lib/totp.ts';
import { randomBytes } from 'node:crypto';
import { PASSWORD, setupDb, type Env } from './helpers.ts';

// Synthetic, generated per run so no literal credential lives in the repository.
const gen = (p: string) => `${p}-${randomBytes(9).toString('base64url')}`;
const RESET_PW = gen('R'), ANOTHER_PW = gen('A'), INVITE_PW = gen('I'), CHANGED_PW = gen('C'), WRONG_PW = gen('W');

let env: Env;
beforeAll(async () => { env = await setupDb(); });
afterAll(async () => { await env?.close(); });

const lastMail = async (to: string, template: string) =>
  (await env.admin.query('SELECT payload FROM app.mail_outbox WHERE to_email = $1 AND template = $2 ORDER BY created_at DESC LIMIT 1', [to, template])).rows[0]?.payload;
const tokenOf = (link: string) => link.split('#token=')[1]!;

describe('MFA', () => {
  let secret = '';
  let recovery: string[] = [];

  it('enrols with a TOTP code and returns recovery codes once', async () => {
    const s = await env.signIn('retail@demo.example');
    const setup = await s.post('/api/v1/me/mfa/setup');
    expect(setup.statusCode).toBe(200);
    secret = setup.json().secret;
    expect(setup.json().otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const stored = (await env.admin.query("SELECT mfa_secret_enc FROM app.users WHERE email = 'retail@demo.example'")).rows[0].mfa_secret_enc;
    expect(stored).not.toContain(secret); // encrypted at rest
    expect((await s.post('/api/v1/me/mfa/enable', { code: '000000' })).statusCode).toBe(400);
    const en = await s.post('/api/v1/me/mfa/enable', { code: totpNow(secret) });
    expect(en.statusCode).toBe(200);
    recovery = en.json().recoveryCodes;
    expect(recovery).toHaveLength(8);
  });

  it('login then requires the second factor before anything else works', async () => {
    const s = await env.signIn('retail@demo.example');
    expect(s.res.json()).toEqual({ mfaRequired: true });
    expect((await s.get('/api/v1/session')).json().code).toBe('mfa_required');
    expect((await s.get('/api/v1/navigation')).statusCode).toBe(401);
    expect((await s.post('/api/v1/auth/mfa/verify', { code: '123456' })).statusCode).toBe(401);
    const ok = await s.post('/api/v1/auth/mfa/verify', { code: totpNow(secret) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().context.companyCode).toBe('SRC');
    expect((await s.get('/api/v1/navigation')).statusCode).toBe(200);
  });

  it('a recovery code works exactly once', async () => {
    const a = await env.signIn('retail@demo.example');
    expect((await a.post('/api/v1/auth/mfa/verify', { recoveryCode: recovery[0] })).statusCode).toBe(200);
    const b = await env.signIn('retail@demo.example');
    expect((await b.post('/api/v1/auth/mfa/verify', { recoveryCode: recovery[0] })).statusCode).toBe(401);
  });

  it('verification attempts are rate limited', async () => {
    const s = await env.signIn('retail@demo.example');
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await s.post('/api/v1/auth/mfa/verify', { code: '111111' })).statusCode);
    expect(codes.at(-1)).toBe(429);
    await env.admin.query('DELETE FROM app.rate_limits');
  });

  it('privileged roles are blocked until MFA is on when the tenant enforces it', async () => {
    await env.admin.query("UPDATE app.tenants SET enforce_mfa_privileged = true WHERE slug = 'demo-distribution'");
    try {
      const admin = await env.signIn('admin@demo.example');
      await admin.enter('DDL');
      const r = await admin.get('/api/v1/navigation');
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe('mfa_setup_required');
      const viewer = await env.signIn('viewer@demo.example'); // not privileged
      expect((await viewer.get('/api/v1/navigation')).statusCode).toBe(200);
    } finally {
      await env.admin.query("UPDATE app.tenants SET enforce_mfa_privileged = false WHERE slug = 'demo-distribution'");
    }
  });
});

describe('password reset', () => {
  it('does not reveal whether an email exists and queues a mail only for real accounts', async () => {
    const anon = await env.signIn('nobody@demo.example', WRONG_PW);
    const a = await anon.post('/api/v1/auth/password-reset/request', { email: 'nobody@demo.example' });
    const b = await anon.post('/api/v1/auth/password-reset/request', { email: 'viewer@demo.example' });
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    expect(a.json()).toEqual(b.json());
    expect(await lastMail('nobody@demo.example', 'password_reset')).toBeUndefined();
    expect((await lastMail('viewer@demo.example', 'password_reset')).link).toContain('/reset-password#token=');
  });

  it('resets once, revokes existing sessions, and the old password stops working', async () => {
    const before = await env.signIn('viewer@demo.example');
    expect((await before.get('/api/v1/session')).statusCode).toBe(200);
    const link = (await lastMail('viewer@demo.example', 'password_reset')).link;
    const anon = await env.signIn('nobody@demo.example', WRONG_PW);
    expect((await anon.post('/api/v1/auth/password-reset/confirm', { token: tokenOf(link), password: 'short' })).statusCode).toBe(400);
    expect((await anon.post('/api/v1/auth/password-reset/confirm', { token: tokenOf(link), password: RESET_PW })).statusCode).toBe(204);
    expect((await anon.post('/api/v1/auth/password-reset/confirm', { token: tokenOf(link), password: ANOTHER_PW })).statusCode).toBe(400);
    expect((await before.get('/api/v1/session')).statusCode).toBe(401);
    expect((await env.signIn('viewer@demo.example')).res.statusCode).toBe(401);
    expect((await env.signIn('viewer@demo.example', RESET_PW)).res.statusCode).toBe(200);
  });
});

describe('invitations and maker-checker', () => {
  it('an ordinary-role invitation is usable at once; a new person registers through it', async () => {
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DDL');
    const viewerRole = (await env.admin.query("SELECT id FROM app.roles WHERE tenant_id = $1 AND code = 'viewer'", [env.ids['demo-distribution']])).rows[0].id;
    const r = await admin.post('/api/v1/invitations', { email: 'newhire@demo.example', roleId: viewerRole });
    expect(r.statusCode).toBe(201);
    expect(r.json().acceptUrl).toContain('/invite#token=');
    const mail = await lastMail('newhire@demo.example', 'invitation');
    expect(mail.link).toBe(r.json().acceptUrl);
    const anon = await env.signIn('nobody@demo.example', WRONG_PW);
    const look = await anon.get(`/api/v1/auth/invitations/lookup?token=${tokenOf(mail.link)}`);
    expect(look.json()).toMatchObject({ email: 'newhire@demo.example', roleName: 'Viewer', userExists: false });
    const reg = await anon.post('/api/v1/auth/invitations/register', { token: tokenOf(mail.link), displayName: 'New Hire', password: INVITE_PW });
    expect(reg.statusCode).toBe(200);
    expect(reg.json().context.companyCode).toBe('DDL');
    // token cannot be reused
    expect((await anon.post('/api/v1/auth/invitations/register', { token: tokenOf(mail.link), displayName: 'Again', password: INVITE_PW })).statusCode).toBe(400);
    await env.worker.drain();
    const note = (await env.admin.query("SELECT count(*)::int n FROM app.notifications WHERE user_id = $1 AND kind = 'invitation.accepted'", [env.ids['admin@demo.example']])).rows[0].n;
    expect(note).toBe(1);
  });

  it('an existing user must be signed in with the invited email to accept', async () => {
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DMF');
    const viewerRole = (await env.admin.query("SELECT id FROM app.roles WHERE tenant_id = $1 AND code = 'viewer'", [env.ids['demo-distribution']])).rows[0].id;
    const link = (await admin.post('/api/v1/invitations', { email: 'retail@demo.example', roleId: viewerRole })).json().acceptUrl;
    const wrong = await env.signIn('owner@demo.example');
    expect((await wrong.post('/api/v1/auth/invitations/accept', { token: tokenOf(link) })).json().code).toBe('invitation_email_mismatch');
  });

  it('a privileged invitation waits for an independent approver; self-approval is refused by the database', async () => {
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DDL');
    const ownerRole = (await env.admin.query("SELECT id FROM app.roles WHERE tenant_id = $1 AND code = 'owner'", [env.ids['demo-distribution']])).rows[0].id;
    const r = await admin.post('/api/v1/invitations', { email: 'cfo@demo.example', roleId: ownerRole });
    expect(r.statusCode).toBe(202);
    expect(r.json().state).toBe('pending_approval');
    expect(await lastMail('cfo@demo.example', 'invitation')).toBeUndefined();
    const approvalId = r.json().approvalId;

    // maker cannot check their own request
    const self = await admin.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' });
    expect(self.statusCode).toBe(403);
    expect(self.json().code).toBe('self_approval');

    // a member without the approver permission cannot decide
    const viewer = await env.signIn('viewer@demo.example', RESET_PW);
    expect((await viewer.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);

    // the owner (independent checker) was notified and approves
    const owner = await env.signIn('owner@demo.example');
    await owner.enter('DDL');
    const inbox = (await owner.get('/api/v1/notifications')).json();
    expect(inbox.items.some((n: { kind: string }) => n.kind === 'approval.requested')).toBe(true);
    const list = (await owner.get('/api/v1/approvals')).json().items;
    expect(list.find((x: { id: string }) => x.id === approvalId).canDecide).toBe(true);
    const ok = await owner.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve', comment: 'Checked with HR' });
    expect(ok.json().state).toBe('approved');
    expect((await owner.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(409);

    await env.worker.drain();
    const state = (await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [approvalId])).rows[0].state;
    expect(state).toBe('executed');
    expect((await lastMail('cfo@demo.example', 'invitation')).link).toContain('/invite#token=');
    expect((await env.admin.query("SELECT state FROM app.invitations WHERE email = 'cfo@demo.example'")).rows[0].state).toBe('active');
  });

  it('a tampered approval payload is not executed', async () => {
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DDL');
    const ownerRole = (await env.admin.query("SELECT id FROM app.roles WHERE tenant_id = $1 AND code = 'owner'", [env.ids['demo-distribution']])).rows[0].id;
    const viewerMembership = (await env.admin.query('SELECT id FROM app.memberships WHERE tenant_id = $1 AND user_id = $2', [env.ids['demo-distribution'], env.ids['viewer@demo.example']])).rows[0].id;
    const r = await admin.post(`/api/v1/members/${viewerMembership}/roles`, { roleId: ownerRole });
    expect(r.statusCode).toBe(202);
    const approvalId = r.json().approvalId;
    // even the table owner cannot change the payload: the state-machine trigger refuses it
    await expect(env.admin.query(`UPDATE app.approval_requests SET payload = '{"membershipId":"x"}' WHERE id = $1`, [approvalId])).rejects.toThrow(/APPROVAL_IMMUTABLE/);
    // simulate a tampered digest by bypassing the trigger as superuser
    await env.admin.query('ALTER TABLE app.approval_requests DISABLE TRIGGER approval_request_transition');
    await env.admin.query(`UPDATE app.approval_requests SET payload_digest = repeat('a', 64) WHERE id = $1`, [approvalId]);
    await env.admin.query('ALTER TABLE app.approval_requests ENABLE TRIGGER approval_request_transition');
    const owner = await env.signIn('owner@demo.example');
    await owner.enter('DDL');
    expect((await owner.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect((await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [approvalId])).rows[0].state).toBe('failed');
    const roles = (await env.admin.query("SELECT count(*)::int n FROM app.role_assignments ra JOIN app.roles r ON r.id = ra.role_id WHERE ra.membership_id = $1 AND r.code = 'owner'", [viewerMembership])).rows[0].n;
    expect(roles).toBe(0);
  });

  it('nobody can change their own roles', async () => {
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DDL');
    const mine = (await env.admin.query('SELECT id FROM app.memberships WHERE tenant_id = $1 AND user_id = $2', [env.ids['demo-distribution'], env.ids['admin@demo.example']])).rows[0].id;
    const viewerRole = (await env.admin.query("SELECT id FROM app.roles WHERE tenant_id = $1 AND code = 'viewer'", [env.ids['demo-distribution']])).rows[0].id;
    expect((await admin.post(`/api/v1/members/${mine}/roles`, { roleId: viewerRole })).statusCode).toBe(403);
  });
});

describe('device sessions and revocation', () => {
  it('lists my devices, revokes one, and revokes all others', async () => {
    const a = await env.signIn('owner@demo.example');
    const b = await env.signIn('owner@demo.example');
    const list = (await a.get('/api/v1/me/sessions')).json().items;
    expect(list.filter((x: { current: boolean }) => x.current)).toHaveLength(1);
    const other = list.find((x: { current: boolean }) => !x.current);
    expect((await a.post(`/api/v1/me/sessions/${other.id}/actions/revoke`)).statusCode).toBe(204);
    const c = await env.signIn('owner@demo.example');
    expect((await a.post('/api/v1/me/sessions/actions/revoke-others')).json().revoked).toBeGreaterThan(0);
    expect((await c.get('/api/v1/session')).statusCode).toBe(401);
    expect((await a.get('/api/v1/session')).statusCode).toBe(200);
    void b;
  });

  it('an admin can revoke a member\'s sessions and suspend them; both are audited', async () => {
    const victim = await env.signIn('owner@demo.example');
    const admin = await env.signIn('admin@demo.example');
    await admin.enter('DDL');
    const m = (await env.admin.query('SELECT id FROM app.memberships WHERE tenant_id = $1 AND user_id = $2', [env.ids['demo-distribution'], env.ids['owner@demo.example']])).rows[0].id;
    expect((await admin.post(`/api/v1/members/${m}/actions/revoke-sessions`)).statusCode).toBe(200);
    expect((await victim.get('/api/v1/session')).statusCode).toBe(401);
    expect((await admin.post(`/api/v1/members/${m}/actions/suspend`)).json().state).toBe('suspended');
    const back = await env.signIn('owner@demo.example');
    expect(back.res.json().workspaces.map((w: { companyCode: string }) => w.companyCode)).toEqual(['SRC']);
    expect((await admin.post(`/api/v1/members/${m}/actions/restore`)).json().state).toBe('active');
    const audited = (await env.admin.query("SELECT array_agg(action ORDER BY seq) a FROM app.audit_events WHERE action LIKE 'membership.%'")).rows[0].a;
    expect(audited).toEqual(['membership.revoke-sessions', 'membership.suspend', 'membership.restore']);
  });

  it('password change keeps this session and ends the others', async () => {
    const a = await env.signIn('retail@demo.example');
    // retail has MFA from the first block; finish it with a recovery-free path: disable MFA via admin for this test
    await env.admin.query("UPDATE app.users SET mfa_enabled = false WHERE email = 'retail@demo.example'");
    const s1 = await env.signIn('retail@demo.example');
    const s2 = await env.signIn('retail@demo.example');
    expect((await s1.post('/api/v1/me/password', { currentPassword: 'wrong', newPassword: CHANGED_PW })).statusCode).toBe(400);
    expect((await s1.post('/api/v1/me/password', { currentPassword: PASSWORD, newPassword: CHANGED_PW })).statusCode).toBe(204);
    expect((await s1.get('/api/v1/session')).statusCode).toBe(200);
    expect((await s2.get('/api/v1/session')).statusCode).toBe(401);
    void a;
  });
});

describe('shared rate limiting', () => {
  it('limits are stored in PostgreSQL, so a second API instance sees the same counter', async () => {
    const { buildApp } = await import('../../src/app.ts');
    const second = await buildApp(env.pool, env.config);
    const attempt = (app: typeof env.app) => app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'owner@demo.example', password: WRONG_PW } });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await attempt(env.app)).statusCode);
    for (let i = 0; i < 5; i++) codes.push((await attempt(second)).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
    await second.close();
  });
});
