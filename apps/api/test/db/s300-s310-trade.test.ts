// S300 Purchase and S310 Sales: maker-checker approval, partial receipt and 3-way match, purchase returns with
// variance, credit check, stock reservation, partial shipment, invoicing with VAT, sales returns at original cost,
// reversals with their guards, idempotent retries, races, immutability in the database, permissions and isolation.
// The reference scenario of docs/BUSINESS_WORKFLOWS.md is run through the documents. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import type { Core } from '../../src/core/core.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let tenant: string;
const wh: Record<string, string> = {};
const acc: Record<string, string> = {};
let vat15: string;
let supplier: string;
let customer: string;
let retail: string;   // RETAIL price list of DDL

beforeAll(async () => {
  env = await setupDb();
  tenant = (await env.admin.query("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'")).rows[0].id;
  for (const r of (await env.admin.query(`SELECT w.id, c.code || ':' || w.code AS k FROM app.warehouses w JOIN app.companies c ON c.id = w.company_id`)).rows) wh[r.k] = r.id;
  for (const r of (await env.admin.query('SELECT id, code FROM app.accounts WHERE company_id = $1', [env.ids.DDL])).rows) acc[r.code] = r.id;
  vat15 = (await env.admin.query("SELECT id FROM app.tax_codes WHERE company_id = $1 AND code = 'VAT15'", [env.ids.DDL])).rows[0].id;
  supplier = (await env.admin.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'V-0001'", [tenant])).rows[0].id;
  customer = (await env.admin.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'C-0001'", [tenant])).rows[0].id;
  retail = (await env.admin.query("SELECT id FROM app.price_lists WHERE company_id = $1 AND code = 'RETAIL'", [env.ids.DDL])).rows[0].id;
});
afterAll(async () => { await env?.close(); });

const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };
const MAIN = () => wh['DDL:MAIN']!;

/** A new stock item of DDL (weighted average), with or without VAT 15%, accounts 1140 / 4100 / 5100. */
async function newItem(owner: Client, code: string, o: { vat?: boolean; method?: 'fifo' | 'weighted_average' } = {}) {
  const pcs = (await env.admin.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
  const p = await owner.post('/api/v1/products', { code, name: `Synthetic item ${code}`, kind: 'goods', baseUomId: pcs });
  expect(p.statusCode, p.body).toBe(201);
  const tax = o.vat ? vat15 : null;
  await env.admin.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id, cogs_account_id, income_account_id,
      sales_tax_code_id, purchase_tax_code_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
    ON CONFLICT (tenant_id, company_id, product_id) DO UPDATE SET valuation_method = EXCLUDED.valuation_method, inventory_account_id = EXCLUDED.inventory_account_id,
      cogs_account_id = EXCLUDED.cogs_account_id, income_account_id = EXCLUDED.income_account_id, sales_tax_code_id = EXCLUDED.sales_tax_code_id, purchase_tax_code_id = EXCLUDED.purchase_tax_code_id`,
    [tenant, env.ids.DDL, p.json().id, o.method ?? 'weighted_average', acc['1140'], acc['5100'], acc['4100'], tax]);
  return (await env.admin.query('SELECT id FROM app.product_variants WHERE product_id = $1', [p.json().id])).rows[0].id as string;
}
/** A new party of DDL. */
async function newParty(code: string, o: { customer?: boolean; supplier?: boolean; creditLimit?: string | null; terms?: number }) {
  const id = (await env.admin.query(`INSERT INTO app.parties (tenant_id, code, name, is_customer, is_supplier) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [tenant, code, `Synthetic party ${code}`, Boolean(o.customer), Boolean(o.supplier)])).rows[0].id as string;
  await env.admin.query('INSERT INTO app.party_companies (tenant_id, company_id, party_id, credit_limit, payment_terms_days) VALUES ($1, $2, $3, $4, $5)',
    [tenant, env.ids.DDL, id, o.creditLimit ?? null, o.terms ?? 0]);
  return id;
}

