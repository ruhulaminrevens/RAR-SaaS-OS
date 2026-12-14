// S200 business master data: parties, products/services, variants, SKU and barcodes, units and conversions,
// tax codes with effective-dated rates, price lists and rules, search/paging, import preview/apply,
// tenant/company isolation, permissions and audit history. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import { setupDb, type Env } from './helpers.ts';

let env: Env;
beforeAll(async () => { env = await setupDb(); });
afterAll(async () => { await env?.close(); });
const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };
const id = async (sql: string, params: unknown[] = []) => (await env.admin.query(sql, params)).rows[0].id as string;

describe('parties (customers and suppliers)', () => {
  it('creates, searches, pages, edits with If-Match and keeps an audit history', async () => {
    const owner = await as('owner@demo.example');
    expect((await owner.post('/api/v1/parties', { code: 'c 1', name: 'Bad', isCustomer: true })).statusCode).toBe(400);
    expect((await owner.post('/api/v1/parties', { code: 'C-1001', name: 'Neither' })).statusCode).toBe(400);
    const created = await owner.post('/api/v1/parties', { code: 'C-1001', name: 'Gamma Stores (synthetic)', isCustomer: true, phone: '+880 1700-000000', taxId: 'BIN-0001' });
    expect(created.statusCode).toBe(201);
    const p = created.json();
    expect((await owner.post('/api/v1/parties', { code: 'C-1001', name: 'Dup', isCustomer: true })).json().code).toBe('duplicate_code');
    for (let i = 0; i < 5; i++) await owner.post('/api/v1/parties', { code: `V-20${i}`, name: `Supplier ${i}`, isSupplier: true });

    const search = (await owner.get('/api/v1/parties?q=gamma')).json();
    expect(search.items.map((x: { code: string }) => x.code)).toEqual(['C-1001']);
    const page = (await owner.get('/api/v1/parties?role=supplier&limit=2&offset=2')).json();
    expect(page.total).toBe(6); // V-0001 + 5 new
    expect(page.items).toHaveLength(2);
    expect((await owner.get('/api/v1/parties?q=%25')).json().items).toEqual([]); // wildcard is escaped

    expect((await owner.patch(`/api/v1/parties/${p.id}`, { name: 'x' })).statusCode).toBe(428);
    const upd = await owner.patch(`/api/v1/parties/${p.id}`, { name: 'Gamma Stores Ltd (synthetic)', isSupplier: true }, { 'if-match': `"${p.version}"` });
    expect(upd.statusCode).toBe(200);
    expect(upd.json()).toMatchObject({ version: p.version + 1, isSupplier: true });
    expect((await owner.patch(`/api/v1/parties/${p.id}`, { name: 'Lost update' }, { 'if-match': `"${p.version}"` })).statusCode).toBe(412);
    expect((await owner.patch(`/api/v1/parties/${p.id}`, { isCustomer: false, isSupplier: false }, { 'if-match': `"${p.version + 1}"` })).statusCode).toBe(400);

    const hist = (await owner.get(`/api/v1/parties/${p.id}/history`)).json().items;
    expect(hist.map((h: { action: string }) => h.action)).toEqual(['party.update', 'party.create']);
    expect(hist[0].detail.changed.name).toEqual({ from: 'Gamma Stores (synthetic)', to: 'Gamma Stores Ltd (synthetic)' });
  });

  it('company settings are per company and control accounts must be of the right kind', async () => {
    const owner = await as('owner@demo.example');
    const p = (await owner.post('/api/v1/parties', { code: 'C-1002', name: 'Delta Mart', isCustomer: true })).json();
    const recv = await id("SELECT id FROM app.accounts WHERE code = '1130' AND company_id = $1", [env.ids.DDL]);
    const sales = await id("SELECT id FROM app.accounts WHERE code = '4100' AND company_id = $1", [env.ids.DDL]);
    const dmfRecv = await id("SELECT id FROM app.accounts WHERE code = '1130' AND company_id = $1", [env.ids.DMF]);
    expect((await owner.put(`/api/v1/parties/${p.id}/company-settings`, { receivableAccountId: sales })).json().code).toBe('wrong_account_kind');
    expect((await owner.put(`/api/v1/parties/${p.id}/company-settings`, { receivableAccountId: dmfRecv })).json().code).toBe('invalid_reference');
    expect((await owner.put(`/api/v1/parties/${p.id}/company-settings`, { creditLimit: 0.1 })).statusCode).toBe(400); // floats refused
    const ok = await owner.put(`/api/v1/parties/${p.id}/company-settings`, { receivableAccountId: recv, creditLimit: '250000.50', paymentTermsDays: 15 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ creditLimit: '250000.5000', paymentTermsDays: 15 });
    expect((await owner.put(`/api/v1/parties/${p.id}/company-settings`, { paymentTermsDays: 20 })).statusCode).toBe(428);
    // the same party in DMF has no settings yet: identity is shared, commercial terms are not
    await owner.enter('DMF');
    const inDmf = (await owner.get(`/api/v1/parties/${p.id}`)).json();
    expect(inDmf).toMatchObject({ code: 'C-1002', company: null });
  });

  it('enforces permissions and tenant isolation', async () => {
    const viewer = await as('viewer@demo.example');
    expect((await viewer.get('/api/v1/parties')).statusCode).toBe(403);
    const accountant = await as('accountant@demo.example');
    expect((await accountant.get('/api/v1/parties')).statusCode).toBe(200);
    expect((await accountant.post('/api/v1/parties', { code: 'C-9', name: 'x', isCustomer: true })).statusCode).toBe(403);
    const denied = await env.admin.query("SELECT 1 FROM app.audit_events WHERE action = 'permission.denied' AND target = 'organization.parties.manage'");
    expect(denied.rowCount).toBeGreaterThan(0);
    const retail = await as('retail@demo.example', 'SRC');
    const codes = (await retail.get('/api/v1/parties?limit=200')).json().items.map((x: { code: string }) => x.code);
    expect(codes).not.toContain('C-1001');
    const ddlParty = await id("SELECT id FROM app.parties WHERE code = 'C-1001'");
    expect((await retail.get(`/api/v1/parties/${ddlParty}`)).statusCode).toBe(404);
    // RLS at the database: a tenant-level row is invisible without a company workspace
    const rows = await withScope(env.pool, { userId: env.ids['owner@demo.example']!, tenantId: (await id("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'")) }, (c) => c.query('SELECT count(*)::int n FROM parties'));
    expect(rows.rows[0].n).toBe(0);
  });
});

