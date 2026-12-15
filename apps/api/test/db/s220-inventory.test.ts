// S220 inventory engine: weighted-average and FIFO valuation with exact rounding, negative-stock refusal,
// reservations and their races, concurrent issues, transfers (dispatch / in transit / receive), opening stock,
// maker-checker for large adjustments, reversals, stock-to-GL reconciliation, closed periods, engine-only
// writes, units of measure, permissions and company/tenant isolation. Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let tenant: string;
const wh: Record<string, string> = {};
const sku: Record<string, string> = {};
let ctn: string;
beforeAll(async () => {
  env = await setupDb();
  tenant = (await env.admin.query("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'")).rows[0].id;
  for (const r of (await env.admin.query(`SELECT w.id, c.code || ':' || w.code AS k FROM app.warehouses w JOIN app.companies c ON c.id = w.company_id`)).rows) wh[r.k] = r.id;
  for (const r of (await env.admin.query('SELECT v.id, v.sku FROM app.product_variants v WHERE v.tenant_id = $1', [tenant])).rows) sku[r.sku] = r.id;
  ctn = (await env.admin.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'CTN'", [tenant])).rows[0].id;
});
afterAll(async () => { await env?.close(); });

const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };
const ddlScope = () => ({ userId: env.ids['owner@demo.example']!, tenantId: tenant, companyId: env.ids.DDL! });
type Line = { variantId: string; quantity: string; unitCost?: string; uomId?: string };
const adj = (warehouseId: string, date: string, reason: string, lines: Line[], narration = 'Synthetic stock adjustment') => ({ warehouseId, date, reason, narration, lines });

