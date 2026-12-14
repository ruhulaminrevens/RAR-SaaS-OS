import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
config.webDist ??= fileURLToPath(new URL('../../web/dist/', import.meta.url));
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const app = await buildApp(pool, config);
await app.listen({ port: config.port, host: process.env.HOST ?? '127.0.0.1' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => { await app.close(); await pool.end(); process.exit(0); });
}
