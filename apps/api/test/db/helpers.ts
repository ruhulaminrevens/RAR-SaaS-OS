// Shared setup for PostgreSQL integration tests. Synthetic data only.
// TEST_MIGRATION_DATABASE_URL must point at a throwaway database: setup drops schema "app".
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { migrate, resetDatabase, seed } from '@rar/db';
import { buildApp } from '../../src/app.ts';
import type { Config } from '../../src/config.ts';
import { Worker } from '../../src/modules/jobs/engine.ts';

process.env.NODE_ENV = 'test';
export const adminUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rar_saas_test';
// rar_app / rar_worker are cluster-level roles shared by every database on the server, so reuse the dev password.
const appPassword = process.env.APP_DB_PASSWORD ?? 'rar_app_dev_only';
const roleUrl = (user: string) => { const u = new URL(adminUrl); u.username = user; u.password = appPassword; return u.toString(); };
export const PASSWORD = `T-${randomBytes(12).toString('base64url')}`;

export interface Env {
  admin: pg.Client;
  pool: pg.Pool;
  workerPool: pg.Pool;
  app: FastifyInstance;
  worker: Worker;
  config: Config;
  ids: Record<string, string>;
  signIn: (email: string, password?: string) => Promise<Client>;
  close: () => Promise<void>;
}

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;
export interface Client {
  res: Res;
  jar: Record<string, string>;
  company: string | null;
  get: (url: string) => Promise<Res>;
  post: (url: string, payload?: object, headers?: Record<string, string>) => Promise<Res>;
  patch: (url: string, payload: object, headers?: Record<string, string>) => Promise<Res>;
  put: (url: string, payload: object, headers?: Record<string, string>) => Promise<Res>;
  del: (url: string) => Promise<Res>;
  raw: (method: 'POST' | 'GET', url: string, body: Buffer | string, headers: Record<string, string>) => Promise<Res>;
  enter: (companyCode: string) => Promise<void>;
}

export async function setupDb(): Promise<Env> {
  await resetDatabase(adminUrl);
  await migrate(adminUrl, appPassword, () => {});
  await seed(adminUrl, PASSWORD);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const ids: Record<string, string> = {};
  for (const r of (await admin.query('SELECT id, slug FROM app.tenants')).rows) ids[r.slug] = r.id;
  for (const r of (await admin.query('SELECT id, code FROM app.companies')).rows) ids[r.code] = r.id;
  for (const r of (await admin.query('SELECT id, email FROM app.users')).rows) ids[r.email] = r.id;
  const pool = new pg.Pool({ connectionString: roleUrl('rar_app'), max: 8 });
  const workerPool = new pg.Pool({ connectionString: roleUrl('rar_worker'), max: 2 });
  const config: Config = {
    databaseUrl: roleUrl('rar_app'), port: 0, cookieSecure: false, sessionTtlHours: 1, mfaKey: randomBytes(32),
    storageDir: mkdtempSync(join(tmpdir(), 'rar-files-')), publicBaseUrl: 'http://127.0.0.1:3000', jobsDisabled: false,
  };
  const app = await buildApp(pool, config);
  const worker = new Worker(workerPool, pool);

  async function signIn(email: string, password = PASSWORD): Promise<Client> {
    const jar: Record<string, string> = {};
    const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const client: Client = {} as Client;
    const track = (r: Awaited<ReturnType<FastifyInstance['inject']>>) => {
      for (const c of r.cookies) jar[c.name] = c.value;
      try { const j = r.json(); if (j && 'context' in j) client.company = j.context?.companyId ?? null; } catch { /* not json */ }
      return r;
    };
    const headers = (extra: Record<string, string> = {}) => ({
      cookie: cookie(), ...(jar.rar_csrf ? { 'x-csrf-token': jar.rar_csrf } : {}), ...(client.company ? { 'x-rar-company': client.company } : {}), ...extra,
    });
    client.res = track(await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } }));
    client.jar = jar;
    client.company = client.res.statusCode === 200 ? client.res.json().context?.companyId ?? null : null;
    client.get = async (url) => track(await app.inject({ method: 'GET', url, headers: headers() }));
    client.post = async (url, payload = {}, extra) => track(await app.inject({ method: 'POST', url, payload, headers: headers(extra) }));
    client.patch = async (url, payload, extra) => track(await app.inject({ method: 'PATCH', url, payload, headers: headers(extra) }));
    client.put = async (url, payload, extra) => track(await app.inject({ method: 'PUT', url, payload, headers: headers(extra) }));
    client.del = async (url) => track(await app.inject({ method: 'DELETE', url, headers: headers() }));
    client.raw = async (method, url, body, extra) => track(await app.inject({ method, url, payload: body, headers: headers(extra) }));
    client.enter = async (code) => {
      const r = await client.post('/api/v1/session/context', { tenantId: (await admin.query('SELECT tenant_id FROM app.companies WHERE code = $1', [code])).rows[0].tenant_id, companyId: ids[code] });
      if (r.statusCode !== 200) throw new Error(`enter ${code}: ${r.statusCode} ${r.body}`);
    };
    return client;
  }

  return {
    admin, pool, workerPool, app, worker, config, ids, signIn,
    close: async () => { await app.close(); await pool.end(); await workerPool.end(); await admin.end(); },
  };
}
