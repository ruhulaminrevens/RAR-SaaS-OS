// S290 core engine acceptance: invariants under concurrent, randomised load. Six workers post a seeded random
// mix of receipts, issues, returns, reversals and finance-only events for a FIFO and a weighted-average item in
// two warehouses, through the S230 posting engine (S220 stock + S210 ledger). Refusals are expected (not enough
// stock, returns above the issue, reversal order); anything else fails. Afterwards every invariant must hold:
// stock and ledger reconciliations at zero, trial balance zero, no negative stock, receivable subledger = control
// account, every posting with stock value has its journal, and replaying every booked event changes nothing.
// Synthetic data only; deterministic (seeded PRNG).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyChartTemplate, createFiscalYear } from '@rar/db';
import type { Core } from '../../src/core/core.ts';
import { withScope } from '../../src/db.ts';
import { parseEvent, postBusinessEvent, reverseBusinessPosting, type PostingResult } from '../../src/modules/posting/engine.ts';
import { setupDb, type Env } from './helpers.ts';

const WORKERS = 6;
const EVENTS_PER_WORKER = 40;
const EXPECTED_REFUSALS = new Set(['stock_insufficient', 'posting_return_exceeds_issue', 'posting_has_returns', 'posting_already_reversed',
  'stock_reversal_value', 'stock_layer_consumed', 'posting_return_invalid' /* its issue was reversed */]);

let env: Env;
let core: Core;
let tenant: string;
let company: string;
let owner: string;
let customer: string;
const acc: Record<string, string> = {};
const wh: string[] = [];
const items: string[] = [];

