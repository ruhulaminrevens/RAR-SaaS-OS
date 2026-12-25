import pg from 'pg';

/**
 * Pool for a long-running process. When PostgreSQL restarts or drops a connection, pg emits 'error' on the pool
 * (idle connection) or on the client (checked out, between two queries). Without a listener Node ends the process,
 * so both need one. The pool discards the broken connection and opens a new one for the next request.
 */
export function createPool(config: pg.PoolConfig, onError: (e: Error) => void): pg.Pool {
  const pool = new pg.Pool(config);
  pool.on('error', onError);
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}

/** PostgreSQL cannot be reached, is starting or stopping, or cut the connection while a query was running. */
export function isConnectionError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const { code } = e as { code?: string };
  // class 08 connection exceptions; 57P01-57P03 admin/crash shutdown and starting up; 53300 too many connections
  if (code && /^(08...|57P0[123]|53300|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT)$/.test(code)) return true;
  return /^(Connection terminated|Client has encountered a connection error|timeout exceeded when trying to connect)/.test(e.message);
}

export interface Scope {
  userId: string;
  tenantId?: string | null;
  companyId?: string | null;
}

/**
 * Run fn in one transaction with transaction-local scope (set_config(..., true)).
 * Scope never outlives the transaction, so a pooled connection cannot leak it
 * (validated in S002 and in test/db).
 */
export async function withScope<T>(pool: pg.Pool, scope: Scope | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.company_id', $3, true), set_config('search_path', 'app', true)",
      [scope?.userId ?? '', scope?.tenantId ?? '', scope?.companyId ?? ''],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
