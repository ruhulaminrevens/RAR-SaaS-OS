// S210 accounting API: chart of accounts, dimensions, cost centers, currencies and rates, fiscal calendar,
// journals (draft, post with maker-checker, reverse, amend), opening balances, GL, TB, close/reopen, reconcile.
import type { FastifyInstance } from 'fastify';
import { applyChartTemplate, CHART_TEMPLATES, createFiscalYear } from '@rar/db';
import type { Core, WorkCtx } from '../../core/core.ts';
import { cmp, dec, fromUnits, optDec, toUnits } from '../../lib/decimal.ts';
import { Problem, domain, invalid, notFound, stale } from '../../lib/problem.ts';
import { int, optStr, str, uuid } from '../../lib/validate.ts';
import { body, bool, date, diff, history, idParam, ifMatch, oneOf, optDate, optUuid, paging, query, search } from '../masterdata/common.ts';
import { baseCurrency, createJournal, currencyOf, db, parseJournal, postJournal, replaceDraft, requestReversal, requestThresholdChange, reversalNeedsApproval, totals } from './engine.ts';

const CODE = /^[0-9A-Z][0-9A-Z-]{0,19}$/;
const ACCOUNT = `a.id, a.code, a.name, a.group_id AS "groupId", a.nature, a.control_kind AS "controlKind", a.allow_manual AS "allowManual",
  a.currency, a.requires_cost_center AS "requiresCostCenter", a.system_role AS "systemRole", a.state, a.version`;
const JOURNAL = `j.id, j.voucher_type AS "voucherType", j.voucher_no AS "voucherNo", j.journal_date AS "date", j.currency,
  j.exchange_rate::text AS "exchangeRate", j.narration, j.source_type AS "sourceType", j.source_id AS "sourceId", j.state,
  j.reversal_of AS "reversalOf", j.reversed_by AS "reversedBy", j.amends, j.approval_request_id AS "approvalRequestId",
  j.total_base::text AS "totalBase", j.created_at AS "createdAt", j.posted_at AS "postedAt", j.version,
  cu.display_name AS "createdBy", pu.display_name AS "postedBy"`;
const JOURNAL_FROM = `journals j LEFT JOIN users cu ON cu.id = j.created_by LEFT JOIN users pu ON pu.id = j.posted_by`;

async function bookedLines(w: WorkCtx, accountId: string) {
  return (await w.c.query(`SELECT 1 FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
    WHERE l.account_id = $1 AND j.state IN ('posted', 'reversed', 'pending_approval') LIMIT 1`, [accountId])).rowCount! > 0;
}

