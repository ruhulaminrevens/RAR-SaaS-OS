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

const catalogPath = new URL('../../../../spec/module-catalog.json', import.meta.url);
export const catalog: CatalogModule[] = (JSON.parse(readFileSync(catalogPath, 'utf8')) as { modules: CatalogModule[] }).modules;

/** Routes that have a working screen in this build; everything else is shown as planned. */
export const IMPLEMENTED_ROUTES = new Set(['/command-center/executive-overview']);

export interface NavModule { id: string; name: string; route: string; phase: string; items: (CatalogLeaf & { available: boolean })[] }

/** Server-side navigation: only leaves the caller may read are returned. */
export function navigationFor(grants: readonly Grant[], modules: readonly CatalogModule[] = catalog): NavModule[] {
  return modules
    .map((m) => ({
      id: m.id, name: m.name, route: m.route, phase: m.phase,
      items: m.submenus.filter((s) => can(grants, s.permission)).map((s) => ({ ...s, available: IMPLEMENTED_ROUTES.has(s.route) })),
    }))
    .filter((m) => m.items.length > 0);
}
