import type pg from 'pg';
import { moduleOfPermission, moduleSpec } from '../../lib/permissions.ts';

/** Enabled modules of the current tenant, core modules always included. */
export async function loadEntitlements(c: pg.PoolClient): Promise<Set<string>> {
  const r = await c.query<{ module_id: string }>('SELECT module_id FROM module_entitlements WHERE enabled');
  return new Set([...moduleSpec.core, ...r.rows.map((x) => x.module_id)]);
}

/** A permission is usable only when its module is entitled (unknown prefixes are not module-bound). */
export function isEntitled(entitled: ReadonlySet<string>, permission: string): boolean {
  if (permission === '*') return true;
  const m = moduleOfPermission(permission);
  if (!m) return true;
  if (moduleSpec.platformOnly.includes(m)) return false;
  return entitled.has(m);
}

/** Dependencies missing for enabling `id` given currently enabled set. */
export function missingDependencies(id: string, enabled: ReadonlySet<string>): string[] {
  return (moduleSpec.dependencies[id] ?? []).filter((d) => !enabled.has(d));
}

/** Enabled modules that depend on `id` (blocks disabling). */
export function enabledDependents(id: string, enabled: ReadonlySet<string>): string[] {
  return Object.entries(moduleSpec.dependencies).filter(([m, deps]) => enabled.has(m) && deps.includes(id)).map(([m]) => m);
}

/** Transitive closure check: every dependency of every module in the set is in the set. */
export function closureErrors(set: ReadonlySet<string>): string[] {
  const errs: string[] = [];
  for (const m of set) for (const d of moduleSpec.dependencies[m] ?? []) if (!set.has(d) && !moduleSpec.core.includes(d)) errs.push(`${m} needs ${d}`);
  return errs;
}

export function hasCycle(deps: Record<string, string[]> = moduleSpec.dependencies): boolean {
  const state = new Map<string, number>();
  const visit = (n: string): boolean => {
    if (state.get(n) === 1) return true;
    if (state.get(n) === 2) return false;
    state.set(n, 1);
    for (const d of deps[n] ?? []) if (visit(d)) return true;
    state.set(n, 2);
    return false;
  };
  return Object.keys(deps).some(visit);
}
