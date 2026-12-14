// S200 business master data. Identity records (parties, products, variants, units, categories,
// brands) are shared by the companies of a tenant; commercial and legal settings (party and product
// company settings, tax codes and rates, price lists, pricing rules) belong to one company.
// Every write is permission-checked, audited with before/after, and runs under RLS.
import type { FastifyInstance } from 'fastify';
import type { Core, WorkCtx } from '../../core/core.ts';
import { domain, fromDb, invalid, notFound, stale } from '../../lib/problem.ts';
import { dec, optDec } from '../../lib/decimal.ts';
import { int, optStr, str, uuid } from '../../lib/validate.ts';
import { bool, body, date, diff, gtinValid, history, idParam, ifMatch, oneOf, optDate, optUuid, paging, query, search } from './common.ts';
import { importModule } from './import.ts';

const CODE = /^[A-Z0-9][A-Z0-9-]{1,19}$/;
const SHORT_CODE = /^[A-Z0-9][A-Z0-9-]{0,19}$/;
const STATES = ['active', 'archived'] as const;

const PARTY = `p.id, p.code, p.name, p.party_type AS "partyType", p.is_customer AS "isCustomer", p.is_supplier AS "isSupplier",
  p.tax_id AS "taxId", p.phone, p.email, p.address, p.state, p.version, p.updated_at AS "updatedAt"`;
const PARTY_CO = `pc.credit_limit AS "creditLimit", pc.payment_terms_days AS "paymentTermsDays", pc.price_list_id AS "priceListId",
  pc.receivable_account_id AS "receivableAccountId", pc.payable_account_id AS "payableAccountId", pc.blocked, pc.version`;
const PRODUCT = `p.id, p.code, p.name, p.kind, p.category_id AS "categoryId", p.brand_id AS "brandId", p.base_uom_id AS "baseUomId",
  p.track_inventory AS "trackInventory", p.description, p.state, p.version, p.updated_at AS "updatedAt"`;
const PRODUCT_CO = `pc.sellable, pc.purchasable, pc.sales_tax_code_id AS "salesTaxCodeId", pc.purchase_tax_code_id AS "purchaseTaxCodeId",
  pc.valuation_method AS "valuationMethod", pc.reorder_level AS "reorderLevel", pc.income_account_id AS "incomeAccountId",
  pc.expense_account_id AS "expenseAccountId", pc.inventory_account_id AS "inventoryAccountId", pc.cogs_account_id AS "cogsAccountId", pc.version`;

/** Wraps database errors from guards and constraints into API problems. */
async function db<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw fromDb(e) ?? e; }
}

function partyFields(b: Record<string, unknown>, partial: boolean) {
  const f: Record<string, unknown> = {};
  const has = (k: string) => !partial || k in b;
  if (has('name')) f.name = str(b.name, 'name', { max: 200 });
  if (has('partyType')) f.party_type = oneOf(b.partyType, ['organization', 'individual'], 'partyType', 'organization');
  if (has('isCustomer')) f.is_customer = bool(b.isCustomer, 'isCustomer', false);
  if (has('isSupplier')) f.is_supplier = bool(b.isSupplier, 'isSupplier', false);
  if (has('taxId')) f.tax_id = optStr(b.taxId, 'taxId', { max: 30, pattern: /^[0-9A-Za-z-]{4,30}$/ });
  if (has('phone')) f.phone = optStr(b.phone, 'phone', { max: 30, pattern: /^[0-9+() -]{5,30}$/ });
  if (has('email')) f.email = optStr(b.email, 'email', { max: 254, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ });
  if (has('address')) f.address = optStr(b.address, 'address', { max: 500 });
  if (partial && 'state' in b) f.state = oneOf(b.state, STATES, 'state');
  return f;
}

export function productFields(b: Record<string, unknown>, partial: boolean) {
  const f: Record<string, unknown> = {};
  const has = (k: string) => !partial || k in b;
  if (has('name')) f.name = str(b.name, 'name', { max: 200 });
  if (has('categoryId')) f.category_id = optUuid(b.categoryId, 'categoryId');
  if (has('brandId')) f.brand_id = optUuid(b.brandId, 'brandId');
  if (has('description')) f.description = optStr(b.description, 'description', { max: 2000 });
  if (has('trackInventory') && b.trackInventory !== undefined) f.track_inventory = bool(b.trackInventory, 'trackInventory');
  if (partial && 'state' in b) f.state = oneOf(b.state, STATES, 'state');
  return f;
}

async function update(w: WorkCtx, table: string, cols: string, alias: string, id: string, version: number | null, fields: Record<string, unknown>, extraWhere = '') {
  const keys = Object.keys(fields);
  if (keys.length === 0) throw invalid('Nothing to change');
  const before = (await w.c.query(`SELECT ${cols} FROM ${table} ${alias} WHERE ${alias}.id = $1 ${extraWhere}`, [id])).rows[0];
  if (!before) throw notFound();
  const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
  const r = await db(() => w.c.query(
    `UPDATE ${table} ${alias} SET ${sets} WHERE ${alias}.id = $1 ${version === null ? 'AND $2::int IS NULL' : 'AND version = $2'} ${extraWhere} RETURNING ${cols}`,
    [id, version, ...keys.map((k) => fields[k])]));
  if (!r.rows[0]) throw stale();
  return { before, after: r.rows[0] };
}