beforeAll(async () => {
  env = await setupDb();
  core = (env.app as unknown as { core: Core }).core;
  const a = env.admin;
  tenant = env.ids['demo-distribution']!;
  owner = env.ids['owner@demo.example']!;
  company = (await a.query(`INSERT INTO app.companies (tenant_id, code, legal_name, business_template) VALUES ($1, 'INV', 'Invariant Trading Ltd (synthetic)', 'distribution') RETURNING id`,
    [tenant])).rows[0].id;
  await applyChartTemplate(a, tenant, company, 'bd-trading');
  await createFiscalYear(a, tenant, company, 2026, 7);
  await a.query(`INSERT INTO app.membership_scopes (tenant_id, membership_id, company_id) SELECT $1, m.id, $2 FROM app.memberships m WHERE m.tenant_id = $1 AND m.user_id = $3`,
    [tenant, company, owner]);
  for (const r of (await a.query('SELECT id, code FROM app.accounts WHERE company_id = $1', [company])).rows) acc[r.code] = r.id;
  customer = (await a.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'C-0001'", [tenant])).rows[0].id;
  await a.query('INSERT INTO app.party_companies (tenant_id, company_id, party_id, receivable_account_id) VALUES ($1, $2, $3, $4)', [tenant, company, customer, acc['1130']]);
  const pcs = (await a.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
  for (const [code, method] of [['INV-FIFO', 'fifo'], ['INV-WAVG', 'weighted_average']]) {
    const p = (await a.query(`INSERT INTO app.products (tenant_id, code, name, kind, base_uom_id, track_inventory) VALUES ($1, $2, $2, 'goods', $3, true) RETURNING id`, [tenant, code, pcs])).rows[0].id;
    items.push((await a.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1, $2, $3, $3, true) RETURNING id`, [tenant, p, code])).rows[0].id);
    await a.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id) VALUES ($1, $2, $3, $4, $5)`,
      [tenant, company, p, method, acc['1140']]);
  }
  for (const code of ['W1', 'W2']) {
    wh.push((await a.query(`INSERT INTO app.warehouses (tenant_id, company_id, code, name) VALUES ($1, $2, $3, $3) RETURNING id`, [tenant, company, code])).rows[0].id);
  }
});
afterAll(async () => { await env?.close(); });

/** mulberry32: small deterministic PRNG so a failure can be replayed exactly. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const scope = () => ({ userId: owner, tenantId: tenant, companyId: company });
type Raw = Record<string, unknown>;
const booked: { raw: Raw; result: PostingResult }[] = [];
const issues: { lineId: string; variant: string; warehouse: string }[] = [];
const outcomes: Record<string, number> = {};

async function run(raw: Raw) {
  try {
    const r = await withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(raw)));
    booked.push({ raw, result: r });
    outcomes.booked = (outcomes.booked ?? 0) + 1;
    for (const l of r.lines) if (l.quantity.startsWith('-')) issues.push({ lineId: l.lineId, variant: l.variantId, warehouse: (raw.stock as Raw[])[l.lineNo - 1]!.warehouseId as string });
  } catch (e) {
    const code = (e as { code?: string }).code ?? String(e);
    if (!EXPECTED_REFUSALS.has(code)) throw e;
    outcomes[code] = (outcomes[code] ?? 0) + 1;
  }
}

async function worker(n: number) {
  const rnd = prng(2026_12_15 + n);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  for (let i = 0; i < EVENTS_PER_WORKER; i++) {
    const ref = `W${n}-${String(i).padStart(3, '0')}`;
    const date = `2026-12-${String(1 + Math.floor(rnd() * 28)).padStart(2, '0')}`;
    const roll = rnd();
    const w = pick(wh); const v = pick(items);
    if (roll < 0.35) {
      // receipt with awkward quantities and costs (rounding stress)
      const qty = (1 + Math.floor(rnd() * 25)).toString();
      const cost = (rnd() * 300).toFixed(6);
      await run({ sourceType: 'purchase_grn', sourceRef: ref, date, voucherType: 'IV', narration: 'Random receipt',
        stock: [{ warehouseId: w, variantId: v, quantity: qty, unitCost: cost, offsetAccountId: acc['2150'] }] });
    } else if (roll < 0.65) {
      const qty = (1 + Math.floor(rnd() * 9)).toString();
      const amount = (Number(qty) * 99.99).toFixed(2);
      await run({ sourceType: 'sales_shipment', sourceRef: ref, date, voucherType: 'SI', narration: 'Random shipment and invoice',
        stock: [{ warehouseId: w, variantId: v, quantity: `-${qty}`, offsetAccountId: acc['5100'] }],
        finance: [{ accountId: acc['1130'], partyId: customer, debit: amount }, { accountId: acc['4100'], credit: amount }] });
    } else if (roll < 0.78 && issues.length) {
      const is = pick(issues);
      await run({ sourceType: 'sales_return', sourceRef: ref, date: '2026-12-29', voucherType: 'IV', narration: 'Random return',
        stock: [{ warehouseId: is.warehouse, variantId: is.variant, quantity: (1 + Math.floor(rnd() * 3)).toString(), returnsLineId: is.lineId, offsetAccountId: acc['5100'] }] });
    } else if (roll < 0.88 && booked.length) {
      const b = pick(booked);
      try {
        await withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, b.result.postingId, '2026-12-30', 'Random reversal'));
        outcomes.reversed = (outcomes.reversed ?? 0) + 1;
      } catch (e) {
        const code = (e as { code?: string }).code ?? String(e);
        if (!EXPECTED_REFUSALS.has(code)) throw e;
        outcomes[code] = (outcomes[code] ?? 0) + 1;
      }
    } else {
      const amount = (rnd() * 500 + 1).toFixed(2);
      await run({ sourceType: 'customer_receipt', sourceRef: ref, date, voucherType: 'RC', narration: 'Random collection',
        finance: [{ accountId: acc['1110'], debit: amount }, { accountId: acc['1130'], partyId: customer, credit: amount }] });
    }
  }
}

async function invariants() {
  const [stock, ledger] = await withScope(env.pool, scope(), async (c) => [
    (await c.query<{ check_name: string; problems: string }>('SELECT check_name, problems::text FROM stock_reconcile()')).rows,
    (await c.query<{ check_name: string; problems: string }>('SELECT check_name, problems::text FROM ledger_reconcile()')).rows,
  ]);
  expect(stock.filter((r) => Number(r.problems) !== 0), 'stock_reconcile').toEqual([]);
  expect(ledger.filter((r) => Number(r.problems) !== 0), 'ledger_reconcile').toEqual([]);
  const a = env.admin;
  const q = async (sql: string) => (await a.query(sql, [company])).rows[0];
  expect(await q(`SELECT count(*)::int AS n FROM app.stock_balances WHERE company_id = $1 AND (on_hand < 0 OR value < 0)`)).toEqual({ n: 0 });
  expect(await q(`SELECT count(*)::int AS n FROM app.stock_movements WHERE company_id = $1 AND (on_hand_after < 0 OR value_after < 0)`)).toEqual({ n: 0 });
  const tb = await q(`SELECT coalesce(sum(l.debit_base - l.credit_base), 0)::text AS d FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id
    WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed')`);
  expect(Number(tb.d)).toBe(0);
  const ar = await q(`SELECT coalesce(sum(l.debit_base - l.credit_base) FILTER (WHERE l.party_id IS NOT NULL), 0)::text AS sub,
      coalesce(sum(l.debit_base - l.credit_base), 0)::text AS ctl
    FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id JOIN app.accounts ac ON ac.id = l.account_id
    WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed') AND ac.control_kind = 'receivable'`);
  expect(ar.sub).toBe(ar.ctl);
  // posted stock value per posting equals its journal's inventory movement
  const mism = await q(`SELECT count(*)::int AS n FROM app.business_postings p
      LEFT JOIN LATERAL (SELECT coalesce(sum(l.debit_base - l.credit_base), 0) v FROM app.journal_lines l JOIN app.accounts ac ON ac.id = l.account_id
                          WHERE l.journal_id = p.journal_id AND ac.control_kind = 'inventory') j ON true
     WHERE p.company_id = $1 AND p.stock_value <> coalesce(j.v, 0)`);
  expect(mism).toEqual({ n: 0 });
  return a.query(`SELECT (SELECT count(*) FROM app.journals WHERE company_id = $1)::int AS journals,
      (SELECT count(*) FROM app.stock_movements WHERE company_id = $1)::int AS movements,
      (SELECT coalesce(sum(value), 0)::text FROM app.stock_balances WHERE company_id = $1) AS stock_value`, [company]).then((r) => r.rows[0]);
}

describe('S290 regression: FIFO reversal across layers of the same age', () => {
  it('reverses an issue that consumed a layer and its re-created twin (found by the random run in CI)', async () => {
    const a = env.admin;
    const pcs = (await a.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
    const p = (await a.query(`INSERT INTO app.products (tenant_id, code, name, kind, base_uom_id, track_inventory) VALUES ($1, 'INV-TWIN', 'INV-TWIN', 'goods', $2, true) RETURNING id`, [tenant, pcs])).rows[0].id;
    const v = (await a.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1, $2, 'INV-TWIN', 'INV-TWIN', true) RETURNING id`, [tenant, p])).rows[0].id;
    await a.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id) VALUES ($1, $2, $3, 'fifo', $4)`, [tenant, company, p, acc['1140']]);
    const ev = (ref: string, quantity: string, extra: Raw = {}) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent({
      sourceType: 'twin_test', sourceRef: ref, date: '2026-12-02', voucherType: 'IV', narration: 'FIFO twin layers',
      stock: [{ warehouseId: wh[0], variantId: v, quantity, offsetAccountId: acc['5100'], ...extra }] })));
    const rev = (id: string) => withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, id, '2026-12-03', 'Twin layer test'));
    await ev('IN', '10', { unitCost: '10.333333' });          // layer L: 10 @ 103.33
    const i1 = await ev('OUT-1', '-4');                       // takes 4 from L
    await rev(i1.postingId);                                  // re-creates a 4-unit layer with L's age (same date and seq)
    const i2 = await ev('OUT-2', '-10');                      // takes 6 from L and 4 from its twin
    await rev(i2.postingId);                                  // used to fail: duplicate (movement, layer_date, seq)
    const bal = (await a.query('SELECT trim_scale(on_hand)::text AS q, value::text AS v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [wh[0], v])).rows[0];
    expect(bal).toEqual({ q: '10', v: '103.3300' });
    await invariants();
  });
});

describe('S290 engine invariants under concurrent random load', () => {
  it(`${WORKERS} parallel workers x ${EVENTS_PER_WORKER} events keep every invariant`, async () => {
    await Promise.all(Array.from({ length: WORKERS }, (_, n) => worker(n)));
    // the mix must really have exercised the engines, including refusals
    expect(outcomes.booked).toBeGreaterThan(100);
    expect(outcomes.stock_insufficient ?? 0).toBeGreaterThan(0);
    expect((outcomes.reversed ?? 0) + (outcomes.posting_already_reversed ?? 0)).toBeGreaterThan(0);
    console.log('S290 outcomes', JSON.stringify(outcomes));
    await invariants();
  }, 180_000);

  it('replaying every booked event, in parallel, changes nothing', async () => {
    const before = await invariants();
    const replays = await Promise.all(booked.map((b) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(b.raw)))));
    expect(replays.every((r) => r.replay)).toBe(true);
    expect(replays.map((r) => r.journalId)).toEqual(booked.map((b) => b.result.journalId));
    expect(await invariants()).toEqual(before);
  }, 180_000);
});
