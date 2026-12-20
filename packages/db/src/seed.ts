import pg from 'pg';
import { readFileSync } from 'node:fs';
import { hashPassword } from './password.ts';
import { applyChartTemplate, createFiscalYear } from './charts.ts';

const TEMPLATES = (JSON.parse(readFileSync(new URL('../../../spec/business-templates.json', import.meta.url), 'utf8')) as { templates: { id: string; modules: string[] }[] }).templates;

/**
 * Synthetic demo data only (see AGENTS.md: no real customer data).
 * Runs on the admin connection; idempotent by natural keys.
 */
export const SEED = {
  tenants: [
    { slug: 'demo-distribution', name: 'Demo Distribution Group', companies: [
      { code: 'DDL', legal_name: 'Demo Distribution Ltd', template: 'distribution', branches: [['DHK', 'Dhaka HQ'], ['CTG', 'Chattogram Depot']] },
      { code: 'DMF', legal_name: 'Demo Manufacturing Ltd', template: 'manufacturing', branches: [['GZP', 'Gazipur Factory']] },
    ] },
    { slug: 'sample-retail', name: 'Sample Retail Co', companies: [
      { code: 'SRC', legal_name: 'Sample Retail Company', template: 'retail', branches: [['MIR', 'Mirpur Outlet']] },
    ] },
  ],
  roles: [
    { code: 'owner', name: 'Owner', privileged: true, permissions: ['*'] },
    { code: 'admin', name: 'Administrator', privileged: true, permissions: ['command-center.*', 'organization.*', 'access.*', 'addons.*', 'documents.*', 'finance-controls.thresholds.approve'] },
    { code: 'accountant', name: 'Accountant', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.finance-dashboard.read', 'command-center.approvals-inbox.read', 'accounting.*', 'treasury.*', 'invoicing.*', 'reports.*', 'organization.parties.read', 'organization.cost-centers.*', 'catalog.products.read', 'catalog.services.read', 'catalog.tax-categories.read',
      'purchase.purchase-orders.read', 'purchase.goods-receipts.read', 'purchase.supplier-bills.read', 'purchase.supplier-bills.manage', 'purchase.three-way-matching.read',
      'purchase.purchase-returns.read', 'sales.sales-orders.read', 'sales.delivery-orders.read', 'sales.returns.read'] },
    // S290: proposes threshold changes; a different controller, the owner or an admin approves them
    { code: 'finance_controller', name: 'Finance controller', privileged: true, permissions: ['command-center.executive-overview.read', 'command-center.finance-dashboard.read', 'command-center.approvals-inbox.read',
      'accounting.*', 'reports.*', 'inventory.valuation.read', 'inventory.stock-ledger.read', 'inventory.adjustments.read', 'inventory.adjustments.approve', 'finance-controls.thresholds.propose', 'finance-controls.thresholds.approve'] },
    { code: 'catalog_manager', name: 'Catalog manager', privileged: false, permissions: ['command-center.executive-overview.read', 'catalog.*', 'organization.parties.*'] },
    { code: 'viewer', name: 'Viewer', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.personal-workspace.read'] },
    // S220: runs the warehouse; cannot approve its own stock adjustments or change valuation settings
    { code: 'storekeeper', name: 'Storekeeper', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.approvals-inbox.read',
      'inventory.warehouses.read', 'inventory.stock-ledger.read', 'inventory.availability.read', 'inventory.reservations.read', 'inventory.reservations.manage',
      'inventory.transfers.read', 'inventory.transfers.manage', 'inventory.adjustments.read', 'inventory.adjustments.manage', 'inventory.valuation.read',
      'catalog.products.read', 'purchase.purchase-orders.read', 'purchase.goods-receipts.read', 'purchase.goods-receipts.manage',
      'sales.sales-orders.read', 'sales.delivery-orders.read', 'sales.delivery-orders.manage'] },
    // S300/S310: prepare purchase and sales documents; a different user (owner) approves the orders
    { code: 'purchaser', name: 'Purchase officer', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.approvals-inbox.read',
      'purchase.suppliers.read', 'purchase.purchase-orders.read', 'purchase.purchase-orders.manage', 'purchase.goods-receipts.read', 'purchase.supplier-bills.read',
      'purchase.purchase-returns.read', 'purchase.purchase-returns.manage', 'purchase.three-way-matching.read', 'catalog.products.read', 'organization.parties.read',
      'inventory.availability.read', 'inventory.warehouses.read'] },
    { code: 'sales_officer', name: 'Sales officer', privileged: false, permissions: ['command-center.executive-overview.read', 'command-center.approvals-inbox.read',
      'sales.sales-orders.read', 'sales.sales-orders.manage', 'sales.delivery-orders.read', 'sales.returns.read', 'sales.returns.manage', 'invoicing.sales-invoices.read',
      'catalog.products.read', 'catalog.price-lists.read', 'organization.parties.read', 'inventory.availability.read', 'inventory.warehouses.read'] },
  ],
  users: [
    { email: 'owner@demo.example', name: 'Demo Owner', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'owner' },
      { tenant: 'sample-retail', companies: ['SRC'], role: 'accountant' },
    ] },
    { email: 'viewer@demo.example', name: 'Demo Viewer', grants: [
      { tenant: 'demo-distribution', companies: ['DDL'], role: 'viewer' },
    ] },
    { email: 'retail@demo.example', name: 'Retail Owner', grants: [
      { tenant: 'sample-retail', companies: ['SRC'], role: 'owner' },
    ] },
    { email: 'accountant@demo.example', name: 'Demo Accountant', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'accountant' },
    ] },
    { email: 'admin@demo.example', name: 'Demo Admin', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'admin' },
    ] },
    { email: 'finance@demo.example', name: 'Demo Finance Controller', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'finance_controller' },
    ] },
    { email: 'storekeeper@demo.example', name: 'Demo Storekeeper', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'storekeeper' },
    ] },
    { email: 'purchaser@demo.example', name: 'Demo Purchase Officer', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'purchaser' },
    ] },
    { email: 'sales@demo.example', name: 'Demo Sales Officer', grants: [
      { tenant: 'demo-distribution', companies: ['DDL', 'DMF'], role: 'sales_officer' },
    ] },
  ],
  /** Maker-checker policies (S140): who may approve which privileged action. */
  approvalPolicies: [
    { kind: 'access.invitation', approver: 'access.invitations.approve', required: 1 },
    { kind: 'access.role-grant', approver: 'access.roles.approve', required: 1 },
    { kind: 'ledger.journal-post', approver: 'accounting.journal-vouchers.approve', required: 1 },
    { kind: 'inventory.adjustment-post', approver: 'inventory.adjustments.approve', required: 1 },
    // S290: large reversals and threshold changes (also inserted for existing tenants by 0011)
    { kind: 'ledger.journal-reverse', approver: 'accounting.journal-vouchers.approve', required: 1 },
    { kind: 'inventory.adjustment-reverse', approver: 'inventory.adjustments.approve', required: 1 },
    { kind: 'posting.reverse', approver: 'accounting.journal-vouchers.approve', required: 1 },
    { kind: 'finance.threshold-change', approver: 'finance-controls.thresholds.approve', required: 1 },
  ],
} as const;