type L = { variantId: string; quantity: string; unitPrice?: string; priceOverrideReason?: string };
async function approvedPo(maker: Client, checker: Client, lines: L[], o: { supplierId?: string; date?: string } = {}) {
  const r = await maker.post('/api/v1/purchase/orders', { supplierId: o.supplierId ?? supplier, warehouseId: MAIN(), date: o.date ?? '2026-12-01', narration: 'Synthetic purchase order', lines });
  expect(r.statusCode, r.body).toBe(201);
  const a = await checker.post(`/api/v1/purchase/orders/${r.json().id}/actions/approve`);
  expect(a.statusCode, a.body).toBe(200);
  const d = (await checker.get(`/api/v1/purchase/orders/${r.json().id}`)).json();
  return { id: r.json().id as string, number: r.json().number as string, lines: d.lines as { id: string; lineNo: number }[] };
}
async function receive(c: Client, poId: string, lines: { orderLineId: string; quantity: string }[], date = '2026-12-02', headers?: Record<string, string>) {
  return c.post(`/api/v1/purchase/orders/${poId}/actions/receive`, { date, lines }, headers);
}
async function receiptLines(c: Client, receiptId: string) {
  return (await c.get(`/api/v1/purchase/receipts/${receiptId}`)).json().lines as { id: string; quantity: string; openToBill: string; value: string }[];
}
async function approvedSo(maker: Client, checker: Client, lines: L[], o: { customerId?: string; date?: string; priceListId?: string | null } = {}) {
  const r = await maker.post('/api/v1/sales/orders', { customerId: o.customerId ?? customer, warehouseId: MAIN(), date: o.date ?? '2026-12-04', narration: 'Synthetic sales order',
    ...(o.priceListId !== undefined ? { priceListId: o.priceListId } : {}), lines });
  expect(r.statusCode, r.body).toBe(201);
  const a = await checker.post(`/api/v1/sales/orders/${r.json().id}/actions/approve`);
  return { id: r.json().id as string, number: r.json().number as string, approve: a };
}
async function soLines(c: Client, id: string) {
  return (await c.get(`/api/v1/sales/orders/${id}`)).json().lines as { id: string; lineNo: number; delivered: string; openQuantity: string; reserved: string | null }[];
}
async function journalLines(c: Client, journalId: string) {
  const j = (await c.get(`/api/v1/accounting/journals/${journalId}`)).json();
  return j.lines.map((l: { accountCode: string; debit: string; credit: string }) => [l.accountCode, l.debit, l.credit]);
}
const stock = async (variant: string, warehouse = MAIN()) => (await env.admin.query(
  'SELECT trim_scale(on_hand)::text AS q, value::text AS v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [warehouse, variant])).rows[0] ?? { q: '0', v: '0' };
/** GL balance (debit - credit, base) of an account code, optionally for one party. */
const gl = async (code: string, party: string | null = null) => (await env.admin.query(
  `SELECT coalesce(sum(l.debit_base - l.credit_base), 0)::text AS b FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id
    WHERE l.account_id = $1 AND j.state IN ('posted', 'reversed') AND ($2::uuid IS NULL OR l.party_id = $2)`, [acc[code], party])).rows[0].b as string;
async function reconcileOk(c: Client) {
  const r = (await c.get('/api/v1/inventory/reconcile')).json();
  expect(r.checks.filter((x: { problems: string }) => Number(x.problems) !== 0)).toEqual([]);
}

describe('S300 purchase orders: maker-checker', () => {
  it('a purchaser drafts, cannot approve; the owner approves; nobody approves their own order', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-PO01');
    const r = await purchaser.post('/api/v1/purchase/orders', { supplierId: supplier, warehouseId: MAIN(), date: '2026-12-01', narration: 'Draft', lines: [{ variantId: v, quantity: '10', unitPrice: '50' }] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ number: expect.stringMatching(/^PO-\d{6}$/), state: 'draft', totals: { net: '500.00', tax: '0.00', gross: '500.00' } });
    expect((await purchaser.post(`/api/v1/purchase/orders/${r.json().id}/actions/approve`)).statusCode).toBe(403);
    // a draft cannot be received
    const d = (await owner.get(`/api/v1/purchase/orders/${r.json().id}`)).json();
    expect((await receive(owner, r.json().id, [{ orderLineId: d.lines[0].id, quantity: '1' }])).json().code).toBe('purchase_order_not_open');
    const ok = await owner.post(`/api/v1/purchase/orders/${r.json().id}/actions/approve`);
    expect(ok.json()).toMatchObject({ state: 'approved' });
    // approved orders are frozen
    expect((await purchaser.put(`/api/v1/purchase/orders/${r.json().id}`, { supplierId: supplier, warehouseId: MAIN(), date: '2026-12-01', narration: 'x', lines: [{ variantId: v, quantity: '1', unitPrice: '1' }] },
      { 'if-match': `"${d.version + 1}"` })).json().code).toBe('trade_order_locked');
    const own = await owner.post('/api/v1/purchase/orders', { supplierId: supplier, warehouseId: MAIN(), date: '2026-12-01', narration: 'Own', lines: [{ variantId: v, quantity: '1', unitPrice: '50' }] });
    expect((await owner.post(`/api/v1/purchase/orders/${own.json().id}/actions/approve`)).json().code).toBe('self_approval');
    // and the database refuses it even without the API
    await expect(withScope(env.pool, { userId: env.ids['owner@demo.example']!, tenantId: tenant, companyId: env.ids.DDL! }, (c) =>
      c.query("UPDATE app.purchase_orders SET state = 'approved', approved_by = current_app_user(), approved_at = now() WHERE id = $1", [own.json().id]))).rejects.toThrow(/SELF_APPROVAL|check constraint/);
  });

  it('refuses a customer as supplier, a blocked supplier and items not set up for the company', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'T-PO02');
    const base = { warehouseId: MAIN(), date: '2026-12-01', narration: 'x', lines: [{ variantId: v, quantity: '1', unitPrice: '1' }] };
    expect((await owner.post('/api/v1/purchase/orders', { ...base, supplierId: customer })).json().code).toBe('party_role');
    const blocked = await newParty('V-BLK', { supplier: true });
    await env.admin.query('UPDATE app.party_companies SET blocked = true WHERE party_id = $1', [blocked]);
    expect((await owner.post('/api/v1/purchase/orders', { ...base, supplierId: blocked })).json().code).toBe('party_blocked');
    const service = (await env.admin.query("SELECT id FROM app.product_variants WHERE tenant_id = $1 AND sku = 'S-2001'", [tenant])).rows[0].id;
    expect((await owner.post('/api/v1/purchase/orders', { ...base, supplierId: supplier, lines: [{ variantId: service, quantity: '1', unitPrice: '1' }] })).json().code).toBe('stock_item_not_tracked');
    expect((await owner.post('/api/v1/purchase/orders', { ...base, supplierId: supplier, lines: [{ variantId: v, quantity: '1' }] })).json().code).toBe('invalid');
  });
});