export async function masterdataModule(app: FastifyInstance, { core }: { core: Core }) {
  // ---- parties (customers, suppliers) ----------------------------------------------------------
  app.get('/api/v1/parties', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const role = oneOf(q.role, ['all', 'customer', 'supplier'], 'role', 'all');
    const state = oneOf(q.state, ['active', 'archived', 'all'], 'state', 'active');
    const sort = oneOf(q.sort, ['code', 'name', 'updated'], 'sort', 'code');
    const order = { code: 'p.code', name: 'p.name, p.code', updated: 'p.updated_at DESC, p.code' }[sort];
    const rows = (await w.c.query(
      `SELECT ${PARTY}, pc.party_id IS NOT NULL AS "configured", pc.blocked, count(*) OVER () AS total
         FROM parties p LEFT JOIN party_companies pc ON pc.tenant_id = p.tenant_id AND pc.party_id = p.id AND pc.company_id = current_company()
        WHERE ($1::text IS NULL OR p.code ILIKE $1 OR p.name ILIKE $1 OR p.phone ILIKE $1 OR p.tax_id ILIKE $1)
          AND ($2 = 'all' OR ($2 = 'customer' AND p.is_customer) OR ($2 = 'supplier' AND p.is_supplier))
          AND ($3 = 'all' OR p.state = $3)
        ORDER BY ${order} LIMIT $4 OFFSET $5`, [search(q), role, state, limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, canManage: w.can('organization.parties.manage') };
  }));

  app.get('/api/v1/parties/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.read');
    const id = idParam(req);
    const p = (await w.c.query(`SELECT ${PARTY} FROM parties p WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw notFound();
    const company = (await w.c.query(`SELECT ${PARTY_CO} FROM party_companies pc WHERE pc.party_id = $1 AND pc.company_id = current_company()`, [id])).rows[0] ?? null;
    return { ...p, company, canManage: w.can('organization.parties.manage') };
  }));

  app.post('/api/v1/parties', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.manage');
    const b = body(req);
    const code = str(b.code, 'code', { max: 20, pattern: CODE });
    const f = partyFields(b, false);
    if (!f.is_customer && !f.is_supplier) throw invalid('A party must be a customer, a supplier or both', [{ path: 'isCustomer', code: 'required', message: 'Choose customer and/or supplier' }]);
    const r = (await db(() => w.c.query(
      `INSERT INTO parties (tenant_id, code, name, party_type, is_customer, is_supplier, tax_id, phone, email, address)
       VALUES (current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING ${PARTY.replace(/p\./g, '')}`,
      [code, f.name, f.party_type, f.is_customer, f.is_supplier, f.tax_id, f.phone, f.email, f.address]))).rows[0];
    if (!r) throw domain('duplicate_code', 'A party with this code already exists');
    await core.audit(w.c, req, 'party.create', `party:${r.id}`, { code });
    reply.code(201); return r;
  }));

  app.patch('/api/v1/parties/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.manage');
    const id = idParam(req);
    const f = partyFields(body(req), true);
    const { before, after } = await update(w, 'parties', PARTY, 'p', id, ifMatch(req), f);
    if (!after.isCustomer && !after.isSupplier) throw invalid('A party must be a customer, a supplier or both');
    await core.audit(w.c, req, 'party.update', `party:${id}`, { changed: diff(before, after) });
    return after;
  }));

  /** Company-specific party settings (credit, terms, control accounts, price list). Upsert with If-Match on update. */
  app.put('/api/v1/parties/:id/company-settings', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.manage');
    const id = idParam(req);
    const b = body(req);
    const party = (await w.c.query('SELECT is_customer, is_supplier FROM parties WHERE id = $1', [id])).rows[0];
    if (!party) throw notFound();
    const v = {
      credit_limit: optDec(b.creditLimit, 'creditLimit', { scale: 4 }),
      payment_terms_days: b.paymentTermsDays === undefined ? 0 : int(b.paymentTermsDays, 'paymentTermsDays', 0, 365),
      price_list_id: optUuid(b.priceListId, 'priceListId'),
      receivable_account_id: optUuid(b.receivableAccountId, 'receivableAccountId'),
      payable_account_id: optUuid(b.payableAccountId, 'payableAccountId'),
      blocked: bool(b.blocked, 'blocked', false),
    };
    await checkAccount(w, v.receivable_account_id, 'receivable', 'receivableAccountId');
    await checkAccount(w, v.payable_account_id, 'payable', 'payableAccountId');
    if (v.price_list_id && !(await w.c.query(`SELECT 1 FROM price_lists WHERE id = $1 AND company_id = current_company() AND list_type = $2`,
      [v.price_list_id, party.is_customer ? 'sales' : 'purchase'])).rowCount) throw domain('invalid_reference', 'Price list not found in this company');
    const existing = (await w.c.query(`SELECT ${PARTY_CO} FROM party_companies pc WHERE pc.party_id = $1 AND pc.company_id = current_company() FOR UPDATE`, [id])).rows[0];
    let after;
    if (!existing) {
      after = (await db(() => w.c.query(
        `INSERT INTO party_companies (tenant_id, company_id, party_id, credit_limit, payment_terms_days, price_list_id, receivable_account_id, payable_account_id, blocked)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7) RETURNING ${PARTY_CO.replace(/pc\./g, '')}`,
        [id, v.credit_limit, v.payment_terms_days, v.price_list_id, v.receivable_account_id, v.payable_account_id, v.blocked]))).rows[0];
    } else {
      const version = ifMatch(req);
      after = (await db(() => w.c.query(
        `UPDATE party_companies pc SET credit_limit = $3, payment_terms_days = $4, price_list_id = $5, receivable_account_id = $6, payable_account_id = $7, blocked = $8
          WHERE pc.party_id = $1 AND pc.company_id = current_company() AND pc.version = $2 RETURNING ${PARTY_CO}`,
        [id, version, v.credit_limit, v.payment_terms_days, v.price_list_id, v.receivable_account_id, v.payable_account_id, v.blocked]))).rows[0];
      if (!after) throw stale();
    }
    await core.audit(w.c, req, 'party.company-settings', `party:${id}`, { changed: diff(existing ?? {}, after) });
    return after;
  }));

  app.get('/api/v1/parties/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.parties.read');
    return { items: await history(w, `party:${idParam(req)}`) };
  }));

  // ---- simple tenant-level reference data: categories, brands, units -----------------------------
  const simple = [
    { path: 'categories', table: 'product_categories', perm: 'catalog.categories', target: 'category', extra: ['parent_id'] },
    { path: 'brands', table: 'brands', perm: 'catalog.brands', target: 'brand', extra: [] },
  ] as const;
  for (const s of simple) {
    const cols = `id, code, name, state${s.extra.includes('parent_id' as never) ? ', parent_id AS "parentId"' : ''}`;
    app.get(`/api/v1/${s.path}`, async (req) => core.inWorkspace(req, async (w) => {
      w.require(`${s.perm}.read`);
      const q = query(req);
      const rows = (await w.c.query(`SELECT ${cols} FROM ${s.table} WHERE ($1::text IS NULL OR code ILIKE $1 OR name ILIKE $1) AND ($2 = 'all' OR state = $2) ORDER BY code LIMIT 500`,
        [search(q), oneOf(q.state, ['active', 'archived', 'all'], 'state', 'all')])).rows;
      return { items: rows, canManage: w.can(`${s.perm}.manage`) };
    }));
    app.post(`/api/v1/${s.path}`, async (req, reply) => core.inWorkspace(req, async (w) => {
      w.require(`${s.perm}.manage`);
      const b = body(req);
      const code = str(b.code, 'code', { max: 20, pattern: SHORT_CODE });
      const name = str(b.name, 'name', { max: 100 });
      const parent = s.path === 'categories' ? optUuid(b.parentId, 'parentId') : null;
      const r = (await db(() => w.c.query(
        s.path === 'categories'
          ? `INSERT INTO product_categories (tenant_id, code, name, parent_id) VALUES (current_tenant(), $1, $2, $3) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING ${cols}`
          : `INSERT INTO brands (tenant_id, code, name) VALUES (current_tenant(), $1, $2) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING ${cols}`,
        s.path === 'categories' ? [code, name, parent] : [code, name]))).rows[0];
      if (!r) throw domain('duplicate_code', 'This code already exists');
      await core.audit(w.c, req, `${s.target}.create`, `${s.target}:${r.id}`, { code });
      reply.code(201); return r;
    }));
    app.patch(`/api/v1/${s.path}/:id`, async (req) => core.inWorkspace(req, async (w) => {
      w.require(`${s.perm}.manage`);
      const id = idParam(req);
      const b = body(req);
      const f: Record<string, unknown> = {};
      if ('name' in b) f.name = str(b.name, 'name', { max: 100 });
      if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
      if (s.path === 'categories' && 'parentId' in b) {
        f.parent_id = optUuid(b.parentId, 'parentId');
        if (f.parent_id && (await w.c.query(`WITH RECURSIVE up AS (SELECT id, parent_id FROM product_categories WHERE id = $1
            UNION ALL SELECT c.id, c.parent_id FROM product_categories c JOIN up ON c.id = up.parent_id) SELECT 1 FROM up WHERE id = $2`, [f.parent_id, id])).rowCount) {
          throw domain('category_cycle', 'A category cannot be placed under itself');
        }
      }
      const { before, after } = await update(w, s.table, cols, 'x', id, null, f);
      await core.audit(w.c, req, `${s.target}.update`, `${s.target}:${id}`, { changed: diff(before, after) });
      return after;
    }));
  }

  // ---- units of measure and conversions --------------------------------------------------------
  const UOM = 'id, code, name, dimension, decimals, state';
  app.get('/api/v1/uoms', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.read');
    const units = (await w.c.query(`SELECT ${UOM} FROM uoms ORDER BY dimension, code`)).rows;
    const conversions = (await w.c.query(
      `SELECT c.id, c.product_id AS "productId", p.code AS "productCode", c.from_uom_id AS "fromUomId", f.code AS "fromCode",
              c.to_uom_id AS "toUomId", t.code AS "toCode", c.factor
         FROM uom_conversions c JOIN uoms f ON f.tenant_id = c.tenant_id AND f.id = c.from_uom_id
         JOIN uoms t ON t.tenant_id = c.tenant_id AND t.id = c.to_uom_id
         LEFT JOIN products p ON p.tenant_id = c.tenant_id AND p.id = c.product_id
        ORDER BY p.code NULLS FIRST, f.code, t.code`)).rows;
    return { items: units, conversions, canManage: w.can('catalog.units-and-conversions.manage') };
  }));
  app.post('/api/v1/uoms', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(
      `INSERT INTO uoms (tenant_id, code, name, dimension, decimals) VALUES (current_tenant(), $1, $2, $3, $4) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING ${UOM}`,
      [str(b.code, 'code', { max: 10, pattern: /^[A-Za-z0-9]{1,10}$/ }).toUpperCase(), str(b.name, 'name', { max: 60 }),
        oneOf(b.dimension, ['count', 'weight', 'volume', 'length', 'area', 'time'], 'dimension'), b.decimals === undefined ? 0 : int(b.decimals, 'decimals', 0, 6)]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This unit already exists');
    await core.audit(w.c, req, 'uom.create', `uom:${r.id}`, { code: r.code });
    reply.code(201); return r;
  }));
  app.patch('/api/v1/uoms/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 60 });
    if ('decimals' in b) f.decimals = int(b.decimals, 'decimals', 0, 6);
    if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
    const { before, after } = await update(w, 'uoms', UOM, 'x', id, null, f);
    await core.audit(w.c, req, 'uom.update', `uom:${id}`, { changed: diff(before, after) });
    return after;
  }));
  app.post('/api/v1/uom-conversions', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.manage');
    const b = body(req);
    const from = uuid(b.fromUomId, 'fromUomId'); const to = uuid(b.toUomId, 'toUomId');
    if (from === to) throw invalid('From and to units must differ');
    const product = optUuid(b.productId, 'productId');
    const factor = dec(b.factor, 'factor', { scale: 12, positive: true });
    // one conversion per pair (either direction) and product
    const dup = await w.c.query(`SELECT 1 FROM uom_conversions WHERE product_id IS NOT DISTINCT FROM $1
      AND ((from_uom_id = $2 AND to_uom_id = $3) OR (from_uom_id = $3 AND to_uom_id = $2))`, [product, from, to]);
    if (dup.rowCount) throw domain('duplicate_conversion', 'A conversion between these units already exists');
    const r = (await db(() => w.c.query(
      `INSERT INTO uom_conversions (tenant_id, product_id, from_uom_id, to_uom_id, factor) VALUES (current_tenant(), $1, $2, $3, $4)
       RETURNING id, product_id AS "productId", from_uom_id AS "fromUomId", to_uom_id AS "toUomId", factor`, [product, from, to, factor]))).rows[0];
    await core.audit(w.c, req, 'uom.conversion.create', `uom-conversion:${r.id}`, { from, to, factor, product });
    reply.code(201); return r;
  }));
  app.delete('/api/v1/uom-conversions/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.manage');
    const id = idParam(req);
    const r = await w.c.query('DELETE FROM uom_conversions WHERE id = $1 RETURNING factor', [id]);
    if (!r.rowCount) throw notFound();
    await core.audit(w.c, req, 'uom.conversion.delete', `uom-conversion:${id}`, { factor: r.rows[0].factor });
    return { deleted: true };
  }));
  app.get('/api/v1/uom-conversions/convert', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.units-and-conversions.read');
    const q = query(req);
    const qty = dec(q.qty, 'qty', { scale: 6, allowNegative: true });
    const r = (await w.c.query<{ v: string | null; d: number }>(`SELECT uom_convert($1::numeric, $2, $3, $4) AS v, (SELECT decimals FROM uoms WHERE id = $3) AS d`,
      [qty, uuid(q.fromUomId, 'fromUomId'), uuid(q.toUomId, 'toUomId'), optUuid(q.productId, 'productId')])).rows[0]!;
    if (r.v === null) throw domain('no_conversion', 'No conversion is defined between these units');
    return { qty, result: r.v, rounded: (await w.c.query<{ v: string }>('SELECT round($1::numeric, $2)::text AS v', [r.v, r.d])).rows[0]!.v };
  }));

  // ---- products, services, variants, barcodes --------------------------------------------------
  const kindPerm = (kind: string) => (kind === 'service' ? 'catalog.services' : 'catalog.products');
  const requireKind = (w: WorkCtx, kind: string, action: 'read' | 'manage') => w.require(`${kindPerm(kind)}.${action}`);

  app.get('/api/v1/products', async (req) => core.inWorkspace(req, async (w) => {
    const q = query(req);
    const readable = ['goods', 'service'].filter((k) => w.can(`${kindPerm(k)}.read`));
    if (readable.length === 0) w.require('catalog.products.read');
    const kind = oneOf(q.kind, ['all', 'goods', 'service'], 'kind', 'all');
    const kinds = kind === 'all' ? readable : readable.filter((k) => k === kind);
    if (kinds.length === 0) w.require(`${kindPerm(kind)}.read`);
    const { limit, offset } = paging(q);
    const sort = oneOf(q.sort, ['code', 'name', 'updated'], 'sort', 'code');
    const order = { code: 'p.code', name: 'p.name, p.code', updated: 'p.updated_at DESC, p.code' }[sort];
    const rows = (await w.c.query(
      `SELECT ${PRODUCT}, c.name AS "categoryName", b.name AS "brandName", u.code AS "baseUom",
              (SELECT count(*) FROM product_variants v WHERE v.tenant_id = p.tenant_id AND v.product_id = p.id)::int AS "variantCount",
              pc.product_id IS NOT NULL AS configured, count(*) OVER () AS total
         FROM products p
         JOIN uoms u ON u.tenant_id = p.tenant_id AND u.id = p.base_uom_id
         LEFT JOIN product_categories c ON c.tenant_id = p.tenant_id AND c.id = p.category_id
         LEFT JOIN brands b ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
         LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.product_id = p.id AND pc.company_id = current_company()
        WHERE p.kind = ANY($1) AND ($2::text IS NULL OR p.code ILIKE $2 OR p.name ILIKE $2
               OR EXISTS (SELECT 1 FROM product_variants v WHERE v.tenant_id = p.tenant_id AND v.product_id = p.id AND v.sku ILIKE $2)
               OR EXISTS (SELECT 1 FROM barcodes bc JOIN product_variants v ON v.tenant_id = bc.tenant_id AND v.id = bc.variant_id
                           WHERE v.product_id = p.id AND bc.barcode = $6))
          AND ($3::uuid IS NULL OR p.category_id = $3) AND ($4::uuid IS NULL OR p.brand_id = $4)
          AND ($5 = 'all' OR p.state = $5)
        ORDER BY ${order} LIMIT $7 OFFSET $8`,
      [kinds, search(q), optUuid(q.categoryId, 'categoryId'), optUuid(q.brandId, 'brandId'),
        oneOf(q.state, ['active', 'archived', 'all'], 'state', 'active'), typeof q.q === 'string' ? q.q.trim() : '', limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset,
      canManage: { goods: w.can('catalog.products.manage'), service: w.can('catalog.services.manage') } };
  }));

  app.get('/api/v1/products/:id', async (req) => core.inWorkspace(req, async (w) => {
    const id = idParam(req);
    const p = (await w.c.query(`SELECT ${PRODUCT} FROM products p WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw notFound();
    requireKind(w, p.kind, 'read');
    const variants = (await w.c.query(
      `SELECT v.id, v.sku, v.name, v.attributes, v.is_default AS "isDefault", v.state,
              coalesce((SELECT json_agg(json_build_object('barcode', b.barcode, 'symbology', b.symbology, 'uomId', b.uom_id) ORDER BY b.barcode)
                          FROM barcodes b WHERE b.tenant_id = v.tenant_id AND b.variant_id = v.id), '[]') AS barcodes
         FROM product_variants v WHERE v.product_id = $1 ORDER BY v.is_default DESC, v.sku`, [id])).rows;
    const company = (await w.c.query(`SELECT ${PRODUCT_CO} FROM product_companies pc WHERE pc.product_id = $1 AND pc.company_id = current_company()`, [id])).rows[0] ?? null;
    return { ...p, variants, company, canManage: w.can(`${kindPerm(p.kind)}.manage`), canManageCodes: w.can('catalog.sku-and-barcodes.manage'), canManageVariants: w.can('catalog.variants.manage') };
  }));

  app.post('/api/v1/products', async (req, reply) => core.inWorkspace(req, async (w) => {
    const b = body(req);
    const kind = oneOf(b.kind, ['goods', 'service'], 'kind');
    requireKind(w, kind, 'manage');
    const r = await createProduct(w, b, kind);
    await core.audit(w.c, req, 'product.create', `product:${r.id}`, { code: r.code, kind });
    reply.code(201); return r;
  }));

  app.patch('/api/v1/products/:id', async (req) => core.inWorkspace(req, async (w) => {
    const id = idParam(req);
    const kind = (await w.c.query<{ kind: string }>('SELECT kind FROM products WHERE id = $1', [id])).rows[0]?.kind;
    if (!kind) throw notFound();
    requireKind(w, kind, 'manage');
    const f = productFields(body(req), true);
    if (kind === 'service' && f.track_inventory) throw invalid('Services are never stock-tracked');
    const { before, after } = await update(w, 'products', PRODUCT, 'p', id, ifMatch(req), f);
    await core.audit(w.c, req, 'product.update', `product:${id}`, { changed: diff(before, after) });
    return after;
  }));

  app.put('/api/v1/products/:id/company-settings', async (req) => core.inWorkspace(req, async (w) => {
    const id = idParam(req);
    const kind = (await w.c.query<{ kind: string }>('SELECT kind FROM products WHERE id = $1', [id])).rows[0]?.kind;
    if (!kind) throw notFound();
    requireKind(w, kind, 'manage');
    const b = body(req);
    const v = {
      sellable: bool(b.sellable, 'sellable', true), purchasable: bool(b.purchasable, 'purchasable', true),
      sales_tax_code_id: optUuid(b.salesTaxCodeId, 'salesTaxCodeId'), purchase_tax_code_id: optUuid(b.purchaseTaxCodeId, 'purchaseTaxCodeId'),
      valuation_method: oneOf(b.valuationMethod, ['fifo', 'weighted_average'], 'valuationMethod', 'weighted_average'),
      reorder_level: optDec(b.reorderLevel, 'reorderLevel', { scale: 6 }),
      income_account_id: optUuid(b.incomeAccountId, 'incomeAccountId'), expense_account_id: optUuid(b.expenseAccountId, 'expenseAccountId'),
      inventory_account_id: optUuid(b.inventoryAccountId, 'inventoryAccountId'), cogs_account_id: optUuid(b.cogsAccountId, 'cogsAccountId'),
    };
    await checkAccount(w, v.inventory_account_id, 'inventory', 'inventoryAccountId');
    for (const k of ['income_account_id', 'expense_account_id', 'cogs_account_id'] as const) await checkAccount(w, v[k], null, k);
    const keys = Object.keys(v) as (keyof typeof v)[];
    const existing = (await w.c.query(`SELECT ${PRODUCT_CO} FROM product_companies pc WHERE pc.product_id = $1 AND pc.company_id = current_company() FOR UPDATE`, [id])).rows[0];
    let after;
    if (!existing) {
      after = (await db(() => w.c.query(
        `INSERT INTO product_companies (tenant_id, company_id, product_id, ${keys.join(', ')})
         VALUES (current_tenant(), current_company(), $1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING ${PRODUCT_CO.replace(/pc\./g, '')}`,
        [id, ...keys.map((k) => v[k])]))).rows[0];
    } else {
      after = (await db(() => w.c.query(
        `UPDATE product_companies pc SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}
          WHERE pc.product_id = $1 AND pc.company_id = current_company() AND pc.version = $2 RETURNING ${PRODUCT_CO}`,
        [id, ifMatch(req), ...keys.map((k) => v[k])]))).rows[0];
      if (!after) throw stale();
    }
    await core.audit(w.c, req, 'product.company-settings', `product:${id}`, { changed: diff(existing ?? {}, after) });
    return after;
  }));

  app.get('/api/v1/products/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    const id = idParam(req);
    const kind = (await w.c.query<{ kind: string }>('SELECT kind FROM products WHERE id = $1', [id])).rows[0]?.kind;
    if (!kind) throw notFound();
    requireKind(w, kind, 'read');
    return { items: await history(w, `product:${id}`) };
  }));

  app.post('/api/v1/products/:id/variants', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.variants.manage');
    const id = idParam(req);
    if (!(await w.c.query('SELECT 1 FROM products WHERE id = $1', [id])).rowCount) throw notFound();
    const b = body(req);
    const attributes = b.attributes === undefined ? {} : b.attributes;
    if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes) || Object.keys(attributes).length > 10
      || Object.entries(attributes).some(([k, x]) => !/^[a-z][a-z0-9_]{0,29}$/.test(k) || typeof x !== 'string' || x.length > 60)) {
      throw invalid('attributes must be up to 10 text values, e.g. {"size": "100 ml"}');
    }
    const r = (await db(() => w.c.query(
      `INSERT INTO product_variants (tenant_id, product_id, sku, name, attributes) VALUES (current_tenant(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, sku) DO NOTHING RETURNING id, sku, name, attributes, is_default AS "isDefault", state`,
      [id, str(b.sku, 'sku', { max: 40, pattern: /^[A-Z0-9][A-Z0-9._-]{1,39}$/ }), str(b.name, 'name', { max: 200 }), JSON.stringify(attributes)]))).rows[0];
    if (!r) throw domain('duplicate_sku', 'This SKU is already used');
    await core.audit(w.c, req, 'variant.create', `product:${id}`, { sku: r.sku, variantId: r.id });
    reply.code(201); return r;
  }));

  app.patch('/api/v1/variants/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.variants.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 200 });
    if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
    const cols = 'id, product_id AS "productId", sku, name, state, is_default AS "isDefault"';
    if (f.state === 'archived' && (await w.c.query('SELECT 1 FROM product_variants WHERE id = $1 AND is_default', [id])).rowCount) {
      throw domain('default_variant', 'The default variant cannot be archived');
    }
    const { before, after } = await update(w, 'product_variants', cols, 'x', id, null, f);
    await core.audit(w.c, req, 'variant.update', `product:${after.productId}`, { variantId: id, changed: diff(before, after) });
    return after;
  }));

  app.post('/api/v1/variants/:id/barcodes', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.sku-and-barcodes.manage');
    const id = idParam(req);
    const b = body(req);
    const v = (await w.c.query<{ product_id: string; base_uom_id: string }>(
      'SELECT v.product_id, p.base_uom_id FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id WHERE v.id = $1', [id])).rows[0];
    if (!v) throw notFound();
    const symbology = oneOf(b.symbology, ['EAN13', 'EAN8', 'UPCA', 'CODE128', 'INTERNAL'], 'symbology');
    const code = str(b.barcode, 'barcode', { max: 48, pattern: /^[0-9A-Za-z-]{4,48}$/ });
    if (!gtinValid(code, symbology)) throw invalid(`barcode is not a valid ${symbology} (check digit)`, [{ path: 'barcode', code: 'checksum', message: 'Check digit does not match' }]);
    const uom = optUuid(b.uomId, 'uomId') ?? v.base_uom_id;
    const r = (await db(() => w.c.query(
      `INSERT INTO barcodes (tenant_id, barcode, variant_id, uom_id, symbology) VALUES (current_tenant(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, barcode) DO NOTHING RETURNING barcode, symbology, uom_id AS "uomId"`, [code, id, uom, symbology]))).rows[0];
    if (!r) throw domain('duplicate_barcode', 'This barcode is already assigned');
    await core.audit(w.c, req, 'barcode.create', `product:${v.product_id}`, { barcode: code, variantId: id });
    reply.code(201); return r;
  }));

  app.delete('/api/v1/barcodes/:barcode', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.sku-and-barcodes.manage');
    const code = str((req.params as Record<string, unknown>).barcode, 'barcode', { max: 48, pattern: /^[0-9A-Za-z-]{4,48}$/ });
    const r = await w.c.query(`DELETE FROM barcodes b USING product_variants v WHERE v.tenant_id = b.tenant_id AND v.id = b.variant_id AND b.barcode = $1 RETURNING v.product_id`, [code]);
    if (!r.rowCount) throw notFound();
    await core.audit(w.c, req, 'barcode.delete', `product:${r.rows[0].product_id}`, { barcode: code });
    return { deleted: true };
  }));

  /** Scan lookup: barcode or SKU -> variant (S220 stock and S230 sales use the same resolution). */
  app.get('/api/v1/lookup/item', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.sku-and-barcodes.read');
    const code = str(query(req).code, 'code', { max: 48 });
    const r = (await w.c.query(
      `SELECT v.id AS "variantId", v.sku, v.name, p.id AS "productId", p.code AS "productCode", p.kind, coalesce(b.uom_id, p.base_uom_id) AS "uomId",
              b.barcode IS NOT NULL AS "byBarcode"
         FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
         LEFT JOIN barcodes b ON b.tenant_id = v.tenant_id AND b.variant_id = v.id AND b.barcode = $1
        WHERE (b.barcode = $1 OR v.sku = upper($1)) AND v.state = 'active' AND p.state = 'active' LIMIT 1`, [code])).rows[0];
    if (!r) throw notFound();
    return r;
  }));

  // ---- tax codes and effective-dated rates (company) ---------------------------------------------
  app.get('/api/v1/tax-codes', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.tax-categories.read');
    const on = optDate(query(req).date, 'date');
    const rows = (await w.c.query(
      `SELECT t.id, t.code, t.name, t.tax_kind AS "taxKind", t.state, tax_rate_on(t.id, coalesce($1::date, current_date)) AS "currentRate",
              coalesce((SELECT json_agg(json_build_object('id', r.id, 'ratePercent', r.rate_percent::text, 'effectiveFrom', r.effective_from, 'effectiveTo', r.effective_to)
                          ORDER BY r.effective_from) FROM tax_rates r WHERE r.tenant_id = t.tenant_id AND r.tax_code_id = t.id), '[]') AS rates
         FROM tax_codes t ORDER BY t.code`, [on])).rows;
    return { items: rows, canManage: w.can('catalog.tax-categories.manage') };
  }));
  app.post('/api/v1/tax-codes', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.tax-categories.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(
      `INSERT INTO tax_codes (tenant_id, company_id, code, name, tax_kind) VALUES (current_tenant(), current_company(), $1, $2, $3)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING id, code, name, tax_kind AS "taxKind", state`,
      [str(b.code, 'code', { max: 20, pattern: SHORT_CODE }), str(b.name, 'name', { max: 100 }),
        oneOf(b.taxKind, ['vat', 'supplementary_duty', 'withholding', 'exempt', 'zero_rated'], 'taxKind')]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This tax code already exists');
    await core.audit(w.c, req, 'tax-code.create', `tax-code:${r.id}`, { code: r.code });
    reply.code(201); return r;
  }));
  app.patch('/api/v1/tax-codes/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.tax-categories.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 100 });
    if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
    const { before, after } = await update(w, 'tax_codes', 'id, code, name, state', 'x', id, null, f);
    await core.audit(w.c, req, 'tax-code.update', `tax-code:${id}`, { changed: diff(before, after) });
    return after;
  }));
  /** New rate from a date. An open-ended earlier rate is closed the day the new one starts; other overlaps are refused. */
  app.post('/api/v1/tax-codes/:id/rates', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.tax-categories.manage');
    const id = idParam(req);
    const b = body(req);
    const from = date(b.effectiveFrom, 'effectiveFrom');
    const to = optDate(b.effectiveTo, 'effectiveTo');
    if (to && to <= from) throw invalid('effectiveTo must be after effectiveFrom');
    const rate = dec(b.ratePercent, 'ratePercent', { scale: 4 });
    if (Number(rate) > 100) throw invalid('ratePercent must be at most 100');
    if (!(await w.c.query('SELECT 1 FROM tax_codes WHERE id = $1 FOR UPDATE', [id])).rowCount) throw notFound();
    await w.c.query('UPDATE tax_rates SET effective_to = $2 WHERE tax_code_id = $1 AND effective_to IS NULL AND effective_from < $2', [id, from]);
    const r = (await db(() => w.c.query(
      `INSERT INTO tax_rates (tenant_id, company_id, tax_code_id, rate_percent, effective_from, effective_to)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4) RETURNING id, rate_percent::text AS "ratePercent", effective_from AS "effectiveFrom", effective_to AS "effectiveTo"`,
      [id, rate, from, to]))).rows[0];
    await core.audit(w.c, req, 'tax-rate.create', `tax-code:${id}`, { ratePercent: rate, effectiveFrom: from, effectiveTo: to });
    reply.code(201); return r;
  }));

  // ---- price lists, items, rules, quote (company) -------------------------------------------------
  const PL = 'id, code, name, list_type AS "listType", currency, prices_include_tax AS "pricesIncludeTax", state, version';
  app.get('/api/v1/price-lists', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.read');
    const rows = (await w.c.query(`SELECT ${PL}, (SELECT count(*) FROM price_list_items i WHERE i.tenant_id = l.tenant_id AND i.price_list_id = l.id)::int AS "itemCount" FROM price_lists l ORDER BY code`)).rows;
    const rules = (await w.c.query(
      `SELECT r.id, r.name, r.price_list_id AS "priceListId", r.priority, r.party_id AS "partyId", pa.name AS "partyName", r.category_id AS "categoryId",
              r.brand_id AS "brandId", r.variant_id AS "variantId", v.sku, r.min_qty::text AS "minQty", r.discount_percent::text AS "discountPercent",
              r.fixed_price::text AS "fixedPrice", r.valid_from AS "validFrom", r.valid_to AS "validTo", r.state
         FROM pricing_rules r LEFT JOIN parties pa ON pa.tenant_id = r.tenant_id AND pa.id = r.party_id
         LEFT JOIN product_variants v ON v.tenant_id = r.tenant_id AND v.id = r.variant_id ORDER BY r.priority, r.name`)).rows;
    return { items: rows, rules, canManage: w.can('catalog.price-lists.manage') };
  }));
  app.post('/api/v1/price-lists', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(
      `INSERT INTO price_lists (tenant_id, company_id, code, name, list_type, currency, prices_include_tax)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5) ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING ${PL}`,
      [str(b.code, 'code', { max: 20, pattern: SHORT_CODE }), str(b.name, 'name', { max: 100 }), oneOf(b.listType, ['sales', 'purchase'], 'listType'),
        str(b.currency, 'currency', { max: 3, pattern: /^[A-Z]{3}$/ }), bool(b.pricesIncludeTax, 'pricesIncludeTax', false)]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This price list code already exists');
    await core.audit(w.c, req, 'price-list.create', `price-list:${r.id}`, { code: r.code });
    reply.code(201); return r;
  }));
  app.patch('/api/v1/price-lists/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 100 });
    if ('pricesIncludeTax' in b) f.prices_include_tax = bool(b.pricesIncludeTax, 'pricesIncludeTax');
    if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
    const { before, after } = await update(w, 'price_lists', PL, 'x', id, ifMatch(req), f);
    await core.audit(w.c, req, 'price-list.update', `price-list:${id}`, { changed: diff(before, after) });
    return after;
  }));
  app.get('/api/v1/price-lists/:id/items', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.read');
    const id = idParam(req);
    const q = query(req);
    const { limit, offset } = paging(q, 50);
    const rows = (await w.c.query(
      `SELECT i.id, i.variant_id AS "variantId", v.sku, v.name, i.uom_id AS "uomId", u.code AS uom, i.min_qty::text AS "minQty",
              i.unit_price::text AS "unitPrice", i.valid_from AS "validFrom", i.valid_to AS "validTo", count(*) OVER () AS total
         FROM price_list_items i JOIN product_variants v ON v.tenant_id = i.tenant_id AND v.id = i.variant_id
         JOIN uoms u ON u.tenant_id = i.tenant_id AND u.id = i.uom_id
        WHERE i.price_list_id = $1 AND ($2::text IS NULL OR v.sku ILIKE $2 OR v.name ILIKE $2)
        ORDER BY v.sku, u.code, i.min_qty, i.valid_from LIMIT $3 OFFSET $4`, [id, search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset };
  }));
  /** Add a price from a date; an open-ended earlier price for the same item/unit/quantity break ends that day. */
  app.post('/api/v1/price-lists/:id/items', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.manage');
    const id = idParam(req);
    const b = body(req);
    const pl = (await w.c.query<{ currency: string }>('SELECT currency FROM price_lists WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!pl) throw notFound();
    const variant = uuid(b.variantId, 'variantId');
    const uom = optUuid(b.uomId, 'uomId') ?? (await w.c.query<{ u: string }>('SELECT p.base_uom_id AS u FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id WHERE v.id = $1', [variant])).rows[0]?.u;
    if (!uom) throw domain('invalid_reference', 'Variant not found');
    const minQty = b.minQty === undefined ? '1' : dec(b.minQty, 'minQty', { scale: 6, positive: true });
    const price = dec(b.unitPrice, 'unitPrice', { scale: 4 });
    const cdec = (await w.c.query<{ d: number }>('SELECT decimals AS d FROM currencies WHERE code = $1', [pl.currency])).rows[0]!.d;
    const from = date(b.validFrom, 'validFrom');
    const to = optDate(b.validTo, 'validTo');
    if (to && to <= from) throw invalid('validTo must be after validFrom');
    await w.c.query(`UPDATE price_list_items SET valid_to = $5 WHERE price_list_id = $1 AND variant_id = $2 AND uom_id = $3 AND min_qty = $4
      AND valid_to IS NULL AND valid_from < $5`, [id, variant, uom, minQty, from]);
    const r = (await db(() => w.c.query(
      `INSERT INTO price_list_items (tenant_id, company_id, price_list_id, variant_id, uom_id, min_qty, unit_price, valid_from, valid_to)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, round($5::numeric, 4), $6, $7)
       RETURNING id, unit_price::text AS "unitPrice", min_qty::text AS "minQty", valid_from AS "validFrom", valid_to AS "validTo"`,
      [id, variant, uom, minQty, price, from, to]))).rows[0];
    await core.audit(w.c, req, 'price-list.item', `price-list:${id}`, { variantId: variant, uomId: uom, minQty, unitPrice: price, validFrom: from, currencyDecimals: cdec });
    reply.code(201); return r;
  }));
  app.post('/api/v1/pricing-rules', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.manage');
    const b = body(req);
    const discount = optDec(b.discountPercent, 'discountPercent', { scale: 4, positive: true });
    const fixed = optDec(b.fixedPrice, 'fixedPrice', { scale: 4 });
    if ((discount === null) === (fixed === null)) throw invalid('Give either discountPercent or fixedPrice');
    if (discount !== null && Number(discount) > 100) throw invalid('discountPercent must be at most 100');
    const from = date(b.validFrom, 'validFrom');
    const to = optDate(b.validTo, 'validTo');
    if (to && to <= from) throw invalid('validTo must be after validFrom');
    const r = (await db(() => w.c.query(
      `INSERT INTO pricing_rules (tenant_id, company_id, name, price_list_id, priority, party_id, category_id, brand_id, variant_id, min_qty, discount_percent, fixed_price, valid_from, valid_to)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, name`,
      [str(b.name, 'name', { max: 100 }), optUuid(b.priceListId, 'priceListId'), b.priority === undefined ? 100 : int(b.priority, 'priority', 1, 1000),
        optUuid(b.partyId, 'partyId'), optUuid(b.categoryId, 'categoryId'), optUuid(b.brandId, 'brandId'), optUuid(b.variantId, 'variantId'),
        b.minQty === undefined ? '0' : dec(b.minQty, 'minQty', { scale: 6 }), discount, fixed, from, to]))).rows[0];
    await core.audit(w.c, req, 'pricing-rule.create', `pricing-rule:${r.id}`, { name: r.name, discount, fixed });
    reply.code(201); return r;
  }));
  app.patch('/api/v1/pricing-rules/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 100 });
    if ('priority' in b) f.priority = int(b.priority, 'priority', 1, 1000);
    if ('state' in b) f.state = oneOf(b.state, STATES, 'state');
    if ('validTo' in b) f.valid_to = optDate(b.validTo, 'validTo');
    const { before, after } = await update(w, 'pricing_rules', 'id, name, priority, state, valid_to AS "validTo"', 'x', id, null, f);
    await core.audit(w.c, req, 'pricing-rule.update', `pricing-rule:${id}`, { changed: diff(before, after) });
    return after;
  }));
  /** Resolve the price for a party, item, unit, quantity and date (list price, then the best rule). */
  app.get('/api/v1/price-quote', async (req) => core.inWorkspace(req, async (w) => {
    w.require('catalog.price-lists.read');
    const q = query(req);
    const qty = dec(q.qty ?? '1', 'qty', { scale: 6, positive: true });
    const r = (await w.c.query(
      `SELECT list_price::text AS "listPrice", unit_price::text AS "unitPrice", rule_id AS "ruleId", rule_name AS "ruleName",
              (SELECT currency FROM price_lists WHERE id = $1) AS currency, round(unit_price * $4::numeric, 4)::text AS "lineAmount"
         FROM price_resolve($1, $2, $3, $4::numeric, $5, $6::date)`,
      [uuid(q.priceListId, 'priceListId'), uuid(q.variantId, 'variantId'), uuid(q.uomId, 'uomId'), qty, optUuid(q.partyId, 'partyId'), optDate(q.date, 'date') ?? new Date().toISOString().slice(0, 10)])).rows[0];
    if (!r || r.listPrice === null) throw domain('no_price', 'No price is set for this item, unit and date');
    return { ...r, qty };
  }));

  await importModule(app, core);
}

