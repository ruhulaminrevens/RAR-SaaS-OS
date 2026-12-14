import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type pg from 'pg';
import { verifyPassword, DUMMY_HASH } from '@rar/db';
import type { Config } from './config.ts';
import { withScope } from './db.ts';
import { Problem, forbidden, invalid, noContext, tooMany, unauthenticated } from './lib/problem.ts';
import { can, catalog, navigationFor, IMPLEMENTED_ROUTES, type Grant } from './lib/permissions.ts';
import { createLimiter } from './lib/rateLimit.ts';

const SESSION_COOKIE = 'rar_session';
const CSRF_COOKIE = 'rar_csrf';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

interface Session { id: string; userId: string; tenantId: string | null; companyId: string | null; csrfHash: string }
declare module 'fastify' {
  interface FastifyRequest { session?: Session }
}

export interface Workspace { tenantId: string; tenantSlug: string; tenantName: string; companyId: string; companyCode: string; companyName: string; baseCurrency: string }

export async function buildApp(pool: pg.Pool, config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]'] },
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && /^[\w-]{8,64}$/.test(h) ? h : randomUUID(); },
    bodyLimit: 64 * 1024,
  });
  await app.register(cookie);
  // Serve the built web app (single origin keeps cookies first-party and CSRF simple).
  const serveWeb = Boolean(config.webDist && existsSync(config.webDist));
  if (serveWeb) await app.register(fastifyStatic, { root: config.webDist!, wildcard: false });
  const loginLimiter = createLimiter(10, 15 * 60_000);

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof Problem) {
      return reply.code(err.status).type('application/problem+json').send({ type: 'about:blank', title: err.message, status: err.status, code: err.code, detail: err.detail, requestId: req.id });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).type('application/problem+json').send({ type: 'about:blank', title: 'Invalid request', status, code: 'invalid', requestId: req.id });
    }
    req.log.error(err);
    return reply.code(500).type('application/problem+json').send({ type: 'about:blank', title: 'Unexpected error', status: 500, code: 'internal', requestId: req.id });
  });

  const cookieOpts = (httpOnly: boolean, maxAge: number) => ({ path: '/', httpOnly, sameSite: 'lax' as const, secure: config.cookieSecure, maxAge });

  // ---- session resolution + CSRF ------------------------------------------------
  async function loadSession(req: FastifyRequest): Promise<Session | undefined> {
    const token = req.cookies[SESSION_COOKIE];
    if (!token || token.length > 100) return undefined;
    const { rows } = await pool.query<{ id: string; user_id: string; tenant_id: string | null; company_id: string | null; csrf_hash: string }>(
      `UPDATE app.sessions SET last_seen_at = now() WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
       RETURNING id, user_id, tenant_id, company_id, csrf_hash`, [sha256(token)]);
    const r = rows[0];
    return r && { id: r.id, userId: r.user_id, tenantId: r.tenant_id, companyId: r.company_id, csrfHash: r.csrf_hash };
  }

  async function requireSession(req: FastifyRequest): Promise<Session> {
    const s = req.session ?? (await loadSession(req));
    if (!s) throw unauthenticated();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || sha256(header) !== s.csrfHash) throw forbidden('Missing or invalid CSRF token');
    }
    req.session = s;
    return s;
  }

  /** Workspace-scoped work: re-checks membership on every request, loads grants, runs under RLS. */
  async function inWorkspace<T>(req: FastifyRequest, fn: (c: pg.PoolClient, grants: Grant[], s: Session) => Promise<T>): Promise<T> {
    const s = await requireSession(req);
    if (!s.tenantId || !s.companyId) throw noContext();
    const scope = { userId: s.userId, tenantId: s.tenantId, companyId: s.companyId };
    try {
      return await scopedWork(scope, s, fn);
    } catch (e) {
      // The work transaction rolled back; record the denial separately so it is not lost.
      if (e instanceof Problem && e.audit) {
        const a = e.audit;
        await withScope(pool, scope, (c) => audit(c, req, a.action, a.target, {}, 'denied')).catch((err) => req.log.error(err));
      }
      throw e;
    }
  }

  async function scopedWork<T>(scope: { userId: string; tenantId: string; companyId: string }, s: Session, fn: (c: pg.PoolClient, grants: Grant[], s: Session) => Promise<T>): Promise<T> {
    return withScope(pool, scope, async (c) => {
      const grants = (await c.query<Grant>(
        `SELECT rp.permission, rp.effect
           FROM memberships m
           JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
           JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id AND (ra.company_id IS NULL OR ra.company_id = current_company())
           JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
          WHERE m.user_id = current_app_user() AND m.state = 'active'`)).rows;
      const member = await c.query(
        `SELECT 1 FROM memberships m JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id
          WHERE m.user_id = current_app_user() AND m.state = 'active' AND ms.company_id = current_company()`);
      if (member.rowCount === 0) throw forbidden('Your access to this company was removed');
      return fn(c, grants, s);
    });
  }

  const audit = (c: pg.PoolClient, req: FastifyRequest, action: string, target: string | null, detail: object = {}, outcome = 'success') =>
    c.query(`INSERT INTO audit_events(tenant_id, company_id, actor_user_id, action, target, request_id, outcome, detail)
             VALUES (current_tenant(), current_company(), current_app_user(), $1, $2, $3, $4, $5)`, [action, target, req.id, outcome, JSON.stringify(detail)]);

  async function workspacesOf(userId: string): Promise<Workspace[]> {
    return withScope(pool, { userId }, async (c) => (await c.query<Workspace>(
      `SELECT tenant_id AS "tenantId", tenant_slug AS "tenantSlug", tenant_name AS "tenantName", company_id AS "companyId",
              company_code AS "companyCode", company_name AS "companyName", base_currency AS "baseCurrency"
         FROM user_workspaces(current_app_user())`)).rows);
  }

  async function sessionView(s: Session) {
    const user = await withScope(pool, { userId: s.userId }, async (c) =>
      (await c.query<{ id: string; email: string; displayName: string }>('SELECT id, email, display_name AS "displayName" FROM users WHERE id = current_app_user()')).rows[0]);
    const workspaces = await workspacesOf(s.userId);
    const current = workspaces.find((w) => w.tenantId === s.tenantId && w.companyId === s.companyId) ?? null;
    return { user, workspaces, context: current };
  }

  // ---- routes ----------------------------------------------------------------------
  app.get('/api/v1/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  app.post<{ Body: { email?: unknown; password?: unknown } }>('/api/v1/auth/login', async (req, reply) => {
    if (!req.headers['content-type']?.startsWith('application/json')) throw invalid('JSON body required');
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string' || email.length > 254 || password.length > 256) throw invalid('email and password are required');
    const key = `${req.ip}|${email.toLowerCase()}`;
    if (!loginLimiter.hit(key)) throw tooMany();
    const row = (await pool.query<{ user_id: string; password_hash: string; state: string }>('SELECT user_id, password_hash, state FROM app.auth_lookup($1)', [email])).rows[0];
    const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok || row.state !== 'active') {
      req.log.info({ event: 'auth.login.failed' }, 'login failed');
      throw new Problem(401, 'invalid_credentials', 'Email or password is incorrect');
    }
    loginLimiter.reset(key);
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    const workspaces = await workspacesOf(row.user_id);
    // Auto-select when the user has exactly one workspace.
    const only = workspaces.length === 1 ? workspaces[0]! : null;
    const ttl = config.sessionTtlHours * 3600;
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO app.sessions(token_hash, csrf_hash, user_id, tenant_id, company_id, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6)) RETURNING id`,
      [sha256(token), sha256(csrf), row.user_id, only?.tenantId ?? null, only?.companyId ?? null, ttl]);
    const s: Session = { id: ins.rows[0]!.id, userId: row.user_id, tenantId: only?.tenantId ?? null, companyId: only?.companyId ?? null, csrfHash: sha256(csrf) };
    if (only) await withScope(pool, { userId: s.userId, tenantId: s.tenantId, companyId: s.companyId }, (c) => audit(c, req, 'auth.login', null));
    reply.setCookie(SESSION_COOKIE, token, cookieOpts(true, ttl));
    reply.setCookie(CSRF_COOKIE, csrf, cookieOpts(false, ttl));
    return sessionView(s);
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const s = await requireSession(req);
    await pool.query('UPDATE app.sessions SET revoked_at = now() WHERE id = $1', [s.id]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' }).clearCookie(CSRF_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/api/v1/session', async (req) => sessionView(await requireSession(req)));

  app.post<{ Body: { tenantId?: unknown; companyId?: unknown } }>('/api/v1/session/context', async (req) => {
    const s = await requireSession(req);
    const { tenantId, companyId } = req.body ?? {};
    if (typeof tenantId !== 'string' || typeof companyId !== 'string' || !UUID.test(tenantId) || !UUID.test(companyId)) throw invalid('tenantId and companyId are required');
    const target = (await workspacesOf(s.userId)).find((w) => w.tenantId === tenantId && w.companyId === companyId);
    // Same answer for "does not exist" and "not yours": never leak other tenants' existence.
    if (!target) throw forbidden('No access to that workspace');
    await pool.query('UPDATE app.sessions SET tenant_id = $2, company_id = $3 WHERE id = $1', [s.id, tenantId, companyId]);
    const next = { ...s, tenantId, companyId };
    await withScope(pool, { userId: s.userId, tenantId, companyId }, (c) => audit(c, req, 'session.context.switch', `company:${target.companyCode}`, { from: s.companyId }));
    return sessionView(next);
  });

  app.get('/api/v1/navigation', async (req) => inWorkspace(req, async (_c, grants) => ({ modules: navigationFor(grants) })));

  app.get('/api/v1/me/permissions', async (req) => inWorkspace(req, async (_c, grants) => ({ grants })));

  app.get('/api/v1/branches', async (req) => inWorkspace(req, async (c, grants) => {
    if (!can(grants, 'organization.branches.read') && !can(grants, 'command-center.executive-overview.read')) throw forbidden();
    return { items: (await c.query('SELECT id, code, name, state FROM branches WHERE company_id = current_company() ORDER BY code')).rows };
  }));

  app.get('/api/v1/dashboards/executive-overview/metrics', async (req) => inWorkspace(req, async (c, grants) => {
    if (!can(grants, 'command-center.executive-overview.read')) {
      const e = forbidden();
      e.audit = { action: 'dashboard.read', target: 'executive-overview' };
      throw e;
    }
    const one = async (sql: string) => Number((await c.query<{ n: string }>(sql)).rows[0]?.n ?? 0);
    const company = (await c.query(
      `SELECT code, legal_name AS "legalName", base_currency AS "baseCurrency", timezone FROM companies WHERE id = current_company()`)).rows[0];
    const metrics = [
      { key: 'companies', label: 'Companies you can access', value: await one(
        `SELECT count(*) n FROM membership_scopes ms JOIN memberships m ON m.tenant_id = ms.tenant_id AND m.id = ms.membership_id WHERE m.user_id = current_app_user() AND m.state = 'active'`),
        definition: 'Companies in this workspace where you have an active membership scope.', source: 'membership_scopes' },
      { key: 'branches', label: 'Branches', value: await one(`SELECT count(*) n FROM branches WHERE company_id = current_company() AND state = 'active'`),
        definition: 'Active branches of the selected company.', source: 'branches' },
      { key: 'members', label: 'People with access', value: await one(
        `SELECT count(DISTINCT m.user_id) n FROM membership_scopes ms JOIN memberships m ON m.tenant_id = ms.tenant_id AND m.id = ms.membership_id WHERE ms.company_id = current_company() AND m.state = 'active'`),
        definition: 'Active members scoped to the selected company.', source: 'memberships' },
      { key: 'activity7d', label: 'Audit events (7 days)', value: await one(
        `SELECT count(*) n FROM audit_events WHERE company_id = current_company() AND created_at > now() - interval '7 days'`),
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
    const nav = navigationFor(grants);
    const phases = catalog.reduce<Record<string, number>>((acc, m) => ((acc[m.phase] = (acc[m.phase] ?? 0) + 1), acc), {});
    return {
      asOf: new Date().toISOString(),
      company, metrics, recent, roles,
      modules: { total: catalog.length, accessible: nav.length, implementedScreens: IMPLEMENTED_ROUTES.size, byPhase: phases },
      note: 'Business KPIs (sales, cash, stock) arrive with the ledger and inventory engines (S210/S220). Nothing here is sample data.',
    };
  }));

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).type('application/problem+json').send({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found', requestId: req.id });
    if (serveWeb) return reply.sendFile('index.html');
    return reply.code(404).send();
  });
  return app;
}

