import { readFileSync } from 'node:fs';
import type pg from 'pg';

export interface ChartTemplate {
  id: string; name: string;
  groups: { code: string; name: string; nature: string; parent?: string }[];
  accounts: { code: string; name: string; group: string; control?: string; manual?: boolean; system?: string; costCenter?: boolean; currency?: string }[];
}
export const CHART_TEMPLATES = (JSON.parse(readFileSync(new URL('../../../spec/chart-of-accounts-templates.json', import.meta.url), 'utf8')) as { templates: ChartTemplate[] }).templates;

/**
 * Create a template's groups and accounts for one company. Runs on a connection whose scope
 * (RLS) is that company, or on the admin connection for seeding. Refuses if accounts exist.
 */
export async function applyChartTemplate(c: pg.ClientBase, tenantId: string, companyId: string, templateId: string): Promise<number> {
  const t = CHART_TEMPLATES.find((x) => x.id === templateId);
  if (!t) throw new Error(`unknown chart template ${templateId}`);
  const existing = await c.query('SELECT 1 FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [tenantId, companyId]);
  if (existing.rowCount) throw Object.assign(new Error('CHART_NOT_EMPTY'), { code: 'CHART_NOT_EMPTY' });
  const groups = new Map<string, string>();
  for (const g of t.groups) {
    const r = await c.query<{ id: string }>(
      'INSERT INTO app.account_groups (tenant_id, company_id, code, name, nature, parent_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [tenantId, companyId, g.code, g.name, g.nature, g.parent ? groups.get(g.parent) : null]);
    groups.set(g.code, r.rows[0]!.id);
  }
  for (const a of t.accounts) {
    await c.query(
      `INSERT INTO app.accounts (tenant_id, company_id, group_id, code, name, nature, control_kind, allow_manual, system_role, requires_cost_center, currency)
       VALUES ($1,$2,$3,$4,$5,'asset',$6,$7,$8,$9,$10)`,
      [tenantId, companyId, groups.get(a.group), a.code, a.name, a.control ?? 'none', a.manual ?? true, a.system ?? null, a.costCenter ?? false, a.currency ?? null]);
  }
  return t.accounts.length;
}

/** Fiscal year with monthly periods starting on the first day of `startMonth` in `startYear`. */
export async function createFiscalYear(c: pg.ClientBase, tenantId: string, companyId: string, startYear: number, startMonth: number): Promise<string> {
  const pad = (n: number) => String(n).padStart(2, '0');
  const start = `${startYear}-${pad(startMonth)}-01`;
  const endD = new Date(Date.UTC(startYear + 1, startMonth - 1, 0));
  const end = endD.toISOString().slice(0, 10);
  const code = startMonth === 1 ? `FY${startYear}` : `FY${startYear}-${String(startYear + 1).slice(2)}`;
  const fy = await c.query<{ id: string }>(
    'INSERT INTO app.fiscal_years (tenant_id, company_id, code, start_date, end_date) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [tenantId, companyId, code, start, end]);
  const id = fy.rows[0]!.id;
  for (let i = 0; i < 12; i++) {
    const s = new Date(Date.UTC(startYear, startMonth - 1 + i, 1));
    const e = new Date(Date.UTC(startYear, startMonth + i, 0));
    await c.query('INSERT INTO app.periods (tenant_id, company_id, fiscal_year_id, number, start_date, end_date) VALUES ($1,$2,$3,$4,$5,$6)',
      [tenantId, companyId, id, i + 1, s.toISOString().slice(0, 10), e.toISOString().slice(0, 10)]);
  }
  return id;
}