describe('S300 partial receipt and 3-way match', () => {
  it('receives in parts at the PO price against GRNI and never more than ordered', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const keeper = await as('storekeeper@demo.example');
    const a = await newItem(owner, 'T-GR01'); const b = await newItem(owner, 'T-GR02');
    const po = await approvedPo(purchaser, owner, [{ variantId: a, quantity: '100', unitPrice: '50' }, { variantId: b, quantity: '10', unitPrice: '20' }]);
    const g1 = await receive(keeper, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '60' }]);
    expect(g1.statusCode, g1.body).toBe(201);
    expect(g1.json()).toMatchObject({ number: expect.stringMatching(/^GRN-\d{6}$/), value: '3000.0000' });
    expect(await journalLines(owner, g1.json().journalId)).toEqual([['1140', '3000.0000', '0.0000'], ['2150', '0.0000', '3000.0000']]);
    expect(await stock(a)).toEqual({ q: '60', v: '3000.0000' });
    const over = await receive(keeper, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '41' }]);
    expect(over.json()).toMatchObject({ code: 'purchase_over_receipt' });
    expect(over.json().detail).toContain('ordered 100, received 60, now 41');
    expect((await stock(a)).q).toBe('60');   // nothing booked
    const g2 = await receive(keeper, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '40' }, { orderLineId: po.lines[1]!.id, quantity: '10' }], '2026-12-03');
    expect(g2.json().value).toBe('2200.0000');
    const d = (await owner.get(`/api/v1/purchase/orders/${po.id}`)).json();
    expect(d.lines.map((l: { received: string; openQuantity: string }) => [l.received, l.openQuantity])).toEqual([['100', '0'], ['10', '0']]);
    expect(d.can.receive).toBe(false);
    expect((await receive(keeper, po.id, [{ orderLineId: po.lines[1]!.id, quantity: '1' }])).json().code).toBe('purchase_over_receipt');
    // a purchaser cannot receive goods
    expect((await receive(purchaser, po.id, [{ orderLineId: po.lines[1]!.id, quantity: '1' }])).statusCode).toBe(403);
    await reconcileOk(owner);
  });

  it('a retried receipt with the same Idempotency-Key books once', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-GR03');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '5' }]);
    const h = { 'idempotency-key': 'grn-retry-0001' };
    const first = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '4' }], '2026-12-02', h);
    const again = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '4' }], '2026-12-02', h);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: first.json().id, number: first.json().number, replay: true });
    expect((await stock(v)).q).toBe('4');
  });

  it('parallel receipts for one order line: exactly the ordered quantity is received', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-GR04');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '100', unitPrice: '2' }]);
    const clients = await Promise.all([1, 2, 3, 4, 5].map(() => as('storekeeper@demo.example')));
    const res = await Promise.all(clients.map((c) => receive(c, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '30' }])));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(res.filter((r) => r.statusCode !== 201).map((r) => r.json().code)).toEqual(['purchase_over_receipt', 'purchase_over_receipt']);
    expect(await stock(v)).toEqual({ q: '90', v: '180.0000' });
  });

  it('bills match price and received quantity; VAT goes to input tax; duplicates are refused', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const accountant = await as('accountant@demo.example');
    const v = await newItem(owner, 'T-BL01', { vat: true });
    const vendor = await newParty('V-BL01', { supplier: true, terms: 30 });
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '100' }], { supplierId: vendor });
    expect((await owner.get(`/api/v1/purchase/orders/${po.id}`)).json()).toMatchObject({ netTotal: '1000.0000', taxTotal: '150.0000', grossTotal: '1150.0000' });
    const g = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '6' }]);
    const [line] = await receiptLines(owner, g.json().id);
    const bill = (lines: object[], ref = 'SUP-INV-1') => accountant.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: ref, date: '2026-12-05', lines });
    expect((await bill([{ receiptLineId: line!.id, quantity: '6', unitPrice: '101' }])).json()).toMatchObject({ code: 'three_way_match_price' });
    const qty = await bill([{ receiptLineId: line!.id, quantity: '7' }]);
    expect(qty.json()).toMatchObject({ code: 'three_way_match_quantity' });
    expect(qty.json().detail).toContain('received 6, billed 0');
    expect((await accountant.post('/api/v1/purchase/bills', { supplierId: supplier, supplierRef: 'X', date: '2026-12-05', lines: [{ receiptLineId: line!.id, quantity: '1' }] })).json().code)
      .toBe('trade_line_mismatch');   // another supplier's receipt
    const ok = await bill([{ receiptLineId: line!.id, quantity: '4', unitPrice: '100' }]);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json()).toMatchObject({ number: expect.stringMatching(/^BILL-\d{6}$/), dueDate: '2027-01-04', totals: { net: '600.00'.replace('600', '400'), tax: '60.00', gross: '460.00' } });
    expect(await journalLines(owner, ok.json().journalId)).toEqual([['2150', '400.0000', '0.0000'], ['1150', '60.0000', '0.0000'], ['2110', '0.0000', '460.0000']]);
    expect((await bill([{ receiptLineId: line!.id, quantity: '1' }])).json().code).toBe('duplicate_supplier_bill');
    expect((await bill([{ receiptLineId: line!.id, quantity: '3' }], 'SUP-INV-2')).json().code).toBe('three_way_match_quantity');
    const rest = await bill([{ receiptLineId: line!.id, quantity: '2' }], 'SUP-INV-2');
    expect(rest.json().totals).toEqual({ net: '200.00', tax: '30.00', gross: '230.00' });
    expect(await gl('2110', vendor)).toBe('-690.0000');
    const m = (await owner.get(`/api/v1/purchase/matching?supplierId=${vendor}&show=all`)).json().items;
    expect(m).toEqual([expect.objectContaining({ ordered: '10', orderPrice: '100.0000', received: '6', billed: '6', openToBill: '0' })]);
    // a purchaser cannot book bills
    expect((await purchaser.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'Z', date: '2026-12-05', lines: [{ receiptLineId: line!.id, quantity: '1' }] })).statusCode).toBe(403);
  });
});