export async function ledgerModule(app: FastifyInstance, { core }: { core: Core }) {
  // ---- chart of accounts -------------------------------------------------------------------------
  app.get('/api/v1/accounting/accounts', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.read');
    const q = query(req);
    const groups = (await w.c.query('SELECT id, code, name, nature, parent_id AS "parentId" FROM account_groups ORDER BY code')).rows;
    const accounts = (await w.c.query(
      `SELECT ${ACCOUNT}, g.code AS "groupCode",
              coalesce((SELECT sum(b.debit_base) - sum(b.credit_base) FROM account_daily_balances b
                         WHERE b.tenant_id = a.tenant_id AND b.company_id = a.company_id AND b.account_id = a.id), 0)::text AS balance
         FROM accounts a JOIN account_groups g ON g.tenant_id = a.tenant_id AND g.id = a.group_id
        WHERE ($1::text IS NULL OR a.code ILIKE $1 OR a.name ILIKE $1) AND ($2 = 'all' OR a.state = $2)
          AND ($3 = 'all' OR ($3 = 'manual' AND a.allow_manual))
        ORDER BY a.code`, [search(q), oneOf(q.state, ['active', 'archived', 'all'], 'state', 'all'), oneOf(q.usage, ['all', 'manual'], 'usage', 'all')])).rows;
    const base = await baseCurrency(w.c);
    return { groups, accounts, baseCurrency: base.base_currency, templates: CHART_TEMPLATES.map((t) => ({ id: t.id, name: t.name })),
      canManage: w.can('accounting.chart-of-accounts.manage') };
  }));

  app.post('/api/v1/accounting/chart/apply-template', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const t = str(body(req).template, 'template', { max: 40 });
    if (!CHART_TEMPLATES.some((x) => x.id === t)) throw invalid('Unknown chart template');
    const n = await db(() => applyChartTemplate(w.c, w.scope.tenantId, w.scope.companyId, t));
    await core.audit(w.c, req, 'chart.apply-template', `company:${w.scope.companyId}`, { template: t, accounts: n });
    return { template: t, accounts: n };
  }));

  app.post('/api/v1/accounting/account-groups', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const b = body(req);
    const parent = optUuid(b.parentId, 'parentId');
    let nature = b.nature === undefined ? null : oneOf(b.nature, ['asset', 'liability', 'equity', 'income', 'expense'], 'nature');
    if (parent) {
      const pn = (await w.c.query<{ nature: string }>('SELECT nature FROM account_groups WHERE id = $1', [parent])).rows[0]?.nature;
      if (!pn) throw domain('invalid_reference', 'Parent group not found');
      if (nature && nature !== pn) throw domain('nature_mismatch', 'A sub-group has the nature of its parent');
      nature = pn as typeof nature;
    }
    if (!nature) throw invalid('nature is required for a top-level group');
    const r = (await db(() => w.c.query(
      `INSERT INTO account_groups (tenant_id, company_id, code, name, nature, parent_id) VALUES (current_tenant(), current_company(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING id, code, name, nature, parent_id AS "parentId"`,
      [str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 100 }), nature, parent]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This group code already exists');
    await core.audit(w.c, req, 'account-group.create', `account-group:${r.id}`, { code: r.code, nature });
    reply.code(201); return r;
  }));

  app.post('/api/v1/accounting/accounts', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const b = body(req);
    const control = oneOf(b.controlKind, ['none', 'receivable', 'payable', 'inventory', 'tax'], 'controlKind', 'none');
    const manual = control === 'inventory' ? false : bool(b.allowManual, 'allowManual', true);
    const currency = b.currency ? str(b.currency, 'currency', { max: 3, pattern: /^[A-Z]{3}$/ }) : null;
    if (currency) await currencyOf(w.c, currency);
    const r = (await db(() => w.c.query(
      `INSERT INTO accounts (tenant_id, company_id, group_id, code, name, nature, control_kind, allow_manual, currency, requires_cost_center)
       VALUES (current_tenant(), current_company(), $1, $2, $3, 'asset', $4, $5, $6, $7)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING ${ACCOUNT.replace(/a\./g, '')}`,
      [uuid(b.groupId, 'groupId'), str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 150 }), control, manual, currency,
        bool(b.requiresCostCenter, 'requiresCostCenter', false)]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This account code already exists');
    await core.audit(w.c, req, 'account.create', `account:${r.id}`, { code: r.code, controlKind: control });
    reply.code(201); return r;
  }));

  /** Edits are versioned. Once an account has bookings its nature, control kind and currency are fixed. */
  app.patch('/api/v1/accounting/accounts/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const id = idParam(req);
    const b = body(req);
    const before = (await w.c.query(`SELECT ${ACCOUNT} FROM accounts a WHERE a.id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound();
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 150 });
    if ('groupId' in b) f.group_id = uuid(b.groupId, 'groupId');
    if ('controlKind' in b) f.control_kind = oneOf(b.controlKind, ['none', 'receivable', 'payable', 'inventory', 'tax'], 'controlKind');
    if ('allowManual' in b) f.allow_manual = bool(b.allowManual, 'allowManual');
    if ('currency' in b) f.currency = b.currency ? str(b.currency, 'currency', { max: 3, pattern: /^[A-Z]{3}$/ }) : null;
    if ('requiresCostCenter' in b) f.requires_cost_center = bool(b.requiresCostCenter, 'requiresCostCenter');
    if ('state' in b) f.state = oneOf(b.state, ['active', 'archived'], 'state');
    if (Object.keys(f).length === 0) throw invalid('Nothing to change');
    const booked = await bookedLines(w, id);
    if (booked) {
      if (f.group_id && (await w.c.query<{ nature: string }>('SELECT nature FROM account_groups WHERE id = $1', [f.group_id])).rows[0]?.nature !== before.nature) {
        throw domain('account_in_use', 'An account with bookings cannot move to a group of another nature');
      }
      if ('control_kind' in f && f.control_kind !== before.controlKind) throw domain('account_in_use', 'The control kind of an account with bookings cannot change');
      if ('currency' in f && f.currency !== before.currency) throw domain('account_in_use', 'The currency of an account with bookings cannot change');
    }
    if (f.state === 'archived') {
      if (before.systemRole) throw domain('system_account', 'System accounts cannot be archived');
      const bal = (await w.c.query<{ b: string }>(`SELECT coalesce(sum(debit_base) - sum(credit_base), 0)::text AS b FROM account_daily_balances
        WHERE account_id = $1`, [id])).rows[0]!.b;
      if (toUnits(bal, 4) !== 0n) throw domain('account_has_balance', `The account still has a balance of ${bal}`);
    }
    const keys = Object.keys(f);
    const after = (await db(() => w.c.query(`UPDATE accounts a SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE a.id = $1 AND a.version = $2 RETURNING ${ACCOUNT}`,
      [id, ifMatch(req), ...keys.map((k) => f[k])]))).rows[0];
    if (!after) throw stale();
    await core.audit(w.c, req, 'account.update', `account:${id}`, { changed: diff(before, after) });
    return after;
  }));

  app.get('/api/v1/accounting/accounts/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.read');
    return { items: await history(w, `account:${idParam(req)}`) };
  }));

  // ---- dimensions and cost centers ---------------------------------------------------------------
  app.get('/api/v1/accounting/dimensions', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.read');
    const types = (await w.c.query(`SELECT t.id, t.code, t.name, coalesce((SELECT json_agg(json_build_object('id', v.id, 'code', v.code, 'name', v.name, 'state', v.state) ORDER BY v.code)
      FROM dimension_values v WHERE v.tenant_id = t.tenant_id AND v.type_id = t.id), '[]') AS values FROM dimension_types t ORDER BY t.code`)).rows;
    return { items: types, canManage: w.can('accounting.chart-of-accounts.manage') };
  }));
  app.post('/api/v1/accounting/dimensions', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(`INSERT INTO dimension_types (tenant_id, company_id, code, name) VALUES (current_tenant(), current_company(), $1, $2)
      ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING id, code, name`, [str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 100 })]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This dimension already exists');
    await core.audit(w.c, req, 'dimension.create', `dimension:${r.id}`, { code: r.code });
    reply.code(201); return r;
  }));
  app.post('/api/v1/accounting/dimensions/:id/values', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.chart-of-accounts.manage');
    const id = idParam(req);
    const b = body(req);
    const r = (await db(() => w.c.query(`INSERT INTO dimension_values (tenant_id, company_id, type_id, code, name) VALUES (current_tenant(), current_company(), $1, $2, $3)
      ON CONFLICT (tenant_id, company_id, type_id, code) DO NOTHING RETURNING id, code, name, state`, [id, str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 100 })]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This value already exists');
    await core.audit(w.c, req, 'dimension.value.create', `dimension:${id}`, { code: r.code });
    reply.code(201); return r;
  }));

  app.get('/api/v1/cost-centers', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.cost-centers.read');
    return { items: (await w.c.query('SELECT id, code, name, state FROM cost_centers ORDER BY code')).rows, canManage: w.can('organization.cost-centers.manage') };
  }));
  app.post('/api/v1/cost-centers', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('organization.cost-centers.manage');
    const b = body(req);
    const r = (await db(() => w.c.query(`INSERT INTO cost_centers (tenant_id, company_id, code, name) VALUES (current_tenant(), current_company(), $1, $2)
      ON CONFLICT (tenant_id, company_id, code) DO NOTHING RETURNING id, code, name, state`, [str(b.code, 'code', { max: 20, pattern: CODE }), str(b.name, 'name', { max: 100 })]))).rows[0];
    if (!r) throw domain('duplicate_code', 'This cost center already exists');
    await core.audit(w.c, req, 'cost-center.create', `cost-center:${r.id}`, { code: r.code });
    reply.code(201); return r;
  }));
  app.patch('/api/v1/cost-centers/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.cost-centers.manage');
    const id = idParam(req);
    const b = body(req);
    const f: Record<string, unknown> = {};
    if ('name' in b) f.name = str(b.name, 'name', { max: 100 });
    if ('state' in b) f.state = oneOf(b.state, ['active', 'archived'], 'state');
    const keys = Object.keys(f);
    if (!keys.length) throw invalid('Nothing to change');
    const before = (await w.c.query('SELECT id, code, name, state FROM cost_centers WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound();
    const after = (await w.c.query(`UPDATE cost_centers SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING id, code, name, state`, [id, ...keys.map((k) => f[k])])).rows[0];
    await core.audit(w.c, req, 'cost-center.update', `cost-center:${id}`, { changed: diff(before, after) });
    return after;
  }));

  // ---- currencies, exchange rates, ledger settings -----------------------------------------------
  app.get('/api/v1/accounting/exchange-rates', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.exchange-rates.read');
    const q = query(req);
    const currencies = (await w.c.query('SELECT code, name, decimals FROM currencies ORDER BY code')).rows;
    const rates = (await w.c.query(`SELECT r.id, r.currency, r.rate_date AS "date", r.rate::text AS rate, r.source, u.display_name AS "createdBy"
      FROM exchange_rates r LEFT JOIN users u ON u.id = r.created_by WHERE ($1::text IS NULL OR r.currency = $1) ORDER BY r.rate_date DESC, r.currency LIMIT 200`,
      [typeof q.currency === 'string' && /^[A-Z]{3}$/.test(q.currency) ? q.currency : null])).rows;
    const base = await baseCurrency(w.c);
    return { baseCurrency: base.base_currency, approvalThreshold: base.threshold, currencies, rates, canManage: w.can('accounting.exchange-rates.manage') };
  }));
  app.post('/api/v1/accounting/exchange-rates', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.exchange-rates.manage');
    const b = body(req);
    const currency = str(b.currency, 'currency', { max: 3, pattern: /^[A-Z]{3}$/ });
    await currencyOf(w.c, currency);
    if (currency === (await baseCurrency(w.c)).base_currency) throw invalid('The base currency always has rate 1');
    const r = (await db(() => w.c.query(`INSERT INTO exchange_rates (tenant_id, company_id, currency, rate_date, rate, source, created_by)
      VALUES (current_tenant(), current_company(), $1, $2, $3, $4, current_app_user()) ON CONFLICT (tenant_id, company_id, currency, rate_date) DO NOTHING
      RETURNING id, currency, rate_date AS "date", rate::text AS rate, source`,
      [currency, date(b.date, 'date'), dec(b.rate, 'rate', { scale: 10, positive: true }), optStr(b.source, 'source', { max: 60 }) ?? 'manual']))).rows[0];
    if (!r) throw domain('duplicate_rate', 'A rate for this currency and date already exists (rates are immutable)');
    await core.audit(w.c, req, 'exchange-rate.create', `exchange-rate:${r.id}`, { currency, date: r.date, rate: r.rate });
    reply.code(201); return r;
  }));
  app.put('/api/v1/accounting/settings', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.settings.manage');
    const b = body(req);
    const threshold = optDec(b.journalApprovalThreshold, 'journalApprovalThreshold', { scale: 4 });
    const before = await baseCurrency(w.c);
    const same = (before.threshold === null && threshold === null) || (before.threshold !== null && threshold !== null && cmp(before.threshold, threshold, 4) === 0);
    if (same) return { journalApprovalThreshold: before.threshold, state: 'unchanged' };
    // S290: thresholds change only through an independent approval; only finance controllers/owners may propose
    w.require('finance-controls.thresholds.propose');
    reply.code(202);
    return { journalApprovalThreshold: before.threshold, ...(await requestThresholdChange(core, w.c, req, 'journal', before.threshold, threshold)) };
  }));

  // ---- fiscal years, periods, closing -------------------------------------------------------------
  app.get('/api/v1/accounting/fiscal-years', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.fiscal-periods.read');
    const years = (await w.c.query(
      `SELECT y.id, y.code, y.start_date AS "startDate", y.end_date AS "endDate", y.state,
              coalesce((SELECT json_agg(json_build_object('id', p.id, 'number', p.number, 'startDate', p.start_date, 'endDate', p.end_date, 'state', p.state,
                        'closedAt', p.closed_at, 'reopenCount', p.reopen_count,
                        'posted', (SELECT coalesce(sum(n.booked), 0)::bigint FROM journal_daily_counts n WHERE n.tenant_id = p.tenant_id AND n.company_id = p.company_id
                                    AND n.journal_date BETWEEN p.start_date AND p.end_date),
                        'pending', (SELECT count(*) FROM journals j WHERE j.tenant_id = p.tenant_id AND j.company_id = p.company_id AND j.state = 'pending_approval'
                                     AND j.journal_date BETWEEN p.start_date AND p.end_date)) ORDER BY p.number)
                         FROM periods p WHERE p.tenant_id = y.tenant_id AND p.fiscal_year_id = y.id), '[]') AS periods
         FROM fiscal_years y ORDER BY y.start_date DESC`)).rows;
    return { items: years, canManage: w.can('accounting.fiscal-periods.manage'), canClose: w.can('accounting.closing.close'), canReopen: w.can('accounting.closing.reopen') };
  }));
  app.post('/api/v1/accounting/fiscal-years', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.fiscal-periods.manage');
    const b = body(req);
    const startYear = int(b.startYear, 'startYear', 2000, 2100);
    const startMonth = b.startMonth === undefined
      ? (await w.c.query<{ m: number }>('SELECT fiscal_year_start_month AS m FROM companies WHERE id = current_company()')).rows[0]!.m
      : int(b.startMonth, 'startMonth', 1, 12);
    const id = await db(() => createFiscalYear(w.c, w.scope.tenantId, w.scope.companyId, startYear, startMonth));
    await core.audit(w.c, req, 'fiscal-year.create', `fiscal-year:${id}`, { startYear, startMonth });
    reply.code(201); return { id };
  }));
  app.post('/api/v1/accounting/periods/:id/actions/close', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.closing.close');
    const id = idParam(req);
    await db(() => w.c.query('SELECT ledger_close_period($1)', [id]));
    const rec = (await w.c.query('SELECT check_name AS "check", problems::text AS problems FROM ledger_reconcile()')).rows;
    await core.audit(w.c, req, 'period.close', `period:${id}`, { reconcile: rec });
    await core.emit(w.c, 'ledger.period.closed', { periodId: id });
    return { id, state: 'closed', reconcile: rec };
  }));
  app.post('/api/v1/accounting/periods/:id/actions/reopen', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.closing.reopen');
    const id = idParam(req);
    const reason = str(body(req).reason, 'reason', { max: 300, min: 3 });
    await db(() => w.c.query('SELECT ledger_reopen_period($1)', [id]));
    await core.audit(w.c, req, 'period.reopen', `period:${id}`, { reason });
    await core.emit(w.c, 'ledger.period.reopened', { periodId: id });
    return { id, state: 'open' };
  }));
  app.post('/api/v1/accounting/fiscal-years/:id/actions/close', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.closing.close');
    const id = idParam(req);
    await db(() => w.c.query('SELECT ledger_close_fiscal_year($1)', [id]));
    await core.audit(w.c, req, 'fiscal-year.close', `fiscal-year:${id}`);
    return { id, state: 'closed' };
  }));
  app.get('/api/v1/accounting/reconcile', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.closing.read');
    const rows = (await w.c.query('SELECT check_name AS "check", problems::text AS problems, detail FROM ledger_reconcile()')).rows;
    return { items: rows, ok: rows.every((r) => toUnits(r.problems, 4) === 0n) };
  }));

  // ---- journals ------------------------------------------------------------------------------------
  app.get('/api/v1/accounting/journals', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    // The explicit tenant/company match repeats the RLS rule in a form the journals_list index can use.
    const filter = `j.tenant_id = current_tenant() AND j.company_id = current_company()
          AND ($1::text IS NULL OR j.voucher_no ILIKE $1 OR j.narration ILIKE $1)
          AND ($2 = 'all' OR j.state = $2) AND ($3 = 'all' OR j.voucher_type = $3)
          AND ($4::date IS NULL OR j.journal_date >= $4) AND ($5::date IS NULL OR j.journal_date <= $5)`;
    const args = [search(q), oneOf(q.state, ['all', 'draft', 'pending_approval', 'posted', 'reversed'], 'state', 'all'),
      oneOf(q.type, ['all', 'JV', 'OB', 'RV', 'SI', 'PI', 'RC', 'PM', 'IV'], 'type', 'all'), optDate(q.from, 'from'), optDate(q.to, 'to')];
    const rows = (await w.c.query(
      `SELECT ${JOURNAL}, (SELECT sum(debit)::text FROM journal_lines l WHERE l.tenant_id = j.tenant_id AND l.journal_id = j.id) AS "totalDebit"
         FROM ${JOURNAL_FROM} WHERE ${filter} ORDER BY j.journal_date DESC, j.created_at DESC LIMIT $6 OFFSET $7`, [...args, limit, offset])).rows;
    // Without a text search the booked journals are counted from the daily counts and only the open ones live.
    const total = Number((await w.c.query<{ n: string }>(args[0] !== null ? `SELECT count(*) AS n FROM journals j WHERE ${filter}`
      : `SELECT (SELECT count(*) FROM journals j WHERE ${filter} AND j.state IN ('draft', 'pending_approval'))
              + (SELECT coalesce(sum(CASE $2 WHEN 'all' THEN n.booked WHEN 'posted' THEN n.booked - n.reversed WHEN 'reversed' THEN n.reversed ELSE 0 END), 0)
                   FROM journal_daily_counts n WHERE ($3 = 'all' OR n.voucher_type = $3)
                    AND ($4::date IS NULL OR n.journal_date >= $4) AND ($5::date IS NULL OR n.journal_date <= $5)) AS n`, args)).rows[0]!.n);
    return { items: rows, total, limit, offset,
      can: { create: w.can('accounting.journal-vouchers.create'), post: w.can('accounting.journal-vouchers.post'), reverse: w.can('accounting.journal-vouchers.reverse') } };
  }));

  app.get('/api/v1/accounting/journals/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.read');
    const id = idParam(req);
    const j = (await w.c.query(`SELECT ${JOURNAL} FROM ${JOURNAL_FROM} WHERE j.id = $1`, [id])).rows[0];
    if (!j) throw notFound();
    const lines = (await w.c.query(
      `SELECT l.id, l.line_no AS "lineNo", l.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName", l.party_id AS "partyId",
              p.name AS "partyName", l.debit::text AS debit, l.credit::text AS credit, l.debit_base::text AS "debitBase", l.credit_base::text AS "creditBase",
              l.cost_center_id AS "costCenterId", cc.code AS "costCenterCode", l.description, l.variant_id AS "variantId", l.quantity::text AS quantity, l.is_system AS "isSystem",
              coalesce((SELECT json_object_agg(d.type_id, d.value_id) FROM journal_line_dimensions d WHERE d.tenant_id = l.tenant_id AND d.line_id = l.id), '{}') AS dimensions
         FROM journal_lines l JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
         LEFT JOIN parties p ON p.tenant_id = l.tenant_id AND p.id = l.party_id
         LEFT JOIN cost_centers cc ON cc.tenant_id = l.tenant_id AND cc.id = l.cost_center_id
        WHERE l.journal_id = $1 ORDER BY l.line_no`, [id])).rows;
    const t = (await w.c.query(`SELECT coalesce(sum(debit), 0)::text AS debit, coalesce(sum(credit), 0)::text AS credit,
      coalesce(sum(debit_base), 0)::text AS "debitBase", coalesce(sum(credit_base), 0)::text AS "creditBase" FROM journal_lines WHERE journal_id = $1`, [id])).rows[0];
    const approval = j.approvalRequestId ? (await w.c.query('SELECT id, state, expires_at AS "expiresAt" FROM approval_requests WHERE id = $1', [j.approvalRequestId])).rows[0] ?? null : null;
    const mine = (await w.c.query<{ m: boolean }>('SELECT created_by = current_app_user() AS m FROM journals WHERE id = $1', [id])).rows[0]!.m;
    return {
      ...j, lines, totals: { ...t, balanced: t.debit === t.credit }, approval, history: await history(w, `journal:${id}`),
      can: {
        edit: j.state === 'draft' && w.can('accounting.journal-vouchers.create'),
        post: j.state === 'draft' && w.can('accounting.journal-vouchers.post'),
        reverse: j.state === 'posted' && !j.reversalOf && w.can('accounting.journal-vouchers.reverse'),
        recall: j.state === 'pending_approval' && mine && approval !== null && (approval.state !== 'pending' || new Date(approval.expiresAt) <= new Date()),
      },
    };
  }));

  app.post('/api/v1/accounting/journals', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.create');
    const b = body(req);
    const key = req.headers['idempotency-key'];
    const idempotencyKey = typeof key === 'string' ? str(key, 'Idempotency-Key', { max: 100, min: 8, pattern: /^[\w-]{8,100}$/ }) : null;
    const j = await parseJournal(w.c, b, { idempotencyKey });
    const r = await createJournal(w.c, j);
    if (!r.replay) await core.audit(w.c, req, 'journal.create', `journal:${r.id}`, { lines: j.lines.length, currency: j.currency, ...totals(j.lines, await currencyOf(w.c, j.currency)) });
    reply.code(r.replay ? 200 : 201);
    return { id: r.id, replay: r.replay };
  }));

  app.put('/api/v1/accounting/journals/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.create');
    const id = idParam(req);
    const j = await parseJournal(w.c, body(req));
    await replaceDraft(w.c, id, ifMatch(req), j);
    await core.audit(w.c, req, 'journal.update', `journal:${id}`, { lines: j.lines.length, ...totals(j.lines, await currencyOf(w.c, j.currency)) });
    return { id };
  }));

  app.delete('/api/v1/accounting/journals/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.create');
    const id = idParam(req);
    // the guards refuse both statements unless the journal is a draft
    await db(() => w.c.query('DELETE FROM journal_lines WHERE journal_id = $1', [id]));
    const r = await db(() => w.c.query('DELETE FROM journals WHERE id = $1 RETURNING narration', [id]));
    if (!r.rowCount) throw notFound();
    await core.audit(w.c, req, 'journal.delete-draft', `journal:${id}`, { narration: r.rows[0].narration });
    return { deleted: true };
  }));

  app.post('/api/v1/accounting/journals/:id/actions/post', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.post');
    const r = await postJournal(core, w, req, idParam(req));
    if (r.state === 'pending_approval') reply.code(202);
    return r;
  }));

  app.post('/api/v1/accounting/journals/:id/actions/recall', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.create');
    const id = idParam(req);
    const j = (await w.c.query<{ state: string; created_by: string; approval_request_id: string | null }>('SELECT state, created_by, approval_request_id FROM journals WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!j) throw notFound();
    if (j.state !== 'pending_approval') throw domain('journal_not_pending', 'Only a journal waiting for approval can be recalled');
    if (j.created_by !== w.scope.userId) throw new Problem(403, 'forbidden', 'Only the maker can recall a journal');
    const a = (await w.c.query<{ state: string; expired: boolean }>('SELECT state, expires_at <= now() AS expired FROM approval_requests WHERE id = $1', [j.approval_request_id])).rows[0];
    if (a && a.state === 'pending' && !a.expired) throw domain('approval_pending', 'The approval is still open; ask the approver to reject it first');
    await w.c.query('SELECT ledger_recall($1)', [id]);
    await core.audit(w.c, req, 'journal.recalled', `journal:${id}`, { approvalState: a?.state ?? null, expired: a?.expired ?? null });
    return { id, state: 'draft' };
  }));

  const reverse = async (w: WorkCtx, id: string, b: Record<string, unknown>) => {
    const reason = str(b.reason, 'reason', { max: 300, min: 3 });
    const on = optDate(b.date, 'date');
    const rid = (await db(() => w.c.query<{ r: string }>('SELECT ledger_reverse($1, $2, $3) AS r', [id, on, reason]))).rows[0]!.r;
    const rv = (await w.c.query<{ voucher_no: string; total_base: string }>('SELECT voucher_no, total_base::text AS total_base FROM journals WHERE id = $1', [rid])).rows[0]!;
    return { reversalId: rid, voucherNo: rv.voucher_no, totalBase: rv.total_base, reason };
  };

  app.post('/api/v1/accounting/journals/:id/actions/reverse', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.reverse');
    const id = idParam(req);
    // S220: a stock document's journal is reversed together with its stock movements, in Inventory
    const src = (await w.c.query<{ source_type: string }>('SELECT source_type FROM journals WHERE id = $1', [id])).rows[0];
    if (src?.source_type === 'inventory') throw domain('engine_journal', 'Journals created by another module are corrected in that module', 'Reverse the stock document in Inventory');
    // S230: business postings (purchase, sales, cash, manufacturing) are reversed through their own document
    if (src?.source_type === 'posting') throw domain('engine_journal', 'Journals created by another module are corrected in that module', 'Reverse the source document');
    const b = body(req);
    // S290: at or above the approval threshold a reversal needs an independent approver (ledger_reverse enforces it)
    if ((await reversalNeedsApproval(w.c, id)).need) {
      const reason = str(b.reason, 'reason', { max: 300, min: 3 });
      reply.code(202);
      return requestReversal(core, w.c, req, 'ledger.journal-reverse', id, { journalId: id, date: optDate(b.date, 'date'), reason }, 'journal');
    }
    const r = await reverse(w, id, b);
    await core.audit(w.c, req, 'journal.reverse', `journal:${id}`, r);
    await core.audit(w.c, req, 'journal.post', `journal:${r.reversalId}`, { voucherNo: r.voucherNo, reversalOf: id });
    await core.emit(w.c, 'ledger.journal.reversed', { journalId: id, reversalId: r.reversalId });
    return r;
  }));

  /** Amend = reverse the posted journal and open a corrected draft that links back to it. */
  app.post('/api/v1/accounting/journals/:id/actions/amend', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.reverse', 'accounting.journal-vouchers.create');
    const id = idParam(req);
    const orig = (await w.c.query<{ voucher_type: string; source_type: string }>('SELECT voucher_type, source_type FROM journals WHERE id = $1', [id])).rows[0];
    if (!orig) throw notFound();
    if (orig.source_type !== 'manual' && orig.source_type !== 'opening') throw domain('engine_journal', 'Journals created by another module are corrected in that module');
    const r = await reverse(w, id, body(req));
    const draft = (await w.c.query<{ id: string }>(
      `INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, exchange_rate, narration, source_type, amends, created_by)
       SELECT tenant_id, company_id, voucher_type, journal_date, currency, exchange_rate, narration, source_type, id, current_app_user() FROM journals WHERE id = $1 RETURNING id`, [id])).rows[0]!;
    await w.c.query(`INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, party_id, debit, credit, cost_center_id, description, variant_id, quantity)
      SELECT tenant_id, company_id, $2, line_no, account_id, party_id, debit, credit, cost_center_id, description, variant_id, quantity FROM journal_lines WHERE journal_id = $1 AND NOT is_system`, [id, draft.id]);
    await w.c.query(`INSERT INTO journal_line_dimensions (tenant_id, company_id, line_id, type_id, value_id)
      SELECT d.tenant_id, d.company_id, nl.id, d.type_id, d.value_id FROM journal_line_dimensions d JOIN journal_lines ol ON ol.id = d.line_id AND ol.journal_id = $1
        JOIN journal_lines nl ON nl.journal_id = $2 AND nl.line_no = ol.line_no`, [id, draft.id]);
    await core.audit(w.c, req, 'journal.amend', `journal:${id}`, { ...r, draftId: draft.id });
    await core.audit(w.c, req, 'journal.create', `journal:${draft.id}`, { amends: id });
    await core.emit(w.c, 'ledger.journal.reversed', { journalId: id, reversalId: r.reversalId });
    reply.code(201);
    return { ...r, draftId: draft.id };
  }));

  /**
   * Opening balances: an OB journal in base currency; any difference goes to the opening balance equity
   * account. Inventory opening stock comes from S220 (inventory accounts are engine-only).
   */
  app.post('/api/v1/accounting/opening-balances', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.create', 'accounting.journal-vouchers.post');
    const b = body(req);
    const key = req.headers['idempotency-key'];
    const idempotencyKey = typeof key === 'string' ? str(key, 'Idempotency-Key', { max: 100, min: 8, pattern: /^[\w-]{8,100}$/ }) : null;
    const base = await baseCurrency(w.c);
    const j = await parseJournal(w.c, { ...b, currency: base.base_currency, narration: b.narration ?? 'Opening balances' }, { voucherType: 'OB', sourceType: 'opening', idempotencyKey });
    const t = totals(j.lines, base.decimals);
    if (!t.balanced) {
      const obe = (await w.c.query<{ id: string }>("SELECT id FROM accounts WHERE system_role = 'opening_balance_equity' AND state = 'active'")).rows[0];
      if (!obe) throw domain('no_opening_equity_account', 'Set up an opening balance equity account first');
      const d = toUnits(t.debit, base.decimals) - toUnits(t.credit, base.decimals);
      j.lines.push({ accountId: obe.id, partyId: null, costCenterId: null, description: 'Opening balance difference', variantId: null, quantity: null, dimensions: {},
        debit: d < 0n ? fromUnits(-d, base.decimals) : '0', credit: d > 0n ? fromUnits(d, base.decimals) : '0' });
    }
    const created = await createJournal(w.c, j);
    if (created.replay) {
      const st = (await w.c.query('SELECT state, voucher_no AS "voucherNo", total_base::text AS "totalBase" FROM journals WHERE id = $1', [created.id])).rows[0];
      return { id: created.id, replay: true, ...st };
    }
    await core.audit(w.c, req, 'journal.create', `journal:${created.id}`, { opening: true, lines: j.lines.length });
    const r = await postJournal(core, w, req, created.id);
    reply.code(r.state === 'posted' ? 201 : 202);
    return { id: created.id, replay: false, ...r };
  }));

  // ---- reports ---------------------------------------------------------------------------------------
  /** Account ledger in base currency with opening balance and running balance (debit positive). */
  app.get('/api/v1/accounting/general-ledger', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.general-ledger.read');
    const q = query(req);
    const account = uuid(q.accountId, 'accountId');
    const from = optDate(q.from, 'from'); const to = optDate(q.to, 'to');
    const party = optUuid(q.partyId, 'partyId'); const cc = optUuid(q.costCenterId, 'costCenterId');
    const { limit, offset } = paging(q, 100, 500);
    const acc = (await w.c.query(`SELECT ${ACCOUNT} FROM accounts a WHERE a.id = $1`, [account])).rows[0];
    if (!acc) throw notFound();
    const LINE = `j.id AS "journalId", j.journal_date AS "date", j.voucher_no AS "voucherNo", j.narration, l.line_no AS "lineNo", l.description,
                p.name AS "partyName", cc.code AS "costCenter", j.currency, l.debit::text AS debit, l.credit::text AS credit,
                l.debit_base AS db, l.credit_base AS cb, j.state
           FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
           LEFT JOIN parties p ON p.tenant_id = l.tenant_id AND p.id = l.party_id
           LEFT JOIN cost_centers cc ON cc.tenant_id = l.tenant_id AND cc.id = l.cost_center_id`;
    // explicit tenant/company match: the RLS rule in a form the indexes can use
    const scope = `l.tenant_id = current_tenant() AND l.company_id = current_company() AND l.account_id = $1
            AND j.company_id = current_company() AND j.state IN ('posted', 'reversed')`;
    type Sum = { opening: string; debit: string; credit: string; n: string };
    let sum: Sum;
    let rows: Record<string, unknown>[];
    if (!party && !cc) {
      // Totals come from the daily balances; only the days that hold the requested page are read line by line.
      sum = (await w.c.query<Sum>(
        `SELECT coalesce(sum(debit_base - credit_base) FILTER (WHERE journal_date < $2), 0)::text AS opening,
                coalesce(sum(debit_base) FILTER (WHERE $2::date IS NULL OR journal_date >= $2), 0)::text AS debit,
                coalesce(sum(credit_base) FILTER (WHERE $2::date IS NULL OR journal_date >= $2), 0)::text AS credit,
                coalesce(sum(line_count) FILTER (WHERE $2::date IS NULL OR journal_date >= $2), 0)::text AS n
           FROM account_daily_balances WHERE account_id = $1 AND ($3::date IS NULL OR journal_date <= $3)`, [account, from, to])).rows[0]!;
      rows = (await w.c.query(
        `WITH days AS (
           SELECT journal_date, line_count, sum(line_count) OVER w - line_count AS lines_before,
                  sum(debit_base - credit_base) OVER w - (debit_base - credit_base) AS balance_before
             FROM account_daily_balances WHERE account_id = $1 AND ($3::date IS NULL OR journal_date <= $3) WINDOW w AS (ORDER BY journal_date)),
         skipped AS (SELECT coalesce(sum(line_count), 0) AS n FROM days WHERE journal_date < $2),
         page AS MATERIALIZED (
           SELECT d.journal_date, d.lines_before - s.n AS lines_before, d.balance_before FROM days d, skipped s
            WHERE ($2::date IS NULL OR d.journal_date >= $2) AND d.lines_before - s.n < $4::bigint + $5::bigint AND d.lines_before - s.n + d.line_count > $5::bigint),
         x AS (SELECT ${LINE} WHERE ${scope} AND j.tenant_id = current_tenant()
                AND j.journal_date BETWEEN (SELECT min(journal_date) FROM page) AND (SELECT max(journal_date) FROM page))
         SELECT x.*, x.db::text AS "debitBase", x.cb::text AS "creditBase",
                ((SELECT balance_before FROM page ORDER BY journal_date LIMIT 1) + sum(x.db - x.cb) OVER (ORDER BY x."date", x."voucherNo", x."lineNo"))::text AS balance
           FROM x ORDER BY x."date", x."voucherNo", x."lineNo" LIMIT $4 OFFSET greatest($5::bigint - (SELECT min(lines_before) FROM page), 0)`,
        [account, from, to, limit, offset])).rows;
    } else {
      const filter = `${scope} AND ($2::uuid IS NULL OR l.party_id = $2) AND ($3::uuid IS NULL OR l.cost_center_id = $3)
            AND ($5::date IS NULL OR j.journal_date <= $5)`;
      sum = (await w.c.query<Sum>(
        `SELECT coalesce(sum(l.debit_base - l.credit_base) FILTER (WHERE j.journal_date < $4), 0)::text AS opening,
                coalesce(sum(l.debit_base) FILTER (WHERE $4::date IS NULL OR j.journal_date >= $4), 0)::text AS debit,
                coalesce(sum(l.credit_base) FILTER (WHERE $4::date IS NULL OR j.journal_date >= $4), 0)::text AS credit,
                (count(*) FILTER (WHERE $4::date IS NULL OR j.journal_date >= $4))::text AS n
           FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id WHERE ${filter}`, [account, party, cc, from, to])).rows[0]!;
      rows = (await w.c.query(
        `WITH x AS (SELECT ${LINE} WHERE ${filter} AND ($4::date IS NULL OR j.journal_date >= $4))
         SELECT x.*, x.db::text AS "debitBase", x.cb::text AS "creditBase",
                ($6::numeric + sum(x.db - x.cb) OVER (ORDER BY x."date", x."voucherNo", x."lineNo"))::text AS balance
           FROM x ORDER BY x."date", x."voucherNo", x."lineNo" LIMIT $7 OFFSET $8`,
        [account, party, cc, from, to, sum.opening, limit, offset])).rows;
    }
    const closing = fromUnits(toUnits(sum.opening, 4) + toUnits(sum.debit, 4) - toUnits(sum.credit, 4), 4);
    return {
      account: acc, from, to, opening: sum.opening, closing, totalDebit: sum.debit, totalCredit: sum.credit,
      items: rows.map(({ db: _d, cb: _c, ...r }) => r), total: Number(sum.n), limit, offset,
    };
  }));

  /** Trial balance in base currency: opening, period movement and closing per account; must balance. */
  app.get('/api/v1/accounting/trial-balance', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.trial-balance.read');
    const q = query(req);
    const from = optDate(q.from, 'from'); const to = optDate(q.to, 'to');
    const all = q.all === 'true';
    const rows = (await w.c.query(
      `WITH m AS (
         SELECT b.account_id,
                coalesce(sum(b.debit_base - b.credit_base) FILTER (WHERE $1::date IS NOT NULL AND b.journal_date < $1), 0) AS opening,
                coalesce(sum(b.debit_base) FILTER (WHERE $1::date IS NULL OR b.journal_date >= $1), 0) AS debit,
                coalesce(sum(b.credit_base) FILTER (WHERE $1::date IS NULL OR b.journal_date >= $1), 0) AS credit
           FROM account_daily_balances b WHERE $2::date IS NULL OR b.journal_date <= $2
          GROUP BY b.account_id)
       SELECT a.id, a.code, a.name, a.nature, g.code AS "groupCode", g.name AS "groupName",
              coalesce(m.opening, 0)::text AS opening, coalesce(m.debit, 0)::text AS debit, coalesce(m.credit, 0)::text AS credit,
              (coalesce(m.opening, 0) + coalesce(m.debit, 0) - coalesce(m.credit, 0))::text AS closing
         FROM accounts a JOIN account_groups g ON g.tenant_id = a.tenant_id AND g.id = a.group_id
         LEFT JOIN m ON m.account_id = a.id
        WHERE $3 OR m.account_id IS NOT NULL
        ORDER BY a.code`, [from, to, all])).rows;
    const t = (await w.c.query(
      `SELECT coalesce(sum(debit_base) FILTER (WHERE $1::date IS NULL OR journal_date >= $1), 0)::text AS debit,
              coalesce(sum(credit_base) FILTER (WHERE $1::date IS NULL OR journal_date >= $1), 0)::text AS credit,
              coalesce(sum(debit_base - credit_base), 0)::text AS net
         FROM account_daily_balances WHERE $2::date IS NULL OR journal_date <= $2`, [from, to])).rows[0];
    const closingDebit = rows.filter((r) => toUnits(r.closing, 4) > 0n).reduce((s, r) => s + toUnits(r.closing, 4), 0n);
    const closingCredit = rows.filter((r) => toUnits(r.closing, 4) < 0n).reduce((s, r) => s - toUnits(r.closing, 4), 0n);
    const base = await baseCurrency(w.c);
    return {
      from, to, currency: base.base_currency, items: rows,
      totals: { debit: t.debit, credit: t.credit, closingDebit: fromUnits(closingDebit, 4), closingCredit: fromUnits(closingCredit, 4) },
      balanced: t.debit === t.credit && toUnits(t.net, 4) === 0n && closingDebit === closingCredit,
    };
  }));

  app.get('/api/v1/accounting/journals/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('accounting.journal-vouchers.read');
    return { items: await history(w, `journal:${idParam(req)}`) };
  }));
}
