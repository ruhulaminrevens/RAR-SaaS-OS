// S200 validated import: CSV -> per-row validation preview -> all-or-nothing apply with an idempotency key.
// Nothing is written by preview. Apply re-validates the same content and refuses if any row is invalid.
import type { FastifyInstance } from 'fastify';
import type { Core, WorkCtx } from '../../core/core.ts';
import { sha256 } from '../../lib/crypto.ts';
import { Problem, domain, invalid } from '../../lib/problem.ts';
import { str } from '../../lib/validate.ts';
import { body, gtinValid, oneOf } from './common.ts';

export const MAX_ROWS = 2000;
const MAX_BYTES = 1024 * 1024;

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. Returns rows of trimmed cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (quoted) throw invalid('The file has an unclosed quote');
  row.push(cell.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

type RowError = { field: string; message: string };
export interface PreviewRow { row: number; values: Record<string, string>; errors: RowError[] }

const SPECS = {
  parties: { required: ['code', 'name'], columns: ['code', 'name', 'type', 'customer', 'supplier', 'tax_id', 'phone', 'email', 'address'] },
  products: { required: ['code', 'name', 'kind', 'base_uom'], columns: ['code', 'name', 'kind', 'category', 'brand', 'base_uom', 'track_inventory', 'sku', 'barcode', 'symbology', 'description'] },
} as const;
type Entity = keyof typeof SPECS;

const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0', '']);
const flag = (v: string) => (YES.has(v.toLowerCase()) ? true : NO.has(v.toLowerCase()) ? false : null);

async function validate(w: WorkCtx, entity: Entity, csv: string): Promise<{ rows: PreviewRow[]; digest: string }> {
  if (Buffer.byteLength(csv, 'utf8') > MAX_BYTES) throw invalid('The file is larger than 1 MB');
  const all = parseCsv(csv.replace(/^﻿/, ''));
  if (all.length < 2) throw invalid('The file needs a header row and at least one data row');
  const header = all[0]!.map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  const spec = SPECS[entity];
  const missing = spec.required.filter((c) => !header.includes(c));
  if (missing.length) throw invalid(`Missing columns: ${missing.join(', ')}`);
  const unknown = header.filter((h) => !(spec.columns as readonly string[]).includes(h));
  if (unknown.length) throw invalid(`Unknown columns: ${unknown.join(', ')}. Allowed: ${spec.columns.join(', ')}`);
  const data = all.slice(1);
  if (data.length > MAX_ROWS) throw invalid(`At most ${MAX_ROWS} rows per import`);

  const rows: PreviewRow[] = data.map((cells, i) => ({
    row: i + 2, errors: [],
    values: Object.fromEntries(header.map((h, j) => [h, cells[j] ?? ''])),
  }));
  const seen = new Map<string, number>();
  const codes = rows.map((r) => r.values.code!.toUpperCase());
  const table = entity === 'parties' ? 'parties' : 'products';
  const existing = new Set((await w.c.query<{ code: string }>(`SELECT code FROM ${table} WHERE code = ANY($1)`, [codes])).rows.map((r) => r.code));

  if (entity === 'parties') {
    for (const r of rows) {
      const v = r.values; const e = r.errors;
      v.code = v.code!.toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(v.code)) e.push({ field: 'code', message: 'Use 2-20 letters, digits or dashes' });
      if (!v.name || v.name.length > 200) e.push({ field: 'name', message: 'Name is required (max 200)' });
      if (v.type && !['organization', 'individual'].includes(v.type)) e.push({ field: 'type', message: 'organization or individual' });
      const cust = flag(v.customer ?? ''); const supp = flag(v.supplier ?? '');
      if (cust === null) e.push({ field: 'customer', message: 'yes or no' });
      if (supp === null) e.push({ field: 'supplier', message: 'yes or no' });
      if (cust === false && supp === false) e.push({ field: 'customer', message: 'A party must be a customer, a supplier or both' });
      if (v.tax_id && !/^[0-9A-Za-z-]{4,30}$/.test(v.tax_id)) e.push({ field: 'tax_id', message: '4-30 letters, digits or dashes' });
      if (v.phone && !/^[0-9+() -]{5,30}$/.test(v.phone)) e.push({ field: 'phone', message: 'Not a phone number' });
      if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) e.push({ field: 'email', message: 'Not an email address' });
      if (v.address && v.address.length > 500) e.push({ field: 'address', message: 'Max 500 characters' });
    }
  } else {
    const lookup = async (t: string, col: string, vals: string[]) => new Map((await w.c.query<{ k: string; id: string }>(
      `SELECT ${col} AS k, id FROM ${t} WHERE ${col} = ANY($1) AND state = 'active'`, [vals])).rows.map((r) => [r.k, r.id]));
    const cats = await lookup('product_categories', 'code', rows.map((r) => (r.values.category ?? '').toUpperCase()));
    const brands = await lookup('brands', 'code', rows.map((r) => (r.values.brand ?? '').toUpperCase()));
    const uoms = await lookup('uoms', 'code', rows.map((r) => (r.values.base_uom ?? '').toUpperCase()));
    const skus = rows.map((r) => (r.values.sku || r.values.code || '').toUpperCase());
    const usedSkus = new Set((await w.c.query<{ sku: string }>('SELECT sku FROM product_variants WHERE sku = ANY($1)', [skus])).rows.map((r) => r.sku));
    const usedBarcodes = new Set((await w.c.query<{ barcode: string }>('SELECT barcode FROM barcodes WHERE barcode = ANY($1)', [rows.map((r) => r.values.barcode ?? '')])).rows.map((r) => r.barcode));
    const seenSku = new Map<string, number>(); const seenBarcode = new Map<string, number>();
    for (const r of rows) {
      const v = r.values; const e = r.errors;
      v.code = v.code!.toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(v.code)) e.push({ field: 'code', message: 'Use 2-30 letters, digits or dashes' });
      if (!v.name || v.name.length > 200) e.push({ field: 'name', message: 'Name is required (max 200)' });
      if (!['goods', 'service'].includes(v.kind ?? '')) e.push({ field: 'kind', message: 'goods or service' });
      if (v.category && !cats.has(v.category.toUpperCase())) e.push({ field: 'category', message: `Unknown category ${v.category}` });
      if (v.brand && !brands.has(v.brand.toUpperCase())) e.push({ field: 'brand', message: `Unknown brand ${v.brand}` });
      if (!uoms.has((v.base_uom ?? '').toUpperCase())) e.push({ field: 'base_uom', message: `Unknown unit ${v.base_uom}` });
      const track = flag(v.track_inventory ?? '');
      if (v.track_inventory && track === null) e.push({ field: 'track_inventory', message: 'yes or no' });
      if (v.kind === 'service' && track) e.push({ field: 'track_inventory', message: 'Services are never stock-tracked' });
      const sku = (v.sku || v.code).toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9._-]{1,39}$/.test(sku)) e.push({ field: 'sku', message: 'Invalid SKU' });
      else if (usedSkus.has(sku)) e.push({ field: 'sku', message: 'SKU already used' });
      else if (seenSku.has(sku)) e.push({ field: 'sku', message: `Same SKU as row ${seenSku.get(sku)}` });
      seenSku.set(sku, r.row);
      if (v.barcode) {
        const sym = (v.symbology || 'EAN13').toUpperCase();
        if (!['EAN13', 'EAN8', 'UPCA', 'CODE128', 'INTERNAL'].includes(sym)) e.push({ field: 'symbology', message: 'EAN13, EAN8, UPCA, CODE128 or INTERNAL' });
        else if (!/^[0-9A-Za-z-]{4,48}$/.test(v.barcode) || !gtinValid(v.barcode, sym)) e.push({ field: 'barcode', message: `Not a valid ${sym} barcode` });
        if (usedBarcodes.has(v.barcode)) e.push({ field: 'barcode', message: 'Barcode already assigned' });
        else if (seenBarcode.has(v.barcode)) e.push({ field: 'barcode', message: `Same barcode as row ${seenBarcode.get(v.barcode)}` });
        seenBarcode.set(v.barcode, r.row);
      }
      if (v.description && v.description.length > 2000) e.push({ field: 'description', message: 'Max 2000 characters' });
      (r as PreviewRow & { ref?: object }).ref = { category: cats.get((v.category ?? '').toUpperCase()) ?? null, brand: brands.get((v.brand ?? '').toUpperCase()) ?? null,
        uom: uoms.get((v.base_uom ?? '').toUpperCase()), track: v.kind === 'service' ? false : (track ?? true), sku };
    }
  }
  for (const r of rows) {
    if (existing.has(r.values.code!)) r.errors.push({ field: 'code', message: 'Already exists (import creates new records only)' });
    else if (seen.has(r.values.code!)) r.errors.push({ field: 'code', message: `Same code as row ${seen.get(r.values.code!)}` });
    seen.set(r.values.code!, r.row);
  }
  return { rows, digest: sha256(`${entity}\n${csv}`) };
}