describe('S300 purchase returns', () => {
  it('returns billed goods as a debit note at the PO price; cost minus price goes to the variance account', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-PR01');
    const vendor = await newParty('V-PR01', { supplier: true });
    const poA = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '50' }], { supplierId: vendor });
    const poB = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '70' }], { supplierId: vendor });
    const gA = await receive(owner, poA.id, [{ orderLineId: poA.lines[0]!.id, quantity: '10' }]);
    const gB = await receive(owner, poB.id, [{ orderLineId: poB.lines[0]!.id, quantity: '10' }]);
    expect(await stock(v)).toEqual({ q: '20', v: '1200.0000' });   // average 60
    const [la] = await receiptLines(owner, gA.json().id); const [lb] = await receiptLines(owner, gB.json().id);
    await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'PR-A', date: '2026-12-05', lines: [{ receiptLineId: la!.id, quantity: '10' }] });
    const variance0 = await gl('5200');
    const r = await purchaser.post('/api/v1/purchase/returns', { supplierId: vendor, date: '2026-12-06', reason: 'Damaged on arrival', lines: [{ receiptLineId: la!.id, quantity: '4' }] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ number: expect.stringMatching(/^PRT-\d{6}$/), debitNote: { net: '200.00', tax: '0.00', gross: '200.00' }, stockValue: '-240.0000' });
    expect(await journalLines(owner, r.json().journalId)).toEqual([
      ['2110', '200.0000', '0.0000'], ['5200', '0.0000', '200.0000'], ['5200', '240.0000', '0.0000'], ['1140', '0.0000', '240.0000']]);
    expect(Number(await gl('5200')) - Number(variance0)).toBe(40);
    expect(await stock(v)).toEqual({ q: '16', v: '960.0000' });
    expect((await purchaser.post('/api/v1/purchase/returns', { supplierId: vendor, date: '2026-12-06', reason: 'Too many', lines: [{ receiptLineId: la!.id, quantity: '7' }] })).json().code)
      .toBe('purchase_return_exceeds_receipt');
    // unbilled return: GRNI back at the PO price; the bill can then cover only what was kept
    const u = await purchaser.post('/api/v1/purchase/returns', { supplierId: vendor, date: '2026-12-06', reason: 'Wrong colour', lines: [{ receiptLineId: lb!.id, quantity: '3' }] });
    expect(u.json().debitNote.gross).toBe('0.00');
    expect(await journalLines(owner, u.json().journalId)).toEqual([
      ['2150', '210.0000', '0.0000'], ['5200', '0.0000', '210.0000'], ['5200', '180.0000', '0.0000'], ['1140', '0.0000', '180.0000']]);
    expect((await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'PR-B', date: '2026-12-07', lines: [{ receiptLineId: lb!.id, quantity: '8' }] })).json().code)
      .toBe('three_way_match_quantity');
    expect((await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'PR-B', date: '2026-12-07', lines: [{ receiptLineId: lb!.id, quantity: '7' }] })).statusCode).toBe(201);
    // owed: bill 500 - debit note 200 + bill 490
    expect(await gl('2110', vendor)).toBe('-790.0000');
    await reconcileOk(owner);
  });
});