export async function seed(adminUrl: string, password: string): Promise<void> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    const one = async <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => (await c.query<T>(sql, params)).rows[0]!;
    const userIds = new Map<string, string>();
    for (const u of SEED.users) {
      const row = await one<{ id: string }>(
        `INSERT INTO app.users(email, display_name, password_hash) VALUES ($1,$2,$3)
         ON CONFLICT (lower(email)) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
        [u.email, u.name, await hashPassword(password)]);
      userIds.set(u.email, row.id);
    }
    for (const t of SEED.tenants) {
      const tenant = await one<{ id: string }>(
        // MFA enforcement is off in the synthetic dev seed so a fresh checkout can sign in; tests turn it on.
        `INSERT INTO app.tenants(slug, name, enforce_mfa_privileged) VALUES ($1,$2,false) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [t.slug, t.name]);
      const companyIds = new Map<string, string>();
      for (const co of t.companies) {
        const row = await one<{ id: string }>(
          `INSERT INTO app.companies(tenant_id, code, legal_name, business_template) VALUES ($1,$2,$3,$4)
           ON CONFLICT (tenant_id, code) DO UPDATE SET legal_name = EXCLUDED.legal_name RETURNING id`, [tenant.id, co.code, co.legal_name, co.template]);
        const tpl = TEMPLATES.find((x) => x.id === co.template);
        for (const m of tpl?.modules ?? []) {
          await c.query('INSERT INTO app.module_entitlements(tenant_id, module_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tenant.id, m]);
        }
        companyIds.set(co.code, row.id);
        for (const [code, name] of co.branches) {
          await c.query(`INSERT INTO app.branches(tenant_id, company_id, code, name) VALUES ($1,$2,$3,$4)
            ON CONFLICT (tenant_id, company_id, code) DO NOTHING`, [tenant.id, row.id, code, name]);
        }
      }
      const roleIds = new Map<string, string>();
      for (const r of SEED.roles) {
        const row = await one<{ id: string }>(
          `INSERT INTO app.roles(tenant_id, code, name, is_privileged) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name, is_privileged = EXCLUDED.is_privileged RETURNING id`,
          [tenant.id, r.code, r.name, r.privileged]);
        roleIds.set(r.code, row.id);
        for (const perm of r.permissions) {
          await c.query(`INSERT INTO app.role_permissions(tenant_id, role_id, permission) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [tenant.id, row.id, perm]);
        }
      }
      for (const p of SEED.approvalPolicies) {
        await c.query(`INSERT INTO app.approval_policies(tenant_id, kind, approver_permission, required_approvals) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [tenant.id, p.kind, p.approver, p.required]);
      }
      for (const u of SEED.users) {
        for (const g of u.grants) {
          if (g.tenant !== t.slug) continue;
          const m = await one<{ id: string }>(
            `INSERT INTO app.memberships(tenant_id, user_id) VALUES ($1,$2)
             ON CONFLICT (tenant_id, user_id) DO UPDATE SET state = 'active' RETURNING id`, [tenant.id, userIds.get(u.email)]);
          for (const code of g.companies) {
            await c.query(`INSERT INTO app.membership_scopes(tenant_id, membership_id, company_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
              [tenant.id, m.id, companyIds.get(code)]);
          }
          await c.query(`INSERT INTO app.role_assignments(tenant_id, membership_id, role_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [tenant.id, m.id, roleIds.get(g.role)]);
        }
      }
      for (const [code, id] of companyIds) await seedBusiness(c, tenant.id, code, id);
      for (const [code, id] of companyIds) await seedInventory(c, tenant.id, code, id);
      for (const [, id] of companyIds) await seedTrade(c, tenant.id, id);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}

/**
 * S200/S210 synthetic master data and accounting setup per company: units, categories, brands,
 * products, parties, tax codes, a price list, chart of accounts, fiscal year FY2026-27, cost centers.
 * Idempotent: skipped for a company that already has accounts.
 */
async function seedBusiness(c: pg.Client, tenantId: string, companyCode: string, companyId: string) {
  if ((await c.query('SELECT 1 FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [tenantId, companyId])).rowCount) return;
  const id = async (sql: string, params: unknown[]) => (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  // tenant-level master (once per tenant)
  const uom = async (code: string, name: string, dim: string, dec: number) => id(
    `INSERT INTO app.uoms (tenant_id, code, name, dimension, decimals) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [tenantId, code, name, dim, dec]);
  const pcs = await uom('PCS', 'Piece', 'count', 0);
  const ctn = await uom('CTN', 'Carton', 'count', 0);
  const kg = await uom('KG', 'Kilogram', 'weight', 3);
  const g = await uom('G', 'Gram', 'weight', 0);
  await uom('L', 'Litre', 'volume', 3);
  await uom('ML', 'Millilitre', 'volume', 0);
  await uom('HR', 'Hour', 'time', 2);
  await c.query(`INSERT INTO app.uom_conversions (tenant_id, from_uom_id, to_uom_id, factor) VALUES ($1,$2,$3,1000) ON CONFLICT DO NOTHING`, [tenantId, kg, g]);
  const cat = await id(`INSERT INTO app.product_categories (tenant_id, code, name) VALUES ($1,'FRAG','Fragrances')
    ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [tenantId]);
  const brand = await id(`INSERT INTO app.brands (tenant_id, code, name) VALUES ($1,'NOVA','Nova Labs (synthetic)')
    ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [tenantId]);
  const product = async (code: string, name: string, kind: string, base: string, track: boolean) => {
    const pid = await id(`INSERT INTO app.products (tenant_id, code, name, kind, category_id, brand_id, base_uom_id, track_inventory)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [tenantId, code, name, kind, kind === 'goods' ? cat : null, kind === 'goods' ? brand : null, base, track]);
    await c.query(`INSERT INTO app.product_variants (tenant_id, product_id, sku, name, is_default) VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`, [tenantId, pid, code, name]);
    return pid;
  };
  const edp = await product('P-1001', 'Sample Eau de Parfum 100 ml', 'goods', pcs, true);
  await product('P-1002', 'Sample Body Spray 150 ml', 'goods', pcs, true);
  await product('S-2001', 'Gift wrapping service', 'service', pcs, false);
  await c.query(`INSERT INTO app.uom_conversions (tenant_id, product_id, from_uom_id, to_uom_id, factor) VALUES ($1,$2,$3,$4,12) ON CONFLICT DO NOTHING`, [tenantId, edp, ctn, pcs]);
  const party = async (code: string, name: string, cust: boolean, supp: boolean) => id(
    `INSERT INTO app.parties (tenant_id, code, name, is_customer, is_supplier) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [tenantId, code, name, cust, supp]);
  const cust = await party('C-0001', 'Alpha Traders (synthetic)', true, false);
  const supp = await party('V-0001', 'Beta Imports (synthetic)', false, true);

  // company-level setup
  await applyChartTemplate(c, tenantId, companyId, 'bd-trading');
  await createFiscalYear(c, tenantId, companyId, 2026, 7);
  const acc = async (code: string) => id('SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = $3', [tenantId, companyId, code]);
  await c.query(`INSERT INTO app.party_companies (tenant_id, company_id, party_id, receivable_account_id, credit_limit, payment_terms_days) VALUES ($1,$2,$3,$4,500000,30)`,
    [tenantId, companyId, cust, await acc('1130')]);
  await c.query(`INSERT INTO app.party_companies (tenant_id, company_id, party_id, payable_account_id, payment_terms_days) VALUES ($1,$2,$3,$4,45)`,
    [tenantId, companyId, supp, await acc('2110')]);
  for (const [code, name] of [['HQ', 'Head office'], ['SALES', 'Sales team']]) {
    await c.query('INSERT INTO app.cost_centers (tenant_id, company_id, code, name) VALUES ($1,$2,$3,$4)', [tenantId, companyId, code, name]);
  }
  const vat = await id(`INSERT INTO app.tax_codes (tenant_id, company_id, code, name, tax_kind) VALUES ($1,$2,'VAT15','VAT 15%','vat') RETURNING id`, [tenantId, companyId]);
  await c.query(`INSERT INTO app.tax_rates (tenant_id, company_id, tax_code_id, rate_percent, effective_from) VALUES ($1,$2,$3,15,'2019-07-01')`, [tenantId, companyId, vat]);
  await c.query(`INSERT INTO app.tax_codes (tenant_id, company_id, code, name, tax_kind) VALUES ($1,$2,'EXEMPT','Exempt','exempt')`, [tenantId, companyId]);
  await c.query(`INSERT INTO app.product_companies (tenant_id, company_id, product_id, sales_tax_code_id, purchase_tax_code_id, income_account_id, inventory_account_id, cogs_account_id)
    SELECT $1, $2, p.id, $3, $3, $4, $5, $6 FROM app.products p WHERE p.tenant_id = $1 AND p.kind = 'goods'`,
    [tenantId, companyId, vat, await acc('4100'), await acc('1140'), await acc('5100')]);
  const pl = await id(`INSERT INTO app.price_lists (tenant_id, company_id, code, name, list_type, currency) VALUES ($1,$2,'RETAIL','Retail price list','sales','BDT') RETURNING id`, [tenantId, companyId]);
  await c.query(`INSERT INTO app.price_list_items (tenant_id, company_id, price_list_id, variant_id, uom_id, min_qty, unit_price, valid_from)
    SELECT $1, $2, $3, v.id, $4, 1, 2450.00, '2026-07-01' FROM app.product_variants v WHERE v.tenant_id = $1 AND v.sku = 'P-1001'`, [tenantId, companyId, pl, pcs]);
  if (companyCode === 'DDL') {
    await c.query('UPDATE app.companies SET journal_approval_threshold = 100000 WHERE id = $1', [companyId]);
    await c.query(`INSERT INTO app.exchange_rates (tenant_id, company_id, currency, rate_date, rate, source) VALUES ($1,$2,'USD','2026-07-01',120.5,'synthetic')`, [tenantId, companyId]);
  }
  void g;
}

/**
 * S220 synthetic inventory setup per company: an adjustment account (added to charts created before S220),
 * inventory settings and warehouses. Idempotent: skipped for a company that already has settings.
 */
async function seedInventory(c: pg.Client, tenantId: string, companyCode: string, companyId: string) {
  if ((await c.query('SELECT 1 FROM app.inventory_settings WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId])).rowCount) return;
  const group = (await c.query<{ id: string }>("SELECT id FROM app.account_groups WHERE tenant_id = $1 AND company_id = $2 AND code = '5000'", [tenantId, companyId])).rows[0];
  if (!group) return;
  await c.query(`INSERT INTO app.accounts (tenant_id, company_id, group_id, code, name, nature) VALUES ($1,$2,$3,'5200','Inventory adjustments and shrinkage','expense')
    ON CONFLICT (tenant_id, company_id, code) DO NOTHING`, [tenantId, companyId, group.id]);
  const adj = (await c.query<{ id: string }>("SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = '5200'", [tenantId, companyId])).rows[0]!.id;
  // DDL: every adjustment worth 50,000 or more needs an independent approver
  await c.query('INSERT INTO app.inventory_settings (tenant_id, company_id, adjustment_account_id, adjustment_approval_threshold) VALUES ($1,$2,$3,$4)',
    [tenantId, companyId, adj, companyCode === 'DDL' ? 50000 : null]);
  const warehouses: Record<string, [string, string, string | null][]> = {
    DDL: [['MAIN', 'Dhaka main warehouse', 'DHK'], ['CTG', 'Chattogram depot', 'CTG']],
    DMF: [['RM', 'Raw material store', 'GZP'], ['FG', 'Finished goods store', 'GZP']],
    SRC: [['SHOP', 'Mirpur outlet stock room', 'MIR']],
  };
  for (const [code, name, branch] of warehouses[companyCode] ?? [['MAIN', 'Main warehouse', null]]) {
    await c.query(`INSERT INTO app.warehouses (tenant_id, company_id, code, name, branch_id)
      VALUES ($1,$2,$3,$4,(SELECT id FROM app.branches WHERE tenant_id = $1 AND company_id = $2 AND code = $5))`, [tenantId, companyId, code, name, branch]);
  }
}

/** S300/S310 account mapping per company (GRNI, input/output VAT, purchase variance). Idempotent. */
async function seedTrade(c: pg.Client, tenantId: string, companyId: string) {
  await c.query(`INSERT INTO app.trade_settings (tenant_id, company_id, grni_account_id, input_tax_account_id, output_tax_account_id, purchase_variance_account_id)
    SELECT $1, $2, (SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = '2150'),
           (SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = '1150'),
           (SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = '2120'),
           (SELECT id FROM app.accounts WHERE tenant_id = $1 AND company_id = $2 AND code = '5200')
    ON CONFLICT (tenant_id, company_id) DO NOTHING`, [tenantId, companyId]);
}
