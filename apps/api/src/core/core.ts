import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Config } from '../config.ts';
import { withScope, type Scope } from '../db.ts';
import { sha256 } from '../lib/crypto.ts';
import { can, type Grant } from '../lib/permissions.ts';
import { Problem, forbidden, noContext, tooMany, unauthenticated, conflict } from '../lib/problem.ts';
import { isEntitled, loadEntitlements } from '../modules/organization/entitlements.ts';

export const SESSION_COOKIE = 'rar_session';
export const CSRF_COOKIE = 'rar_csrf';
/** Sent by the web client with the company it believes is active (multi-tab safety). */
export const COMPANY_HEADER = 'x-rar-company';

export interface Session { id: string; userId: string; tenantId: string | null; companyId: string | null; csrfHash: string; mfaPending: boolean }
export interface WorkspaceScope { userId: string; tenantId: string; companyId: string }

declare module 'fastify' {
  interface FastifyRequest { session?: Session }
}

export interface Workspace { tenantId: string; tenantSlug: string; tenantName: string; companyId: string; companyCode: string; companyName: string; baseCurrency: string }

export interface WorkCtx {
  c: pg.PoolClient;
  grants: Grant[];
  session: Session;
  scope: WorkspaceScope;
  entitled: Set<string>;
  /** Throws 403 (audited) unless every listed permission is granted. */
  require(...permissions: string[]): void;
  can(permission: string): boolean;
}

export interface InWorkspaceOptions {
  /** Skip the MFA enforcement check (used by nothing that changes data). */
  allowWithoutMfa?: boolean;
}

export type Core = ReturnType<typeof createCore>;