describe('products, services, variants, SKU and barcodes', () => {
  it('creates goods with a default variant, refuses stock-tracked services and validates barcodes', async () => {
    const owner = await as('owner@demo.example');
    const pcs = await id("SELECT id FROM app.uoms WHERE code = 'PCS' AND tenant_id = (SELECT tenant_id FROM app.companies WHERE code = 'DDL')");
    const cat = await id("SELECT id FROM app.product_categories WHERE code = 'FRAG' AND tenant_id = (SELECT tenant_id FROM app.companies WHERE code = 'DDL')");
    const g = await owner.post('/api/v1/products', { code: 'P-3001', name: 'Sample Attar 12 ml', kind: 'goods', baseUomId: pcs, categoryId: cat });
    expect(g.statusCode).toBe(201);
    expect(g.json()).toMatchObject({ kind: 'goods', trackInventory: true });
    expect((await owner.post('/api/v1/products', { code: 'S-3002', name: 'Engraving', kind: 'service', baseUomId: pcs, trackInventory: true })).statusCode).toBe(400);
    const s = await owner.post('/api/v1/products', { code: 'S-3002', name: 'Engraving', kind: 'service', baseUomId: pcs });
    expect(s.json().trackInventory).toBe(false);

    const variant = await owner.post(`/api/v1/products/${g.json().id}/variants`, { sku: 'P-3001-RED', name: 'Attar red cap', attributes: { colour: 'red' } });
    expect(variant.statusCode).toBe(201);
    expect((await owner.post(`/api/v1/products/${g.json().id}/variants`, { sku: 'P-3001-RED', name: 'dup' })).json().code).toBe('duplicate_sku');
    const v = variant.json().id;
    expect((await owner.post(`/api/v1/variants/${v}/barcodes`, { barcode: '4006381333932', symbology: 'EAN13' })).statusCode).toBe(400); // bad check digit
    expect((await owner.post(`/api/v1/variants/${v}/barcodes`, { barcode: '4006381333931', symbology: 'EAN13' })).statusCode).toBe(201);
    expect((await owner.post(`/api/v1/variants/${g.json().defaultVariantId}/barcodes`, { barcode: '4006381333931', symbology: 'EAN13' })).json().code).toBe('duplicate_barcode');
    expect((await owner.get('/api/v1/lookup/item?code=4006381333931')).json()).toMatchObject({ sku: 'P-3001-RED', byBarcode: true });
    expect((await owner.get('/api/v1/lookup/item?code=p-3001')).json()).toMatchObject({ sku: 'P-3001', byBarcode: false });
    expect((await owner.get('/api/v1/products?q=4006381333931')).json().items.map((x: { code: string }) => x.code)).toEqual(['P-3001']);
    const detail = (await owner.get(`/api/v1/products/${g.json().id}`)).json();
    expect(detail.variants).toHaveLength(2);
    expect((await owner.patch(`/api/v1/variants/${g.json().defaultVariantId}`, { state: 'archived' })).json().code).toBe('default_variant');
  });

  it('services and goods have separate permissions; product identity is shared by the tenant\'s companies', async () => {
    const accountant = await as('accountant@demo.example');
    const list = (await accountant.get('/api/v1/products?limit=200')).json();
    expect(list.canManage).toEqual({ goods: false, service: false });
    expect(list.items.length).toBeGreaterThan(2);
    const owner = await as('owner@demo.example', 'DMF');
    expect((await owner.get('/api/v1/products?q=P-3001')).json().total).toBe(1);
    const retail = await as('retail@demo.example', 'SRC');
    expect((await retail.get('/api/v1/products?q=P-3001')).json().total).toBe(0);
  });

  it('valuation method is set per company for S220 (FIFO or weighted average)', async () => {
    const owner = await as('owner@demo.example');
    const p = await id("SELECT id FROM app.products WHERE code = 'P-3001'");
    const inv = await id("SELECT id FROM app.accounts WHERE code = '1140' AND company_id = $1", [env.ids.DDL]);
    const r = await owner.put(`/api/v1/products/${p}/company-settings`, { valuationMethod: 'fifo', inventoryAccountId: inv, reorderLevel: '24' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ valuationMethod: 'fifo', reorderLevel: '24.000000' });
    const sales = await id("SELECT id FROM app.accounts WHERE code = '4100' AND company_id = $1", [env.ids.DDL]);
    expect((await owner.put(`/api/v1/products/${p}/company-settings`, { inventoryAccountId: sales }, { 'if-match': `"${r.json().version}"` })).json().code).toBe('wrong_account_kind');
  });
});