async function postAdj(c: Client, body: object) {
  const created = await c.post('/api/v1/inventory/adjustments', body);
  expect(created.statusCode, created.body).toBe(201);
  const posted = await c.post(`/api/v1/inventory/adjustments/${created.json().id}/actions/post`);
  return { id: created.json().id as string, res: posted };
}
const balance = async (warehouse: string, variant: string) => (await env.admin.query(
  'SELECT on_hand::text AS q, value::text AS v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [warehouse, variant])).rows[0] ?? { q: '0', v: '0' };
async function reconcileOk(c: Client) {
  const r = (await c.get('/api/v1/inventory/reconcile')).json();
  expect(r.checks.filter((x: { problems: string }) => Number(x.problems) !== 0)).toEqual([]);
  expect(r.ok).toBe(true);
}
/** A new stock item (own product) so each scenario starts from zero. */
async function newItem(c: Client, code: string, method: 'fifo' | 'weighted_average' = 'weighted_average') {
  const pcs = (await env.admin.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
  const p = await c.post('/api/v1/products', { code, name: `Synthetic item ${code}`, kind: 'goods', baseUomId: pcs });
  expect(p.statusCode, p.body).toBe(201);
  const inv = (await env.admin.query("SELECT id FROM app.accounts WHERE company_id = $1 AND code = '1140'", [env.ids.DDL])).rows[0].id;
  await env.admin.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, company_id, product_id) DO UPDATE SET valuation_method = EXCLUDED.valuation_method, inventory_account_id = EXCLUDED.inventory_account_id`,
    [tenant, env.ids.DDL, p.json().id, method, inv]);
  return (await env.admin.query('SELECT id FROM app.product_variants WHERE product_id = $1', [p.json().id])).rows[0].id as string;
}

describe('warehouses and opening stock', () => {
  it('lists seeded warehouses, creates one and refuses a duplicate code', async () => {
    const owner = await as('owner@demo.example');
    const list = (await owner.get('/api/v1/inventory/warehouses')).json();
    expect(list.items.map((x: { code: string }) => x.code)).toEqual(['CTG', 'MAIN']);
    expect(list.items.find((x: { code: string }) => x.code === 'MAIN').branchCode).toBe('DHK');
    const r = await owner.post('/api/v1/inventory/warehouses', { code: 'SYL', name: 'Sylhet depot' });
    expect(r.statusCode).toBe(201);
    expect((await owner.post('/api/v1/inventory/warehouses', { code: 'SYL', name: 'Again' })).json().code).toBe('duplicate_code');
    wh['DDL:SYL'] = r.json().id;
  });

  it('posts opening stock: IV journal Dr Inventory / Cr Opening balance equity, valuation ties to the GL', async () => {
    const owner = await as('owner@demo.example');
    const { res, id } = await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-07-01', 'opening', [
      { variantId: sku['P-1001']!, quantity: '10', unitCost: '1450.50' }, { variantId: sku['P-1002']!, quantity: '24', unitCost: '210' }]));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ state: 'posted', totalValue: '19545.0000', voucherNo: 'IV-FY2026-27-000001' });
    const j = (await owner.get(`/api/v1/accounting/journals/${res.json().journalId}`)).json();
    expect(j).toMatchObject({ voucherType: 'IV', sourceType: 'inventory', sourceId: `adjustment:${id}`, totals: { debit: '19545.0000', balanced: true } });
    expect(j.lines.map((l: { accountCode: string; debit: string; credit: string }) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['1140', '14505.0000', '0.0000'], ['3300', '0.0000', '14505.0000'], ['1140', '5040.0000', '0.0000'], ['3300', '0.0000', '5040.0000']]);
    expect(j.lines[0]).toMatchObject({ variantId: sku['P-1001'], quantity: '10.000000' });
    const val = (await owner.get('/api/v1/inventory/valuation')).json();
    expect(val.totals).toMatchObject({ inStock: '19545.0000', inTransit: '0.0000', generalLedger: '19545.0000', difference: '0.0000', reconciled: true });
    await reconcileOk(owner);
  });

  it('opening stock only adds; a warehouse with stock cannot be archived', async () => {
    const owner = await as('owner@demo.example');
    expect((await owner.post('/api/v1/inventory/adjustments', adj(wh['DDL:MAIN']!, '2026-07-01', 'opening', [{ variantId: sku['P-1001']!, quantity: '-1' }]))).json().code)
      .toBe('opening_stock_in_only');
    const w = (await owner.get('/api/v1/inventory/warehouses')).json().items.find((x: { code: string }) => x.code === 'MAIN');
    const r = await owner.patch(`/api/v1/inventory/warehouses/${w.id}`, { state: 'archived' }, { 'if-match': `"${w.version}"` });
    expect(r.json()).toMatchObject({ code: 'warehouse_in_use', detail: 'stock on hand' });
    const empty = (await owner.get('/api/v1/inventory/warehouses')).json().items.find((x: { code: string }) => x.code === 'SYL');
    expect((await owner.patch(`/api/v1/inventory/warehouses/${empty.id}`, { state: 'archived' }, { 'if-match': `"${empty.version}"` })).json().state).toBe('archived');
    expect((await owner.post('/api/v1/inventory/adjustments', adj(empty.id, '2026-07-02', 'found', [{ variantId: sku['P-1001']!, quantity: '1', unitCost: '1' }]))).json().code)
      .toBe('warehouse_archived');
  });

  it('converts units exactly: 2 CTN of a 12-PCS carton is 24 PCS; fractional cartons are refused', async () => {
    const owner = await as('owner@demo.example');
    const { res, id } = await postAdj(owner, adj(wh['DDL:CTG']!, '2026-07-02', 'found', [{ variantId: sku['P-1001']!, quantity: '2', uomId: ctn, unitCost: '17400' }]));
    expect(res.json()).toMatchObject({ state: 'posted', totalValue: '34800.0000' });
    const d = (await owner.get(`/api/v1/inventory/adjustments/${id}`)).json();
    expect(d.lines[0]).toMatchObject({ uom: 'CTN', enteredQuantity: '2', quantity: '24', baseUom: 'PCS', value: '34800.0000' });
    expect(await balance(wh['DDL:CTG']!, sku['P-1001']!)).toEqual({ q: '24.000000', v: '34800.0000' });
    const bad = await owner.post('/api/v1/inventory/adjustments', adj(wh['DDL:CTG']!, '2026-07-02', 'found', [{ variantId: sku['P-1001']!, quantity: '0.5', uomId: ctn, unitCost: '1' }]));
    expect(bad.json().errors[0].code).toBe('precision');
    const service = sku['S-2001']!;
    expect((await owner.post('/api/v1/inventory/adjustments', adj(wh['DDL:CTG']!, '2026-07-02', 'found', [{ variantId: service, quantity: '1', unitCost: '1' }]))).json().code)
      .toBe('stock_item_not_tracked');
  });
});

describe('valuation', () => {
  it('weighted average: cost of an issue is value x qty / on hand, rounded half-up once; the last unit takes the remainder', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-WA01');
    const W = wh['DDL:MAIN']!;
    await postAdj(owner, adj(W, '2026-08-01', 'found', [{ variantId: v, quantity: '10', unitCost: '100' }]));
    await postAdj(owner, adj(W, '2026-08-02', 'found', [{ variantId: v, quantity: '5', unitCost: '130' }]));
    expect(await balance(W, v)).toEqual({ q: '15.000000', v: '1650.0000' });             // average 110
    const out = await postAdj(owner, adj(W, '2026-08-03', 'damage', [{ variantId: v, quantity: '-3' }]));
    expect(out.res.json().totalValue).toBe('-330.0000');
    const j = (await owner.get(`/api/v1/accounting/journals/${out.res.json().journalId}`)).json();
    expect(j.lines.map((l: { accountCode: string; debit: string; credit: string }) => [l.accountCode, l.debit, l.credit])).toEqual([['5200', '330.0000', '0.0000'], ['1140', '0.0000', '330.0000']]);
    // 100.00 over 3 units: 33.33, then 66.67/2 = 33.335 -> 33.34, then the last unit takes 33.33; nothing left behind
    const v2 = await newItem(owner, 'P-WA02');
    await postAdj(owner, adj(W, '2026-08-04', 'found', [{ variantId: v2, quantity: '3', unitCost: '33.333333' }]));
    expect(await balance(W, v2)).toEqual({ q: '3.000000', v: '100.0000' });
    const values = [];
    for (const d of ['2026-08-05', '2026-08-06', '2026-08-07']) values.push((await postAdj(owner, adj(W, d, 'loss', [{ variantId: v2, quantity: '-1' }]))).res.json().totalValue);
    expect(values).toEqual(['-33.3300', '-33.3400', '-33.3300']);
    expect(await balance(W, v2)).toEqual({ q: '0.000000', v: '0.0000' });
    const ledger = (await owner.get(`/api/v1/inventory/stock-ledger?variantId=${v2}&from=2026-08-05`)).json();
    expect(ledger.opening).toEqual({ quantity: '3', value: '100.0000' });
    expect(ledger.items.map((m: { balanceQuantity: string; balanceValue: string }) => [m.balanceQuantity, m.balanceValue])).toEqual([['2', '66.6700'], ['1', '33.3300'], ['0', '0.0000']]);
    await reconcileOk(owner);
  });

  it('FIFO: issues consume the oldest layers first; a transfer carries the exact layers and their age', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-FIFO1', 'fifo');
    const W = wh['DDL:MAIN']!; const C = wh['DDL:CTG']!;
    await postAdj(owner, adj(W, '2026-08-10', 'found', [{ variantId: v, quantity: '10', unitCost: '50' }]));
    await postAdj(owner, adj(W, '2026-08-11', 'found', [{ variantId: v, quantity: '10', unitCost: '60' }]));
    const out = await postAdj(owner, adj(W, '2026-08-12', 'loss', [{ variantId: v, quantity: '-15' }]));
    expect(out.res.json().totalValue).toBe('-800.0000');                               // 10 x 50 + 5 x 60
    expect(await balance(W, v)).toEqual({ q: '5.000000', v: '300.0000' });
    await postAdj(owner, adj(W, '2026-08-13', 'found', [{ variantId: v, quantity: '5', unitCost: '70' }]));
    const t = await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: W, toWarehouseId: C, date: '2026-08-14', narration: 'Synthetic replenishment', lines: [{ variantId: v, quantity: '7' }] });
    expect(t.statusCode, t.body).toBe(201);
    const disp = await owner.post(`/api/v1/inventory/transfers/${t.json().id}/actions/dispatch`);
    expect(disp.json()).toMatchObject({ state: 'in_transit', totalValue: '440.0000' });   // 5 x 60 + 2 x 70
    const val = (await owner.get('/api/v1/inventory/valuation')).json();
    expect(val.totals.inTransit).toBe('440.0000');
    expect(val.totals.reconciled).toBe(true);                                            // no GL entry inside one company
    await reconcileOk(owner);
    const rec = await owner.post(`/api/v1/inventory/transfers/${t.json().id}/actions/receive`, { date: '2026-08-15' });
    expect(rec.json()).toMatchObject({ state: 'received', totalValue: '440.0000' });
    expect(await balance(C, v)).toEqual({ q: '7.000000', v: '440.0000' });
    expect(await balance(W, v)).toEqual({ q: '3.000000', v: '210.0000' });
    // destination layers keep the original receipt dates: the 60-cost stock (from 08-11) goes out first
    const layers = (await env.admin.query('SELECT layer_date::text d, qty_remaining::text q, value_remaining::text v FROM app.stock_cost_layers WHERE warehouse_id = $1 AND variant_id = $2 ORDER BY layer_date, seq', [C, v])).rows;
    expect(layers).toEqual([{ d: '2026-08-11', q: '5.000000', v: '300.0000' }, { d: '2026-08-13', q: '2.000000', v: '140.0000' }]);
    expect((await owner.post(`/api/v1/inventory/transfers/${t.json().id}/actions/receive`)).json().code).toBe('stock_already_received');
    await reconcileOk(owner);
  });

  it('the valuation method is locked once the product has stock movements', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-LOCK1');
    await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-08-16', 'found', [{ variantId: v, quantity: '1', unitCost: '1' }]));
    const pid = (await env.admin.query('SELECT product_id FROM app.product_variants WHERE id = $1', [v])).rows[0].product_id;
    await expect(withScope(env.pool, ddlScope(), (c) => c.query("UPDATE product_companies SET valuation_method = 'fifo' WHERE product_id = $1", [pid])))
      .rejects.toThrow(/VALUATION_METHOD_LOCKED/);
  });
});

describe('negative stock, atomicity and concurrency', () => {
  it('refuses to issue more than is available and books nothing (no movement, no journal)', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-NEG1');
    await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-09-01', 'found', [{ variantId: v, quantity: '4', unitCost: '10' }]));
    const journals = Number((await env.admin.query("SELECT count(*) FROM app.journals WHERE company_id = $1 AND source_type = 'inventory'", [env.ids.DDL])).rows[0].count);
    // line 1 alone would succeed; line 2 fails, so line 1 must roll back too
    const { id, res } = await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-09-02', 'loss', [{ variantId: v, quantity: '-1' }, { variantId: v, quantity: '-4' }]));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'stock_insufficient', detail: 'STOCK_INSUFFICIENT P-NEG1 at MAIN: available 3, requested 4' });
    expect((await owner.get(`/api/v1/inventory/adjustments/${id}`)).json().state).toBe('draft');
    expect(await balance(wh['DDL:MAIN']!, v)).toEqual({ q: '4.000000', v: '40.0000' });
    expect(Number((await env.admin.query("SELECT count(*) FROM app.journals WHERE company_id = $1 AND source_type = 'inventory'", [env.ids.DDL])).rows[0].count)).toBe(journals);
    expect(Number((await env.admin.query('SELECT count(*) FROM app.stock_movements WHERE variant_id = $1', [v])).rows[0].count)).toBe(1);
  });

  it('parallel issues of the same stock: only as many as the stock covers succeed', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-RACE1');
    await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-09-03', 'found', [{ variantId: v, quantity: '10', unitCost: '25' }]));
    const drafts = [];
    for (let i = 0; i < 4; i++) drafts.push((await owner.post('/api/v1/inventory/adjustments', adj(wh['DDL:MAIN']!, '2026-09-04', 'loss', [{ variantId: v, quantity: '-4' }]))).json().id);
    const res = await Promise.all(drafts.map((d) => owner.post(`/api/v1/inventory/adjustments/${d}/actions/post`)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(2);
    expect(res.filter((r) => r.statusCode === 422).every((r) => r.json().code === 'stock_insufficient')).toBe(true);
    expect(await balance(wh['DDL:MAIN']!, v)).toEqual({ q: '2.000000', v: '50.0000' });
    await reconcileOk(owner);
  });

  it('posting the same adjustment three times at once books it once; an idempotency key returns the first draft', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-DUP1');
    const body = adj(wh['DDL:MAIN']!, '2026-09-05', 'found', [{ variantId: v, quantity: '3', unitCost: '10' }]);
    const created = await Promise.all([1, 2, 3].map(() => owner.post('/api/v1/inventory/adjustments', body, { 'idempotency-key': 'stock-adj-key-0001' })));
    const ids = new Set(created.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect(created.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const id = [...ids][0];
    const res = await Promise.all([1, 2, 3].map(() => owner.post(`/api/v1/inventory/adjustments/${id}/actions/post`)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode !== 200).every((r) => r.json().code === 'stock_already_posted')).toBe(true);
    expect(await balance(wh['DDL:MAIN']!, v)).toEqual({ q: '3.000000', v: '30.0000' });
  });
});

describe('reservations', () => {
  it('reduces availability, blocks issues of reserved stock and can be released', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-RES1');
    const W = wh['DDL:MAIN']!;
    await postAdj(owner, adj(W, '2026-09-10', 'found', [{ variantId: v, quantity: '10', unitCost: '5' }]));
    const r = await owner.post('/api/v1/inventory/reservations', { warehouseId: W, variantId: v, quantity: '7', sourceRef: 'SO-TEST-1' });
    expect(r.statusCode, r.body).toBe(201);
    expect((await owner.post('/api/v1/inventory/reservations', { warehouseId: W, variantId: v, quantity: '1', sourceRef: 'SO-TEST-1' })).json().code).toBe('reservation_exists');
    const av = (await owner.get(`/api/v1/inventory/availability?q=P-RES1`)).json().items[0];
    expect(av).toMatchObject({ onHand: '10', reserved: '7', available: '3', value: '50.0000', unitCost: '5' });
    const { res } = await postAdj(owner, adj(W, '2026-09-11', 'loss', [{ variantId: v, quantity: '-4' }]));
    expect(res.json().detail).toBe('STOCK_INSUFFICIENT P-RES1 at MAIN: available 3, requested 4');
    expect((await owner.post('/api/v1/inventory/reservations', { warehouseId: W, variantId: v, quantity: '4', sourceRef: 'SO-TEST-2' })).json().code).toBe('stock_insufficient');
    expect((await owner.post(`/api/v1/inventory/reservations/${r.json().id}/actions/release`, { reason: 'Order cancelled' })).json().state).toBe('released');
    expect((await owner.post(`/api/v1/inventory/reservations/${r.json().id}/actions/release`, { reason: 'Again' })).json().code).toBe('reservation_not_active');
    expect((await owner.get(`/api/v1/inventory/availability?q=P-RES1`)).json().items[0]).toMatchObject({ reserved: '0', available: '10' });
  });

  it('parallel reservations never over-reserve; expired reservations no longer hold stock', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-RES2');
    const W = wh['DDL:MAIN']!;
    await postAdj(owner, adj(W, '2026-09-12', 'found', [{ variantId: v, quantity: '10', unitCost: '5' }]));
    const res = await Promise.all([1, 2, 3, 4, 5].map((i) => owner.post('/api/v1/inventory/reservations', { warehouseId: W, variantId: v, quantity: '3', sourceRef: `SO-RACE-${i}` })));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(res.filter((r) => r.statusCode === 422).every((r) => r.json().code === 'stock_insufficient')).toBe(true);
    const held = (await owner.get('/api/v1/inventory/reservations?q=P-RES2')).json();
    expect(held.items).toHaveLength(3);
    await env.admin.query("UPDATE app.stock_reservations SET expires_at = now() - interval '1 minute' WHERE variant_id = $1", [v]);
    expect((await owner.get('/api/v1/inventory/availability?q=P-RES2')).json().items[0]).toMatchObject({ reserved: '0', available: '10' });
    expect((await owner.get('/api/v1/inventory/reservations?q=P-RES2&state=expired')).json().items).toHaveLength(3);
    await reconcileOk(owner);
  });
});

describe('transfers', () => {
  it('refuses the same warehouse, unavailable stock and receiving before dispatch', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-TRF1');
    const W = wh['DDL:MAIN']!; const C = wh['DDL:CTG']!;
    await postAdj(owner, adj(W, '2026-09-20', 'found', [{ variantId: v, quantity: '5', unitCost: '8' }]));
    expect((await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: W, toWarehouseId: W, date: '2026-09-21', narration: 'x', lines: [{ variantId: v, quantity: '1' }] })).json().code).toBe('same_warehouse');
    const t = (await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: W, toWarehouseId: C, date: '2026-09-21', narration: 'Too much', lines: [{ variantId: v, quantity: '6' }] })).json();
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/receive`)).json().code).toBe('stock_not_dispatched');
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/dispatch`)).json().code).toBe('stock_insufficient');
    const d = (await owner.get(`/api/v1/inventory/transfers/${t.id}`)).json();
    expect(await owner.put(`/api/v1/inventory/transfers/${t.id}`, { fromWarehouseId: W, toWarehouseId: C, date: '2026-09-21', narration: 'Corrected', lines: [{ variantId: v, quantity: '5' }] }, { 'if-match': `"${d.version}"` }))
      .toHaveProperty('statusCode', 200);
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/dispatch`)).json()).toMatchObject({ state: 'in_transit', totalValue: '40.0000' });
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/receive`, { date: '2026-09-20' })).json().code).toBe('receive_before_dispatch');
    expect((await owner.del(`/api/v1/inventory/transfers/${t.id}`)).json().code).toBe('stock_document_locked');
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/receive`)).json().state).toBe('received');
    const ledger = (await owner.get(`/api/v1/inventory/stock-ledger?variantId=${v}`)).json();
    expect(ledger.items.map((m: { kind: string; warehouseCode: string; quantity: string }) => [m.kind, m.warehouseCode, m.quantity]))
      .toEqual([['adjustment_in', 'MAIN', '5'], ['transfer_out', 'MAIN', '-5'], ['transfer_in', 'CTG', '5']]);
    await reconcileOk(owner);
  });
});

