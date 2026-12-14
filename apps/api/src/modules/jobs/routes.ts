import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { notFound } from '../../lib/problem.ts';
import { uuid } from '../../lib/validate.ts';

export async function jobsModule(app: FastifyInstance, { core }: { core: Core }) {
  // GET /jobs/{id} (docs/API_CONTRACTS.md cross-cutting). RLS limits it to the caller's company.
  app.get('/api/v1/jobs/:id', async (req) => core.inWorkspace(req, async (w) => {
    const id = uuid((req.params as Record<string, unknown>).id, 'id');
    const r = (await w.c.query(
      `SELECT id, kind, state, attempts, max_attempts AS "maxAttempts", last_error AS "lastError", created_at AS "createdAt", finished_at AS "finishedAt"
         FROM jobs WHERE id = $1 AND (actor_user_id = current_app_user() OR $2)`, [id, w.can('addons.health.read')])).rows[0];
    if (!r) throw notFound();
    return r;
  }));
}
