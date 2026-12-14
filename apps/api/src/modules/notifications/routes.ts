import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { notFound } from '../../lib/problem.ts';
import { uuid } from '../../lib/validate.ts';

// Notification center (S130). RLS shows each user only their own notifications in the tenant.
export async function notificationsModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/notifications', async (req) => core.inWorkspace(req, async (w) => {
    const unreadOnly = (req.query as Record<string, unknown>).unread === '1';
    const items = (await w.c.query(
      `SELECT id, kind, title, body, link, created_at AS "createdAt", read_at AS "readAt" FROM notifications
        WHERE (company_id IS NULL OR company_id = current_company()) AND ($1 = false OR read_at IS NULL)
        ORDER BY created_at DESC LIMIT 50`, [unreadOnly])).rows;
    const unread = Number((await w.c.query<{ n: string }>(
      'SELECT count(*) n FROM notifications WHERE read_at IS NULL AND (company_id IS NULL OR company_id = current_company())')).rows[0]!.n);
    return { items, unread };
  }, { allowWithoutMfa: true }));

  app.post('/api/v1/notifications/:id/actions/read', async (req, reply) => core.inWorkspace(req, async (w) => {
    const id = uuid((req.params as Record<string, unknown>).id, 'id');
    const r = await w.c.query('UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1', [id]);
    if (!r.rowCount) throw notFound();
    reply.code(204); return null; // sent after COMMIT
  }, { allowWithoutMfa: true }));

  app.post('/api/v1/notifications/actions/read-all', async (req) => core.inWorkspace(req, async (w) => {
    const r = await w.c.query('UPDATE notifications SET read_at = now() WHERE read_at IS NULL AND (company_id IS NULL OR company_id = current_company())');
    return { marked: r.rowCount };
  }, { allowWithoutMfa: true }));
}
