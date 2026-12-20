// S290 core engine acceptance: invariants under concurrent, randomised load. For each of several seeds (one
// schedule per seed, each on its own accounting day so no stock event is backdated), six workers post a seeded
// random mix of receipts, issues, returns, reversals, customer collections, supplier bills and supplier payments
// for a FIFO and a weighted-average item in two warehouses, through the S230 posting engine (S220 stock + S210
// ledger). Refusals listed in EXPECTED_REFUSALS are counted; anything else fails the schedule, but only after
// every worker has drained (allSettled), so the database is never inspected mid-flight. After each schedule:
// stock and ledger reconciliations at zero, trial balance exactly zero, no negative stock, stock valuation =
// inventory GL exactly, per-posting stock value = journal inventory movement, and the receivable and payable
// control accounts tie, per party and in total, to an expected subledger computed INDEPENDENTLY in the test
// (integer cents) from the events that were booked and reversed. Every attempt has exactly one outcome
// (booked / reversed / refused by code), and the counts add up to the attempts. A snapshot of the booked events
// is frozen after the schedules pass; replaying it in parallel changes nothing.
// Synthetic data only; deterministic per seed (mulberry32), the interleaving of workers is not.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyChartTemplate, createFiscalYear } from '@rar/db';
import type { Core } from '../../src/core/core.ts';
import { withScope } from '../../src/db.ts';
import { parseEvent, postBusinessEvent, reverseBusinessPosting, type PostingResult } from '../../src/modules/posting/engine.ts';
import { setupDb, type Env } from './helpers.ts';

const WORKERS = 6;
const EVENTS_PER_WORKER = 40;
const SEEDS = [2026_12_15, 7, 42, 1001];
const EXPECTED_REFUSALS = new Set(['stock_insufficient', 'posting_return_exceeds_issue', 'posting_has_returns', 'posting_already_reversed',
  'stock_reversal_value', 'stock_layer_consumed', 'posting_return_invalid' /* its issue was reversed */]);

let env: Env;
let core: Core;
let tenant: string;
let company: string;
let owner: string;
let customers: string[] = [];
let supplier: string;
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
  customers = [(await a.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'C-0001'", [tenant])).rows[0].id,
    (await a.query("INSERT INTO app.parties (tenant_id, code, name, is_customer, is_supplier) VALUES ($1, 'C-INV2', 'Gamma Stores (synthetic)', true, false) RETURNING id", [tenant])).rows[0].id];
  for (const cu of customers) await a.query('INSERT INTO app.party_companies (tenant_id, company_id, party_id, receivable_account_id) VALUES ($1, $2, $3, $4)', [tenant, company, cu, acc['1130']]);
  supplier = (await a.query("SELECT id FROM app.parties WHERE tenant_id = $1 AND code = 'V-0001'", [tenant])).rows[0].id;
  await a.query('INSERT INTO app.party_companies (tenant_id, company_id, party_id, payable_account_id) VALUES ($1, $2, $3, $4)', [tenant, company, supplier, acc['2110']]);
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

/** mulberry32: small deterministic PRNG so a schedule can be replayed exactly. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const scope = () => ({ userId: owner, tenantId: tenant, companyId: company });
type Raw = Record<string, unknown>;
type Booked = { raw: Raw; result: PostingResult };
const booked: Booked[] = [];
const issues: { lineId: string; variant: string; warehouse: string }[] = [];
/** expected subledger, integer cents, built only from what the test booked and reversed (not read back from the ledger) */
const expectedAr = new Map<string, bigint>();
const expectedAp = new Map<string, bigint>();
const partyEffect = new Map<string, { ar: [string, bigint][]; ap: [string, bigint][] }>();
const reversedIds = new Set<string>();
let frozen: readonly Readonly<Booked>[] | null = null;

const cents = (x: unknown) => { const [i, f = ''] = String(x).split('.'); const neg = i!.startsWith('-'); const v = BigInt(i!.replace('-', '')) * 100n + BigInt((f + '00').slice(0, 2)); if (f.slice(2).replace(/0/g, '')) throw new Error(`more than 2 decimals: ${x}`); return neg ? -v : v; };
const money = (c: bigint) => { const neg = c < 0n; const a = neg ? -c : c; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };
const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);

