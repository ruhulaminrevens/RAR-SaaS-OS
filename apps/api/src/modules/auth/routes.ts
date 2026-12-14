// Auth module (S120): login with optional TOTP, logout, session/context, password reset,
// invitation acceptance, self-service MFA, password change and device sessions.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, verifyPassword, DUMMY_HASH } from '@rar/db';
import { CSRF_COOKIE, SESSION_COOKIE, type Core, type Session } from '../../core/core.ts';
import { decrypt, encrypt, sha256, token } from '../../lib/crypto.ts';
import { Problem, fromDb, invalid, forbidden, notFound } from '../../lib/problem.ts';
import { newTotpSecret, otpauthUri, verifyTotp } from '../../lib/totp.ts';
import { str, uuid, password as passwordField } from '../../lib/validate.ts';

const UA = (req: FastifyRequest) => String(req.headers['user-agent'] ?? '').slice(0, 300);

export async function authModule(app: FastifyInstance, { core }: { core: Core }) {
  const { pool, config } = core;
  const ttl = config.sessionTtlHours * 3600;
  const cookieOpts = (httpOnly: boolean) => ({ path: '/', httpOnly, sameSite: 'lax' as const, secure: config.cookieSecure, maxAge: ttl });

  async function startSession(req: FastifyRequest, reply: FastifyReply, userId: string, mfaPending: boolean): Promise<Session> {
    const raw = token(), csrf = token();
    const r = await pool.query<{ id: string }>('SELECT app.session_create($1,$2,$3,$4,$5,$6,$7) AS id',
      [sha256(raw), sha256(csrf), userId, ttl, mfaPending, UA(req), req.ip]);
    reply.setCookie(SESSION_COOKIE, raw, cookieOpts(true));
    reply.setCookie(CSRF_COOKIE, csrf, cookieOpts(false));
    const s: Session = { id: r.rows[0]!.id, userId, tenantId: null, companyId: null, csrfHash: sha256(csrf), mfaPending };
    req.session = s;
    return s;
  }

  /** After full authentication: auto-enter the only workspace, audit the sign-in there. */
  async function finishLogin(req: FastifyRequest, s: Session) {
    const ws = await core.workspacesOf(s.userId);
    if (ws.length === 1) {
      const only = ws[0]!;
      await pool.query('SELECT app.session_set_context($1,$2,$3,$4)', [s.id, s.userId, only.tenantId, only.companyId]);
      s.tenantId = only.tenantId; s.companyId = only.companyId;
      await core.scoped({ userId: s.userId, tenantId: s.tenantId, companyId: s.companyId }, (c) => core.audit(c, req, 'auth.login', null));
    }
  }

  async function sessionView(s: Session) {
    const user = await core.scoped({ userId: s.userId }, async (c) => (await c.query<{ id: string; email: string; displayName: string }>(
      'SELECT id, email, display_name AS "displayName" FROM users WHERE id = current_app_user()')).rows[0]);
    const mfa = (await pool.query<{ mfa_enabled: boolean; recovery_count: number }>('SELECT * FROM app.auth_mfa_state($1)', [s.userId])).rows[0];
    const workspaces = await core.workspacesOf(s.userId);
    const context = workspaces.find((w) => w.tenantId === s.tenantId && w.companyId === s.companyId) ?? null;
    return { user, mfa: { enabled: Boolean(mfa?.mfa_enabled), recoveryCodesLeft: mfa?.recovery_count ?? 0 }, workspaces, context, sessionId: s.id };
  }

  async function verifySecondFactor(userId: string, code?: string, recoveryCode?: string): Promise<boolean> {
    const st = (await pool.query<{ mfa_enabled: boolean; mfa_secret_enc: string | null }>('SELECT * FROM app.auth_mfa_state($1)', [userId])).rows[0];
    if (!st?.mfa_secret_enc) return false;
    if (code) return verifyTotp(decrypt(config.mfaKey, st.mfa_secret_enc), code);
    if (recoveryCode) return (await pool.query<{ ok: boolean }>('SELECT app.auth_mfa_use_recovery($1,$2) AS ok', [userId, sha256(recoveryCode.trim().toUpperCase())])).rows[0]!.ok;
    return false;
  }

  // ---- login / logout ---------------------------------------------------------------
  app.post('/api/v1/auth/login', async (req, reply) => {
    if (!req.headers['content-type']?.startsWith('application/json')) throw invalid('JSON body required');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email, 'email', { max: 254 });
    const password = str(b.password, 'password', { max: 256 });
    const key = `login|${req.ip}|${email.toLowerCase()}`;
    await core.rateLimit(key, 10, 15 * 60);
    const row = (await pool.query<{ user_id: string; password_hash: string; state: string }>('SELECT user_id, password_hash, state FROM app.auth_lookup($1)', [email])).rows[0];
    const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok || row.state !== 'active') {
      req.log.info({ event: 'auth.login.failed' }, 'login failed');
      throw new Problem(401, 'invalid_credentials', 'Email or password is incorrect');
    }
    await core.rateReset(key);
    const mfa = (await pool.query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM app.auth_mfa_state($1)', [row.user_id])).rows[0];
    const s = await startSession(req, reply, row.user_id, Boolean(mfa?.mfa_enabled));
    if (s.mfaPending) return { mfaRequired: true };
    await finishLogin(req, s);
    return sessionView(s);
  });

  app.post('/api/v1/auth/mfa/verify', async (req) => {
    const s = await core.requireSession(req, { allowMfaPending: true });
    if (!s.mfaPending) return sessionView(s);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await core.rateLimit(`mfa|${s.userId}`, 5, 5 * 60);
    const ok = await verifySecondFactor(s.userId, typeof b.code === 'string' ? b.code : undefined, typeof b.recoveryCode === 'string' ? b.recoveryCode : undefined);
    if (!ok) throw new Problem(401, 'invalid_code', 'That code is not valid');
    await pool.query('SELECT app.session_mfa_passed($1,$2)', [s.id, s.userId]);
    s.mfaPending = false;
    await finishLogin(req, s);
    return sessionView(s);
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const s = await core.requireSession(req, { allowMfaPending: true });
    await pool.query('SELECT app.session_revoke($1,$2)', [s.id, s.userId]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' }).clearCookie(CSRF_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/api/v1/session', async (req) => sessionView(await core.requireSession(req)));

  app.post('/api/v1/session/context', async (req) => {
    const s = await core.requireSession(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const tenantId = uuid(b.tenantId, 'tenantId'), companyId = uuid(b.companyId, 'companyId');
    const ok = (await pool.query<{ ok: boolean }>('SELECT app.session_set_context($1,$2,$3,$4) AS ok', [s.id, s.userId, tenantId, companyId])).rows[0]!.ok;
    // Same answer for "does not exist" and "not yours": never leak other tenants' existence.
    if (!ok) throw forbidden('No access to that workspace');
    const from = s.companyId;
    s.tenantId = tenantId; s.companyId = companyId;
    await core.scoped({ userId: s.userId, tenantId, companyId }, async (c) => {
      const code = (await c.query<{ code: string }>('SELECT code FROM companies WHERE id = current_company()')).rows[0]?.code;
      await core.audit(c, req, 'session.context.switch', `company:${code}`, { from });
    });
    return sessionView(s);
  });

  // ---- password reset (no account enumeration) --------------------------------------------
  app.post('/api/v1/auth/password-reset/request', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email, 'email', { max: 254 });
    await core.rateLimit(`reset|${req.ip}`, 5, 15 * 60);
    await core.rateLimit(`reset-email|${email.toLowerCase()}`, 3, 60 * 60);
    const raw = token();
    await pool.query('SELECT app.auth_request_reset($1,$2,$3,$4)', [email, sha256(raw), `${config.publicBaseUrl}/reset-password#token=${raw}`, 30 * 60]);
    return reply.code(202).send({ status: 'If that email has an account, a reset link is on its way.' });
  });

  app.post('/api/v1/auth/password-reset/confirm', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const raw = str(b.token, 'token', { max: 100 });
    const pw = passwordField(b.password);
    await core.rateLimit(`reset-confirm|${req.ip}`, 10, 15 * 60);
    const user = (await pool.query<{ u: string | null }>('SELECT app.auth_reset_password($1,$2) AS u', [sha256(raw), await hashPassword(pw)])).rows[0]!.u;
    if (!user) throw new Problem(400, 'reset_invalid', 'This reset link is invalid or expired');
    return reply.code(204).send();
  });

  // ---- invitations (public side) ------------------------------------------------------------
  app.get('/api/v1/auth/invitations/lookup', async (req) => {
    const q = req.query as Record<string, unknown>;
    const raw = str(q.token, 'token', { max: 100 });
    await core.rateLimit(`invite-lookup|${req.ip}`, 30, 15 * 60);
    const r = (await pool.query('SELECT email, tenant_name AS "tenantName", role_name AS "roleName", expires_at AS "expiresAt", user_exists AS "userExists" FROM app.invitation_lookup($1)', [sha256(raw)])).rows[0];
    if (!r) throw notFound();
    return r;
  });

  app.post('/api/v1/auth/invitations/accept', async (req) => {
    const s = await core.requireSession(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const raw = str(b.token, 'token', { max: 100 });
    try {
      const tenantId = (await pool.query<{ t: string }>('SELECT app.invitation_accept($1,$2) AS t', [sha256(raw), s.userId])).rows[0]!.t;
      await core.scoped({ userId: s.userId, tenantId }, (c) => core.emit(c, 'invitation.accepted', { userId: s.userId }));
    } catch (e) { throw fromDb(e) ?? e; }
    return sessionView(s);
  });

  app.post('/api/v1/auth/invitations/register', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const raw = str(b.token, 'token', { max: 100 });
    const name = str(b.displayName, 'displayName', { max: 100 });
    const pw = passwordField(b.password);
    await core.rateLimit(`invite-register|${req.ip}`, 10, 15 * 60);
    let userId: string;
    try {
      userId = (await pool.query<{ u: string }>('SELECT app.invitation_register($1,$2,$3) AS u', [sha256(raw), name, await hashPassword(pw)])).rows[0]!.u;
    } catch (e) { throw fromDb(e) ?? e; }
    const s = await startSession(req, reply, userId, false);
    await finishLogin(req, s);
    const first = (await core.workspacesOf(userId))[0];
    if (first) await core.scoped({ userId, tenantId: first.tenantId }, (c) => core.emit(c, 'invitation.accepted', { userId }));
    return sessionView(s);
  });

  // ---- my account: MFA, password, devices ------------------------------------------------------
  app.post('/api/v1/me/mfa/setup', async (req) => {
    const s = await core.requireSession(req);
    const st = (await pool.query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM app.auth_mfa_state($1)', [s.userId])).rows[0];
    if (st?.mfa_enabled) throw new Problem(409, 'mfa_already_enabled', 'Two-step verification is already on');
    const secret = newTotpSecret();
    await pool.query('SELECT app.auth_mfa_store($1,$2,false,$3)', [s.userId, encrypt(config.mfaKey, secret), []]);
    const email = (await core.scoped({ userId: s.userId }, (c) => c.query<{ email: string }>('SELECT email FROM users WHERE id = current_app_user()'))).rows[0]!.email;
    return { secret, otpauthUri: otpauthUri(secret, email) };
  });

  app.post('/api/v1/me/mfa/enable', async (req) => {
    const s = await core.requireSession(req);
    const code = str((req.body as Record<string, unknown> | undefined)?.code, 'code', { max: 6 });
    await core.rateLimit(`mfa-enable|${s.userId}`, 5, 5 * 60);
    const st = (await pool.query<{ mfa_enabled: boolean; mfa_secret_enc: string | null }>('SELECT * FROM app.auth_mfa_state($1)', [s.userId])).rows[0];
    if (!st?.mfa_secret_enc || st.mfa_enabled) throw new Problem(409, 'mfa_not_pending', 'Start setup first');
    if (!verifyTotp(decrypt(config.mfaKey, st.mfa_secret_enc), code)) throw new Problem(400, 'invalid_code', 'That code is not valid');
    const codes = Array.from({ length: 8 }, () => token(6).toUpperCase().replace(/[^A-Z0-9]/g, 'X').slice(0, 8));
    await pool.query('SELECT app.auth_mfa_store($1,$2,true,$3)', [s.userId, st.mfa_secret_enc, codes.map(sha256)]);
    await pool.query('SELECT app.session_revoke_all($1,$2)', [s.userId, s.id]);
    return { enabled: true, recoveryCodes: codes };
  });

  app.post('/api/v1/me/mfa/disable', async (req) => {
    const s = await core.requireSession(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await core.rateLimit(`mfa-disable|${s.userId}`, 5, 5 * 60);
    const hash = (await pool.query<{ h: string | null }>('SELECT app.auth_password_hash($1) AS h', [s.userId])).rows[0]!.h;
    const pwOk = await verifyPassword(str(b.password, 'password', { max: 256 }), hash ?? DUMMY_HASH);
    const codeOk = await verifySecondFactor(s.userId, str(b.code, 'code', { max: 6 }));
    if (!pwOk || !codeOk) throw new Problem(400, 'invalid_code', 'Password or code is not valid');
    await pool.query('SELECT app.auth_mfa_store($1,NULL,false,$2)', [s.userId, []]);
    return { enabled: false };
  });

  app.post('/api/v1/me/password', async (req, reply) => {
    const s = await core.requireSession(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await core.rateLimit(`pw-change|${s.userId}`, 5, 15 * 60);
    const hash = (await pool.query<{ h: string | null }>('SELECT app.auth_password_hash($1) AS h', [s.userId])).rows[0]!.h;
    if (!(await verifyPassword(str(b.currentPassword, 'currentPassword', { max: 256 }), hash ?? DUMMY_HASH))) throw new Problem(400, 'invalid_credentials', 'Current password is not correct');
    await pool.query('SELECT app.auth_set_password($1,$2,$3)', [s.userId, await hashPassword(passwordField(b.newPassword)), s.id]);
    return reply.code(204).send();
  });

  app.get('/api/v1/me/sessions', async (req) => {
    const s = await core.requireSession(req);
    const rows = (await pool.query('SELECT id, created_at AS "createdAt", last_seen_at AS "lastSeenAt", expires_at AS "expiresAt", user_agent AS "userAgent", ip FROM app.session_list($1)', [s.userId])).rows;
    return { items: rows.map((r) => ({ ...r, current: r.id === s.id })) };
  });

  app.post('/api/v1/me/sessions/:id/actions/revoke', async (req, reply) => {
    const s = await core.requireSession(req);
    const id = uuid((req.params as Record<string, unknown>).id, 'id');
    const ok = (await pool.query<{ ok: boolean }>('SELECT app.session_revoke($1,$2) AS ok', [id, s.userId])).rows[0]!.ok;
    if (!ok) throw notFound();
    return reply.code(204).send();
  });

  app.post('/api/v1/me/sessions/actions/revoke-others', async (req) => {
    const s = await core.requireSession(req);
    const n = (await pool.query<{ n: number }>('SELECT app.session_revoke_all($1,$2) AS n', [s.userId, s.id])).rows[0]!.n;
    return { revoked: n };
  });
}
