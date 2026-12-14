import pg from 'pg';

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
