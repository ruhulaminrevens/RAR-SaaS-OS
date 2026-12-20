// S290 finance controls from the owner's review of PR #8 (migration 0011):
//  1. engine journals are verified in the database: rar_app cannot issue or reverse an inventory/posting journal
//     on its own (direct SQL bypass attempts are refused at commit), and a document cannot be reversed without its
//     journal reversal (atomic)
//  2. backdated stock events are refused (FIFO, weighted average, transfer, reversal), per item and warehouse
//  3. reversals at or above a threshold (original absolute base value) need an independent approver: journals,
//     stock adjustments and business postings; no self-approval, no bypass through the engines
//  4. thresholds change only through finance.threshold-change: an accountant cannot change them, the proposer
//     cannot approve, no second approver = fail closed, stale requests are refused, old/new values are audited
// Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Core } from '../../src/core/core.ts';
import { withScope } from '../../src/db.ts';
import { parseEvent, postBusinessEvent, reverseBusinessPosting, reverseOrRequestBusinessPosting } from '../../src/modules/posting/engine.ts';
import { setupDb, type Client, type Env } from './helpers.ts';

let env: Env;
let core: Core;
let tenant: string;
const acc: Record<string, string> = {};
const wh: Record<string, string> = {};
beforeAll(async () => {
  env = await setupDb();
  core = (env.app as unknown as { core: Core }).core;
  tenant = (await env.admin.query("SELECT id FROM app.tenants WHERE slug = 'demo-distribution'")).rows[0].id;
  for (const r of (await env.admin.query('SELECT code, id FROM app.accounts WHERE company_id = $1', [env.ids.DDL])).rows) acc[r.code] = r.id;
  for (const r of (await env.admin.query('SELECT code, id FROM app.warehouses WHERE company_id = $1', [env.ids.DDL])).rows) wh[r.code] = r.id;
});
afterAll(async () => { await env?.close(); });

const as = async (email: string, company = 'DDL') => { const c = await env.signIn(email); await c.enter(company); return c; };
const scopeOf = (email = 'owner@demo.example') => ({ userId: env.ids[email]!, tenantId: tenant, companyId: env.ids.DDL! });
const inScope = <T,>(fn: (c: pg.PoolClient) => Promise<T>, email?: string) => withScope(env.pool, scopeOf(email), fn);
const state = async (approvalId: string) => (await env.admin.query('SELECT state FROM app.approval_requests WHERE id = $1', [approvalId])).rows[0].state as string;

let itemSeq = 0;
async function newItem(method: 'fifo' | 'weighted_average') {
  const code = `S290-${method === 'fifo' ? 'F' : 'W'}${++itemSeq}`;
  const a = env.admin;
  const pcs = (await a.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
  const p = (await a.query(`INSERT INTO app.products (tenant_id, code, name, kind, base_uom_id, track_inventory) VALUES ($1, $2, $2, 'goods', $3, true) RETURNING id`, [tenant, code, pcs])).rows[0].id;
  const v = (await a.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1, $2, $3, $3, true) RETURNING id`, [tenant, p, code])).rows[0].id;
  await a.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id) VALUES ($1, $2, $3, $4, $5)`, [tenant, env.ids.DDL, p, method, acc['1140']]);
  return v as string;
}
let refSeq = 0;
const receipt = (variant: string, warehouse: string, date: string, qty: string, cost: string) => inScope((c) => postBusinessEvent(core, c, null, parseEvent({
  sourceType: 'purchase_grn', sourceRef: `S290-C-${++refSeq}`, date, voucherType: 'IV', narration: 'Synthetic receipt',
  stock: [{ warehouseId: warehouse, variantId: variant, quantity: qty, unitCost: cost, offsetAccountId: acc['2150'] }] })));
const issue = (variant: string, warehouse: string, date: string, qty: string) => inScope((c) => postBusinessEvent(core, c, null, parseEvent({
  sourceType: 'sales_shipment', sourceRef: `S290-C-${++refSeq}`, date, voucherType: 'SI', narration: 'Synthetic shipment',
  stock: [{ warehouseId: warehouse, variantId: variant, quantity: `-${qty}`, offsetAccountId: acc['5100'] }] })));
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const message = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