describe('S300 bill reversal', () => {
  it('a small bill reverses at once and frees the quantity; a bill with a debit note cannot be reversed', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-RV01');
    const vendor = await newParty('V-RV01', { supplier: true });
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '10' }], { supplierId: vendor });
    const g = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '10' }]);
    const [l] = await receiptLines(owner, g.json().id);
    const b1 = await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'RV-1', date: '2026-12-05', lines: [{ receiptLineId: l!.id, quantity: '10' }] });
    const rev = await owner.post(`/api/v1/purchase/bills/${b1.json().id}/actions/reverse`, { reason: 'Wrong supplier invoice keyed' });
    expect(rev.json()).toMatchObject({ state: 'reversed' });
    const d = (await owner.get(`/api/v1/purchase/bills/${b1.json().id}`)).json();
    expect(d).toMatchObject({ state: 'reversed', number: b1.json().number, reversalVoucherNo: expect.stringMatching(/^RV-/) });
    expect(await gl('2110', vendor)).toBe('0.0000');
    expect((await owner.post(`/api/v1/purchase/bills/${b1.json().id}/actions/reverse`, { reason: 'Again' })).json().code).toBe('posting_already_reversed');
    // the same supplier invoice can be booked again, under a new number (reversed numbers are never reused)
    const b2 = await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'RV-1', date: '2026-12-05', lines: [{ receiptLineId: l!.id, quantity: '10' }] });
    expect(b2.statusCode, b2.body).toBe(201);
    expect(b2.json().number).not.toBe(b1.json().number);
    await purchaser.post('/api/v1/purchase/returns', { supplierId: vendor, date: '2026-12-06', reason: 'Faulty', lines: [{ receiptLineId: l!.id, quantity: '1' }] });
    expect((await owner.post(`/api/v1/purchase/bills/${b2.json().id}/actions/reverse`, { reason: 'Try' })).json().code).toBe('bill_has_debit_notes');
  });

  it('a bill at or above the journal threshold needs an independent approver; the guard runs again on execution', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const finance = await as('finance@demo.example');
    const v = await newItem(owner, 'T-RV02');
    const vendor = await newParty('V-RV02', { supplier: true });
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '100', unitPrice: '1500' }], { supplierId: vendor });
    const g = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '100' }]);
    const [l] = await receiptLines(owner, g.json().id);
    const b = await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'BIG-1', date: '2026-12-05', lines: [{ receiptLineId: l!.id, quantity: '100' }] });
    const req = await owner.post(`/api/v1/purchase/bills/${b.json().id}/actions/reverse`, { reason: 'Duplicate of an earlier bill' });
    expect(req.statusCode).toBe(202);
    expect(req.json()).toMatchObject({ state: 'pending_approval' });
    expect((await owner.post(`/api/v1/approvals/${req.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    expect((await finance.post(`/api/v1/approvals/${req.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect((await owner.get(`/api/v1/purchase/bills/${b.json().id}`)).json().state).toBe('reversed');
    expect(await gl('2110', vendor)).toBe('0.0000');
    // second bill, a debit note filed while the reversal waits: the approved reversal then fails, nothing changes
    const b2 = await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'BIG-2', date: '2026-12-05', lines: [{ receiptLineId: l!.id, quantity: '100' }] });
    const req2 = await owner.post(`/api/v1/purchase/bills/${b2.json().id}/actions/reverse`, { reason: 'Second try' });
    await purchaser.post('/api/v1/purchase/returns', { supplierId: vendor, date: '2026-12-06', reason: 'One faulty', lines: [{ receiptLineId: l!.id, quantity: '1' }] });
    await finance.post(`/api/v1/approvals/${req2.json().approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect((await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [req2.json().approvalId])).rows[0].state).toBe('failed');
    expect((await owner.get(`/api/v1/purchase/bills/${b2.json().id}`)).json().state).toBe('posted');
  });
});

describe('S310 sales orders: price, credit and reservation', () => {
  it('takes the list price; another price needs the override permission and a reason', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const v = await newItem(owner, 'T-SO01');
    const pcs = (await env.admin.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
    await env.admin.query(`INSERT INTO app.price_list_items (tenant_id, company_id, price_list_id, variant_id, uom_id, min_qty, unit_price, valid_from) VALUES
      ($1, $2, $3, $4, $5, 1, 120, '2026-07-01'), ($1, $2, $3, $4, $5, 10, 110, '2026-07-01')`, [tenant, env.ids.DDL, retail, v, pcs]);
    const base = { customerId: customer, warehouseId: MAIN(), date: '2026-12-04', narration: 'Price test', priceListId: retail };
    const r = await sales.post('/api/v1/sales/orders', { ...base, lines: [{ variantId: v, quantity: '2' }, { variantId: v, quantity: '12' }] });
    expect(r.json().lines.map((l: { unitPrice: string }) => l.unitPrice)).toEqual(['120.0000', '110.0000']);
    expect((await sales.post('/api/v1/sales/orders', { ...base, lines: [{ variantId: v, quantity: '2', unitPrice: '100', priceOverrideReason: 'Promotion' }] })).statusCode).toBe(403);
    expect((await owner.post('/api/v1/sales/orders', { ...base, lines: [{ variantId: v, quantity: '2', unitPrice: '100' }] })).json().errors[0].path).toBe('lines[0].priceOverrideReason');
    const ok = await owner.post('/api/v1/sales/orders', { ...base, lines: [{ variantId: v, quantity: '2', unitPrice: '100', priceOverrideReason: 'Promotion week' }] });
    expect(ok.statusCode, ok.body).toBe(201);
    const audit = (await env.admin.query("SELECT detail FROM app.audit_events WHERE action = 'sales-order.create' AND target = $1", [`sales-order:${ok.json().id}`])).rows[0].detail;
    expect(audit.priceOverrides).toEqual([{ variantId: v, listPrice: '120.0000', unitPrice: '100.0000', reason: 'Promotion week' }]);
  });

  it('approval by someone else reserves the stock; a shortage refuses the approval and reserves nothing', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-SO02');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '40' }]);
    await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '10' }]);
    const self = await sales.post('/api/v1/sales/orders', { customerId: customer, warehouseId: MAIN(), date: '2026-12-04', narration: 'x', lines: [{ variantId: v, quantity: '1', unitPrice: '60' }] });
    expect((await sales.post(`/api/v1/sales/orders/${self.json().id}/actions/approve`)).statusCode).toBe(403);   // no approve permission
    const so = await approvedSo(sales, owner, [{ variantId: v, quantity: '7', unitPrice: '60' }]);
    expect(so.approve.json()).toMatchObject({ state: 'approved', reservations: 1 });
    expect((await soLines(owner, so.id))[0]).toMatchObject({ reserved: '7', delivered: '0' });
    const avail = (await owner.get(`/api/v1/inventory/availability?q=T-SO02`)).json().items[0];
    expect(avail).toMatchObject({ onHand: '10', reserved: '7', available: '3' });
    const short = await approvedSo(sales, owner, [{ variantId: v, quantity: '4', unitPrice: '60' }]);
    expect(short.approve.json()).toMatchObject({ code: 'stock_insufficient' });
    expect((await owner.get(`/api/v1/sales/orders/${short.id}`)).json().state).toBe('draft');
    // cancelling an approved order without deliveries releases its reservation
    expect((await owner.post(`/api/v1/sales/orders/${so.id}/actions/cancel`, { reason: 'Customer withdrew' })).json()).toMatchObject({ state: 'cancelled', releasedReservations: 1 });
    expect((await owner.post(`/api/v1/sales/orders/${short.id}/actions/approve`)).json().state).toBe('approved');
  });

  it('approves above the credit limit and reports the excess (receivables + open orders + this order)', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-SO03');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '50', unitPrice: '10' }]);
    await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '50' }]);
    const buyer = await newParty('C-CR01', { customer: true, creditLimit: '1000' });
    const big = await approvedSo(sales, owner, [{ variantId: v, quantity: '11', unitPrice: '100' }], { customerId: buyer });
    expect(big.approve.json()).toMatchObject({ state: 'approved', creditLimit: '1000.0000', exposure: '1100.0000', overLimitBy: '100.0000' });
    expect((await env.admin.query("SELECT detail FROM app.audit_events WHERE action = 'sales-order.approve' AND target = $1", [`sales-order:${big.id}`])).rows[0].detail).toMatchObject({ exposure: '1100.0000', overLimitBy: '100.0000' });
    expect((await owner.post(`/api/v1/sales/orders/${big.id}/actions/cancel`, { reason: 'Synthetic cancel' })).statusCode).toBe(200);
    const first = await approvedSo(sales, owner, [{ variantId: v, quantity: '6', unitPrice: '100' }], { customerId: buyer });
    expect(first.approve.json()).toMatchObject({ state: 'approved', exposure: '600.0000', overLimitBy: null });
    const second = await approvedSo(sales, owner, [{ variantId: v, quantity: '5', unitPrice: '100' }], { customerId: buyer });
    expect(second.approve.json()).toMatchObject({ state: 'approved', exposure: '1100.0000', overLimitBy: '100.0000' });   // 600 open + 500
    expect((await owner.post(`/api/v1/sales/orders/${second.id}/actions/cancel`, { reason: 'Synthetic cancel' })).statusCode).toBe(200);
    // delivered and invoiced: the open order becomes a receivable, the exposure stays
    const [l] = await soLines(owner, first.id);
    const d = await owner.post(`/api/v1/sales/orders/${first.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: l!.id, quantity: '6' }] });
    const dl = (await owner.get(`/api/v1/sales/deliveries/${d.json().id}`)).json().lines[0];
    await owner.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-05', lines: [{ deliveryLineId: dl.id, quantity: '6' }] });
    expect((await owner.get(`/api/v1/sales/customers/${buyer}/credit`)).json()).toMatchObject({ receivable: '600.0000', openOrders: '0.00', exposure: '600.0000' });
  });
});

