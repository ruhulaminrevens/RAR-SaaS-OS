import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Worker } from './modules/jobs/engine.ts';

const config = loadConfig();
config.webDist ??= fileURLToPath(new URL('../../web/dist/', import.meta.url));
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const app = await buildApp(pool, config);
await app.listen({ port: config.port, host: process.env.HOST ?? '127.0.0.1' });

// In-process job worker (separate DB role). Set JOBS_DISABLED=true as a global kill switch.
let worker: Worker | undefined;
let workerPool: pg.Pool | undefined;
if (config.workerDatabaseUrl) {
  workerPool = new pg.Pool({ connectionString: config.workerDatabaseUrl, max: 2 });
  worker = new Worker(workerPool, pool, { disabled: config.jobsDisabled, log: (o) => app.log.info(o) });
  worker.start(1000);
} else {
  app.log.warn('WORKER_DATABASE_URL not set: background jobs will not run');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => { worker?.stop(); await app.close(); await pool.end(); await workerPool?.end(); process.exit(0); });
}