/** A manual journal row with any source, written as rar_app and posted through ledger_post. */
const forge = (c: pg.PoolClient, sourceType: string, sourceId: string, a = '1110', b = '4100') => c.query(
  `WITH j AS (INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, narration, source_type, source_id, created_by)
              VALUES (current_tenant(), current_company(), 'IV', '2026-11-20', 'BDT', 'Forged engine journal', $3, $4, current_app_user()) RETURNING id)
   INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, debit, credit)
   SELECT current_tenant(), current_company(), j.id, n, CASE n WHEN 1 THEN $1::uuid ELSE $2::uuid END, CASE n WHEN 1 THEN 10 ELSE 0 END, CASE n WHEN 2 THEN 10 ELSE 0 END
     FROM j, generate_series(1, 2) n RETURNING journal_id`, [acc[a], acc[b], sourceType, sourceId]).then(async (r) => {
  await c.query('SELECT ledger_post($1)', [r.rows[0].journal_id]); return r.rows[0].journal_id as string; });

describe('engine journals are verified in the database (no source impersonation)', () => {
  it('rar_app cannot create an inventory or posting journal by itself, whatever the source id', async () => {
    const W = wh.MAIN!; const v = await newItem('fifo');
    const real = await receipt(v, W, '2026-11-20', '5', '10');
    const adjId = (await env.admin.query("SELECT id FROM app.stock_adjustments WHERE company_id = $1 LIMIT 1", [env.ids.DDL])).rows[0]?.id ?? '00000000-0000-0000-0000-000000000001';
    for (const [type, id] of [['inventory', `adjustment:${adjId}`], ['inventory', `posting:${real.postingId}`], ['posting', real.postingId], ['inventory', 'adjustment:00000000-0000-0000-0000-000000000009']]) {
      expect(await message(inScope((c) => forge(c, type!, id!))), `${type} ${id}`).toMatch(/ENGINE_JOURNAL_UNVERIFIED|journals_one_booking_per_source/);
    }
    expect((await env.admin.query("SELECT count(*)::int n FROM app.journals WHERE narration = 'Forged engine journal'")).rows[0].n).toBe(0);
  });

  it('an engine journal cannot be reversed without its document, nor a document without its journal reversal', async () => {
    const W = wh.MAIN!; const v = await newItem('weighted_average');
    const r = await receipt(v, W, '2026-11-21', '4', '25');
    // ledger_reverse alone on the posting's journal (the accounting route refuses earlier; this is direct SQL)
    expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-21', 'Direct SQL bypass')", [r.journalId])))).toMatch(/ENGINE_JOURNAL_UNVERIFIED/);
    // the document's reversal alone, without the journal reversal
    expect(await message(inScope((c) => c.query("SELECT business_posting_reverse($1, '2026-11-21', 'Half a reversal')", [r.postingId])))).toMatch(/ENGINE_REVERSAL_INCOMPLETE/);
    expect((await env.admin.query('SELECT state FROM app.business_postings WHERE id = $1', [r.postingId])).rows[0].state).toBe('posted');
    expect((await env.admin.query('SELECT state FROM app.journals WHERE id = $1', [r.journalId])).rows[0].state).toBe('posted');
    // the engine path does both together
    await inScope((c) => reverseBusinessPosting(core, c, null, r.postingId, '2026-11-21', 'Proper reversal'));
    expect((await env.admin.query('SELECT state FROM app.business_postings WHERE id = $1', [r.postingId])).rows[0].state).toBe('reversed');
  });

  it('a stock adjustment cannot be reversed without its journal reversal', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem('weighted_average');
    const a = (await owner.post('/api/v1/inventory/adjustments', { warehouseId: wh.CTG, date: '2026-11-22', reason: 'found', narration: 'Synthetic', lines: [{ variantId: v, quantity: '2', unitCost: '5' }] })).json();
    expect((await owner.post(`/api/v1/inventory/adjustments/${a.id}/actions/post`)).statusCode).toBe(200);
    expect(await message(inScope((c) => c.query("SELECT stock_adjustment_reverse($1, '2026-11-22', 'Half a reversal')", [a.id])))).toMatch(/ENGINE_REVERSAL_INCOMPLETE/);
    expect((await owner.get(`/api/v1/inventory/adjustments/${a.id}`)).json().state).toBe('posted');
  });
});