describe('S310 partial shipment, invoice and returns', () => {
  it('delivers in parts at cost against COGS, keeps the rest reserved and never ships more than ordered', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const keeper = await as('storekeeper@demo.example');
    const accountant = await as('accountant@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-SH01', { vat: true });
    const buyer = await newParty('C-SH01', { customer: true, terms: 15 });
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '20', unitPrice: '40' }]);
    await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '20' }]);
    const so = await approvedSo(sales, owner, [{ variantId: v, quantity: '10', unitPrice: '100' }], { customerId: buyer });
    const [line] = await soLines(owner, so.id);
    const d1 = await keeper.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: line!.id, quantity: '6' }] });
    expect(d1.statusCode, d1.body).toBe(201);
    expect(d1.json()).toMatchObject({ number: expect.stringMatching(/^DLV-\d{6}$/), cost: '-240.0000' });
    expect(await journalLines(owner, d1.json().journalId)).toEqual([['5100', '240.0000', '0.0000'], ['1140', '0.0000', '240.0000']]);
    expect((await soLines(owner, so.id))[0]).toMatchObject({ delivered: '6', openQuantity: '4', reserved: '4' });
    expect((await keeper.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: line!.id, quantity: '5' }] })).json().code)
      .toBe('sales_over_shipment');
    expect((await sales.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: line!.id, quantity: '1' }] })).statusCode).toBe(403);
    const d2 = await keeper.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-06', lines: [{ orderLineId: line!.id, quantity: '4' }] });
    expect(d2.statusCode).toBe(201);
    expect((await soLines(owner, so.id))[0]).toMatchObject({ delivered: '10', openQuantity: '0', reserved: null });

    const [dl1] = (await owner.get(`/api/v1/sales/deliveries/${d1.json().id}`)).json().lines;
    const [dl2] = (await owner.get(`/api/v1/sales/deliveries/${d2.json().id}`)).json().lines;
    expect((await accountant.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-06', lines: [{ deliveryLineId: dl1.id, quantity: '7' }] })).json().code).toBe('sales_over_invoice');
    expect((await sales.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-06', lines: [{ deliveryLineId: dl1.id, quantity: '6' }] })).statusCode).toBe(403);
    const inv = await accountant.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-06', lines: [{ deliveryLineId: dl1.id, quantity: '6' }] });
    expect(inv.statusCode, inv.body).toBe(201);
    expect(inv.json()).toMatchObject({ number: expect.stringMatching(/^INV-\d{6}$/), dueDate: '2026-12-21', totals: { net: '600.00', tax: '90.00', gross: '690.00' } });
    expect(await journalLines(owner, inv.json().journalId)).toEqual([['1130', '690.0000', '0.0000'], ['4100', '0.0000', '600.0000'], ['2120', '0.0000', '90.0000']]);
    expect(await gl('1130', buyer)).toBe('690.0000');

    // return 2 invoiced units: stock back at the delivery cost (40), credit note at the order price with VAT
    const r1 = await sales.post('/api/v1/sales/returns', { customerId: buyer, date: '2026-12-07', reason: 'Accepted after inspection', lines: [{ deliveryLineId: dl1.id, quantity: '2' }] });
    expect(r1.statusCode, r1.body).toBe(201);
    expect(r1.json()).toMatchObject({ number: expect.stringMatching(/^SRT-\d{6}$/), creditNote: { net: '200.00', tax: '30.00', gross: '230.00' }, stockValue: '80.0000' });
    expect(await journalLines(owner, r1.json().journalId)).toEqual([
      ['4100', '200.0000', '0.0000'], ['2120', '30.0000', '0.0000'], ['1130', '0.0000', '230.0000'], ['1140', '80.0000', '0.0000'], ['5100', '0.0000', '80.0000']]);
    expect(await gl('1130', buyer)).toBe('460.0000');
    // return 1 not yet invoiced unit of the second delivery: no credit note, and only 3 remain to invoice
    const r2 = await sales.post('/api/v1/sales/returns', { customerId: buyer, date: '2026-12-07', reason: 'Accepted', lines: [{ deliveryLineId: dl2.id, quantity: '1' }] });
    expect(r2.json().creditNote.gross).toBe('0.00');
    expect((await accountant.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-07', lines: [{ deliveryLineId: dl2.id, quantity: '4' }] })).json().code).toBe('sales_over_invoice');
    expect((await accountant.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-07', lines: [{ deliveryLineId: dl2.id, quantity: '3' }] })).statusCode).toBe(201);
    expect((await sales.post('/api/v1/sales/returns', { customerId: buyer, date: '2026-12-07', reason: 'More', lines: [{ deliveryLineId: dl2.id, quantity: '4' }] })).json().code)
      .toBe('sales_return_exceeds_delivery');
    // an invoice with a credit note against it cannot be reversed
    expect((await owner.post(`/api/v1/sales/invoices/${inv.json().id}/actions/reverse`, { reason: 'Try' })).json().code).toBe('invoice_has_credit_notes');
    expect(await stock(v)).toEqual({ q: '13', v: '520.0000' });
    await reconcileOk(owner);
  });

  it('an invoice reverses and its quantity can be invoiced again; deliveries are not reversible', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-SH02');
    const buyer = await newParty('C-SH02', { customer: true });
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '5', unitPrice: '10' }]);
    await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '5' }]);
    const so = await approvedSo(sales, owner, [{ variantId: v, quantity: '5', unitPrice: '30' }], { customerId: buyer });
    const [line] = await soLines(owner, so.id);
    const d = await owner.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: line!.id, quantity: '5' }] });
    const [dl] = (await owner.get(`/api/v1/sales/deliveries/${d.json().id}`)).json().lines;
    const i1 = await owner.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-05', lines: [{ deliveryLineId: dl.id, quantity: '5' }] });
    expect((await owner.post(`/api/v1/sales/invoices/${i1.json().id}/actions/reverse`, { reason: 'Wrong price agreed' })).json().state).toBe('reversed');
    expect(await gl('1130', buyer)).toBe('0.0000');
    const i2 = await owner.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-05', lines: [{ deliveryLineId: dl.id, quantity: '5' }] });
    expect(i2.statusCode).toBe(201);
    expect(i2.json().number > i1.json().number).toBe(true);
    const posting = (await env.admin.query('SELECT posting_id FROM app.deliveries WHERE id = $1', [d.json().id])).rows[0].posting_id;
    const { reverseBusinessPosting } = await import('../../src/modules/posting/engine.ts');
    await expect(withScope(env.pool, { userId: env.ids['owner@demo.example']!, tenantId: tenant, companyId: env.ids.DDL! }, (c) =>
      reverseBusinessPosting((env.app as unknown as { core: Core }).core, c, null, posting, null, 'try'))).rejects.toMatchObject({ code: 'trade_reversal_not_supported' });
    // closing an order that was partly delivered releases the rest of its reservation
    const so2 = await approvedSo(sales, owner, [{ variantId: v, quantity: '0.5', unitPrice: '30' }], { customerId: buyer });
    expect(so2.approve.json().code).toBe('stock_insufficient');
  });

  it('parallel deliveries for one order line never ship more than ordered', async () => {
    const owner = await as('owner@demo.example');
    const sales = await as('sales@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-SH03');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '100', unitPrice: '1' }]);
    await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '100' }]);
    const so = await approvedSo(sales, owner, [{ variantId: v, quantity: '10', unitPrice: '2' }]);
    const [line] = await soLines(owner, so.id);
    const clients = await Promise.all([1, 2, 3, 4].map(() => as('storekeeper@demo.example')));
    const res = await Promise.all(clients.map((c) => c.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-05', lines: [{ orderLineId: line!.id, quantity: '4' }] })));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect((await soLines(owner, so.id))[0]).toMatchObject({ delivered: '8', reserved: '2' });
    expect((await stock(v)).q).toBe('92');
    expect((await owner.post(`/api/v1/sales/orders/${so.id}/actions/close`, { reason: 'Rest not needed' })).json()).toMatchObject({ state: 'closed', releasedReservations: 1 });
    expect((await soLines(owner, so.id))[0]!.reserved).toBeNull();
  });
});

