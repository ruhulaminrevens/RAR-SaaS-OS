import { migrate, seed } from './index.ts';

const cmd = process.argv[2];
const adminUrl = process.env.MIGRATION_DATABASE_URL;
if (!adminUrl) throw new Error('MIGRATION_DATABASE_URL is required (see .env.example)');
if (cmd === 'migrate') {
  const pw = process.env.APP_DB_PASSWORD;
  if (!pw) throw new Error('APP_DB_PASSWORD is required');
  const applied = await migrate(adminUrl, pw, console.log, process.env.WORKER_DB_PASSWORD ?? pw);
  console.log(applied.length ? `${applied.length} migration(s) applied` : 'database up to date');
} else if (cmd === 'seed') {
  await seed(adminUrl, process.env.SEED_PASSWORD ?? 'ChangeMe-Dev-Only-1');
  console.log('synthetic seed loaded');
} else {
  console.error('usage: cli.ts migrate|seed');
  process.exitCode = 2;
}
