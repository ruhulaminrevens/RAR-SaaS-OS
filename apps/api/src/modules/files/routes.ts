import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { ALLOWED_TYPES, LocalStorage, MAX_UPLOAD_BYTES } from '../../lib/storage.ts';
import { Problem, notFound } from '../../lib/problem.ts';
import { str, uuid } from '../../lib/validate.ts';

// File storage (S110 isolation): metadata under company RLS, bytes under a tenant/company key.
export async function filesModule(app: FastifyInstance, { core }: { core: Core }) {
  const storage = new LocalStorage(core.config.storageDir);
  for (const type of Object.keys(ALLOWED_TYPES)) {
    app.addContentTypeParser(type, { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
  }

  app.get('/api/v1/files', async (req) => core.inWorkspace(req, async (w) => {
    w.require('documents.media-library.read');
    return { items: (await w.c.query(
      `SELECT f.id, f.name, f.content_type AS "contentType", f.size_bytes AS "size", f.created_at AS "createdAt", u.display_name AS "uploadedBy"
         FROM files f LEFT JOIN users u ON u.id = f.created_by ORDER BY f.created_at DESC LIMIT 100`)).rows, canUpload: w.can('documents.media-library.create') };
  }));

  app.post('/api/v1/files', { bodyLimit: MAX_UPLOAD_BYTES }, async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('documents.media-library.create');
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim();
    const check = ALLOWED_TYPES[type];
    const body = req.body;
    if (!check || !Buffer.isBuffer(body)) throw new Problem(415, 'unsupported_type', 'Upload a PDF, PNG, JPEG or CSV file');
    if (body.length === 0 || !check(body)) throw new Problem(422, 'content_mismatch', 'The file content does not match its type');
    const name = str(decodeURIComponent(String(req.headers['x-file-name'] ?? '')), 'x-file-name', { max: 200, pattern: /^[^/\\\0<>:"|?*]+$/ });
    const id = randomUUID();
    const key = `${w.scope.tenantId}/${w.scope.companyId}/${id}`;
    const sha = createHash('sha256').update(body).digest('hex');
    await w.c.query(`INSERT INTO files (tenant_id, company_id, id, name, content_type, size_bytes, sha256, storage_key, created_by)
      VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, current_app_user())`, [id, name, type, body.length, sha, key]);
    await storage.put(key, body); // inside the transaction: a failed write rolls the metadata back
    await core.audit(w.c, req, 'file.upload', `file:${id}`, { name, size: body.length, type });
    reply.code(201); return { id, name, contentType: type, size: body.length, sha256: sha }; // sent after COMMIT
  }));

  app.get('/api/v1/files/:id/content', async (req, reply) => {
    const { meta, data } = await core.inWorkspace(req, async (w) => {
      w.require('documents.media-library.read');
      const id = uuid((req.params as Record<string, unknown>).id, 'id');
      const meta = (await w.c.query<{ name: string; content_type: string; storage_key: string; sha256: string }>(
        'SELECT name, content_type, storage_key, sha256 FROM files WHERE id = $1', [id])).rows[0];
      if (!meta) throw notFound(); // same answer for "other tenant" and "does not exist"
      const expectedPrefix = `${w.scope.tenantId}/${w.scope.companyId}/`;
      if (!meta.storage_key.startsWith(expectedPrefix)) throw notFound();
      const data = await storage.get(meta.storage_key);
      if (createHash('sha256').update(data).digest('hex') !== meta.sha256) throw new Problem(500, 'integrity', 'Stored file failed its integrity check');
      return { meta, data };
    });
    return reply
      .header('content-type', meta.content_type)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`)
      .header('x-content-type-options', 'nosniff')
      .send(data);
  });
}
