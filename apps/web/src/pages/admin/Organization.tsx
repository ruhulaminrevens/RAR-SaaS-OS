// Organization screens (S130): company settings, branches, business templates, module catalog.
import { useEffect, useState, type FormEvent } from 'react';
import { api, apiWithHeaders, ApiError, errorText } from '../../lib/api.ts';
import { useLoad } from '../../lib/useLoad.ts';

interface Settings {
  code: string; legalName: string; tradeName: string | null; baseCurrency: string; timezone: string; fiscalYearStartMonth: number;
  locale: 'en' | 'bn'; taxId: string | null; address: string | null; businessTemplate: string | null; version: number; canEdit: boolean;
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function CompanySettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [etag, setEtag] = useState('');
  const [form, setForm] = useState<Partial<Settings>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try { const r = await apiWithHeaders<Settings>('/company/settings'); setS(r.data); setForm(r.data); setEtag(r.headers.get('etag') ?? ''); }
    catch (e) { setError(errorText(e)); }
  }
  useEffect(() => { void load(); }, []);

  async function save(e: FormEvent) {
    e.preventDefault(); if (!s) return;
    setBusy(true); setError(null); setMsg(null);
    const keys = ['legalName', 'tradeName', 'timezone', 'fiscalYearStartMonth', 'locale', 'taxId', 'address'] as const;
    const body = Object.fromEntries(keys.filter((k) => form[k] !== s[k]).map((k) => [k, form[k] === '' ? null : form[k]]));
    if (Object.keys(body).length === 0) { setBusy(false); setMsg('Nothing changed.'); return; }
    try {
      const r = await apiWithHeaders<Settings>('/company/settings', { method: 'PATCH', body, headers: { 'if-match': etag } });
      setS({ ...r.data, canEdit: s.canEdit }); setForm(r.data); setEtag(r.headers.get('etag') ?? ''); setMsg('Saved.');
    } catch (err) {
      setError(err instanceof ApiError && err.status === 412 ? 'Someone else changed these settings while you were editing. Reload to see their changes.' : errorText(err));
    } finally { setBusy(false); }
  }

  if (!s) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  const ro = !s.canEdit;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setForm((f) => ({ ...f, [k]: v }));
  return (
    <>
      <div className="page-head"><div><h1>Legal entity</h1><p className="muted">{s.code} · base currency {s.baseCurrency} · version {s.version}</p></div></div>
      <form className="panel form-grid" onSubmit={save}>
        <label htmlFor="cs-legal">Legal name</label>
        <input id="cs-legal" disabled={ro} required maxLength={200} value={form.legalName ?? ''} onChange={(e) => set('legalName', e.target.value)} />
        <label htmlFor="cs-trade">Trade name</label>
        <input id="cs-trade" disabled={ro} maxLength={200} value={form.tradeName ?? ''} onChange={(e) => set('tradeName', e.target.value)} />
        <label htmlFor="cs-tax">Tax ID (BIN/TIN)</label>
        <input id="cs-tax" disabled={ro} maxLength={30} value={form.taxId ?? ''} onChange={(e) => set('taxId', e.target.value)} />
        <label htmlFor="cs-tz">Time zone</label>
        <input id="cs-tz" disabled={ro} list="tz-list" value={form.timezone ?? ''} onChange={(e) => set('timezone', e.target.value)} />
        <datalist id="tz-list">{['Asia/Dhaka', 'Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'UTC'].map((z) => <option key={z} value={z} />)}</datalist>
        <label htmlFor="cs-fy">Fiscal year starts</label>
        <select id="cs-fy" disabled={ro} value={form.fiscalYearStartMonth ?? 7} onChange={(e) => set('fiscalYearStartMonth', Number(e.target.value))}>
          {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
        </select>
        <label htmlFor="cs-loc">Document language</label>
        <select id="cs-loc" disabled={ro} value={form.locale ?? 'en'} onChange={(e) => set('locale', e.target.value as 'en' | 'bn')}>
          <option value="en">English</option><option value="bn">বাংলা</option>
        </select>
        <label htmlFor="cs-addr">Address</label>
        <textarea id="cs-addr" disabled={ro} maxLength={500} rows={3} value={form.address ?? ''} onChange={(e) => set('address', e.target.value)} />
        <div />
        <div className="row">
          {!ro && <button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button>}
          {ro && <p className="muted small">You can view these settings. Ask an owner or admin to change them.</p>}
          {error && <button type="button" onClick={load}>Reload</button>}
        </div>
        {msg && <p role="status" className="full">{msg}</p>}
        {error && <p className="error full" role="alert">{error}</p>}
      </form>
    </>
  );
}

interface Branch { id: string; code: string; name: string; state: string }
export function BranchesPage() {
  const { data, error, reload } = useLoad<{ items: Branch[]; canCreate: boolean }>('/branches');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  async function add(e: FormEvent) {
    e.preventDefault(); setErr(null);
    try { await api('/branches', { method: 'POST', body: { code: code.trim().toUpperCase(), name: name.trim() } }); setCode(''); setName(''); reload(); }
    catch (x) { setErr(errorText(x)); }
  }
  return (
    <>
      <div className="page-head"><div><h1>Branches</h1><p className="muted">Branches belong to this company only.</p></div></div>
      <div className="grid two">
        <section className="panel">
          {error && <p className="error">{error}</p>}
          <table className="table stack-sm"><thead><tr><th>Code</th><th>Name</th><th>Status</th></tr></thead>
            <tbody>{data?.items.map((b) => <tr key={b.id}><td className="ws-code">{b.code}</td><td>{b.name}</td><td><span className="status">{b.state}</span></td></tr>)}</tbody></table>
          {data && data.items.length === 0 && <p className="muted">No branches yet.</p>}
        </section>
        {data?.canCreate && (
          <form className="panel stack" onSubmit={add}>
            <h2>Add branch</h2>
            <label htmlFor="br-code">Code (2–10 letters or digits)</label>
            <input id="br-code" maxLength={10} value={code} onChange={(e) => setCode(e.target.value)} />
            <label htmlFor="br-name">Name</label>
            <input id="br-name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
            {err && <p className="error" role="alert">{err}</p>}
            <button className="primary" type="submit" disabled={code.length < 2 || !name.trim()}>Add branch</button>
          </form>
        )}
      </div>
    </>
  );
}

interface Template { id: string; name: string; description: string; modules: string[]; applied: boolean }
export function TemplatesPage() {
  const { data, error, reload } = useLoad<{ items: Template[]; canApply: boolean }>('/business-templates');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function apply(t: Template) {
    if (!window.confirm(`Apply the ${t.name} template? It turns on ${t.modules.length} modules. Nothing is turned off or deleted.`)) return;
    setErr(null);
    try { const r = await api<{ enabledModules: string[] }>('/company/actions/apply-template', { method: 'POST', body: { template: t.id } }); setMsg(`Applied. Newly enabled: ${r.enabledModules.join(', ') || 'none'}.`); reload(); }
    catch (x) { setErr(errorText(x)); }
  }
  return (
    <>
      <div className="page-head"><div><h1>Business templates</h1><p className="muted">A template turns on the modules a type of business usually needs. It never removes data or modules.</p></div></div>
      {error && <p className="error">{error}</p>}
      {msg && <p role="status">{msg}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      <div className="grid cards">
        {data?.items.map((t) => (
          <section key={t.id} className={`panel${t.applied ? ' selected' : ''}`}>
            <h2>{t.name} {t.applied && <span className="status success">Applied</span>}</h2>
            <p className="small">{t.description}</p>
            <p className="muted small">{t.modules.join(' · ')}</p>
            {data.canApply && !t.applied && <button onClick={() => apply(t)}>Apply</button>}
          </section>
        ))}
      </div>
    </>
  );
}

interface ModuleRow { id: string; name: string; phase: string; core: boolean; enabled: boolean; dependsOn: string[]; dependents: string[] }
export function ModulesPage() {
  const { data, error, reload } = useLoad<{ items: ModuleRow[]; canManage: boolean }>('/modules');
  const [err, setErr] = useState<string | null>(null);
  async function toggle(m: ModuleRow) {
    setErr(null);
    try { await api(`/modules/${m.id}/actions/${m.enabled ? 'disable' : 'enable'}`, { method: 'POST', body: {} }); reload(); }
    catch (x) { setErr(errorText(x)); }
  }
  const names = new Map(data?.items.map((m) => [m.id, m.name]));
  return (
    <>
      <div className="page-head"><div><h1>Module catalog</h1><p className="muted">Modules this organization uses. A module needs the modules it depends on.</p></div></div>
      {error && <p className="error">{error}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      <section className="panel table-wrap">
        <table className="table stack-sm">
          <thead><tr><th>Module</th><th>Phase</th><th>Needs</th><th>Status</th>{data?.canManage && <th><span className="sr-only">Action</span></th>}</tr></thead>
          <tbody>
            {data?.items.map((m) => (
              <tr key={m.id}>
                <td><span className="ws-code">{m.id}</span> {m.name}</td>
                <td>{m.phase}</td>
                <td className="small">{m.dependsOn.map((d) => names.get(d) ?? d).join(', ') || '—'}</td>
                <td>{m.core ? <span className="status">Core</span> : <span className={`status ${m.enabled ? 'success' : ''}`}>{m.enabled ? 'On' : 'Off'}</span>}</td>
                {data.canManage && <td>{!m.core && <button className="link" onClick={() => toggle(m)}>{m.enabled ? 'Turn off' : 'Turn on'}</button>}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