export function createCore(pool: pg.Pool, config: Config) {
  async function rateLimit(key: string, max: number, windowSecs: number): Promise<void> {
    const r = await pool.query<{ ok: boolean }>('SELECT app.rate_hit($1, $2, $3) AS ok', [sha256(key), max, windowSecs]);
    if (!r.rows[0]?.ok) throw tooMany();
  }
  const rateReset = (key: string) => pool.query('SELECT app.rate_reset($1)', [sha256(key)]);

  async function loadSession(req: FastifyRequest): Promise<Session | undefined> {
    const raw = req.cookies?.[SESSION_COOKIE];
    if (!raw || raw.length > 100) return undefined;
    const { rows } = await pool.query<{ session_id: string; user_id: string; tenant_id: string | null; company_id: string | null; csrf_hash: string; mfa_pending: boolean }>(
      'SELECT * FROM app.session_resolve($1)', [sha256(raw)]);
    const r = rows[0];
    return r && { id: r.session_id, userId: r.user_id, tenantId: r.tenant_id, companyId: r.company_id, csrfHash: r.csrf_hash, mfaPending: r.mfa_pending };
  }

  /**
   * Resolves the session, enforces CSRF on writes, and refuses MFA-pending sessions
   * unless the route opts in.
   */
  async function requireSession(req: FastifyRequest, opts: { allowMfaPending?: boolean } = {}): Promise<Session> {
    const s = req.session ?? (await loadSession(req));
    if (!s) throw unauthenticated();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || sha256(header) !== s.csrfHash) throw forbidden('Missing or invalid CSRF token');
    }
    if (s.mfaPending && !opts.allowMfaPending) throw new Problem(401, 'mfa_required', 'Enter your authentication code to finish signing in');
    req.session = s;
    return s;
  }

  async function audit(c: pg.PoolClient, req: FastifyRequest | null, action: string, target: string | null, detail: object = {}, outcome = 'success') {
    await c.query(
      `INSERT INTO audit_events(tenant_id, company_id, actor_user_id, action, target, request_id, outcome, detail)
       VALUES (current_tenant(), current_company(), current_app_user(), $1, $2, $3, $4, $5)`,
      [action, target, req?.id ?? null, outcome, JSON.stringify(detail)]);
  }

  async function emit(c: pg.PoolClient, topic: string, payload: object) {
    await c.query(`INSERT INTO outbox_events(tenant_id, company_id, topic, payload, actor_user_id)
                   VALUES (current_tenant(), current_company(), $1, $2, current_app_user())`, [topic, JSON.stringify(payload)]);
  }

  async function notify(c: pg.PoolClient, userId: string, n: { kind: string; title: string; body?: string; link?: string }) {
    await c.query(`INSERT INTO notifications(tenant_id, company_id, user_id, kind, title, body, link)
                   VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5)`, [userId, n.kind, n.title, n.body ?? null, n.link ?? null]);
  }

  async function grantsFor(c: pg.PoolClient): Promise<{ grants: Grant[]; privileged: boolean }> {
    const rows = (await c.query<Grant & { is_privileged: boolean }>(
      `SELECT rp.permission, rp.effect, r.is_privileged
         FROM memberships m
         JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
         JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id AND (ra.company_id IS NULL OR ra.company_id = current_company())
         JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
         JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
        WHERE m.user_id = current_app_user() AND m.state = 'active'`)).rows;
    return { grants: rows.map(({ permission, effect }) => ({ permission, effect })), privileged: rows.some((r) => r.is_privileged) };
  }

  /**
   * Workspace-scoped work, in one transaction under RLS:
   * - session context must exist and match the company the client thinks it is in (multi-tab safety);
   * - membership, tenant state, company state and user state are re-checked by session_resolve and here;
   * - MFA is enforced for privileged roles when the tenant requires it;
   * - denials marked with Problem.audit are recorded after rollback.
   */
  async function inWorkspace<T>(req: FastifyRequest, fn: (w: WorkCtx) => Promise<T>, opts: InWorkspaceOptions = {}): Promise<T> {
    const s = await requireSession(req);
    if (!s.tenantId || !s.companyId) throw noContext();
    const claimed = req.headers[COMPANY_HEADER];
    if (typeof claimed === 'string' && claimed !== s.companyId) {
      throw conflict('context_changed', 'The active company changed in another tab. Reload to continue.');
    }
    if (req.method !== 'GET' && typeof claimed !== 'string') {
      throw conflict('context_required', `Send the ${COMPANY_HEADER} header with the active company on changes`);
    }
    const scope: WorkspaceScope = { userId: s.userId, tenantId: s.tenantId, companyId: s.companyId };
    try {
      return await withScope(pool, scope, async (c) => {
        const { grants, privileged } = await grantsFor(c);
        const member = await c.query(
          `SELECT t.enforce_mfa_privileged FROM memberships m
             JOIN membership_scopes ms ON ms.tenant_id = m.tenant_id AND ms.membership_id = m.id AND ms.company_id = current_company()
             JOIN tenants t ON t.id = m.tenant_id AND t.state = 'active'
            WHERE m.user_id = current_app_user() AND m.state = 'active'`);
        if (member.rowCount === 0) throw forbidden('Your access to this company was removed');
        if (!opts.allowWithoutMfa && privileged && member.rows[0].enforce_mfa_privileged) {
          const mfa = await c.query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM app.auth_mfa_state(current_app_user())');
          if (!mfa.rows[0]?.mfa_enabled) throw new Problem(403, 'mfa_setup_required', 'Your role requires two-step verification. Set it up in My account.');
        }
        const entitled = await loadEntitlements(c);
        const w: WorkCtx = {
          c, grants, session: s, scope, entitled,
          can: (p) => can(grants, p) && isEntitled(entitled, p),
          require(...permissions) {
            for (const p of permissions) {
              if (!w.can(p)) {
                const e = forbidden();
                e.audit = { action: 'permission.denied', target: p };
                throw e;
              }
            }
          },
        };
        return fn(w);
      });
    } catch (e) {
      if (e instanceof Problem && e.audit) {
        const a = e.audit;
        await withScope(pool, scope, (c) => audit(c, req, a.action, a.target, a.detail ?? {}, a.outcome ?? 'denied')).catch((err) => req.log.error(err));
      }
      throw e;
    }
  }

  async function workspacesOf(userId: string): Promise<Workspace[]> {
    return withScope(pool, { userId }, async (c) => (await c.query<Workspace>(
      `SELECT tenant_id AS "tenantId", tenant_slug AS "tenantSlug", tenant_name AS "tenantName", company_id AS "companyId",
              company_code AS "companyCode", company_name AS "companyName", base_currency AS "baseCurrency"
         FROM user_workspaces(current_app_user())`)).rows);
  }

  const scoped = <T>(scope: Scope | null, fn: (c: pg.PoolClient) => Promise<T>) => withScope(pool, scope, fn);

  return { pool, config, rateLimit, rateReset, loadSession, requireSession, inWorkspace, audit, emit, notify, workspacesOf, scoped };
}
