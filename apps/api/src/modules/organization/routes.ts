// Organization module (S130): company settings with optimistic locking, branches,
// business templates and module entitlements with dependency validation.
import type { FastifyInstance } from 'fastify';
import type { Core } from '../../core/core.ts';
import { catalog, moduleSpec, templates } from '../../lib/permissions.ts';
import { Problem, domain, fromDb, invalid, notFound, stale } from '../../lib/problem.ts';
import { int, optStr, str } from '../../lib/validate.ts';
import { closureErrors, enabledDependents, missingDependencies } from './entitlements.ts';

const SETTINGS = `code, legal_name AS "legalName", trade_name AS "tradeName", base_currency AS "baseCurrency", timezone,
  fiscal_year_start_month AS "fiscalYearStartMonth", locale, tax_id AS "taxId", address, business_template AS "businessTemplate",
  state, version, updated_at AS "updatedAt"`;
const TIMEZONES = new Set(Intl.supportedValuesOf('timeZone'));

export async function organizationModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/company/settings', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('organization.legal-entities.read');
    const r = (await w.c.query(`SELECT ${SETTINGS} FROM companies WHERE id = current_company()`)).rows[0];
    reply.header('etag', `"${r.version}"`);
    return { ...r, canEdit: w.can('organization.legal-entities.edit') };
  }));

  app.patch('/api/v1/company/settings', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('organization.legal-entities.edit');
    const ifMatch = String(req.headers['if-match'] ?? '').replace(/"/g, '');
    if (!/^\d+$/.test(ifMatch)) throw new Problem(428, 'if_match_required', 'If-Match header with the record version is required');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    if ('legalName' in b) fields.legal_name = str(b.legalName, 'legalName', { max: 200 });
    if ('tradeName' in b) fields.trade_name = optStr(b.tradeName, 'tradeName', { max: 200 });
    if ('baseCurrency' in b) fields.base_currency = str(b.baseCurrency, 'baseCurrency', { max: 3, pattern: /^[A-Z]{3}$/ });
    if ('timezone' in b) { const tz = str(b.timezone, 'timezone', { max: 64 }); if (!TIMEZONES.has(tz)) throw invalid('timezone is not valid'); fields.timezone = tz; }
    if ('fiscalYearStartMonth' in b) fields.fiscal_year_start_month = int(b.fiscalYearStartMonth, 'fiscalYearStartMonth', 1, 12);
    if ('locale' in b) { if (b.locale !== 'en' && b.locale !== 'bn') throw invalid('locale must be en or bn'); fields.locale = b.locale; }
    if ('taxId' in b) fields.tax_id = optStr(b.taxId, 'taxId', { max: 30, pattern: /^[0-9A-Za-z-]{4,30}$/ });
    if ('address' in b) fields.address = optStr(b.address, 'address', { max: 500 });
    const keys = Object.keys(fields);
    if (keys.length === 0) throw invalid('Nothing to change');
    const before = (await w.c.query(`SELECT ${SETTINGS} FROM companies WHERE id = current_company()`)).rows[0];
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    // base currency is locked by the database once journals are posted (S210 BASE_CURRENCY_LOCKED)
    const r = (await w.c.query(
      `UPDATE companies SET ${sets}, version = version + 1, updated_at = now(), updated_by = current_app_user()
        WHERE id = current_company() AND version = $1 RETURNING ${SETTINGS}`, [Number(ifMatch), ...keys.map((k) => fields[k])]).catch((e) => { throw fromDb(e) ?? e; })).rows[0];
    if (!r) throw stale();
    const changed = Object.fromEntries(Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(r[k]) && !['version', 'updatedAt'].includes(k)).map((k) => [k, { from: before[k], to: r[k] }]));
    await core.audit(w.c, req, 'company.settings.update', `company:${r.code}`, { changed });
    await core.emit(w.c, 'company.settings.updated', { fields: Object.keys(changed) });
    reply.header('etag', `"${r.version}"`);
    return r;
  }));

  app.get('/api/v1/branches', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.branches.read');
    return { items: (await w.c.query('SELECT id, code, name, state FROM branches ORDER BY code')).rows, canCreate: w.can('organization.branches.create') };
  }));

  app.post('/api/v1/branches', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('organization.branches.create');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const code = str(b.code, 'code', { max: 10, pattern: /^[A-Z0-9-]{2,10}$/ });
    const name = str(b.name, 'name', { max: 100 });
    const r = (await w.c.query(`INSERT INTO branches (tenant_id, company_id, code, name) VALUES (current_tenant(), current_company(), $1, $2)
      ON CONFLICT DO NOTHING RETURNING id, code, name, state`, [code, name])).rows[0];
    if (!r) throw domain('duplicate_code', 'A branch with this code already exists');
    await core.audit(w.c, req, 'branch.create', `branch:${code}`);
    reply.code(201); return r; // sent after COMMIT
  }));

  // ---- templates and modules -------------------------------------------------------------------
  app.get('/api/v1/business-templates', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.business-templates.read');
    const current = (await w.c.query<{ t: string | null }>('SELECT business_template AS t FROM companies WHERE id = current_company()')).rows[0]?.t ?? null;
    return { items: templates.map((t) => ({ ...t, applied: t.id === current })), canApply: w.can('organization.business-templates.apply') };
  }));

  app.post('/api/v1/company/actions/apply-template', async (req) => core.inWorkspace(req, async (w) => {
    w.require('organization.business-templates.apply');
    const id = str((req.body as Record<string, unknown> | undefined)?.template, 'template', { max: 40 });
    const t = templates.find((x) => x.id === id);
    if (!t) throw invalid('Unknown template');
    const target = new Set([...w.entitled, ...t.modules]);
    const errs = closureErrors(target);
    if (errs.length) throw domain('template_incomplete', 'Template is missing dependencies', errs.join('; '));
    const added = t.modules.filter((m) => !w.entitled.has(m));
    for (const m of t.modules) {
      await w.c.query(`INSERT INTO module_entitlements (tenant_id, module_id, enabled, updated_by) VALUES (current_tenant(), $1, true, current_app_user())
        ON CONFLICT (tenant_id, module_id) DO UPDATE SET enabled = true, updated_by = current_app_user(), updated_at = now()`, [m]);
    }
    await w.c.query('UPDATE companies SET business_template = $1, version = version + 1, updated_at = now(), updated_by = current_app_user() WHERE id = current_company()', [t.id]);
    await core.audit(w.c, req, 'company.template.apply', `template:${t.id}`, { added });
    await core.emit(w.c, 'company.template.applied', { template: t.id, added });
    return { template: t.id, enabledModules: added };
  }));

  app.get('/api/v1/modules', async (req) => core.inWorkspace(req, async (w) => {
    w.require('addons.module-catalog.read');
    return {
      canManage: w.can('addons.module-catalog.admin'),
      items: catalog.filter((m) => !moduleSpec.platformOnly.includes(m.id)).map((m) => ({
        id: m.id, name: m.name, phase: m.phase, core: moduleSpec.core.includes(m.id),
        enabled: w.entitled.has(m.id), dependsOn: moduleSpec.dependencies[m.id] ?? [],
        dependents: Object.entries(moduleSpec.dependencies).filter(([, d]) => d.includes(m.id)).map(([x]) => x),
      })),
    };
  }));

  app.post('/api/v1/modules/:id/actions/:verb', async (req) => core.inWorkspace(req, async (w) => {
    w.require('addons.module-catalog.admin');
    const { id, verb } = req.params as { id: string; verb: string };
    if (!/^M\d{2}$/.test(id) || !catalog.some((m) => m.id === id) || moduleSpec.platformOnly.includes(id)) throw notFound();
    if (verb !== 'enable' && verb !== 'disable') throw notFound();
    if (moduleSpec.core.includes(id)) throw domain('core_module', 'Core modules are always on');
    if (verb === 'enable') {
      const missing = missingDependencies(id, w.entitled);
      if (missing.length) throw domain('missing_dependencies', 'Enable the modules this one depends on first', missing.join(', '));
    } else {
      const deps = enabledDependents(id, w.entitled);
      if (deps.length) throw domain('has_dependents', 'Disable the modules that depend on this one first', deps.join(', '));
    }
    await w.c.query(`INSERT INTO module_entitlements (tenant_id, module_id, enabled, updated_by) VALUES (current_tenant(), $1, $2, current_app_user())
      ON CONFLICT (tenant_id, module_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = current_app_user(), updated_at = now()`, [id, verb === 'enable']);
    await core.audit(w.c, req, `module.${verb}`, `module:${id}`);
    await core.emit(w.c, `module.${verb}d`, { module: id });
    return { id, enabled: verb === 'enable' };
  }));
}