/** party effect of an event, from its own lines: receivable debit-credit, payable credit-debit */
function effectOf(raw: Raw) {
  const ar: [string, bigint][] = []; const ap: [string, bigint][] = [];
  for (const l of (raw.finance as Raw[] | undefined) ?? []) {
    const amt = cents(l.debit ?? '0') - cents(l.credit ?? '0');
    if (l.accountId === acc['1130']) ar.push([l.partyId as string, amt]);
    if (l.accountId === acc['2110']) ap.push([l.partyId as string, -amt]);
  }
  return { ar, ap };
}

type Schedule = { attempts: number; outcomes: Record<string, number>; byKind: Record<string, number> };

async function schedule(seed: number, day: string): Promise<Schedule> {
  const st: Schedule = { attempts: 0, outcomes: {}, byKind: {} };
  const count = (k: string) => { st.outcomes[k] = (st.outcomes[k] ?? 0) + 1; };
  const refused = (e: unknown) => {
    const code = (e as { code?: string }).code ?? String(e);
    if (!EXPECTED_REFUSALS.has(code)) throw e;
    count(`refused:${code}`);
  };
  async function run(raw: Raw) {
    try {
      const r = await withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(raw)));
      if (r.replay) throw new Error(`unexpected replay of ${String(raw.sourceRef)}`);
      booked.push({ raw, result: r });
      const eff = effectOf(raw);
      partyEffect.set(r.postingId, eff);
      for (const [p, v] of eff.ar) add(expectedAr, p, v);
      for (const [p, v] of eff.ap) add(expectedAp, p, v);
      count('booked');
      for (const l of r.lines) if (l.quantity.startsWith('-')) issues.push({ lineId: l.lineId, variant: l.variantId, warehouse: (raw.stock as Raw[])[l.lineNo - 1]!.warehouseId as string });
    } catch (e) { refused(e); }
  }
  async function reverse(b: Booked) {
    try {
      await withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, b.result.postingId, day, 'Random reversal'));
      if (reversedIds.has(b.result.postingId)) throw new Error('reversed twice');
      reversedIds.add(b.result.postingId);
      const eff = partyEffect.get(b.result.postingId)!;
      for (const [p, v] of eff.ar) add(expectedAr, p, -v);
      for (const [p, v] of eff.ap) add(expectedAp, p, -v);
      count('reversed');
    } catch (e) { refused(e); }
  }
  async function worker(n: number) {
    const rnd = prng(seed * 31 + n);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
    for (let i = 0; i < EVENTS_PER_WORKER; i++) {
      const ref = `S${seed}-W${n}-${String(i).padStart(3, '0')}`;
      const roll = rnd();
      const w = pick(wh); const v = pick(items);
      st.attempts++;
      const kind = (k: string) => { st.byKind[k] = (st.byKind[k] ?? 0) + 1; };
      if (roll < 0.30) {
        kind('receipt'); // awkward quantities and costs (rounding stress)
        const qty = (1 + Math.floor(rnd() * 25)).toString();
        const cost = (rnd() * 300).toFixed(6);
        await run({ sourceType: 'purchase_grn', sourceRef: ref, date: day, voucherType: 'IV', narration: 'Random receipt',
          stock: [{ warehouseId: w, variantId: v, quantity: qty, unitCost: cost, offsetAccountId: acc['2150'] }] });
      } else if (roll < 0.55) {
        kind('shipment');
        const qty = (1 + Math.floor(rnd() * 9)).toString();
        const amount = (Number(qty) * 99.99).toFixed(2);
        await run({ sourceType: 'sales_shipment', sourceRef: ref, date: day, voucherType: 'SI', narration: 'Random shipment and invoice',
          stock: [{ warehouseId: w, variantId: v, quantity: `-${qty}`, offsetAccountId: acc['5100'] }],
          finance: [{ accountId: acc['1130'], partyId: pick(customers), debit: amount }, { accountId: acc['4100'], credit: amount }] });
      } else if (roll < 0.65 && issues.length) {
        kind('return');
        const is = pick(issues);
        await run({ sourceType: 'sales_return', sourceRef: ref, date: day, voucherType: 'IV', narration: 'Random return',
          stock: [{ warehouseId: is.warehouse, variantId: is.variant, quantity: (1 + Math.floor(rnd() * 3)).toString(), returnsLineId: is.lineId, offsetAccountId: acc['5100'] }] });
      } else if (roll < 0.75 && booked.length) {
        kind('reversal');
        await reverse(pick(booked));
      } else if (roll < 0.83) {
        kind('collection');
        const amount = (rnd() * 500 + 1).toFixed(2);
        await run({ sourceType: 'customer_receipt', sourceRef: ref, date: day, voucherType: 'RC', narration: 'Random collection',
          finance: [{ accountId: acc['1110'], debit: amount }, { accountId: acc['1130'], partyId: pick(customers), credit: amount }] });
      } else if (roll < 0.92) {
        kind('supplier_bill'); // GRNI cleared against the supplier's invoice
        const amount = (rnd() * 3000 + 1).toFixed(2);
        await run({ sourceType: 'purchase_invoice', sourceRef: ref, date: day, voucherType: 'PI', narration: 'Random supplier bill',
          finance: [{ accountId: acc['2150'], debit: amount }, { accountId: acc['2110'], partyId: supplier, credit: amount }] });
      } else {
        kind('supplier_payment');
        const amount = (rnd() * 1500 + 1).toFixed(2);
        await run({ sourceType: 'supplier_payment', sourceRef: ref, date: day, voucherType: 'PM', narration: 'Random supplier payment',
          finance: [{ accountId: acc['2110'], partyId: supplier, debit: amount }, { accountId: acc['1110'], credit: amount }] });
      }
    }
  }
  // drain every worker before judging: an early rejection must not leave others writing while we inspect
  const settled = await Promise.allSettled(Array.from({ length: WORKERS }, (_, n) => worker(n)));
  const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length) throw new AggregateError(failed.map((f) => f.reason), `seed ${seed}: ${failed.length} worker(s) failed: ${failed.map((f) => String((f.reason as Error)?.message ?? f.reason)).join(' | ')}`);
  return st;
}