describe('maker-checker and reversal', () => {
  it('an adjustment at or above the threshold waits for an independent approver, who posts it', async () => {
    const keeper = await as('storekeeper@demo.example');
    const owner = await as('owner@demo.example');
    const v = sku['P-1001']!;
    const created = (await keeper.post('/api/v1/inventory/adjustments', adj(wh['DDL:MAIN']!, '2026-10-01', 'found', [{ variantId: v, quantity: '40', unitCost: '1500' }], 'Stock found at count'))).json();
    const res = await keeper.post(`/api/v1/inventory/adjustments/${created.id}/actions/post`);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ state: 'pending_approval', totalValue: '60000.0000' });
    expect(await balance(wh['DDL:MAIN']!, v)).toEqual({ q: '10.000000', v: '14505.0000' });       // nothing booked yet
    const d = (await keeper.get(`/api/v1/inventory/adjustments/${created.id}`)).json();
    expect((await keeper.put(`/api/v1/inventory/adjustments/${created.id}`, adj(wh['DDL:MAIN']!, '2026-10-01', 'found', [{ variantId: v, quantity: '1', unitCost: '1' }]), { 'if-match': `"${d.version}"` })).json().code)
      .toBe('stock_locked_for_approval');
    expect((await keeper.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    expect((await owner.post(`/api/v1/approvals/${res.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    const after = (await owner.get(`/api/v1/inventory/adjustments/${created.id}`)).json();
    expect(after).toMatchObject({ state: 'posted', postedBy: 'Demo Owner', createdBy: 'Demo Storekeeper', totalValue: '60000.0000' });
    expect(after.voucherNo).toMatch(/^IV-FY2026-27-\d{6}$/);
    expect(await balance(wh['DDL:MAIN']!, v)).toEqual({ q: '50.000000', v: '74505.0000' });
    await reconcileOk(owner);
  });

  it('a rejected adjustment returns to draft; a refused execution (stock gone) fails the request and releases it', async () => {
    const keeper = await as('storekeeper@demo.example');
    const owner = await as('owner@demo.example');
    const W = wh['DDL:MAIN']!; const v = sku['P-1001']!;
    const a1 = (await keeper.post('/api/v1/inventory/adjustments', adj(W, '2026-10-02', 'damage', [{ variantId: v, quantity: '-40' }], 'Water damage'))).json();
    const p1 = (await keeper.post(`/api/v1/inventory/adjustments/${a1.id}/actions/post`)).json();
    expect(p1.state).toBe('pending_approval');
    await owner.post(`/api/v1/approvals/${p1.approvalId}/actions/decide`, { decision: 'reject', comment: 'Recount first' });
    expect((await keeper.get(`/api/v1/inventory/adjustments/${a1.id}`)).json().state).toBe('draft');
    // submit again, then the stock is reserved before the approver decides: execution is refused, nothing books
    const p2 = (await keeper.post(`/api/v1/inventory/adjustments/${a1.id}/actions/post`)).json();
    const r = await owner.post('/api/v1/inventory/reservations', { warehouseId: W, variantId: v, quantity: '20', sourceRef: 'SO-HOLD-1' });
    expect(r.statusCode).toBe(201);
    await owner.post(`/api/v1/approvals/${p2.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect((await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [p2.approvalId])).rows[0].state).toBe('failed');
    expect((await keeper.get(`/api/v1/inventory/adjustments/${a1.id}`)).json().state).toBe('draft');
    expect(await balance(W, v)).toEqual({ q: '50.000000', v: '74505.0000' });
    await owner.post(`/api/v1/inventory/reservations/${r.json().id}/actions/release`, { reason: 'Synthetic hold over' });
  });

  it('reverses an issue (stock and GL come back at the same value); a consumed FIFO receipt cannot be reversed', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem(owner, 'P-REV1', 'fifo');
    const W = wh['DDL:MAIN']!;
    const inA = await postAdj(owner, adj(W, '2026-10-05', 'found', [{ variantId: v, quantity: '10', unitCost: '12.5' }]));
    const out = await postAdj(owner, adj(W, '2026-10-06', 'loss', [{ variantId: v, quantity: '-4' }]));
    expect(out.res.json().totalValue).toBe('-50.0000');
    // the accounting screen cannot reverse a stock journal on its own
    expect((await owner.post(`/api/v1/accounting/journals/${out.res.json().journalId}/actions/reverse`, { reason: 'Try from accounting' })).json().code).toBe('engine_journal');
    const rev = await owner.post(`/api/v1/inventory/adjustments/${out.id}/actions/reverse`, { reason: 'Item found again', date: '2026-10-07' });
    expect(rev.json()).toMatchObject({ state: 'reversed' });
    expect(rev.json().voucherNo).toMatch(/^RV-/);
    expect(await balance(W, v)).toEqual({ q: '10.000000', v: '125.0000' });
    expect((await owner.post(`/api/v1/inventory/adjustments/${out.id}/actions/reverse`, { reason: 'Twice' })).json().code).toBe('stock_already_reversed');
    // the receipt's layer was split and restored with its age; taking 1 unit consumes the original layer, so reversing the receipt is refused
    await postAdj(owner, adj(W, '2026-10-08', 'loss', [{ variantId: v, quantity: '-1' }]));
    const fresh = await postAdj(owner, adj(W, '2026-10-09', 'found', [{ variantId: v, quantity: '2', unitCost: '13' }]));
    // 11 on hand covers the 10 of the first receipt, but its layer has been used: refused
    expect((await owner.post(`/api/v1/inventory/adjustments/${inA.id}/actions/reverse`, { reason: 'Wrong receipt', date: '2026-10-09' })).json().code).toBe('stock_layer_consumed');
    expect((await owner.post(`/api/v1/inventory/adjustments/${fresh.id}/actions/reverse`, { reason: 'Duplicate entry', date: '2026-10-09' })).json().state).toBe('reversed');
    expect(await balance(W, v)).toEqual({ q: '9.000000', v: '112.5000' });
    await reconcileOk(owner);
  });
});

describe('periods, engine-only writes, permissions and isolation', () => {
  it('no stock movement in a closed period; reopening allows it again', async () => {
    const owner = await as('owner@demo.example');
    const p = (await env.admin.query("SELECT id FROM app.periods WHERE company_id = $1 AND start_date = '2026-11-01'", [env.ids.DDL])).rows[0].id;
    expect((await owner.post(`/api/v1/accounting/periods/${p}/actions/close`)).statusCode).toBe(200);
    const { id, res } = await postAdj(owner, adj(wh['DDL:MAIN']!, '2026-11-10', 'loss', [{ variantId: sku['P-1002']!, quantity: '-1' }]));
    expect(res.json().code).toBe('period_closed');
    const t = (await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: wh['DDL:MAIN'], toWarehouseId: wh['DDL:CTG'], date: '2026-11-10', narration: 'Closed period', lines: [{ variantId: sku['P-1002'], quantity: '1' }] })).json();
    expect((await owner.post(`/api/v1/inventory/transfers/${t.id}/actions/dispatch`)).json().code).toBe('period_closed');
    expect((await owner.post(`/api/v1/accounting/periods/${p}/actions/reopen`, { reason: 'Synthetic reopen for stock test' })).statusCode).toBe(200);
    expect((await owner.post(`/api/v1/inventory/adjustments/${id}/actions/post`)).json().state).toBe('posted');
  });

  it('rar_app cannot write movements, balances, layers or reservations, nor change posted documents', async () => {
    const posted = (await env.admin.query("SELECT id FROM app.stock_adjustments WHERE company_id = $1 AND state = 'posted' LIMIT 1", [env.ids.DDL])).rows[0].id;
    const attempts = [
      `INSERT INTO stock_movements (tenant_id, company_id, warehouse_id, variant_id, movement_date, kind, quantity, value, doc_type, doc_id, doc_line_id, on_hand_after, value_after, created_by)
       VALUES (current_tenant(), current_company(), '${wh['DDL:MAIN']}', '${sku['P-1001']}', '2026-12-01', 'adjustment_in', 1000, 1, 'adjustment', gen_random_uuid(), gen_random_uuid(), 0, 0, current_app_user())`,
      `UPDATE stock_balances SET on_hand = on_hand + 1000`,
      `UPDATE stock_movements SET value = 0`,
      `DELETE FROM stock_movements`,
      `UPDATE stock_cost_layers SET qty_remaining = 0`,
      `INSERT INTO stock_reservations (tenant_id, company_id, warehouse_id, variant_id, quantity, source_type, source_ref, created_by) VALUES (current_tenant(), current_company(), '${wh['DDL:MAIN']}', '${sku['P-1001']}', 1, 'manual', 'x', current_app_user())`,
      `UPDATE stock_adjustments SET narration = 'tampered' WHERE id = '${posted}'`,
      `UPDATE stock_adjustments SET state = 'draft' WHERE id = '${posted}'`,
      `DELETE FROM stock_adjustment_lines WHERE adjustment_id = '${posted}'`,
      `INSERT INTO stock_adjustments (tenant_id, company_id, warehouse_id, adjustment_date, reason, narration, state, created_by) VALUES (current_tenant(), current_company(), '${wh['DDL:MAIN']}', '2026-12-01', 'found', 'x', 'posted', current_app_user())`,
    ];
    for (const sql of attempts) {
      await expect(withScope(env.pool, ddlScope(), (c) => c.query(sql)), sql.slice(0, 60)).rejects.toThrow(/permission denied|STOCK_DOCUMENT_LOCKED|STOCK_ENGINE_ONLY|violates check/);
    }
    // engine internals are not callable by the application role
    await expect(withScope(env.pool, ddlScope(), (c) => c.query(`SELECT stock_in('${wh['DDL:MAIN']}', '${sku['P-1001']}', '2026-12-01', 1, 1, 'adjustment_in', 'adjustment', gen_random_uuid(), gen_random_uuid())`)))
      .rejects.toThrow(/permission denied/);
    const c: pg.PoolClient = await env.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.company_id', $3, true), set_config('search_path', 'app', true)",
        [env.ids['owner@demo.example'], tenant, env.ids.DDL]);
      // linking a journal that does not belong to the document is refused
      const other = (await c.query("SELECT id FROM journals WHERE source_type = 'manual' AND state = 'posted' LIMIT 1")).rows[0]?.id
        ?? (await c.query("SELECT id FROM journals WHERE state = 'posted' AND source_id <> $1 LIMIT 1", [`adjustment:${posted}`])).rows[0].id;
      await expect(c.query('SELECT stock_link_journal($1, $2, false)', [posted, other])).rejects.toThrow(/STOCK_JOURNAL_INVALID/);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('permissions: viewer and accountant cannot work the stock; the storekeeper cannot reverse or change settings', async () => {
    const viewer = await as('viewer@demo.example');
    expect((await viewer.get('/api/v1/inventory/availability')).statusCode).toBe(403);
    const acct = await as('accountant@demo.example');
    expect((await acct.get('/api/v1/inventory/warehouses')).statusCode).toBe(403);
    const keeper = await as('storekeeper@demo.example');
    expect((await keeper.get('/api/v1/inventory/valuation')).statusCode).toBe(200);
    expect((await keeper.put('/api/v1/inventory/settings', { adjustmentApprovalThreshold: null })).statusCode).toBe(403);
    expect((await keeper.post('/api/v1/inventory/warehouses', { code: 'X1', name: 'x' })).statusCode).toBe(403);
    const posted = (await env.admin.query("SELECT id FROM app.stock_adjustments WHERE company_id = $1 AND state = 'posted' LIMIT 1", [env.ids.DDL])).rows[0].id;
    expect((await keeper.post(`/api/v1/inventory/adjustments/${posted}/actions/reverse`, { reason: 'Not mine to reverse' })).statusCode).toBe(403);
    const nav = (await keeper.get('/api/v1/navigation')).json();
    const inv = (nav.modules ?? nav).find((m: { id: string }) => m.id === 'M10');
    expect(inv.items.filter((i: { available: boolean }) => i.available).map((i: { route: string }) => i.route)).toEqual([
      '/inventory/warehouses', '/inventory/stock-ledger', '/inventory/availability', '/inventory/reservations', '/inventory/transfers', '/inventory/adjustments', '/inventory/valuation']);
  });

  it('another company or tenant sees none of this stock and cannot use these warehouses', async () => {
    const dmf = await as('owner@demo.example', 'DMF');
    expect((await dmf.get('/api/v1/inventory/warehouses')).json().items.map((x: { code: string }) => x.code)).toEqual(['FG', 'RM']);
    expect((await dmf.get('/api/v1/inventory/availability')).json().items).toEqual([]);
    expect((await dmf.get('/api/v1/inventory/valuation')).json().totals.inStock).toBe('0.0000');
    const cross = await dmf.post('/api/v1/inventory/adjustments', adj(wh['DDL:MAIN']!, '2026-12-01', 'found', [{ variantId: sku['P-1001']!, quantity: '1', unitCost: '1' }]));
    expect(cross.json().code).toBe('invalid_reference');
    expect((await dmf.post('/api/v1/inventory/reservations', { warehouseId: wh['DDL:MAIN'], variantId: sku['P-1001'], quantity: '1', sourceRef: 'X-1' })).json().code).toBe('invalid_reference');
    const retail = await as('retail@demo.example', 'SRC');
    expect((await retail.get('/api/v1/inventory/warehouses')).json().items.map((x: { code: string }) => x.code)).toEqual(['SHOP']);
    expect((await retail.get(`/api/v1/inventory/stock-ledger?variantId=${sku['P-1001']}`)).statusCode).toBe(404);
    const owner = await as('owner@demo.example');
    await reconcileOk(owner);
  });
});
