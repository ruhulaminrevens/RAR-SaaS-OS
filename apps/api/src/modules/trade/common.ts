// S300/S310 shared pieces for purchase and sales documents: exact money arithmetic, parties, items, tax rates,
// account mapping, numbering and parsing of document lines. Posting goes through the S230 business posting engine
// only (postBusinessEvent); the quantity, maker-checker and immutability rules live in migration 0014.
import type pg from 'pg';
import { dec, fromUnits, toUnits } from '../../lib/decimal.ts';
import { domain, invalid } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { stockItem, toBaseQuantity } from '../inventory/engine.ts';
import { db } from '../ledger/engine.ts';

export const MAX_DOC_LINES = 200;
const KEY = /^[\w-]{8,100}$/;
export const idemKey = (h: unknown) => (typeof h === 'string' ? str(h, 'Idempotency-Key', { max: 100, min: 8, pattern: KEY }) : null);

/** Half-up rounding of non-negative a x b (each at its scale) to `out` decimals; `div` divides first (e.g. 100 for percent). */
export function mulRound(a: string, aScale: number, b: string, bScale: number, out: number, div = 1n): string {
  const p = toUnits(a, aScale) * toUnits(b, bScale);
  if (p < 0n) throw new Error('mulRound expects non-negative values');
  const d = 10n ** BigInt(aScale + bScale - out) * div;
  return fromUnits((p * 2n + d) / (2n * d), out);
}
const add = (a: string, b: string, scale: number) => fromUnits(toUnits(a, scale) + toUnits(b, scale), scale);

/** Net = qty x price and tax = net x rate %, each rounded half-up to the currency's decimals per line. */
export function lineAmounts(quantity: string, unitPrice: string, ratePercent: string, decimals: number) {
  const net = mulRound(quantity, 6, unitPrice, 4, decimals);
  const tax = mulRound(net, decimals, ratePercent, 4, decimals, 100n);
  return { net, tax, gross: add(net, tax, decimals) };
}
export const sumMoney = (xs: string[], decimals: number) => fromUnits(xs.reduce((s, x) => s + toUnits(x, decimals), 0n), decimals);
export const isZero = (s: string) => toUnits(s, 6) === 0n;
export const minQty = (a: string, b: string) => (toUnits(a, 6) <= toUnits(b, 6) ? a : b);
export const subQty = (a: string, b: string) => fromUnits(toUnits(a, 6) - toUnits(b, 6), 6);