describe('reference scenario through the documents', () => {
  it('buy 100 at 50, sell 20 at 80, return 2: AR 1,440, AP 5,000, stock 82 at 4,100, profit 540 on these documents', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const sales = await as('sales@demo.example');
    const v = await newItem(owner, 'T-REF1');
    const vendor = await newParty('V-REF1', { supplier: true });
    const buyer = await newParty('C-REF1', { customer: true });
    const cogs0 = await gl('5100'); const rev0 = await gl('4100'); const grni0 = await gl('2150');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '100', unitPrice: '50' }], { supplierId: vendor });
    const g = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '100' }]);
    const [gl1] = await receiptLines(owner, g.json().id);
    await owner.post('/api/v1/purchase/bills', { supplierId: vendor, supplierRef: 'REF-BILL', date: '2026-12-03', lines: [{ receiptLineId: gl1!.id, quantity: '100' }] });
    const so = await approvedSo(sales, owner, [{ variantId: v, quantity: '20', unitPrice: '80' }], { customerId: buyer });
    const [sl] = await soLines(owner, so.id);
    const d = await owner.post(`/api/v1/sales/orders/${so.id}/actions/deliver`, { date: '2026-12-04', lines: [{ orderLineId: sl!.id, quantity: '20' }] });
    const [dl] = (await owner.get(`/api/v1/sales/deliveries/${d.json().id}`)).json().lines;
    await owner.post('/api/v1/sales/invoices', { customerId: buyer, date: '2026-12-04', lines: [{ deliveryLineId: dl.id, quantity: '20' }] });
    expect(await gl('1130', buyer)).toBe('1600.0000');
    expect(await stock(v)).toEqual({ q: '80', v: '4000.0000' });
    await sales.post('/api/v1/sales/returns', { customerId: buyer, date: '2026-12-07', reason: 'Accepted return', lines: [{ deliveryLineId: dl.id, quantity: '2' }] });
    expect(await gl('1130', buyer)).toBe('1440.0000');
    expect(await gl('2110', vendor)).toBe('-5000.0000');
    expect(await stock(v)).toEqual({ q: '82', v: '4100.0000' });
    expect(Number(await gl('2150')) - Number(grni0)).toBe(0);
    const revenue = -(Number(await gl('4100')) - Number(rev0)); const cogs = Number(await gl('5100')) - Number(cogs0);
    expect([revenue, cogs, revenue - cogs]).toEqual([1440, 900, 540]);
    await reconcileOk(owner);
    const tb = (await env.admin.query(`SELECT sum(l.debit_base - l.credit_base)::text AS s FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id
      WHERE j.company_id = $1 AND j.state IN ('posted', 'reversed')`, [env.ids.DDL])).rows[0].s;
    expect(Number(tb)).toBe(0);
  });
});