describe('units of measure and conversions', () => {
  it('converts exactly through tenant-wide, product-specific and inverse conversions, and never guesses', async () => {
    const owner = await as('owner@demo.example');
    const u = Object.fromEntries((await owner.get('/api/v1/uoms')).json().items.map((x: { code: string; id: string }) => [x.code, x.id]));
    const p1001 = await id("SELECT id FROM app.products WHERE code = 'P-1001'");
    expect((await owner.get(`/api/v1/uom-conversions/convert?qty=1.5&fromUomId=${u.KG}&toUomId=${u.G}`)).json().result).toMatch(/^1500(\.0+)?$/);
    expect((await owner.get(`/api/v1/uom-conversions/convert?qty=250&fromUomId=${u.G}&toUomId=${u.KG}`)).json().rounded).toBe('0.250');
    expect((await owner.get(`/api/v1/uom-conversions/convert?qty=2&fromUomId=${u.CTN}&toUomId=${u.PCS}&productId=${p1001}`)).json().result).toMatch(/^24(\.0+)?$/);
    expect((await owner.get(`/api/v1/uom-conversions/convert?qty=2&fromUomId=${u.CTN}&toUomId=${u.PCS}`)).json().code).toBe('no_conversion');
    expect((await owner.post('/api/v1/uom-conversions', { fromUomId: u.KG, toUomId: u.L, factor: '1' })).json().code).toBe('uom_dimension_mismatch');
    expect((await owner.post('/api/v1/uom-conversions', { fromUomId: u.G, toUomId: u.KG, factor: '0.001' })).json().code).toBe('duplicate_conversion');
    expect((await owner.post('/api/v1/uom-conversions', { fromUomId: u.L, toUomId: u.ML, factor: '1000' })).statusCode).toBe(201);
  });
});

