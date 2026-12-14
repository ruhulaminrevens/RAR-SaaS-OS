// S140 background job engine on PostgreSQL (no Redis, no paid queue).
// - enqueue() writes in the caller's transaction and scope (RLS WITH CHECK keeps it in the tenant/company);
// - the worker claims with SKIP LOCKED leases through rar_worker-only functions;
// - each handler runs on the rar_app pool inside the job's own scope, so it cannot reach other tenants;
// - retries with exponential backoff, then dead-letter; idempotency keys; per-tenant pause and a global kill switch.
import type pg from 'pg';
import { withScope } from '../../db.ts';

export interface JobRow { tenant_id: string; company_id: string | null; id: string; kind: string; payload: Record<string, unknown>; actor_user_id: string | null; attempts: number }
export type JobHandler = (c: pg.PoolClient, job: JobRow) => Promise<void>;

const handlers = new Map<string, JobHandler>();
export function registerJob(kind: string, fn: JobHandler) { handlers.set(kind, fn); }

export async function enqueue(c: pg.PoolClient, kind: string, payload: object, o: { idempotencyKey?: string; delaySecs?: number; maxAttempts?: number } = {}) {
  const r = await c.query<{ id: string }>(
    `INSERT INTO jobs (tenant_id, company_id, kind, payload, actor_user_id, idempotency_key, run_at, max_attempts)
     VALUES (current_tenant(), current_company(), $1, $2, current_app_user(), $3, now() + make_interval(secs => $4), $5)
     ON CONFLICT DO NOTHING RETURNING id`,
    [kind, JSON.stringify(payload), o.idempotencyKey ?? null, o.delaySecs ?? 0, o.maxAttempts ?? 5]);
  return r.rows[0]?.id ?? null;
}

export class Worker {
  readonly id = `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private readonly workerPool: pg.Pool, private readonly appPool: pg.Pool, private readonly opts: { disabled?: boolean; batch?: number; leaseSecs?: number; log?: (o: object) => void } = {}) {}

  /** One pass: relay the outbox, claim a batch, run each job. Returns how many jobs ran. */
  async runOnce(): Promise<number> {
    if (this.opts.disabled) return 0;
    await this.workerPool.query('SELECT app.outbox_relay(100)');
    const jobs = (await this.workerPool.query<JobRow>('SELECT * FROM app.jobs_claim($1, $2, $3)', [this.id, this.opts.batch ?? 20, this.opts.leaseSecs ?? 60])).rows;
    for (const job of jobs) {
      let ok = true, error: string | null = null;
      try {
        const h = handlers.get(job.kind);
        if (!h) throw new Error(`no handler for ${job.kind}`);
        await withScope(this.appPool, { userId: job.actor_user_id ?? '', tenantId: job.tenant_id, companyId: job.company_id }, (c) => h(c, job));
      } catch (e) {
        ok = false; error = (e as Error).message;
      }
      const state = (await this.workerPool.query<{ s: string }>('SELECT app.jobs_finish($1,$2,$3,$4,$5) AS s', [job.tenant_id, job.id, this.id, ok, error])).rows[0]!.s;
      this.opts.log?.({ event: 'job.finished', kind: job.kind, state, error });
    }
    return jobs.length;
  }

  /** Runs until the queue is empty (tests and CLI). */
  async drain(maxRounds = 20) { for (let i = 0; i < maxRounds; i++) if ((await this.runOnce()) === 0) break; }

  start(intervalMs = 1000) {
    if (this.opts.disabled || this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.runOnce().catch((e) => this.opts.log?.({ event: 'worker.error', error: String(e) })).finally(() => { this.running = false; });
    }, intervalMs);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