function permissionsFor(w: WorkCtx, entity: Entity, action: 'read' | 'manage') {
  w.require(`catalog.import.${action}`);
  if (entity === 'parties') w.require(`organization.parties.${action}`);
  else w.require(`catalog.products.${action}`);
}

export async function importModule(app: FastifyInstance, core: Core) {
  const opts = { bodyLimit: MAX_BYTES + 16 * 1024 };

  app.post('/api/v1/imports/preview', opts, async (req) => core.inWorkspace(req, async (w) => {
    const b = body(req);
    const entity = oneOf(b.entity, ['parties', 'products'], 'entity');
    permissionsFor(w, entity, 'read');
    const { rows, digest } = await validate(w, entity, typeof b.csv === 'string' ? b.csv : '');
    const bad = rows.filter((r) => r.errors.length);
    return {
      entity, digest, total: rows.length, valid: rows.length - bad.length, invalid: bad.length,
      // invalid rows first so they are visible; capped for the response size
      rows: [...bad, ...rows.filter((r) => !r.errors.length)].slice(0, 500).map(({ row, values, errors }) => ({ row, values, errors })),
      canApply: bad.length === 0 && w.can('catalog.import.manage'),
    };
  }));

  app.post('/api/v1/imports/apply', opts, async (req, reply) => core.inWorkspace(req, async (w) => {
    const b = body(req);
    const entity = oneOf(b.entity, ['parties', 'products'], 'entity');
    permissionsFor(w, entity, 'manage');
    const key = str(b.idempotencyKey, 'idempotencyKey', { max: 100, min: 8, pattern: /^[\w-]{8,100}$/ });
    const csv = typeof b.csv === 'string' ? b.csv : '';
    // serialize applies with the same key; a replay returns the recorded batch
    await w.c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`import:${w.scope.companyId}:${key}`]);
    const prior = (await w.c.query<{ id: string; entity: string; content_digest: string; row_count: number }>(
      'SELECT id, entity, content_digest, row_count FROM import_batches WHERE idempotency_key = $1', [key])).rows[0];
    const digest = sha256(`${entity}\n${csv}`);
    if (prior) {
      if (prior.content_digest !== digest || prior.entity !== entity) throw new Problem(409, 'idempotency_key_reused', 'This import key was already used for different content');
      return { batchId: prior.id, created: prior.row_count, replay: true };
    }
    const { rows } = await validate(w, entity, csv);
    const bad = rows.filter((r) => r.errors.length);
    if (bad.length) throw domain('import_invalid', `${bad.length} row(s) are invalid. Fix them and preview again.`);
    for (const r of rows) {
      const v = r.values;
      if (entity === 'parties') {
        await w.c.query(
          `INSERT INTO parties (tenant_id, code, name, party_type, is_customer, is_supplier, tax_id, phone, email, address)
           VALUES (current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [v.code, v.name, v.type || 'organization', flag(v.customer ?? ''), flag(v.supplier ?? ''), v.tax_id || null, v.phone || null, v.email || null, v.address || null]);
      } else {
        const ref = (r as PreviewRow & { ref: { category: string | null; brand: string | null; uom: string; track: boolean; sku: string } }).ref;
        const p = (await w.c.query<{ id: string }>(
          `INSERT INTO products (tenant_id, code, name, kind, category_id, brand_id, base_uom_id, track_inventory, description)
           VALUES (current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [v.code, v.name, v.kind, ref.category, ref.brand, ref.uom, ref.track, v.description || null])).rows[0]!;
        const variant = (await w.c.query<{ id: string }>(
          'INSERT INTO product_variants (tenant_id, product_id, sku, name, is_default) VALUES (current_tenant(), $1, $2, $3, true) RETURNING id', [p.id, ref.sku, v.name])).rows[0]!;
        if (v.barcode) {
          await w.c.query(`INSERT INTO barcodes (tenant_id, barcode, variant_id, uom_id, symbology) VALUES (current_tenant(), $1, $2, $3, $4)`,
            [v.barcode, variant.id, ref.uom, (v.symbology || 'EAN13').toUpperCase()]);
        }
      }
    }
    const batch = (await w.c.query<{ id: string }>(
      `INSERT INTO import_batches (tenant_id, company_id, entity, idempotency_key, content_digest, row_count, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, current_app_user()) RETURNING id`, [entity, key, digest, rows.length])).rows[0]!;
    await core.audit(w.c, req, 'import.apply', `import:${batch.id}`, { entity, rows: rows.length, codes: rows.slice(0, 50).map((r) => r.values.code) });
    reply.code(201);
    return { batchId: batch.id, created: rows.length, replay: false };
  }));
}