describe('backdated stock events are refused', () => {
  it('FIFO and weighted average: no receipt or issue before the last movement of the item in that warehouse', async () => {
    for (const method of ['fifo', 'weighted_average'] as const) {
      const v = await newItem(method);
      await receipt(v, wh.MAIN!, '2026-11-10', '10', '7.25');
      await issue(v, wh.MAIN!, '2026-11-12', '3');
      expect(await code(receipt(v, wh.MAIN!, '2026-11-11', '1', '9')), method).toBe('stock_backdated');
      expect(await code(issue(v, wh.MAIN!, '2026-11-09', '1')), method).toBe('stock_backdated');
      // same day and later are fine; another warehouse has its own stream
      await receipt(v, wh.MAIN!, '2026-11-12', '1', '9');
      await receipt(v, wh.CTG!, '2026-11-01', '1', '9');
      const bal = (await env.admin.query('SELECT trim_scale(on_hand)::text q FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [wh.MAIN, v])).rows[0];
      expect(bal.q).toBe('8');
    }
  });

  it('a reversal dated before a later movement is refused', async () => {
    const v = await newItem('fifo');
    const r = await receipt(v, wh.MAIN!, '2026-11-13', '10', '3');
    await receipt(v, wh.MAIN!, '2026-11-15', '5', '3');                // enough stock remains, only the date is wrong
    expect(await code(inScope((c) => reverseBusinessPosting(core, c, null, r.postingId, '2026-11-14', 'Backdated reversal')))).toBe('stock_backdated');
  });

  it('a transfer cannot be dispatched or received before later movements in either warehouse', async () => {
    const owner = await as('owner@demo.example');
    const v = await newItem('fifo');
    await receipt(v, wh.MAIN!, '2026-11-16', '10', '4');
    await receipt(v, wh.CTG!, '2026-11-18', '1', '4');
    const t1 = (await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: wh.MAIN, toWarehouseId: wh.CTG, date: '2026-11-15', narration: 'Backdated dispatch', lines: [{ variantId: v, quantity: '2' }] })).json();
    expect((await owner.post(`/api/v1/inventory/transfers/${t1.id}/actions/dispatch`)).json().code).toBe('stock_backdated');
    const t2 = (await owner.post('/api/v1/inventory/transfers', { fromWarehouseId: wh.MAIN, toWarehouseId: wh.CTG, date: '2026-11-16', narration: 'Dispatch on time', lines: [{ variantId: v, quantity: '2' }] })).json();
    expect((await owner.post(`/api/v1/inventory/transfers/${t2.id}/actions/dispatch`)).statusCode).toBe(200);
    expect((await owner.post(`/api/v1/inventory/transfers/${t2.id}/actions/receive`, { date: '2026-11-17' })).json().code).toBe('stock_backdated');
    expect((await owner.post(`/api/v1/inventory/transfers/${t2.id}/actions/receive`, { date: '2026-11-18' })).statusCode).toBe(200);
  });
});

