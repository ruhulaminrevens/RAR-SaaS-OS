import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export { seed, SEED } from './seed.ts';
export { hashPassword, verifyPassword, DUMMY_HASH } from './password.ts';
export { applyChartTemplate, createFiscalYear, CHART_TEMPLATES, type ChartTemplate } from './charts.ts';

const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));

/**
 * Apply bootstrap roles and pending migrations. Each migration runs in its own
 * transaction as rar_owner, so rar_owner (never the app role) owns every object.
 */
export async function migrate(adminUrl: string, appPassword: string, log: (m: string) => void = console.log, workerPassword: string = appPassword): Promise<string[]> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(await readFile(migrationsDir + 'bootstrap.sql', 'utf8'));
    await client.query(`ALTER ROLE rar_app PASSWORD ${client.escapeLiteral(appPassword)}`);
    await client.query(`ALTER ROLE rar_worker PASSWORD ${client.escapeLiteral(workerPassword)}`);
    await client.query('CREATE TABLE IF NOT EXISTS public.rar_schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM public.rar_schema_migrations')).rows.map((r) => r.name));
    const files = (await readdir(migrationsDir)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(migrationsDir + file, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL ROLE rar_owner');
        await client.query(sql);
        await client.query('RESET ROLE');
        await client.query('INSERT INTO public.rar_schema_migrations(name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${(e as Error).message}`);
      }
      applied.push(file);
      log(`applied ${file}`);
    }
  } finally {
    await client.end();
  }
  return applied;
}

/** Drop everything this project created in a disposable database (tests only). */
export async function resetDatabase(adminUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS app CASCADE; DROP TABLE IF EXISTS public.rar_schema_migrations');
  } finally {
    await client.end();
  }
}
