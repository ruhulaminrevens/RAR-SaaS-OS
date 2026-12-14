export interface Config {
  databaseUrl: string;
  port: number;
  cookieSecure: boolean;
  sessionTtlHours: number;
  webDist?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required (see .env.example)');
  return {
    databaseUrl,
    port: Number(env.PORT ?? 3000),
    cookieSecure: env.COOKIE_SECURE === 'true',
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    webDist: env.WEB_DIST,
  };
}