export function addDays(d: string, days: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

export async function nextNumber(c: pg.PoolClient, type: 'PO' | 'GRN' | 'BILL' | 'PRT' | 'SO' | 'DLV' | 'INV' | 'SRT') {
  return (await c.query<{ n: string }>('SELECT trade_next_number($1) AS n', [type])).rows[0]!.n;
}

export async function currencyDecimals(c: pg.PoolClient) {
  return (await c.query<{ d: number }>('SELECT cu.decimals AS d FROM companies co JOIN currencies cu ON cu.code = co.base_currency WHERE co.id = current_company()')).rows[0]!.d;
}

export interface TradeSettings { grni: string | null; inputTax: string | null; outputTax: string | null; purchaseVariance: string | null }
export async function tradeSettings(c: pg.PoolClient): Promise<TradeSettings> {
  const r = (await c.query<{ grni: string | null; input_tax: string | null; output_tax: string | null; variance: string | null }>(
    `SELECT grni_account_id AS grni, input_tax_account_id AS input_tax, output_tax_account_id AS output_tax, purchase_variance_account_id AS variance
       FROM trade_settings WHERE company_id = current_company()`)).rows[0];
  return { grni: r?.grni ?? null, inputTax: r?.input_tax ?? null, outputTax: r?.output_tax ?? null, purchaseVariance: r?.variance ?? null };
}
export function need(id: string | null, what: string): string {
  if (!id) throw domain('trade_settings_missing', `Set the ${what} account in purchase and sales settings first`);
  return id;
}

export interface PartyRow {
  id: string; code: string; name: string; credit_limit: string | null; payment_terms_days: number; price_list_id: string | null;
  receivable_account_id: string | null; payable_account_id: string | null; blocked: boolean; is_customer: boolean; is_supplier: boolean; state: string;
}
/** A customer or supplier usable in the current company (active, configured for the company, not blocked). */
export async function tradeParty(c: pg.PoolClient, id: string, role: 'customer' | 'supplier', path: string): Promise<PartyRow & { controlAccount: string }> {
  const p = (await c.query<PartyRow & { company_row: boolean }>(
    `SELECT p.id, p.code, p.name, p.is_customer, p.is_supplier, p.state, pc.credit_limit::text AS credit_limit, coalesce(pc.payment_terms_days, 0) AS payment_terms_days,
            pc.price_list_id, pc.receivable_account_id, pc.payable_account_id, coalesce(pc.blocked, false) AS blocked, pc.party_id IS NOT NULL AS company_row
       FROM parties p LEFT JOIN party_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.party_id = p.id
      WHERE p.id = $1`, [id])).rows[0];
  if (!p) throw domain('invalid_reference', role === 'customer' ? 'Customer not found' : 'Supplier not found', path);
  if (role === 'customer' ? !p.is_customer : !p.is_supplier) throw domain('party_role', `${p.code} is not a ${role}`);
  if (p.state !== 'active') throw domain('party_archived', `${p.code} is archived`);
  if (!p.company_row) throw domain('party_not_in_company', `${p.code} is not set up for this company`);
  if (p.blocked) throw domain('party_blocked', `${p.code} is blocked for this company`);
  const kind = role === 'customer' ? 'receivable' : 'payable';
  const own = role === 'customer' ? p.receivable_account_id : p.payable_account_id;
  const acc = own ?? (await c.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = current_company() AND control_kind = $1 AND state = 'active' ORDER BY code LIMIT 1`, [kind])).rows[0]?.id;
  if (!acc) throw domain('party_account_missing', `No ${kind} control account for ${p.code}`);
  return { ...p, controlAccount: acc };
}

export interface TradeItem { variantId: string; sku: string; name: string; baseUom: string; taxCodeId: string | null; incomeAccount: string | null; cogsAccount: string | null }
/** A stock-tracked item that this company buys or sells (services and non-stock purchases come later). */
export async function tradeItem(c: pg.PoolClient, variantId: string, purpose: 'purchase' | 'sale', path: string): Promise<TradeItem> {
  const it = await stockItem(c, variantId, path);
  const r = (await c.query<{ sellable: boolean; purchasable: boolean; sales_tax: string | null; purchase_tax: string | null; income: string | null; cogs: string | null; vstate: string; pstate: string }>(
    `SELECT pc.sellable, pc.purchasable, pc.sales_tax_code_id AS sales_tax, pc.purchase_tax_code_id AS purchase_tax, pc.income_account_id AS income,
            pc.cogs_account_id AS cogs, v.state AS vstate, p.state AS pstate
       FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
       JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.product_id = p.id WHERE v.id = $1`, [variantId])).rows[0]!;
  if (r.vstate !== 'active' || r.pstate !== 'active') throw domain('item_archived', `${it.sku} is archived`);
  if (purpose === 'purchase' && !r.purchasable) throw domain('item_not_purchasable', `${it.sku} is not bought by this company`);
  if (purpose === 'sale' && !r.sellable) throw domain('item_not_sellable', `${it.sku} is not sold by this company`);
  return { variantId, sku: it.sku, name: it.name, baseUom: it.base_uom, taxCodeId: purpose === 'sale' ? r.sales_tax : r.purchase_tax, incomeAccount: r.income, cogsAccount: r.cogs };
}

/** Tax rate (percent) of a tax code on a date: 0 without a code; a code without a rate on that date is refused. */
export async function taxRate(c: pg.PoolClient, taxCodeId: string | null, on: string): Promise<string> {
  if (!taxCodeId) return '0.0000';
  const r = (await c.query<{ kind: string; code: string; rate: string | null }>(
    'SELECT tax_kind AS kind, code, tax_rate_on(id, $2)::text AS rate FROM tax_codes WHERE id = $1', [taxCodeId, on])).rows[0];
  if (!r) throw domain('invalid_reference', 'Tax code not found');
  if (r.kind === 'exempt' || r.kind === 'zero_rated') return '0.0000';
  if (r.rate === null) throw domain('tax_rate_missing', `Tax code ${r.code} has no rate on ${on}`);
  return dec(r.rate, 'rate', { scale: 4 });
}

export async function activeWarehouseId(c: pg.PoolClient, id: string, path: string) {
  const w = (await c.query<{ state: string; code: string }>('SELECT state, code FROM warehouses WHERE id = $1', [id])).rows[0];
  if (!w) throw domain('invalid_reference', 'Warehouse not found', path);
  if (w.state !== 'active') throw domain('warehouse_archived', 'This warehouse is archived', w.code);
  return id;
}

/** Unit and quantity as entered, before conversion to the item's base unit. No unit = base unit. */
export interface EnteredQuantity { quantity: unknown; uomId: string | null }

/** Lines of a follow-up document: [{ <refKey>: uuid, quantity, uomId? }], no duplicates; see refQuantity for the quantity. */
export function parseRefLines(raw: unknown, refKey: string): ({ ref: string } & EnteredQuantity)[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('lines are required');
  if (raw.length > MAX_DOC_LINES) throw invalid(`At most ${MAX_DOC_LINES} lines`);
  const seen = new Set<string>();
  return raw.map((x, i) => {
    if (typeof x !== 'object' || x === null) throw invalid(`lines[${i}] must be an object`);
    const l = x as Record<string, unknown>;
    const ref = uuid(l[refKey], `lines[${i}].${refKey}`);
    if (seen.has(ref)) throw invalid(`lines[${i}].${refKey} appears twice`);
    seen.add(ref);
    const uomId = l.uomId === undefined || l.uomId === null ? null : uuid(l.uomId, `lines[${i}].uomId`);
    // without a unit the quantity needs no lookup, so a wrong one is refused before any other check
    return { ref, uomId, quantity: uomId ? l.quantity : dec(l.quantity, `lines[${i}].quantity`, { scale: 6, positive: true }) };
  });
}

/** Unit columns of an order line `ol`, for refQuantity. */
export const ORDER_UNIT = 'ol.uom_id AS order_uom, ol.quantity::text AS order_quantity, ol.entered_quantity::text AS order_entered';
export interface OrderUnit { variant_id: string; order_uom: string | null; order_quantity: string; order_entered: string | null }

/**
 * Base quantity of a follow-up line (receipt, delivery, bill, invoice, return). In the unit of the order the content
 * agreed on the order counts (10 CTN ordered as 120 PCS stay 12 PCS each), even if the item's conversion changed since.
 */
export async function refQuantity(c: pg.PoolClient, o: OrderUnit, l: EnteredQuantity, path: string): Promise<string> {
  if (!l.uomId) return l.quantity as string;
  if (l.uomId !== o.order_uom || o.order_entered === null) {
    return (await toBaseQuantity(c, await stockItem(c, o.variant_id, path), l.uomId, l.quantity, path, { allowNegative: false })).quantity;
  }
  const u = (await c.query<{ decimals: number; code: string }>('SELECT decimals, code FROM uoms WHERE id = $1', [l.uomId])).rows[0]!;
  const entered = dec(l.quantity, `${path}.quantity`, { scale: u.decimals, positive: true });
  const n = toUnits(entered, 6) * toUnits(o.order_quantity, 6);
  const d = toUnits(o.order_entered, 6);
  if (n % d !== 0n) throw domain('uom_conversion_inexact', `${entered} ${u.code} is not an exact quantity in the base unit`);
  return fromUnits(n / d, 6);
}

export interface OrderLineInput extends EnteredQuantity { variantId: string; unitPrice: string | null; description: string | null; priceOverrideReason: string | null }
export function parseOrderLines(raw: unknown): OrderLineInput[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('lines are required');
  if (raw.length > MAX_DOC_LINES) throw invalid(`At most ${MAX_DOC_LINES} lines`);
  return raw.map((x, i) => {
    if (typeof x !== 'object' || x === null) throw invalid(`lines[${i}] must be an object`);
    const l = x as Record<string, unknown>;
    const p = `lines[${i}]`;
    const uomId = l.uomId === undefined || l.uomId === null ? null : uuid(l.uomId, `${p}.uomId`);
    return {
      variantId: uuid(l.variantId, `${p}.variantId`), uomId,
      quantity: uomId ? l.quantity : dec(l.quantity, `${p}.quantity`, { scale: 6, positive: true }),
      unitPrice: l.unitPrice === undefined || l.unitPrice === null || l.unitPrice === '' ? null : dec(l.unitPrice, `${p}.unitPrice`, { scale: 4 }),
      description: optStr(l.description, `${p}.description`, { max: 300 }),
      priceOverrideReason: optStr(l.priceOverrideReason, `${p}.priceOverrideReason`, { max: 300 }),
    };
  });
}

/** Quantity of an order line in the base unit, with the alternate unit and quantity as entered (null = base unit). */
export async function orderQuantity(c: pg.PoolClient, l: OrderLineInput, path: string): Promise<{ quantity: string; uomId: string | null; entered: string | null }> {
  if (!l.uomId) return { quantity: l.quantity as string, uomId: null, entered: null };
  const item = await stockItem(c, l.variantId, path);
  const q = await toBaseQuantity(c, item, l.uomId, l.quantity, path, { allowNegative: false });
  return q.uomId === item.base_uom_id ? { quantity: q.quantity, uomId: null, entered: null } : { quantity: q.quantity, uomId: q.uomId, entered: q.entered };
}

/** Links a posted document and its lines to the business posting (the only update the database allows). */
export async function linkPosting(c: pg.PoolClient, table: string, id: string, postingId: string, lineTable: string | null, headerKey: string,
  lines: { lineNo: number; lineId: string }[]) {
  await db(() => c.query(`UPDATE ${table} SET posting_id = $2 WHERE id = $1`, [id, postingId]));
  if (!lineTable) return;
  for (const l of lines) {
    await db(() => c.query(`UPDATE ${lineTable} SET posting_line_id = $3 WHERE ${headerKey} = $1 AND line_no = $2`, [id, l.lineNo, l.lineId]));
  }
}

/** Reads a prior document by idempotency key (the same request sent again returns it unchanged). */
export async function priorByKey(c: pg.PoolClient, table: string, key: string | null) {
  if (!key) return null;
  return (await c.query<{ id: string; number: string }>(`SELECT id, number FROM ${table} WHERE idempotency_key = $1`, [key])).rows[0] ?? null;
}