async function invariants() {
  const [stock, ledger] = await withScope(env.pool, scope(), async (c) => [
    (await c.query<{ check_name: string; problems: string }>('SELECT check_name, problems::text FROM stock_reconcile()')).rows,
    (await c.query<{ check_name: string; problems: string }>('SELECT check_name, problems::text FROM ledger_reconcile()')).rows,
  ]);
  expect(stock.filter((r) => !/^0(\.0+)?$/.test(r.problems)), 'stock_reconcile').toEqual([]);
  expect(ledger.filter((r) => !/^0(\.0+)?$/.test(r.problems)), 'ledger_reconcile').toEqual([]);
  const a = env.admin;
  const q = async (sql: string) => (await a.query(sql, [company])).rows[0];
  expect(await q(`SELECT count(*)::int AS n FROM app.stock_balances WHERE company_id = $1 AND (on_hand < 0 OR value < 0)`)).toEqual({ n: 0 });
  expect(await q(`SELECT count(*)::int AS n FROM app.stock_movements WHERE company_id = $1 AND (on_hand_after < 0 OR value_after < 0)`)).toEqual({ n: 0 });
  // trial balance: exactly zero in base and in transaction currency
  expect(await q(`SELECT coalesce(sum(l.debit_base - l.credit_base), 0) = 0 AS base, coalesce(sum(l.debit - l.credit), 0) = 0 AS txn
    FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed')`)).toEqual({ base: true, txn: true });
  // stock valuation equals the inventory GL balance exactly (numeric equality in the database, no float)
  const inv = await q(`WITH x AS (SELECT (SELECT coalesce(sum(value), 0) FROM app.stock_balances WHERE company_id = $1) AS stock,
      (SELECT coalesce(sum(l.debit_base - l.credit_base), 0) FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id JOIN app.accounts ac ON ac.id = l.account_id
        WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed') AND ac.control_kind = 'inventory') AS gl)
    SELECT stock::text, gl::text, stock = gl AS eq FROM x`);
  expect(inv.eq, `stock ${inv.stock} vs GL ${inv.gl}`).toBe(true);
  // posted stock value per posting equals its journal's inventory movement
  expect(await q(`SELECT count(*)::int AS n FROM app.business_postings p
      LEFT JOIN LATERAL (SELECT coalesce(sum(l.debit_base - l.credit_base), 0) v FROM app.journal_lines l JOIN app.accounts ac ON ac.id = l.account_id
                          WHERE l.journal_id = p.journal_id AND ac.control_kind = 'inventory') j ON true
     WHERE p.company_id = $1 AND p.stock_value <> coalesce(j.v, 0)`)).toEqual({ n: 0 });
  // receivable / payable: control accounts vs the independently computed subledger, per party and in total
  for (const [kind, expected, sign] of [['receivable', expectedAr, 1n], ['payable', expectedAp, -1n]] as const) {
    const rows = (await a.query<{ party: string | null; amt: string }>(`SELECT l.party_id AS party, sum(l.debit_base - l.credit_base)::text AS amt
      FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id JOIN app.accounts ac ON ac.id = l.account_id
      WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed') AND ac.control_kind = $2 GROUP BY 1`, [company, kind])).rows;
    expect(rows.filter((r) => r.party === null), `${kind} lines without a party`).toEqual([]);
    const actual = Object.fromEntries(rows.map((r) => [r.party!, money(sign * cents(r.amt.replace(/(\.\d\d)0+$/, '$1')))]).filter(([, v]) => v !== '0.00'));
    const want = Object.fromEntries([...expected].map(([p, v]) => [p, money(v)]).filter(([, v]) => v !== '0.00'));
    expect(actual, `${kind} subledger per party`).toEqual(want);
    const ctl = (await q(`SELECT coalesce(sum(l.debit_base - l.credit_base), 0)::text AS t FROM app.journal_lines l JOIN app.journals j ON j.id = l.journal_id
      JOIN app.accounts ac ON ac.id = l.account_id WHERE l.company_id = $1 AND j.state IN ('posted', 'reversed') AND ac.code = '${kind === 'receivable' ? '1130' : '2110'}'`)).t;
    expect(money(sign * cents(ctl.replace(/(\.\d\d)0+$/, '$1'))), `${kind} control total`).toBe(money([...expected.values()].reduce((x, y) => x + y, 0n)));
  }
  return a.query(`SELECT (SELECT count(*) FROM app.journals WHERE company_id = $1)::int AS journals,
      (SELECT count(*) FROM app.stock_movements WHERE company_id = $1)::int AS movements,
      (SELECT count(*) FROM app.business_postings WHERE company_id = $1)::int AS postings,
      (SELECT coalesce(sum(value), 0)::text FROM app.stock_balances WHERE company_id = $1) AS stock_value`, [company]).then((r) => r.rows[0]);
}