describe('tax codes with effective-dated rates', () => {
  it('closes the open-ended rate when a new one starts and refuses overlaps', async () => {
    const owner = await as('owner@demo.example');
    const vat = (await owner.get('/api/v1/tax-codes')).json().items.find((t: { code: string }) => t.code === 'VAT15');
    expect(vat.rates).toHaveLength(1);
    expect((await owner.post(`/api/v1/tax-codes/${vat.id}/rates`, { ratePercent: '10', effectiveFrom: '2027-01-01' })).statusCode).toBe(201);
    const list = (await owner.get('/api/v1/tax-codes?date=2026-12-31')).json().items.find((t: { code: string }) => t.code === 'VAT15');
    expect(Number(list.currentRate)).toBe(15);
    expect(list.rates.map((r: { effectiveTo: string | null }) => r.effectiveTo)).toEqual(['2027-01-01', null]);
    expect(Number((await owner.get('/api/v1/tax-codes?date=2027-01-01')).json().items.find((t: { code: string }) => t.code === 'VAT15').currentRate)).toBe(10);
    expect((await owner.post(`/api/v1/tax-codes/${vat.id}/rates`, { ratePercent: '12', effectiveFrom: '2026-01-01', effectiveTo: '2027-06-01' })).json().code).toBe('overlap');
    expect((await owner.post(`/api/v1/tax-codes/${vat.id}/rates`, { ratePercent: '101', effectiveFrom: '2028-01-01' })).statusCode).toBe(400);
    // company-level: DMF's VAT15 is untouched
    await owner.enter('DMF');
    expect((await owner.get('/api/v1/tax-codes')).json().items.find((t: { code: string }) => t.code === 'VAT15').rates).toHaveLength(1);
  });
});

describe('price lists and pricing rules', () => {
  it('resolves list price, quantity breaks and the best rule with exact decimals', async () => {
    const owner = await as('owner@demo.example');
    const pl = (await owner.get('/api/v1/price-lists')).json().items.find((x: { code: string }) => x.code === 'RETAIL');
    const v = await id("SELECT id FROM app.product_variants WHERE sku = 'P-1001'");
    const pcs = await id("SELECT id FROM app.uoms WHERE code = 'PCS' AND tenant_id = (SELECT tenant_id FROM app.companies WHERE code = 'DDL')");
    const party = await id("SELECT id FROM app.parties WHERE code = 'C-0001'");
    const q = (qty: string, extra = '') => owner.get(`/api/v1/price-quote?priceListId=${pl.id}&variantId=${v}&uomId=${pcs}&qty=${qty}&date=2026-08-01${extra}`);
    expect((await q('3')).json()).toMatchObject({ listPrice: '2450.0000', unitPrice: '2450.0000', lineAmount: '7350.0000', currency: 'BDT' });
    expect((await owner.post(`/api/v1/price-lists/${pl.id}/items`, { variantId: v, uomId: pcs, minQty: '10', unitPrice: '2399.99', validFrom: '2026-07-01' })).statusCode).toBe(201);
    expect((await q('10')).json().unitPrice).toBe('2399.9900');
    expect((await owner.post('/api/v1/pricing-rules', { name: 'Alpha 7.5%', partyId: party, discountPercent: '7.5', validFrom: '2026-07-01' })).statusCode).toBe(201);
    expect((await q('3', `&partyId=${party}`)).json()).toMatchObject({ unitPrice: '2266.2500', ruleName: 'Alpha 7.5%' });
    expect((await q('3')).json().unitPrice).toBe('2450.0000'); // rule is party-specific
    expect((await owner.post('/api/v1/pricing-rules', { name: 'both', discountPercent: '5', fixedPrice: '1', validFrom: '2026-07-01' })).statusCode).toBe(400);
    expect((await owner.get(`/api/v1/price-quote?priceListId=${pl.id}&variantId=${v}&uomId=${pcs}&qty=1&date=2026-01-01`)).json().code).toBe('no_price');
    // a new price from a date closes the old open-ended one
    expect((await owner.post(`/api/v1/price-lists/${pl.id}/items`, { variantId: v, uomId: pcs, unitPrice: '2500', validFrom: '2027-01-01' })).statusCode).toBe(201);
    expect((await owner.get(`/api/v1/price-quote?priceListId=${pl.id}&variantId=${v}&uomId=${pcs}&qty=1&date=2027-02-01`)).json().listPrice).toBe('2500.0000');
    expect((await q('1')).json().listPrice).toBe('2450.0000');
  });
});

