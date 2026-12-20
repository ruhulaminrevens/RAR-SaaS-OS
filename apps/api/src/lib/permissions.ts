import { readFileSync } from 'node:fs';

export interface Grant { permission: string; effect: 'allow' | 'deny' }

/** Permissions that a tenant role can never hold, even with "*" (platform audience). */
const PLATFORM_ONLY = (p: string) => p.startsWith('platform.') || p === 'organization.tenants-platform-only.read';

function matches(pattern: string, permission: string): boolean {
  if (pattern === '*') return !PLATFORM_ONLY(permission);
  if (pattern.endsWith('.*')) return permission.startsWith(pattern.slice(0, -1));
  return pattern === permission;
}

/** Default deny; explicit deny wins over any allow (docs/SECURITY_AI_POLICY.md). */
export function can(grants: readonly Grant[], permission: string): boolean {
  let allowed = false;
  for (const g of grants) {
    if (!matches(g.permission, permission)) continue;
    if (g.effect === 'deny') return false;
    allowed = true;
  }
  return allowed;
}

export interface CatalogLeaf { label: string; route: string; permission: string }
export interface CatalogModule { id: string; name: string; route: string; phase: string; rule: string; submenus: CatalogLeaf[] }

const specDir = new URL('../../../../spec/', import.meta.url);
const readSpec = <T>(name: string): T => JSON.parse(readFileSync(new URL(name, specDir), 'utf8')) as T;

export const catalog: CatalogModule[] = readSpec<{ modules: CatalogModule[] }>('module-catalog.json').modules;
export const moduleSpec = readSpec<{ core: string[]; platformOnly: string[]; dependencies: Record<string, string[]> }>('module-dependencies.json');
export const templates = readSpec<{ templates: { id: string; name: string; description: string; modules: string[] }[] }>('business-templates.json').templates;

/** permission prefix (route slug) -> module id, e.g. "accounting" -> "M11" */
export const moduleBySlug = new Map(catalog.map((m) => [m.route.slice(1), m.id]));
export const moduleOfPermission = (p: string) => moduleBySlug.get(p.split('.')[0] ?? '');

/** Routes that have a working screen in this build; everything else is shown as planned. */
export const IMPLEMENTED_ROUTES = new Set([
  '/command-center/executive-overview',
  '/command-center/approvals-inbox',
  '/command-center/alerts',
  '/organization/legal-entities',
  '/organization/branches',
  '/organization/business-templates',
  '/access/users',
  '/access/invitations',
  '/access/sessions',
  '/access/mfa',
  '/access/access-review',
  '/addons/module-catalog',
  '/documents/media-library',
  // S200 business master data
  '/organization/parties',
  '/organization/cost-centers',
  '/catalog/products',
  '/catalog/services',
  '/catalog/categories',
  '/catalog/brands',
  '/catalog/variants',
  '/catalog/sku-and-barcodes',
  '/catalog/units-and-conversions',
  '/catalog/tax-categories',
  '/catalog/price-lists',
  '/catalog/import',
  // S210 accounting core
  '/accounting/chart-of-accounts',
  '/accounting/fiscal-periods',
  '/accounting/journal-vouchers',
  '/accounting/opening-balances',
  '/accounting/general-ledger',
  '/accounting/trial-balance',
  '/accounting/exchange-rates',
  '/accounting/closing',
  // S220 inventory engine
  '/inventory/warehouses',
  '/inventory/stock-ledger',
  '/inventory/availability',
  '/inventory/reservations',
  '/inventory/transfers',
  '/inventory/adjustments',
  '/inventory/valuation',
  // S300 purchase and S310 sales
  '/purchase/purchase-orders',
  '/purchase/goods-receipts',
  '/purchase/supplier-bills',
  '/purchase/purchase-returns',
  '/purchase/three-way-matching',
  '/sales/sales-orders',
  '/sales/delivery-orders',
  '/sales/returns',
  '/invoicing/sales-invoices',
]);

export interface NavModule { id: string; name: string; route: string; phase: string; items: (CatalogLeaf & { available: boolean })[] }

/** Server-side navigation: only entitled modules and leaves the caller may read. */
export function navigationFor(grants: readonly Grant[], entitled: ReadonlySet<string> | null = null, modules: readonly CatalogModule[] = catalog): NavModule[] {
  return modules
    .filter((m) => entitled === null || entitled.has(m.id))
    .map((m) => ({
      id: m.id, name: m.name, route: m.route, phase: m.phase,
      items: m.submenus.filter((s) => can(grants, s.permission)).map((s) => ({ ...s, available: IMPLEMENTED_ROUTES.has(s.route) })),
    }))
    .filter((m) => m.items.length > 0);
}
