import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type pg from 'pg';
import type { Config } from './config.ts';
import { createCore, type Core } from './core/core.ts';
import { isConnectionError } from './db.ts';
import { Problem } from './lib/problem.ts';
import { accessModule } from './modules/access/routes.ts';
import { approvalsModule } from './modules/approvals/routes.ts';
import { auditModule } from './modules/audit/routes.ts';
import { authModule } from './modules/auth/routes.ts';
import { dashboardModule } from './modules/dashboard/routes.ts';
import { registerEventHandlers } from './modules/events.ts';
import { filesModule } from './modules/files/routes.ts';
import { jobsModule } from './modules/jobs/routes.ts';
import { notificationsModule } from './modules/notifications/routes.ts';
import { organizationModule } from './modules/organization/routes.ts';
import { searchModule } from './modules/search/routes.ts';
import { masterdataModule } from './modules/masterdata/routes.ts';
import { ledgerModule } from './modules/ledger/routes.ts';
import { inventoryModule } from './modules/inventory/routes.ts';
import { partyCreditModule } from './modules/trade/credit.ts';
import { purchaseModule } from './modules/trade/purchase.ts';
import { salesModule } from './modules/trade/sales.ts';

/** Business modules: each is an independent Fastify plugin with its own routes and SQL. */
const MODULES = [authModule, dashboardModule, organizationModule, accessModule, approvalsModule, notificationsModule, searchModule, auditModule, filesModule, jobsModule, masterdataModule, ledgerModule, inventoryModule, partyCreditModule, purchaseModule, salesModule];

export async function buildApp(pool: pg.Pool, config: Config): Promise<FastifyInstance & { core: Core }> {
  const app = Fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]'] },
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && /^[\w-]{8,64}$/.test(h) ? h : randomUUID(); },
    bodyLimit: 64 * 1024,
    trustProxy: process.env.TRUST_PROXY === 'true',
  });
  await app.register(cookie);
  const core = createCore(pool, config);
  registerEventHandlers(core);

  const serveWeb = Boolean(config.webDist && existsSync(config.webDist));
  if (serveWeb) await app.register(fastifyStatic, { root: config.webDist!, wildcard: false });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    const send = (status: number, code: string, title: string, extra: object = {}) =>
      reply.code(status).type('application/problem+json').send({ type: 'about:blank', title, status, code, requestId: req.id, ...extra });
    if (err instanceof Problem) return send(err.status, err.code, err.message, { detail: err.detail, errors: err.errors });
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413) return send(413, 'too_large', 'Upload is too large');
    if (status === 415) return send(415, 'unsupported_type', 'Unsupported content type');
    if (status && status >= 400 && status < 500) return send(status, 'invalid', 'Invalid request');
    req.log.error(err);
    if (isConnectionError(err)) {
      // A write may or may not have been committed when the connection broke; retry with the same Idempotency-Key.
      reply.header('retry-after', '2');
      return send(503, 'database_unavailable', 'The system is reconnecting. Try again in a few seconds.');
    }
    return send(500, 'internal', 'Unexpected error');
  });

  app.get('/api/v1/health', async () => { await pool.query('SELECT 1'); return { status: 'ok' }; });
  for (const m of MODULES) await app.register(m, { core });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).type('application/problem+json').send({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found', requestId: req.id });
    if (serveWeb) return reply.sendFile('index.html');
    return reply.code(404).send();
  });
  return Object.assign(app, { core }) as unknown as FastifyInstance & { core: Core };
}