describe('reversals at or above the threshold need an independent approver', () => {
  it('journal: the reversal is requested, the maker cannot approve, ledger_reverse refuses until approved, the checker executes it', async () => {
    const accountant = await as('accountant@demo.example');
    const owner = await as('owner@demo.example');
    const created = await accountant.post('/api/v1/accounting/journals', { date: '2026-11-03', narration: 'Synthetic large journal', lines: [{ accountId: acc['1110'], debit: '150000' }, { accountId: acc['3100'], credit: '150000' }] });
    const post = (await accountant.post(`/api/v1/accounting/journals/${created.json().id}/actions/post`)).json();
    await owner.post(`/api/v1/approvals/${post.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    const id = created.json().id as string;
    expect((await owner.get(`/api/v1/accounting/journals/${id}`)).json().state).toBe('posted');
    const req = await accountant.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'Posted to the wrong year', date: '2026-11-04' });
    expect(req.statusCode).toBe(202);
    expect(req.json()).toMatchObject({ state: 'pending_approval', totalBase: '150000.0000' });
    // no bypass while it waits: neither directly in SQL nor by the owner via the route
    expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-04', 'Direct bypass')", [id]), 'accountant@demo.example'))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
    expect((await owner.post(`/api/v1/accounting/journals/${id}/actions/reverse`, { reason: 'Owner tries directly' })).statusCode).toBe(202);
    expect((await accountant.post(`/api/v1/approvals/${req.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    expect((await owner.post(`/api/v1/approvals/${req.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect(await state(req.json().approvalId)).toBe('executed');
    const j = (await owner.get(`/api/v1/accounting/journals/${id}`)).json();
    expect(j.state).toBe('reversed');
    // one reversal only; the owner's duplicate request cannot execute a second one
    expect((await env.admin.query('SELECT count(*)::int n FROM app.journals WHERE reversal_of = $1', [id])).rows[0].n).toBe(1);
    const audit = (await env.admin.query("SELECT action FROM app.audit_events WHERE target = $1 ORDER BY seq", [`journal:${id}`])).rows.map((r) => r.action);
    expect(audit).toContain('journal.reverse');
  });

  it('a small journal reverses at once (below the threshold, nothing to approve)', async () => {
    const accountant = await as('accountant@demo.example');
    const created = await accountant.post('/api/v1/accounting/journals', { date: '2026-11-05', narration: 'Synthetic small journal', lines: [{ accountId: acc['6500'], debit: '99999.99' }, { accountId: acc['1110'], credit: '99999.99' }] });
    expect((await accountant.post(`/api/v1/accounting/journals/${created.json().id}/actions/post`)).json().state).toBe('posted');
    const r = await accountant.post(`/api/v1/accounting/journals/${created.json().id}/actions/reverse`, { reason: 'Wrong account', date: '2026-11-05' });
    expect(r.statusCode).toBe(200);
    expect(r.json().voucherNo).toMatch(/^RV-/);
  });

  it('stock adjustment: a large reversal is requested; owner alone cannot approve; the finance controller executes it', async () => {
    const keeper = await as('storekeeper@demo.example');
    const owner = await as('owner@demo.example');
    const finance = await as('finance@demo.example');
    const v = await newItem('weighted_average');
    const a = (await keeper.post('/api/v1/inventory/adjustments', { warehouseId: wh.MAIN, date: '2026-11-25', reason: 'found', narration: 'Synthetic large count', lines: [{ variantId: v, quantity: '100', unitCost: '600' }] })).json();
    const p = (await keeper.post(`/api/v1/inventory/adjustments/${a.id}/actions/post`)).json();
    expect(p.state).toBe('pending_approval');
    await owner.post(`/api/v1/approvals/${p.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect((await owner.get(`/api/v1/inventory/adjustments/${a.id}`)).json().state).toBe('posted');
    const r = await owner.post(`/api/v1/inventory/adjustments/${a.id}/actions/reverse`, { reason: 'Count was wrong', date: '2026-11-25' });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ state: 'pending_approval', totalBase: '60000.0000' });
    const j = (await env.admin.query('SELECT journal_id FROM app.stock_adjustments WHERE id = $1', [a.id])).rows[0].journal_id;
    // the engine pair in one transaction, as the route would do without the approval: refused
    expect(await message(inScope(async (c) => {
      await c.query("SELECT stock_adjustment_reverse($1, '2026-11-25', 'Bypass')", [a.id]);
      await c.query("SELECT ledger_reverse($1, '2026-11-25', 'Bypass')", [j]);
    }))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
    expect((await owner.post(`/api/v1/approvals/${r.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    expect((await finance.post(`/api/v1/approvals/${r.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect(await state(r.json().approvalId)).toBe('executed');
    expect((await owner.get(`/api/v1/inventory/adjustments/${a.id}`)).json().state).toBe('reversed');
    const bal = (await env.admin.query('SELECT trim_scale(on_hand)::text q, value::text v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [wh.MAIN, v])).rows[0];
    expect(bal).toEqual({ q: '0', v: '0.0000' });
  });

  it('business posting: a large reversal needs an approver; the engine cannot bypass it', async () => {
    const v = await newItem('fifo');
    const r = await receipt(v, wh.CTG!, '2026-11-26', '2000', '60');                 // 120,000 >= 100,000
    expect(await code(inScope((c) => reverseBusinessPosting(core, c, null, r.postingId, '2026-11-26', 'Engine bypass')))).toBe('reversal_needs_approval');
    const req = await inScope((c) => reverseOrRequestBusinessPosting(core, c, null, r.postingId, '2026-11-26', 'Supplier sent the wrong goods'));
    expect(req).toMatchObject({ state: 'pending_approval', totalBase: '120000.0000' });
    const approvalId = (req as { approvalId: string }).approvalId;
    const owner = await as('owner@demo.example');
    const accountant = await as('accountant@demo.example');
    expect((await owner.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);  // owner requested it
    expect((await accountant.post(`/api/v1/approvals/${approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect(await state(approvalId)).toBe('executed');
    expect((await env.admin.query('SELECT state FROM app.business_postings WHERE id = $1', [r.postingId])).rows[0].state).toBe('reversed');
    // below the threshold the same entry point reverses at once
    const small = await receipt(v, wh.CTG!, '2026-11-26', '1', '60');
    expect(await inScope((c) => reverseOrRequestBusinessPosting(core, c, null, small.postingId, '2026-11-26', 'Small one'))).toMatchObject({ state: 'reversed' });
  });
});

describe('reversal policy survives later threshold changes and binds the approved action', () => {
  it('retains original journal, adjustment and business-posting controls after both thresholds are disabled', async () => {
    const owner = await as('owner@demo.example');
    const accountant = await as('accountant@demo.example');
    const finance = await as('finance@demo.example');
    const keeper = await as('storekeeper@demo.example');

    const created = await accountant.post('/api/v1/accounting/journals', { date: '2026-11-27', narration: 'Original approved journal', lines: [{ accountId: acc['1110'], debit: '150000' }, { accountId: acc['3100'], credit: '150000' }] });
    const jid = created.json().id as string;
    const pending = (await accountant.post(`/api/v1/accounting/journals/${jid}/actions/post`)).json();
    expect(pending.state).toBe('pending_approval');
    expect((await owner.post(`/api/v1/approvals/${pending.approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(200);
    await env.worker.drain();
    expect((await owner.get(`/api/v1/accounting/journals/${jid}`)).json().state).toBe('posted');

    const variant = await newItem('weighted_average');
    const adjustment = (await keeper.post('/api/v1/inventory/adjustments', { warehouseId: wh.MAIN, date: '2026-11-27', reason: 'found', narration: 'Original approved adjustment', lines: [{ variantId: variant, quantity: '100', unitCost: '600' }] })).json();
    const adjPending = (await keeper.post(`/api/v1/inventory/adjustments/${adjustment.id}/actions/post`)).json();
    expect(adjPending.state).toBe('pending_approval');
    await owner.post(`/api/v1/approvals/${adjPending.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect((await owner.get(`/api/v1/inventory/adjustments/${adjustment.id}`)).json().state).toBe('posted');

    const businessVariant = await newItem('fifo');
    const posting = await receipt(businessVariant, wh.CTG!, '2026-11-27', '2000', '60');
    const adjJournal = (await env.admin.query('SELECT journal_id FROM app.stock_adjustments WHERE id = $1', [adjustment.id])).rows[0].journal_id;
    expect((await env.admin.query('SELECT reversal_approval_required_at_post AS need FROM app.journals WHERE id = ANY($1::uuid[])', [[jid, adjJournal, posting.journalId]])).rows.map((r) => r.need)).toEqual([true, true, true]);

    const accountId = (await env.admin.query('SELECT adjustment_account_id id FROM app.inventory_settings WHERE company_id = $1', [env.ids.DDL])).rows[0].id;
    const setThresholds = async (journal: string | null, adjustment: string | null) => {
      const a = await owner.put('/api/v1/accounting/settings', { journalApprovalThreshold: journal });
      const b = await owner.put('/api/v1/inventory/settings', { adjustmentAccountId: accountId, adjustmentApprovalThreshold: adjustment });
      expect(a.statusCode, a.body).toBe(202);
      expect(b.statusCode, b.body).toBe(202);
      for (const id of [a.json().approvalId, b.json().approvalId]) {
        expect((await finance.post(`/api/v1/approvals/${id}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
      }
      await env.worker.drain();
      expect(await state(a.json().approvalId)).toBe('executed');
      expect(await state(b.json().approvalId)).toBe('executed');
    };

    await setThresholds(null, null);
    try {
      expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-28', 'Unapproved reversal')", [jid]), 'accountant@demo.example'))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
      expect(await message(inScope(async (c) => {
        await c.query("SELECT stock_adjustment_reverse($1, '2026-11-28', 'Unapproved reversal')", [adjustment.id]);
        await c.query("SELECT ledger_reverse($1, '2026-11-28', 'Unapproved reversal')", [adjJournal]);
      }))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
      expect(await code(inScope((c) => reverseBusinessPosting(core, c, null, posting.postingId, '2026-11-28', 'Unapproved reversal')))).toBe('reversal_needs_approval');

      const jr = await accountant.post(`/api/v1/accounting/journals/${jid}/actions/reverse`, { date: '2026-11-28', reason: 'Approved correction' });
      expect(jr.statusCode).toBe(202);
      // the storekeeper may not reverse (no inventory.adjustments.reverse); the owner requests, the finance controller checks
      const ar = await owner.post(`/api/v1/inventory/adjustments/${adjustment.id}/actions/reverse`, { date: '2026-11-28', reason: 'Approved count correction' });
      expect(ar.statusCode, ar.body).toBe(202);
      const pr = await inScope((c) => reverseOrRequestBusinessPosting(core, c, null, posting.postingId, '2026-11-28', 'Approved receipt correction'));
      expect(pr).toMatchObject({ state: 'pending_approval' });

      // The approved request cannot be repurposed by the checker (different date or reason), or by the maker.
      expect((await owner.post(`/api/v1/approvals/${jr.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
      expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-28', 'Different reason')", [jid])))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
      expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-29', 'Approved correction')", [jid])))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
      expect(await message(inScope((c) => c.query("SELECT ledger_reverse($1, '2026-11-28', 'Approved correction')", [jid]), 'accountant@demo.example'))).toMatch(/REVERSAL_NEEDS_APPROVAL/);
      expect((await owner.post(`/api/v1/approvals/${ar.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
      expect((await finance.post(`/api/v1/approvals/${ar.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
      const postingApproval = (pr as { approvalId: string }).approvalId;
      await accountant.post(`/api/v1/approvals/${postingApproval}/actions/decide`, { decision: 'approve' });
      await env.worker.drain();
      for (const id of [jr.json().approvalId, ar.json().approvalId, postingApproval]) expect(await state(id)).toBe('executed');
    } finally {
      await setThresholds('100000', '50000');
    }
  });
});

describe('approval thresholds change only through an independent approval', () => {
  const threshold = async () => (await env.admin.query('SELECT journal_approval_threshold::text t FROM app.companies WHERE id = $1', [env.ids.DDL])).rows[0].t as string | null;
  const stockThreshold = async () => (await env.admin.query('SELECT adjustment_approval_threshold::text t FROM app.inventory_settings WHERE company_id = $1', [env.ids.DDL])).rows[0].t as string | null;

  it('rar_app has no write access to the thresholds, and finance_threshold_apply needs an approved request', async () => {
    expect(await message(inScope((c) => c.query('UPDATE companies SET journal_approval_threshold = 1 WHERE id = current_company()')))).toMatch(/permission denied/);
    expect(await message(inScope((c) => c.query('UPDATE inventory_settings SET adjustment_approval_threshold = NULL')))).toMatch(/permission denied/);
    expect(await message(inScope((c) => c.query('SELECT finance_threshold_apply($1)', ['00000000-0000-0000-0000-000000000000'])))).toMatch(/THRESHOLD_CHANGE_NOT_APPROVED/);
    expect(await threshold()).toBe('100000.0000');
  });

  it('an accountant cannot change a threshold; saving the same value changes nothing', async () => {
    const accountant = await as('accountant@demo.example');
    expect((await accountant.put('/api/v1/accounting/settings', { journalApprovalThreshold: '100000' })).json()).toMatchObject({ state: 'unchanged' });
    expect((await accountant.put('/api/v1/accounting/settings', { journalApprovalThreshold: null })).statusCode).toBe(403);
    expect((await accountant.put('/api/v1/accounting/settings', { journalApprovalThreshold: '200000' })).statusCode).toBe(403);
    expect(await threshold()).toBe('100000.0000');
  });

  it('the finance controller proposes, cannot approve their own request, a distinct checker approves; old and new are audited', async () => {
    const finance = await as('finance@demo.example');
    const owner = await as('owner@demo.example');
    const r = await finance.put('/api/v1/accounting/settings', { journalApprovalThreshold: '250000' });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ state: 'pending_approval', journalApprovalThreshold: '100000.0000' });
    expect(await threshold()).toBe('100000.0000');                                     // no effect before approval
    expect((await finance.post(`/api/v1/approvals/${r.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    expect((await owner.post(`/api/v1/approvals/${r.json().approvalId}/actions/decide`, { decision: 'approve' })).json().state).toBe('approved');
    await env.worker.drain();
    expect(await state(r.json().approvalId)).toBe('executed');
    expect(await threshold()).toBe('250000.0000');
    const audit = (await env.admin.query("SELECT detail FROM app.audit_events WHERE action = 'finance.threshold.change' ORDER BY seq DESC LIMIT 1")).rows[0]?.detail;
    expect(audit).toMatchObject({ setting: 'journal', from: '100000.0000', to: expect.stringMatching(/^250000(\.0+)?$/) });
  });

  it('lowering or disabling also needs approval; a stale request is refused; the stock threshold works the same way', async () => {
    const finance = await as('finance@demo.example');
    const owner = await as('owner@demo.example');
    const admin = await as('admin@demo.example');
    const a = (await owner.put('/api/v1/accounting/settings', { journalApprovalThreshold: null })).json();    // disable
    const b = (await owner.put('/api/v1/accounting/settings', { journalApprovalThreshold: '1' })).json();     // lower
    expect([a.state, b.state]).toEqual(['pending_approval', 'pending_approval']);
    await finance.post(`/api/v1/approvals/${b.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect(await threshold()).toBe('1.0000');
    // request a was made against 250000; the value has changed since: refused, nothing applied
    await admin.post(`/api/v1/approvals/${a.approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect(await state(a.approvalId)).toBe('failed');
    expect(await threshold()).toBe('1.0000');
    // stock adjustment threshold: account changes save at once, the threshold goes for approval
    const st = await owner.put('/api/v1/inventory/settings', { adjustmentAccountId: (await env.admin.query("SELECT adjustment_account_id id FROM app.inventory_settings WHERE company_id = $1", [env.ids.DDL])).rows[0].id, adjustmentApprovalThreshold: '75000' });
    expect(st.statusCode, st.body).toBe(202);
    expect(await stockThreshold()).toBe('50000.0000');
    expect((await owner.post(`/api/v1/approvals/${st.json().approvalId}/actions/decide`, { decision: 'approve' })).statusCode).toBe(403);
    await finance.post(`/api/v1/approvals/${st.json().approvalId}/actions/decide`, { decision: 'approve' });
    await env.worker.drain();
    expect(await stockThreshold()).toBe('75000.0000');
  });

  it('fails closed when nobody else may approve', async () => {
    // Sample Retail: its owner is the only member who may approve threshold changes
    const retail = await as('retail@demo.example', 'SRC');
    const before = (await env.admin.query("SELECT journal_approval_threshold::text t FROM app.companies WHERE code = 'SRC'")).rows[0].t;
    const r = await retail.put('/api/v1/accounting/settings', { journalApprovalThreshold: '5000' });
    expect(r.json().code).toBe('no_independent_approver');
    expect((await env.admin.query("SELECT journal_approval_threshold::text t FROM app.companies WHERE code = 'SRC'")).rows[0].t).toBe(before);
  });
});

export type { Client };