describe('database safeguards, permissions and isolation', () => {
  it('posted documents and their lines cannot be changed or deleted, not even by direct SQL', async () => {
    const owner = await as('owner@demo.example');
    const purchaser = await as('purchaser@demo.example');
    const v = await newItem(owner, 'T-DB01');
    const po = await approvedPo(purchaser, owner, [{ variantId: v, quantity: '10', unitPrice: '3' }]);
    const g = await receive(owner, po.id, [{ orderLineId: po.lines[0]!.id, quantity: '5' }]);
    const scope = { userId: env.ids['owner@demo.example']!, tenantId: tenant, companyId: env.ids.DDL! };
    const sql = (q: string, p: unknown[]) => withScope(env.pool, scope, (c) => c.query(q, p));
    await expect(sql('UPDATE app.goods_receipts SET narration = $2 WHERE id = $1', [g.json().id, 'changed'])).rejects.toThrow(/permission denied|TRADE_DOCUMENT_LOCKED/);
    await expect(sql('UPDATE app.goods_receipts SET posting_id = NULL WHERE id = $1', [g.json().id])).rejects.toThrow(/TRADE_DOCUMENT_LOCKED/);
    await expect(sql('DELETE FROM app.goods_receipt_lines WHERE receipt_id = $1', [g.json().id])).rejects.toThrow(/permission denied|TRADE_DOCUMENT_LOCKED/);
    await expect(sql(`INSERT INTO app.goods_receipt_lines (tenant_id, company_id, receipt_id, line_no, order_line_id, variant_id, quantity, unit_cost)
      VALUES (current_tenant(), current_company(), $1, 9, $2, $3, 1, 3)`, [g.json().id, po.lines[0]!.id, v])).rejects.toThrow(/TRADE_DOCUMENT_LOCKED/);
    await expect(sql('DELETE FROM app.purchase_orders WHERE id = $1', [po.id])).rejects.toThrow(/TRADE_ORDER_LOCKED/);
    await expect(sql('UPDATE app.purchase_order_lines SET quantity = 1000 WHERE id = $1', [po.lines[0]!.id])).rejects.toThrow(/permission denied|TRADE_ORDER_LOCKED/);
    await expect(sql('UPDATE app.purchase_orders SET supplier_id = $2 WHERE id = $1', [po.id, customer])).rejects.toThrow(/TRADE_ORDER_LOCKED/);
    // a receipt line at another price than the order is refused by the database
    await expect(withScope(env.pool, scope, async (c) => {
      const n = (await c.query("SELECT app.trade_next_number('GRN') AS n")).rows[0].n;
      const r = (await c.query(`INSERT INTO app.goods_receipts (tenant_id, company_id, number, order_id, supplier_id, warehouse_id, receipt_date, narration, created_by)
        VALUES (current_tenant(), current_company(), $1, $2, $3, $4, '2026-12-02', 'x', current_app_user()) RETURNING id`, [n, po.id, supplier, MAIN()])).rows[0].id;
      await c.query(`INSERT INTO app.goods_receipt_lines (tenant_id, company_id, receipt_id, line_no, order_line_id, variant_id, quantity, unit_cost)
        VALUES (current_tenant(), current_company(), $1, 1, $2, $3, 1, 2)`, [r, po.lines[0]!.id, v]);
    })).rejects.toThrow(/TRADE_LINE_MISMATCH/);
  });

  it('roles see only their part; a viewer sees nothing; other companies and tenants see nothing', async () => {
    const viewer = await as('viewer@demo.example');
    expect((await viewer.get('/api/v1/purchase/orders')).statusCode).toBe(403);
    expect((await viewer.get('/api/v1/sales/orders')).statusCode).toBe(403);
    const keeper = await as('storekeeper@demo.example');
    expect((await keeper.get('/api/v1/purchase/bills')).statusCode).toBe(403);
    expect((await keeper.get('/api/v1/sales/invoices')).statusCode).toBe(403);
    const ddl = await as('owner@demo.example');
    const anyPo = (await ddl.get('/api/v1/purchase/orders')).json().items[0];
    const anyInv = (await ddl.get('/api/v1/sales/invoices')).json().items[0];
    const dmf = await as('owner@demo.example', 'DMF');
    expect((await dmf.get('/api/v1/purchase/orders')).json().items).toEqual([]);
    expect((await dmf.get(`/api/v1/purchase/orders/${anyPo.id}`)).statusCode).toBe(404);
    expect((await dmf.get(`/api/v1/sales/invoices/${anyInv.id}`)).statusCode).toBe(404);
    // the retail template has no Purchase module
    const retailOwner = await as('retail@demo.example', 'SRC');
    expect((await retailOwner.get('/api/v1/purchase/orders')).statusCode).toBe(403);
    expect((await retailOwner.get('/api/v1/sales/orders')).json().items).toEqual([]);
    expect((await retailOwner.get(`/api/v1/sales/invoices/${anyInv.id}`)).statusCode).toBe(404);
  });

  it('numbers are gapless per company and type', async () => {
    const numbers = (await env.admin.query(`SELECT number FROM app.goods_receipts WHERE company_id = $1 ORDER BY number`, [env.ids.DDL])).rows.map((r) => r.number);
    expect(numbers).toEqual(numbers.map((_, i) => `GRN-${String(i + 1).padStart(6, '0')}`));
  });
});