describe('S290 regression: FIFO reversal across layers of the same age', () => {
  it('reverses an issue that consumed a layer and its re-created twin (found by the random run in CI)', async () => {
    const a = env.admin;
    const pcs = (await a.query("SELECT id FROM app.uoms WHERE tenant_id = $1 AND code = 'PCS'", [tenant])).rows[0].id;
    const p = (await a.query(`INSERT INTO app.products (tenant_id, code, name, kind, base_uom_id, track_inventory) VALUES ($1, 'INV-TWIN', 'INV-TWIN', 'goods', $2, true) RETURNING id`, [tenant, pcs])).rows[0].id;
    const v = (await a.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1, $2, 'INV-TWIN', 'INV-TWIN', true) RETURNING id`, [tenant, p])).rows[0].id;
    await a.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, valuation_method, inventory_account_id) VALUES ($1, $2, $3, 'fifo', $4)`, [tenant, company, p, acc['1140']]);
    const ev = (ref: string, date: string, quantity: string, extra: Raw = {}) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent({
      sourceType: 'twin_test', sourceRef: ref, date, voucherType: 'IV', narration: 'FIFO twin layers',
      stock: [{ warehouseId: wh[0], variantId: v, quantity, offsetAccountId: acc['5100'], ...extra }] })));
    const rev = (id: string, date: string) => withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, id, date, 'Twin layer test'));
    await ev('IN', '2026-12-02', '10', { unitCost: '10.333333' }); // layer L: 10 @ 103.33
    const i1 = await ev('OUT-1', '2026-12-02', '-4');              // takes 4 from L
    await rev(i1.postingId, '2026-12-02');                         // re-creates a 4-unit layer with L's age (same date and seq)
    const i2 = await ev('OUT-2', '2026-12-03', '-10');             // takes 6 from L and 4 from its twin
    await rev(i2.postingId, '2026-12-03');                         // used to fail: duplicate (movement, layer_date, seq)
    const bal = (await a.query('SELECT trim_scale(on_hand)::text AS q, value::text AS v FROM app.stock_balances WHERE warehouse_id = $1 AND variant_id = $2', [wh[0], v])).rows[0];
    expect(bal).toEqual({ q: '10', v: '103.3300' });
    await invariants();
  });
});

