export interface Config {
  databaseUrl: string;
  workerDatabaseUrl?: string;
  port: number;
  cookieSecure: boolean;
  sessionTtlHours: number;
  /** 32-byte key (base64) used to encrypt MFA secrets at rest. */
  mfaKey: Buffer;
  storageDir: string;
  publicBaseUrl: string;
  jobsDisabled: boolean;
  webDist?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required (see .env.example)');
  const mfaKey = Buffer.from(env.MFA_ENCRYPTION_KEY ?? '', 'base64');
  if (mfaKey.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must be 32 random bytes, base64 encoded (see .env.example)');
  return {
    databaseUrl,
    workerDatabaseUrl: env.WORKER_DATABASE_URL,
    port: Number(env.PORT ?? 3000),
    cookieSecure: env.COOKIE_SECURE === 'true',
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    mfaKey,
    storageDir: env.STORAGE_DIR ?? './.storage',
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, ''),
    jobsDisabled: env.JOBS_DISABLED === 'true',
    webDist: env.WEB_DIST,
  };
}