/** Account must exist in this company and, when a control kind is given, be of that kind. */
async function checkAccount(w: WorkCtx, id: string | null, control: string | null, path: string) {
  if (!id) return;
  const a = (await w.c.query<{ control_kind: string; state: string }>('SELECT control_kind, state FROM accounts WHERE id = $1 AND company_id = current_company()', [id])).rows[0];
  if (!a || a.state !== 'active') throw domain('invalid_reference', `${path}: account not found in this company`);
  if (control && a.control_kind !== control) throw domain('wrong_account_kind', `${path} must be a ${control} control account`);
}

export async function createProduct(w: WorkCtx, b: Record<string, unknown>, kind: 'goods' | 'service') {
  const code = str(b.code, 'code', { max: 30, pattern: /^[A-Z0-9][A-Z0-9-]{1,29}$/ });
  const f = productFields(b, false);
  const track = kind === 'service' ? false : (f.track_inventory ?? true);
  if (kind === 'service' && b.trackInventory === true) throw invalid('Services are never stock-tracked');
  const baseUom = uuid(b.baseUomId, 'baseUomId');
  const r = (await db(() => w.c.query(
    `INSERT INTO products (tenant_id, code, name, kind, category_id, brand_id, base_uom_id, track_inventory, description)
     VALUES (current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING ${PRODUCT.replace(/p\./g, '')}`,
    [code, f.name, kind, f.category_id, f.brand_id, baseUom, track, f.description]))).rows[0];
  if (!r) throw domain('duplicate_code', 'A product with this code already exists');
  const sku = b.sku === undefined ? code : str(b.sku, 'sku', { max: 40, pattern: /^[A-Z0-9][A-Z0-9._-]{1,39}$/ });
  const v = (await db(() => w.c.query(`INSERT INTO product_variants (tenant_id, product_id, sku, name, is_default) VALUES (current_tenant(), $1, $2, $3, true)
    ON CONFLICT (tenant_id, sku) DO NOTHING RETURNING id`, [r.id, sku, r.name]))).rows[0];
  if (!v) throw domain('duplicate_sku', 'This SKU is already used');
  return { ...r, defaultVariantId: v.id };
}