describe('S290 regression: a return and the reversal of its issue, at the same time', () => {
  it('never deadlocks: one wins, the other is refused with a business reason (found by the random run)', async () => {
    const W = wh[1]!; const v = items[0]!; const day = '2026-12-05';
    const post = (raw: Raw) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(raw)));
    await post({ sourceType: 'race_grn', sourceRef: 'RACE-IN', date: day, voucherType: 'IV', narration: 'Race stock', stock: [{ warehouseId: W, variantId: v, quantity: '100', unitCost: '2.5', offsetAccountId: acc['2150'] }] });
    const outcomes: Record<string, number> = {};
    for (let k = 0; k < 15; k++) {
      const out = await post({ sourceType: 'race_issue', sourceRef: `RACE-OUT-${k}`, date: day, voucherType: 'IV', narration: 'Race issue', stock: [{ warehouseId: W, variantId: v, quantity: '-2', offsetAccountId: acc['5100'] }] });
      const settled = await Promise.allSettled([
        post({ sourceType: 'race_return', sourceRef: `RACE-RET-${k}`, date: day, voucherType: 'IV', narration: 'Race return', stock: [{ warehouseId: W, variantId: v, quantity: '1', returnsLineId: out.lines[0]!.lineId, offsetAccountId: acc['5100'] }] }),
        withScope(env.pool, scope(), (c) => reverseBusinessPosting(core, c, null, out.postingId, day, 'Race reversal')),
      ]);
      const codes = settled.map((r) => r.status === 'fulfilled' ? 'ok' : ((r.reason as { code?: string }).code ?? String(r.reason)));
      expect(codes.filter((x) => x === 'ok').length, codes.join(',')).toBe(1);
      expect(codes.find((x) => x !== 'ok'), codes.join(',')).toMatch(/^(posting_return_invalid|posting_has_returns)$/);
      outcomes[codes.join(',')] = (outcomes[codes.join(',')] ?? 0) + 1;
    }
    console.log('S290 race outcomes', JSON.stringify(outcomes));
    await invariants();
  }, 120_000);
});

describe('S290 engine invariants under concurrent random load', () => {
  const results: Record<number, Schedule> = {};
  SEEDS.forEach((seed, k) => {
    it(`seed ${seed}: ${WORKERS} parallel workers x ${EVENTS_PER_WORKER} attempts keep every invariant`, async () => {
      const st = await schedule(seed, `2026-12-${String(10 + k).padStart(2, '0')}`);
      results[seed] = st;
      console.log(`S290 seed ${seed}`, JSON.stringify(st));
      // every attempt has exactly one outcome
      expect(st.attempts).toBe(WORKERS * EVENTS_PER_WORKER);
      expect(Object.values(st.outcomes).reduce((x, y) => x + y, 0)).toBe(st.attempts);
      expect(Object.values(st.byKind).reduce((x, y) => x + y, 0)).toBe(st.attempts);
      // the mix must really have exercised the engines
      expect(st.outcomes.booked ?? 0).toBeGreaterThan(100);
      await invariants();
    }, 180_000);
  });

  it('the schedules together exercised refusals and reversals', () => {
    const all: Record<string, number> = {};
    for (const st of Object.values(results)) for (const [k, v] of Object.entries(st.outcomes)) all[k] = (all[k] ?? 0) + v;
    console.log('S290 all seeds', JSON.stringify(all));
    expect(Object.keys(results).length).toBe(SEEDS.length);
    expect(all['refused:stock_insufficient'] ?? 0).toBeGreaterThan(0);
    expect(all.reversed ?? 0).toBeGreaterThan(0);
    // freeze what was booked: the replay below works on this immutable snapshot only
    frozen = Object.freeze(booked.map((b) => Object.freeze(structuredClone(b))));
  });

  it('replaying every booked event, in parallel, changes nothing', async () => {
    expect(frozen, 'the schedules must pass first').not.toBeNull();
    const snap = frozen!;
    const before = await invariants();
    const settled = await Promise.allSettled(snap.map((b) => withScope(env.pool, scope(), (c) => postBusinessEvent(core, c, null, parseEvent(structuredClone(b.raw))))));
    expect(settled.filter((r) => r.status === 'rejected')).toEqual([]);
    const replays = settled.map((r) => (r as PromiseFulfilledResult<PostingResult>).value);
    expect(replays.every((r) => r.replay)).toBe(true);
    expect(replays.map((r) => r.journalId)).toEqual(snap.map((b) => b.result.journalId));
    expect(replays.map((r) => r.postingId)).toEqual(snap.map((b) => b.result.postingId));
    expect(await invariants()).toEqual(before);
  }, 180_000);
});