describe('validated import', () => {
  const csv = [
    'code,name,customer,supplier,phone,email',
    'C-5001,Import One,yes,no,01700000001,one@example.test',
    'C-5002,"Import, Two",yes,yes,,',
  ].join('\n');

  it('previews row errors without writing, applies all-or-nothing and replays by idempotency key', async () => {
    const owner = await as('owner@demo.example');
    const bad = await owner.post('/api/v1/imports/preview', { entity: 'parties', csv: `${csv}\nc 5003,Bad code,yes,no,,\nC-5001,Duplicate,maybe,no,,not-an-email\nC-0001,Exists,yes,no,,` });
    expect(bad.statusCode).toBe(200);
    const pb = bad.json();
    expect(pb).toMatchObject({ total: 5, valid: 2, invalid: 3, canApply: false });
    const errs = Object.fromEntries(pb.rows.filter((r: { errors: unknown[] }) => r.errors.length).map((r: { row: number; errors: { field: string }[] }) => [r.row, r.errors.map((e) => e.field).sort()]));
    expect(errs).toEqual({ 4: ['code'], 5: ['code', 'customer', 'email'], 6: ['code'] });
    expect((await env.admin.query("SELECT count(*)::int n FROM app.parties WHERE code LIKE 'C-50%'")).rows[0].n).toBe(0);
    expect((await owner.post('/api/v1/imports/apply', { entity: 'parties', csv: `${csv}\nc 5003,Bad,yes,no,,`, idempotencyKey: 'imp-parties-0001' })).json().code).toBe('import_invalid');

    const ok = await owner.post('/api/v1/imports/apply', { entity: 'parties', csv, idempotencyKey: 'imp-parties-0002' });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ created: 2, replay: false });
    const replay = await owner.post('/api/v1/imports/apply', { entity: 'parties', csv, idempotencyKey: 'imp-parties-0002' });
    expect(replay.json()).toMatchObject({ batchId: ok.json().batchId, replay: true });
    expect((await owner.post('/api/v1/imports/apply', { entity: 'parties', csv: `${csv}\nC-5009,Other,yes,no,,`, idempotencyKey: 'imp-parties-0002' })).json().code).toBe('idempotency_key_reused');
    expect((await env.admin.query("SELECT name FROM app.parties WHERE code = 'C-5002'")).rows[0].name).toBe('Import, Two');
  });

  it('validates product rows against units, categories, SKU and barcode check digits', async () => {
    const owner = await as('owner@demo.example');
    const prod = 'code,name,kind,category,base_uom,barcode,symbology\nP-6001,Imported spray,goods,FRAG,PCS,5901234123457,EAN13\nP-6002,Bad,goods,NOPE,BOX,5901234123458,EAN13\nS-6003,Svc,service,,HR,,';
    const r = (await owner.post('/api/v1/imports/preview', { entity: 'products', csv: prod })).json();
    expect(r).toMatchObject({ total: 3, valid: 2, invalid: 1 });
    expect(r.rows[0].errors.map((e: { field: string }) => e.field).sort()).toEqual(['barcode', 'base_uom', 'category']);
    const good = prod.split('\n').filter((l) => !l.startsWith('P-6002')).join('\n');
    expect((await owner.post('/api/v1/imports/apply', { entity: 'products', csv: good, idempotencyKey: 'imp-products-1' })).statusCode).toBe(201);
    expect((await owner.get('/api/v1/lookup/item?code=5901234123457')).json().sku).toBe('P-6001');
    const viewer = await as('viewer@demo.example');
    expect((await viewer.post('/api/v1/imports/preview', { entity: 'products', csv: prod })).statusCode).toBe(403);
    expect((await owner.post('/api/v1/imports/preview', { entity: 'products', csv: 'code,name\nP-1,x' })).statusCode).toBe(400);
  });
});
