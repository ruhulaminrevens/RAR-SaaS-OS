// Owner decisions of 2026-12-26: the credit limit only warns (with balance, limit and what is left), and trade documents
// take pieces (PCS) or cartons (CTN). Party balances kept by the ledger (migration 0016). Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '../../src/db.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let owner: Client;
let tenant: string;
let main: string;
let pcs: string;
let ctn: string;
let acc: Record<string, string>;
const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };

beforeAll(async () => {
  env = await setupDb();
  const one = async (sql: string, p: unknown[]) => (await env.admin.query(sql, p)).rows[0].id as string;
  tenant = await one("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'", []);
  main = await one("SELECT id FROM app.warehouses WHERE company_id = $1 AND code = 'MAIN'", [env.ids.DDL]);
  pcs = await one("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant]);
  ctn = await one("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'CTN'", [tenant]);
  acc = Object.fromEntries((await env.admin.query('SELECT code, id FROM app.accounts WHERE company_id = $1', [env.ids.DDL])).rows.map((r) => [r.code, r.id]));
  owner = await as('owner@demo.example');
});
afterAll(async () => { await env?.close(); });

async function party(code: string, o: { customer?: boolean; supplier?: boolean; limit?: string | null }) {
  const id = (await env.admin.query('INSERT INTO app.parties (tenant_id, code, name, is_customer, is_supplier) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [tenant, code, `Synthetic party ${code}`, Boolean(o.customer), Boolean(o.supplier)])).rows[0].id as string;
  await env.admin.query('INSERT INTO app.party_companies (tenant_id, company_id, party_id, credit_limit, payment_terms_days) VALUES ($1, $2, $3, $4, 15)', [tenant, env.ids.DDL, id, o.limit ?? null]);
  return id;
}
/** A stock item of DDL counted in PCS, `perCarton` pieces to one CTN. */
async function item(code: string, perCarton: string | null) {
  const p = await owner.post('/api/v1/products', { code, name: `Synthetic item ${code}`, kind: 'goods', baseUomId: pcs });
  expect(p.statusCode, p.body).toBe(201);
  await env.admin.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, inventory_account_id, cogs_account_id, income_account_id) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (tenant_id, company_id, product_id) DO UPDATE SET inventory_account_id = EXCLUDED.inventory_account_id, cogs_account_id = EXCLUDED.cogs_account_id,
      income_account_id = EXCLUDED.income_account_id, sales_tax_code_id = NULL, purchase_tax_code_id = NULL`, [tenant, env.ids.DDL, p.json().id, acc['1140'], acc['5100'], acc['4100']]);
  if (perCarton) expect((await owner.post('/api/v1/uom-conversions', { productId: p.json().id, fromUomId: ctn, toUomId: pcs, factor: perCarton })).statusCode).toBe(201);
  return { productId: p.json().id as string, id: (await env.admin.query('SELECT id FROM app.product_variants WHERE product_id = $1', [p.json().id])).rows[0].id as string };
}
async function journal(lines: object[], date = '2026-12-10') {
  const r = await owner.post('/api/v1/accounting/journals', { date, narration: 'Synthetic party entry', lines });
  expect(r.statusCode, r.body).toBe(201);
  const p = await owner.post(`/api/v1/accounting/journals/${r.json().id}/actions/post`);
  expect(p.json().state, p.body).toBe('posted');
  return r.json().id as string;
}
const status = async (c: Client, id: string) => (await c.get(`/api/v1/parties/${id}/account-status`)).json();
const mismatches = async () => (await owner.get('/api/v1/accounting/reconcile')).json().items.filter((x: { problems: string }) => Number(x.problems) !== 0);

describe('party balance and credit limit', () => {
  it('shows closing balance, limit, credit used and what is left; collections and reversals move them', async () => {
    const c = await party('C-ST01', { customer: true, limit: '1000' });
    expect(await status(owner, c)).toMatchObject({ code: 'C-ST01', currency: 'BDT', closingBalance: '0.0000', creditLimit: '1000.0000', openOrders: '0.0000', creditUsed: '0.0000',
      available: '1000.0000', overLimitBy: null, paymentTermsDays: 15, blocked: false });
    await journal([{ accountId: acc['1130'], partyId: c, debit: '1250.50' }, { accountId: acc['3100'], credit: '1250.50' }]);
    expect(await status(owner, c)).toMatchObject({ closingBalance: '1250.5000', receivable: '1250.5000', available: '-250.5000', overLimitBy: '250.5000' });
    const paid = await journal([{ accountId: acc['1110'], debit: '1300' }, { accountId: acc['1130'], partyId: c, credit: '1300' }]);
    expect(await status(owner, c)).toMatchObject({ closingBalance: '-49.5000', available: '1049.5000', overLimitBy: null });
    expect((await owner.post(`/api/v1/accounting/journals/${paid}/actions/reverse`, { reason: 'Wrong customer', date: '2026-12-11' })).statusCode).toBe(200);
    expect(await status(owner, c)).toMatchObject({ closingBalance: '1250.5000', overLimitBy: '250.5000' });
    expect(await mismatches()).toEqual([]);
  });

  it('a draft does not count; a party without a limit never warns; a party that buys and sells is netted', async () => {
    const both = await party('B-ST02', { customer: true, supplier: true });
    await owner.post('/api/v1/accounting/journals', { date: '2026-12-10', narration: 'Draft only', lines: [{ accountId: acc['1130'], partyId: both, debit: '5' }, { accountId: acc['3100'], credit: '5' }] });
    await journal([{ accountId: acc['1130'], partyId: both, debit: '900' }, { accountId: acc['3100'], credit: '900' }]);
    await journal([{ accountId: acc['5200'], debit: '1000' }, { accountId: acc['2110'], partyId: both, credit: '1000' }]);
    expect(await status(owner, both)).toMatchObject({ receivable: '900.0000', payable: '-1000.0000', closingBalance: '-100.0000', creditLimit: null, available: null, overLimitBy: null });
  });

  it('sales staff see customers, purchase staff see suppliers, accounts see both, others nothing; another company sees its own books', async () => {
    const c = await party('C-ST03', { customer: true, limit: '10' });
    const s = await party('V-ST03', { supplier: true });
    await journal([{ accountId: acc['1130'], partyId: c, debit: '77' }, { accountId: acc['3100'], credit: '77' }]);
    const code = async (email: string, id: string) => (await (await as(email)).get(`/api/v1/parties/${id}/account-status`)).statusCode;
    expect([await code('sales@demo.example', c), await code('sales@demo.example', s)]).toEqual([200, 403]);
    expect([await code('purchaser@demo.example', c), await code('purchaser@demo.example', s)]).toEqual([403, 200]);
    expect([await code('accountant@demo.example', c), await code('accountant@demo.example', s)]).toEqual([200, 200]);
    const other = (await env.admin.query("SELECT code FROM app.companies WHERE tenant_id = $1 AND id <> $2 ORDER BY code LIMIT 1", [tenant, env.ids.DDL])).rows[0].code;
    expect(await status(await as('owner@demo.example', other), c)).toMatchObject({ closingBalance: '0.0000', creditLimit: null });
  });

  it('only the ledger writes party balances, and a wrong balance is reported by the reconciliation', async () => {
    const scope = { userId: env.ids['owner@demo.example']!, companyId: env.ids.DDL!, tenantId: tenant };
    for (const sql of ['UPDATE party_balances SET debit_base = 0', 'DELETE FROM party_balances']) {
      await expect(withScope(env.pool, scope, (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    }
    const row = (await env.admin.query('UPDATE app.party_balances SET debit_base = debit_base + 1 WHERE company_id = $1 AND party_id = (SELECT id FROM app.parties WHERE code = $2 AND tenant_id = $3) RETURNING party_id', [env.ids.DDL, 'C-ST03', tenant])).rows[0];
    expect((await mismatches()).map((x: { check: string }) => x.check)).toEqual(['party_balance_mismatch']);
    await env.admin.query('UPDATE app.party_balances SET debit_base = debit_base - 1 WHERE company_id = $1 AND party_id = $2', [env.ids.DDL, row.party_id]);
    expect(await mismatches()).toEqual([]);
  });

  it('parallel postings for one party add up exactly', async () => {
    const c = await party('C-ST04', { customer: true });
    await Promise.all(Array.from({ length: 12 }, () => journal([{ accountId: acc['1130'], partyId: c, debit: '1.01' }, { accountId: acc['3100'], credit: '1.01' }])));
    expect((await status(owner, c)).closingBalance).toBe('12.1200');
    expect(await mismatches()).toEqual([]);
  });
});

describe('pieces and cartons on trade documents', () => {
  it('buys and sells in cartons: stock, price and matching stay in pieces, the order keeps what was entered', async () => {
    const purchaser = await as('purchaser@demo.example');
    const sales = await as('sales@demo.example');
    const it1 = await item('T-CTN1', '24');
    const supplier = await party('V-CT01', { supplier: true });
    const customer = await party('C-CT01', { customer: true, limit: '100' });
    const looked = (await owner.get('/api/v1/inventory/items?q=T-CTN1')).json().items[0].uoms;
    expect(looked.map((u: { code: string; inBase: string }) => [u.code, u.inBase])).toEqual([['PCS', '1'], ['CTN', '24']]);

    const po = await purchaser.post('/api/v1/purchase/orders', { supplierId: supplier, warehouseId: main, date: '2026-12-12', narration: 'Cartons',
      lines: [{ variantId: it1.id, quantity: '10', uomId: ctn, unitPrice: '5' }, { variantId: it1.id, quantity: '7', uomId: pcs, unitPrice: '5' }] });
    expect(po.json().totals, po.body).toMatchObject({ net: '1235.00' });   // (240 + 7) x 5
    const poId = po.json().id;
    expect((await owner.post(`/api/v1/purchase/orders/${poId}/actions/approve`)).statusCode).toBe(200);
    const pl = (await owner.get(`/api/v1/purchase/orders/${poId}`)).json().lines;
    expect(pl[0]).toMatchObject({ quantity: '240', uomId: ctn, enteredQuantity: '10' });
    expect(pl[1]).toMatchObject({ quantity: '7', uomId: null, enteredQuantity: null });

    // the content of a carton changes after the order: the order keeps 24
    const conv = (await env.admin.query('SELECT id FROM app.uom_conversions WHERE product_id = $1', [it1.productId])).rows[0].id;
    expect((await owner.del(`/api/v1/uom-conversions/${conv}`)).statusCode).toBe(200);
    await owner.post('/api/v1/uom-conversions', { productId: it1.productId, fromUomId: ctn, toUomId: pcs, factor: '20' });
    expect((await owner.get(`/api/v1/purchase/orders/${poId}`)).json().lines[0].units[1]).toMatchObject({ code: 'CTN', inBase: '24', ordered: true });
    const over = await owner.post(`/api/v1/purchase/orders/${poId}/actions/receive`, { date: '2026-12-13', lines: [{ orderLineId: pl[0].id, quantity: '11', uomId: ctn }] });
    expect(over.statusCode).toBeGreaterThanOrEqual(400);
    const grn = await owner.post(`/api/v1/purchase/orders/${poId}/actions/receive`, { date: '2026-12-13', lines: [{ orderLineId: pl[0].id, quantity: '6', uomId: ctn }, { orderLineId: pl[1].id, quantity: '7' }] });
    expect(grn.statusCode, grn.body).toBe(201);
    const gl = (await owner.get(`/api/v1/purchase/receipts/${grn.json().id}`)).json().lines;
    expect(gl.map((l: { quantity: string }) => l.quantity)).toEqual(['144', '7']);
    const bill = await owner.post('/api/v1/purchase/bills', { supplierId: supplier, supplierRef: 'CT-1', date: '2026-12-13', lines: [{ receiptLineId: gl[0].id, quantity: '6', uomId: ctn }] });
    expect(bill.json().totals, bill.body).toMatchObject({ gross: '720.00' });
    expect(await status(purchaser, supplier)).toMatchObject({ closingBalance: '-720.0000' });

    // sale: 2 new cartons (20 pieces each) + the limit is crossed, which only warns
    const so = await sales.post('/api/v1/sales/orders', { customerId: customer, warehouseId: main, date: '2026-12-14', narration: 'Cartons', lines: [{ variantId: it1.id, quantity: '2', uomId: ctn, unitPrice: '8' }] });
    expect(so.json().totals, so.body).toMatchObject({ net: '320.00' });
    expect((await owner.post(`/api/v1/sales/orders/${so.json().id}/actions/approve`)).json()).toMatchObject({ state: 'approved', overLimitBy: '220.0000' });
    expect(await status(sales, customer)).toMatchObject({ openOrders: '320.0000', closingBalance: '0.0000', available: '-220.0000' });
    const sl = (await owner.get(`/api/v1/sales/orders/${so.json().id}`)).json().lines[0];
    expect(sl).toMatchObject({ quantity: '40', reserved: '40', enteredQuantity: '2' });
    const dlv = await owner.post(`/api/v1/sales/orders/${so.json().id}/actions/deliver`, { date: '2026-12-15', lines: [{ orderLineId: sl.id, quantity: '1', uomId: ctn }] });
    expect(dlv.statusCode, dlv.body).toBe(201);
    const dl = (await owner.get(`/api/v1/sales/deliveries/${dlv.json().id}`)).json().lines[0];
    expect(dl.quantity).toBe('20');
    const inv = await owner.post('/api/v1/sales/invoices', { customerId: customer, date: '2026-12-15', lines: [{ deliveryLineId: dl.id, quantity: '1', uomId: ctn }] });
    expect(inv.json().totals, inv.body).toMatchObject({ gross: '160.00' });
    expect(await status(sales, customer)).toMatchObject({ closingBalance: '160.0000', openOrders: '160.0000', creditUsed: '320.0000' });
    const ret = await owner.post('/api/v1/sales/returns', { customerId: customer, date: '2026-12-15', reason: 'Damaged carton', lines: [{ deliveryLineId: dl.id, quantity: '1', uomId: ctn }] });
    expect(ret.statusCode, ret.body).toBe(201);
    expect((await owner.get(`/api/v1/sales/returns/${ret.json().id}`)).json().lines[0]).toMatchObject({ quantity: '20', creditedQuantity: '20' });
    const back = await owner.post('/api/v1/purchase/returns', { supplierId: supplier, date: '2026-12-15', reason: 'Wrong goods', lines: [{ receiptLineId: gl[0].id, quantity: '1', uomId: ctn }] });
    expect(back.statusCode, back.body).toBe(201);
    expect((await owner.get(`/api/v1/purchase/returns/${back.json().id}`)).json().lines[0].quantity).toBe('24');
    expect((await owner.get('/api/v1/inventory/reconcile')).json().checks.filter((x: { problems: string }) => Number(x.problems) !== 0)).toEqual([]);
    expect(await mismatches()).toEqual([]);
  });

  it('refuses half pieces, a unit without a conversion, and a base quantity that does not match the unit', async () => {
    const plain = await item('T-CTN2', null);
    const customer = await party('C-CT02', { customer: true });
    const order = (l: object) => owner.post('/api/v1/sales/orders', { customerId: customer, warehouseId: main, date: '2026-12-14', narration: 'Units', lines: [{ variantId: plain.id, unitPrice: '1', ...l }] });
    expect((await order({ quantity: '1', uomId: ctn })).json().code).toBe('no_uom_conversion');
    expect((await order({ quantity: '1.5', uomId: pcs })).statusCode).toBe(400);
    expect((await order({ quantity: '0', uomId: pcs })).statusCode).toBe(400);
    const ok = await order({ quantity: '3', uomId: pcs });
    expect(ok.statusCode, ok.body).toBe(201);
    const scope = { userId: env.ids['owner@demo.example']!, companyId: env.ids.DDL!, tenantId: tenant };
    await expect(withScope(env.pool, scope, (c) => c.query(
      `INSERT INTO sales_order_lines (tenant_id, company_id, order_id, line_no, variant_id, quantity, unit_price, net, uom_id, entered_quantity)
       VALUES (current_tenant(), current_company(), $1, 2, $2, 5, 1, 5, $3, 4)`, [ok.json().id, plain.id, pcs]))).rejects.toThrow(/TRADE_UNIT_MISMATCH/);
  });
});
