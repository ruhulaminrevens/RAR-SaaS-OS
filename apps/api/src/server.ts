import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { Worker } from './modules/jobs/engine.ts';

const config = loadConfig();
config.webDist ??= fileURLToPath(new URL('../../web/dist/', import.meta.url));
// Fails a request after 10 s instead of leaving it waiting when the database does not answer.
const connectionTimeoutMillis = 10_000;
const pool = createPool({ connectionString: config.databaseUrl, max: 10, connectionTimeoutMillis }, (e) => dbLost('api', e));
const app = await buildApp(pool, config);
function dbLost(name: string, e: Error) { app.log.warn({ event: 'db.connection-lost', pool: name, error: e.message }); }
await app.listen({ port: config.port, host: process.env.HOST ?? '127.0.0.1' });

// In-process job worker (separate DB role). Set JOBS_DISABLED=true as a global kill switch.
let worker: Worker | undefined;
let workerPool: pg.Pool | undefined;
if (config.workerDatabaseUrl) {
  workerPool = createPool({ connectionString: config.workerDatabaseUrl, max: 2, connectionTimeoutMillis }, (e) => dbLost('worker', e));
  worker = new Worker(workerPool, pool, { disabled: config.jobsDisabled, log: (o) => app.log.info(o) });
  worker.start(1000);
} else {
  app.log.warn('WORKER_DATABASE_URL not set: background jobs will not run');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => { worker?.stop(); await app.close(); await pool.end(); await workerPool?.end(); process.exit(0); });
}
