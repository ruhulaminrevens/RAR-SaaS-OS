// Shared helpers for the S200/S210 modules: paging, search, optimistic locking, audit diffs, history.
import type { FastifyRequest } from 'fastify';
import type { WorkCtx } from '../../core/core.ts';
import { Problem, invalid } from '../../lib/problem.ts';
import { uuid } from '../../lib/validate.ts';

export type Body = Record<string, unknown>;
export const body = (req: FastifyRequest): Body => {
  const b = req.body;
  if (b !== undefined && (typeof b !== 'object' || b === null || Array.isArray(b))) throw invalid('Body must be a JSON object');
  return (b ?? {}) as Body;
};
export const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, unknown>;
export const idParam = (req: FastifyRequest, name = 'id') => uuid((req.params as Record<string, unknown>)[name], name);

/** limit/offset paging with a hard cap; the total comes from count(*) OVER (). */
export function paging(q: Record<string, unknown>, def = 25, max = 200) {
  const limit = Math.min(Math.max(Number.parseInt(String(q.limit ?? def), 10) || def, 1), max);
  const offset = Math.min(Math.max(Number.parseInt(String(q.offset ?? 0), 10) || 0, 0), 1_000_000);
  return { limit, offset };
}
/** Search text for ILIKE with wildcards escaped; null when empty. */
export function search(q: Record<string, unknown>): string | null {
  if (typeof q.q !== 'string' || !q.q.trim()) return null;
  return `%${q.q.trim().slice(0, 100).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}
export function oneOf<T extends string>(v: unknown, allowed: readonly T[], path: string, def?: T): T {
  if ((v === undefined || v === null || v === '') && def !== undefined) return def;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw invalid(`${path} must be one of ${allowed.join(', ')}`);
  return v as T;
}
export const bool = (v: unknown, path: string, def?: boolean): boolean => {
  if (v === undefined && def !== undefined) return def;
  if (typeof v !== 'boolean') throw invalid(`${path} must be true or false`);
  return v;
};
export const optUuid = (v: unknown, path: string) => (v === undefined || v === null || v === '' ? null : uuid(v, path));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function date(v: unknown, path: string): string {
  if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
    throw invalid(`${path} must be a date (YYYY-MM-DD)`, [{ path, code: 'invalid', message: 'Use YYYY-MM-DD' }]);
  }
  return v;
}
export const optDate = (v: unknown, path: string) => (v === undefined || v === null || v === '' ? null : date(v, path));

/** If-Match: "<version>" is mandatory on edits of versioned records. */
export function ifMatch(req: FastifyRequest): number {
  const v = String(req.headers['if-match'] ?? '').replace(/"/g, '');
  if (!/^\d+$/.test(v)) throw new Problem(428, 'if_match_required', 'If-Match header with the record version is required');
  return Number(v);
}

/** Field-level before/after for the audit trail (unchanged fields omitted). */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>, skip = ['version', 'updatedAt']) {
  return Object.fromEntries(Object.keys(after)
    .filter((k) => !skip.includes(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map((k) => [k, { from: before[k] ?? null, to: after[k] ?? null }]));
}

/** Audit history of one record (target "kind:id"), newest first. */
export async function history(w: WorkCtx, target: string) {
  return (await w.c.query(
    `SELECT a.seq, a.action, a.outcome, a.created_at AS "at", u.display_name AS actor, a.detail, a.request_id AS "requestId"
       FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.target = $1 ORDER BY a.created_at DESC, a.seq DESC NULLS FIRST LIMIT 200`, [target])).rows;
}

/** GTIN check digit for EAN-13, EAN-8 and UPC-A. */
export function gtinValid(code: string, symbology: string): boolean {
  const len = { EAN13: 13, EAN8: 8, UPCA: 12 }[symbology];
  if (!len) return true;
  if (!new RegExp(`^\\d{${len}}$`).test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop()!;
  const total = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (total % 10)) % 10 === check;
}
