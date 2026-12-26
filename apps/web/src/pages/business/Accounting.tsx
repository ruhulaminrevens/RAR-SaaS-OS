// S210 accounting screens: chart of accounts, fiscal periods and closing, journal vouchers (editor, post,
// approval, reverse, amend), opening balances, general ledger, trial balance, currencies, cost centers.
import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, errorText } from '../../lib/api.ts';
import { fromUnits, isDecimal, money, sumDec, toUnits } from '../../lib/decimal.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';
import { Feedback, History, Pager, randomKey, today, useAction, type Paged } from './ui.tsx';
import { PartyStatus } from './PartyStatus.tsx';

interface Group { id: string; code: string; name: string; nature: string; parentId: string | null }
interface Account { id: string; code: string; name: string; groupId: string; groupCode: string; nature: string; controlKind: string; allowManual: boolean; currency: string | null; requiresCostCenter: boolean; systemRole: string | null; state: string; version: number; balance: string }
interface Chart { groups: Group[]; accounts: Account[]; baseCurrency: string; templates: { id: string; name: string }[]; canManage: boolean }
const NATURES = ['asset', 'liability', 'equity', 'income', 'expense'];

// ---------------------------------------------------------------------------------------------------
// Chart of accounts
// ---------------------------------------------------------------------------------------------------
export function ChartOfAccountsPage() {
  const { data, error, reload } = useLoad<Chart>('/accounting/accounts');
  const a = useAction();
  const [f, setF] = useState({ groupId: '', code: '', name: '', controlKind: 'none', requiresCostCenter: false });
  const [edit, setEdit] = useState<Account | null>(null);
  const [tpl, setTpl] = useState('bd-trading');
  return (
    <>
      <div className="page-head"><div><h1>Chart of accounts</h1><p className="muted">Balances in {data?.baseCurrency ?? 'base currency'} from posted journals (debit positive). Accounts with bookings keep their nature, control kind and currency.</p></div></div>
      {error && <p className="error">{error}</p>}
      {data && data.accounts.length === 0 && data.canManage && (
        <section className="panel row"><p>This company has no chart of accounts yet.</p>
          <select aria-label="Template" value={tpl} onChange={(e) => setTpl(e.target.value)}>{data.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <button className="primary" onClick={async () => { if (await a.run('/accounting/chart/apply-template', { method: 'POST', body: { template: tpl } })) reload(); }}>Create from template</button></section>
      )}
      <div className="grid two">
        <section className="panel table-wrap">
          <table className="table"><thead><tr><th>Code</th><th>Account</th><th>Nature</th><th>Control</th><th className="num">Balance</th></tr></thead>
            <tbody>{data?.groups.map((g) => [
              <tr key={g.id}><td className="ws-code">{g.code}</td><td colSpan={4}><strong>{g.name}</strong></td></tr>,
              ...data.accounts.filter((x) => x.groupId === g.id).map((x) => (
                <tr key={x.id} className="clickable" tabIndex={0} onClick={() => setEdit(x)} onKeyDown={(e) => { if (e.key === 'Enter') setEdit(x); }} aria-selected={edit?.id === x.id}>
                  <td className="ws-code">{x.code}</td>
                  <td>{x.name}{x.state === 'archived' && <span className="tag"> archived</span>}{x.systemRole && <span className="tag"> system</span>}{!x.allowManual && <span className="tag"> no manual</span>}</td>
                  <td>{x.nature}</td><td>{x.controlKind === 'none' ? '—' : x.controlKind}</td><td className="num">{money(x.balance, 2)}</td>
                </tr>)),
            ])}</tbody></table>
        </section>
        <div className="stack">
          {edit && <AccountEditor key={edit.id + edit.version} account={edit} groups={data?.groups ?? []} canManage={!!data?.canManage} onSaved={() => { setEdit(null); reload(); }} />}
          {data?.canManage && (
            <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/accounting/accounts', { method: 'POST', body: { ...f, code: f.code.trim().toUpperCase() } })) { setF({ ...f, code: '', name: '' }); reload(); } }}>
              <h2>New account</h2>
              <label htmlFor="ac-group">Group</label>
              <select id="ac-group" required value={f.groupId} onChange={(e) => setF({ ...f, groupId: e.target.value })}><option value="">Choose…</option>{data.groups.map((g) => <option key={g.id} value={g.id}>{g.code} {g.name} ({g.nature})</option>)}</select>
              <label htmlFor="ac-code">Code</label><input id="ac-code" required maxLength={20} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
              <label htmlFor="ac-name">Name</label><input id="ac-name" required maxLength={150} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
              <label htmlFor="ac-ctl">Control kind</label>
              <select id="ac-ctl" value={f.controlKind} onChange={(e) => setF({ ...f, controlKind: e.target.value })}>{['none', 'receivable', 'payable', 'inventory', 'tax'].map((k) => <option key={k}>{k}</option>)}</select>
              <label className="inline"><input type="checkbox" checked={f.requiresCostCenter} onChange={(e) => setF({ ...f, requiresCostCenter: e.target.checked })} /> Requires a cost center</label>
              <Feedback error={a.error} />
              <button className="primary" type="submit" disabled={a.busy}>Add account</button>
            </form>
          )}
          <GroupForm groups={data?.groups ?? []} canManage={!!data?.canManage} onSaved={reload} />
        </div>
      </div>
    </>
  );
}

function AccountEditor({ account, groups, canManage, onSaved }: { account: Account; groups: Group[]; canManage: boolean; onSaved: () => void }) {
  const [f, setF] = useState({ name: account.name, groupId: account.groupId, requiresCostCenter: account.requiresCostCenter, allowManual: account.allowManual });
  const a = useAction();
  const save = async (body: object) => { if (await a.run(`/accounting/accounts/${account.id}`, { method: 'PATCH', body, headers: { 'if-match': `"${account.version}"` } })) onSaved(); };
  return (
    <section className="panel stack" aria-label={`Account ${account.code}`}>
      <h2>{account.code} · {account.name}</h2>
      <p className="small muted">{account.nature} · balance {money(account.balance)} · version {account.version}</p>
      {canManage && <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); void save(f); }}>
        <label htmlFor="ae-name">Name</label><input id="ae-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <label htmlFor="ae-group">Group</label><select id="ae-group" value={f.groupId} onChange={(e) => setF({ ...f, groupId: e.target.value })}>{groups.map((g) => <option key={g.id} value={g.id}>{g.code} {g.name}</option>)}</select>
        <label className="inline"><input type="checkbox" checked={f.requiresCostCenter} onChange={(e) => setF({ ...f, requiresCostCenter: e.target.checked })} /> Requires a cost center</label>
        {account.controlKind !== 'inventory' && <label className="inline"><input type="checkbox" checked={f.allowManual} onChange={(e) => setF({ ...f, allowManual: e.target.checked })} /> Allows manual journals</label>}
        <div className="row"><button className="primary" type="submit" disabled={a.busy}>Save</button>
          <button type="button" onClick={() => void save({ state: account.state === 'active' ? 'archived' : 'active' })}>{account.state === 'active' ? 'Archive' : 'Restore'}</button></div>
      </form>}
      <Feedback error={a.error} />
      <History path={`/accounting/accounts/${account.id}/history`} />
    </section>
  );
}

function GroupForm({ groups, canManage, onSaved }: { groups: Group[]; canManage: boolean; onSaved: () => void }) {
  const [f, setF] = useState({ code: '', name: '', parentId: '', nature: 'asset' });
  const a = useAction();
  if (!canManage) return null;
  return (
    <details className="panel"><summary>New account group</summary>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/accounting/account-groups', { method: 'POST', body: { code: f.code.trim().toUpperCase(), name: f.name, parentId: f.parentId || null, nature: f.parentId ? undefined : f.nature } })) { setF({ code: '', name: '', parentId: '', nature: 'asset' }); onSaved(); } }}>
        <label htmlFor="gf-code">Code</label><input id="gf-code" required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
        <label htmlFor="gf-name">Name</label><input id="gf-name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <label htmlFor="gf-parent">Parent</label><select id="gf-parent" value={f.parentId} onChange={(e) => setF({ ...f, parentId: e.target.value })}><option value="">Top level</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.code} {g.name}</option>)}</select>
        {!f.parentId && <><label htmlFor="gf-nature">Nature</label><select id="gf-nature" value={f.nature} onChange={(e) => setF({ ...f, nature: e.target.value })}>{NATURES.map((n) => <option key={n}>{n}</option>)}</select></>}
        <Feedback error={a.error} /><button type="submit">Add group</button>
      </form>
    </details>
  );
}

// ---------------------------------------------------------------------------------------------------
// Fiscal periods and closing
// ---------------------------------------------------------------------------------------------------
interface Period { id: string; number: number; startDate: string; endDate: string; state: string; closedAt: string | null; reopenCount: number; posted: number; pending: number }
interface Year { id: string; code: string; startDate: string; endDate: string; state: string; periods: Period[] }
export function FiscalPeriodsPage({ closing = false }: { closing?: boolean }) {
  const { data, error, reload } = useLoad<{ items: Year[]; canManage: boolean; canClose: boolean; canReopen: boolean }>('/accounting/fiscal-years');
  const rec = useLoad<{ items: { check: string; problems: string; detail: string | null }[]; ok: boolean }>(closing ? '/accounting/reconcile' : null);
  const a = useAction();
  const [reason, setReason] = useState<Record<string, string>>({});
  const [startYear, setStartYear] = useState(new Date().getFullYear());
  const after = () => { reload(); rec.reload(); };
  return (
    <>
      <div className="page-head"><div><h1>{closing ? 'Period closing' : 'Fiscal periods'}</h1>
        <p className="muted">Posting is allowed only into open periods. Closing waits for postings in flight and is refused while journals in the period await approval; reopening needs a reason and is audited.</p></div></div>
      {error && <p className="error">{error}</p>}
      {closing && rec.data && (
        <section className="panel" aria-label="Reconciliation" style={{ marginBottom: 16 }}>
          <div className="panel-head"><h2>Reconciliation checks</h2><span className={rec.data.ok ? 'ok' : 'bad'}>{rec.data.ok ? 'All checks pass' : 'Problems found'}</span></div>
          <div className="table-wrap"><table className="table"><tbody>{rec.data.items.map((r) => <tr key={r.check}><td>{r.check.replace(/_/g, ' ')}</td><td className="num">{r.problems}</td><td>{r.detail ?? ''}</td></tr>)}</tbody></table></div>
        </section>
      )}
      {data?.items.map((y) => (
        <section key={y.id} className="panel" aria-label={`Fiscal year ${y.code}`} style={{ marginBottom: 16 }}>
          <div className="panel-head"><h2>{y.code} · {y.startDate} to {y.endDate}</h2>
            <span className="inline"><span className="status">{y.state}</span>{data.canClose && y.state === 'open' && closing && <button onClick={async () => { if (await a.run(`/accounting/fiscal-years/${y.id}/actions/close`, { method: 'POST', body: {} })) after(); }}>Close year</button>}</span></div>
          <div className="table-wrap"><table className="table"><thead><tr><th>#</th><th>From</th><th>To</th><th>Status</th><th className="num">Posted</th><th className="num">Awaiting approval</th><th>Closed</th><th /></tr></thead>
            <tbody>{y.periods.map((p) => (
              <tr key={p.id}><td>{p.number}</td><td>{p.startDate}</td><td>{p.endDate}</td>
                <td><span className={p.state === 'open' ? 'status success' : 'status'}>{p.state}</span>{p.reopenCount > 0 && <span className="small muted"> reopened ×{p.reopenCount}</span>}</td>
                <td className="num">{p.posted}</td><td className="num">{p.pending}</td><td>{p.closedAt ? fmtDate(p.closedAt) : '—'}</td>
                <td className="actions">
                  {p.state === 'open' && data.canClose && <button onClick={async () => { if (await a.run(`/accounting/periods/${p.id}/actions/close`, { method: 'POST', body: {} }, () => `Period ${p.number} closed.`)) after(); }}>Close</button>}
                  {p.state === 'closed' && data.canReopen && <span className="inline">
                    <input aria-label={`Reason to reopen period ${p.number}`} placeholder="Reason" value={reason[p.id] ?? ''} onChange={(e) => setReason({ ...reason, [p.id]: e.target.value })} />
                    <button disabled={(reason[p.id] ?? '').trim().length < 3} onClick={async () => { if (await a.run(`/accounting/periods/${p.id}/actions/reopen`, { method: 'POST', body: { reason: reason[p.id] } }, () => `Period ${p.number} reopened.`)) after(); }}>Reopen</button></span>}
                </td></tr>))}</tbody></table></div>
        </section>
      ))}
      {data?.canManage && !closing && (
        <form className="panel toolbar" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/accounting/fiscal-years', { method: 'POST', body: { startYear } }, () => 'Fiscal year created.')) reload(); }}>
          <label>New fiscal year starting in<input type="number" min={2000} max={2100} value={startYear} onChange={(e) => setStartYear(Number(e.target.value))} /></label>
          <button type="submit">Create year with 12 periods</button>
        </form>
      )}
      <Feedback error={a.error} message={a.message} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Journal vouchers
// ---------------------------------------------------------------------------------------------------
interface JournalRow { id: string; voucherType: string; voucherNo: string | null; date: string; currency: string; narration: string; state: string; totalBase: string | null; totalDebit: string | null; createdBy: string }
const STATE_LABEL: Record<string, string> = { draft: 'Draft', pending_approval: 'Awaiting approval', posted: 'Posted', reversed: 'Reversed' };

export function JournalsPage() {
  const { id } = useParams();
  if (id === 'new') return <JournalEditor />;
  if (id) return <JournalDetail id={id} />;
  return <JournalList />;
}

function JournalList() {
  const [q, setQ] = useState(''); const [state, setState] = useState('all'); const [type, setType] = useState('all'); const [offset, setOffset] = useState(0);
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const { data, error } = useLoad<Paged<JournalRow> & { can: { create: boolean } }>(`/accounting/journals?q=${encodeURIComponent(q)}&state=${state}&type=${type}&from=${from}&to=${to}&limit=25&offset=${offset}`);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><h1>Journal vouchers</h1><p className="muted">Posted journals cannot be changed or deleted; correct them with a reversal or an amendment.</p></div>
        {data?.can.create && <Link to="/accounting/journal-vouchers/new"><button className="primary">New journal</button></Link>}</div>
      <section className="panel">
        <div className="toolbar" role="search">
          <label>Search<input aria-label="Search journals" placeholder="Voucher no. or narration" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} /></label>
          <label>Status<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}><option value="all">All</option>{Object.entries(STATE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>Type<select value={type} onChange={(e) => { setType(e.target.value); setOffset(0); }}>{['all', 'JV', 'OB', 'RV'].map((t) => <option key={t}>{t}</option>)}</select></label>
          <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table"><thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th>Status</th><th className="num">Amount</th><th>By</th></tr></thead>
          <tbody>{data?.items.map((j) => (
            <tr key={j.id} className="clickable" tabIndex={0} onClick={() => nav(`/accounting/journal-vouchers/${j.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') nav(`/accounting/journal-vouchers/${j.id}`); }}>
              <td className="nowrap">{j.date.slice(0, 10)}</td><td className="ws-code">{j.voucherNo ?? <span className="muted">{j.voucherType} draft</span>}</td><td>{j.narration}</td>
              <td><span className="status">{STATE_LABEL[j.state]}</span></td><td className="num">{j.currency} {money(j.totalDebit)}</td><td>{j.createdBy}</td></tr>))}</tbody></table></div>
        {data && data.items.length === 0 && <p className="muted">No journals match.</p>}
        {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
      </section>
    </>
  );
}

interface Line { accountId: string; partyId: string; costCenterId: string; description: string; debit: string; credit: string }
const blank = (): Line => ({ accountId: '', partyId: '', costCenterId: '', description: '', debit: '', credit: '' });
interface Lookups { accounts: Account[]; parties: { id: string; code: string; name: string; configured: boolean }[]; costCenters: { id: string; code: string; name: string; state: string }[]; currencies: { code: string; decimals: number }[]; base: string }
function useLookups(): Lookups | null {
  const chart = useLoad<Chart>('/accounting/accounts?state=active');
  const parties = useLoad<Paged<{ id: string; code: string; name: string; configured: boolean }>>('/parties?limit=200');
  const cc = useLoad<{ items: Lookups['costCenters'] }>('/cost-centers');
  const fx = useLoad<{ baseCurrency: string; currencies: { code: string; decimals: number }[] }>('/accounting/exchange-rates');
  if (!chart.data) return null;
  return { accounts: chart.data.accounts, parties: (parties.data?.items ?? []).filter((p) => p.configured), costCenters: (cc.data?.items ?? []).filter((c) => c.state === 'active'),
    currencies: fx.data?.currencies ?? [{ code: chart.data.baseCurrency, decimals: 2 }], base: chart.data.baseCurrency };
}

/** Line editor shared by journal vouchers and opening balances. Totals use exact decimals. */
function LinesEditor({ lines, setLines, lk, scale, manualOnly }: { lines: Line[]; setLines: (l: Line[]) => void; lk: Lookups; scale: number; manualOnly: boolean }) {
  const set = (i: number, k: keyof Line, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v, ...(k === 'debit' && v ? { credit: '' } : {}), ...(k === 'credit' && v ? { debit: '' } : {}) } : l)));
  const accounts = lk.accounts.filter((x) => !manualOnly || x.allowManual);
  const dr = sumDec(lines.map((l) => l.debit), scale); const cr = sumDec(lines.map((l) => l.credit), scale);
  const diff = toUnits(dr, scale) - toUnits(cr, scale);
  const badAmount = lines.some((l) => [l.debit, l.credit].some((v) => v && (!isDecimal(v) || (v.split('.')[1]?.length ?? 0) > scale)));
  return (
    <div className="table-wrap">
      <table className="table lines" aria-label="Journal lines"><thead><tr><th>#</th><th>Account</th><th>Customer / supplier</th><th>Cost center</th><th>Description</th><th className="num">Debit</th><th className="num">Credit</th><th /></tr></thead>
        <tbody>{lines.map((l, i) => {
          const acc = lk.accounts.find((x) => x.id === l.accountId);
          return (
            <tr key={i}><td>{i + 1}</td>
              <td><select aria-label={`Line ${i + 1} account`} value={l.accountId} onChange={(e) => set(i, 'accountId', e.target.value)}><option value="">Account…</option>{accounts.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></td>
              <td><select aria-label={`Line ${i + 1} party`} value={l.partyId} onChange={(e) => set(i, 'partyId', e.target.value)} disabled={!acc || !['receivable', 'payable'].includes(acc.controlKind)}><option value="">—</option>{lk.parties.map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}</select></td>
              <td><select aria-label={`Line ${i + 1} cost center`} value={l.costCenterId} onChange={(e) => set(i, 'costCenterId', e.target.value)}><option value="">{acc?.requiresCostCenter ? 'Required…' : '—'}</option>{lk.costCenters.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}</select></td>
              <td><input aria-label={`Line ${i + 1} description`} maxLength={300} value={l.description} onChange={(e) => set(i, 'description', e.target.value)} /></td>
              <td><input aria-label={`Line ${i + 1} debit`} className="num" inputMode="decimal" value={l.debit} onChange={(e) => set(i, 'debit', e.target.value)} /></td>
              <td><input aria-label={`Line ${i + 1} credit`} className="num" inputMode="decimal" value={l.credit} onChange={(e) => set(i, 'credit', e.target.value)} /></td>
              <td><button type="button" className="link" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button></td>
            </tr>);
        })}</tbody>
        <tfoot><tr><td colSpan={5}><button type="button" onClick={() => setLines([...lines, blank()])}>Add line</button></td><td className="num" data-testid="total-debit">{money(dr, scale)}</td><td className="num" data-testid="total-credit">{money(cr, scale)}</td><td /></tr>
          <tr><td colSpan={8} aria-live="polite">{badAmount ? <span className="bad">Amounts must be positive numbers with at most {scale} decimals.</span>
            : diff === 0n ? <span className="ok">Balanced</span> : <span className="bad">Out of balance by {money(fromUnits(diff < 0n ? -diff : diff, scale), scale)} ({diff > 0n ? 'more debit' : 'more credit'})</span>}</td></tr></tfoot>
      </table>
    </div>
  );
}

/** Balance and credit position of every customer and supplier on the lines; amounts are added only in the base currency. */
function JournalParties({ lines, lk, inBase }: { lines: Line[]; lk: Lookups; inBase: boolean }) {
  const kind = (l: Line) => lk.accounts.find((x) => x.id === l.accountId)?.controlKind;
  const net = (ls: Line[]) => fromUnits(toUnits(sumDec(ls.map((l) => l.debit), 4), 4) - toUnits(sumDec(ls.map((l) => l.credit), 4), 4), 4);
  const ids = [...new Set(lines.map((l) => l.partyId).filter(Boolean))];
  return <>{ids.map((id) => {
    const own = inBase ? lines.filter((l) => l.partyId === id) : [];
    return (
      <div key={id}><h3>{lk.parties.find((p) => p.id === id)?.name}</h3>
        <PartyStatus partyId={id} balance={net(own)} credit={net(own.filter((l) => kind(l) === 'receivable'))} /></div>);
  })}</>;
}

const toBody = (lines: Line[]) => lines.filter((l) => l.accountId && (l.debit || l.credit)).map((l) => ({
  accountId: l.accountId, partyId: l.partyId || null, costCenterId: l.costCenterId || null, description: l.description || null,
  ...(l.debit ? { debit: l.debit.trim() } : {}), ...(l.credit ? { credit: l.credit.trim() } : {}),
}));

function JournalEditor({ existing, onDone }: { existing?: JournalDetailData; onDone?: () => void }) {
  const lk = useLookups();
  const nav = useNavigate();
  const a = useAction();
  const [head, setHead] = useState({ date: existing?.date.slice(0, 10) ?? today(), currency: existing?.currency ?? '', exchangeRate: existing && existing.currency !== lk?.base ? existing.exchangeRate : '', narration: existing?.narration ?? '' });
  const [lines, setLines] = useState<Line[]>(existing ? existing.lines.filter((l) => !l.isSystem).map((l) => ({ accountId: l.accountId, partyId: l.partyId ?? '', costCenterId: l.costCenterId ?? '', description: l.description ?? '', debit: Number(l.debit) ? l.debit.replace(/\.?0+$/, '') : '', credit: Number(l.credit) ? l.credit.replace(/\.?0+$/, '') : '' })) : [blank(), blank()]);
  const [key] = useState(randomKey('jv'));
  if (!lk) return <section className="panel"><p role="status">Loading…</p></section>;
  const currency = head.currency || lk.base;
  const scale = lk.currencies.find((c) => c.code === currency)?.decimals ?? 2;
  async function save(post: boolean) {
    const body = { date: head.date, currency, exchangeRate: currency === lk!.base ? undefined : head.exchangeRate || undefined, narration: head.narration, lines: toBody(lines) };
    let id = existing?.id;
    if (existing) {
      const r = await a.run(`/accounting/journals/${existing.id}`, { method: 'PUT', body, headers: { 'if-match': `"${existing.version}"` } });
      if (!r) return;
    } else {
      const r = await a.run<{ id: string }>('/accounting/journals', { method: 'POST', body, headers: { 'idempotency-key': key } });
      if (!r) return; id = r.id;
    }
    let postError: string | undefined;
    if (post) {
      // The draft is saved either way; a refused post is shown on the journal page that opens next.
      try { await api(`/accounting/journals/${id}/actions/post`, { method: 'POST', body: {} }); }
      catch (e) { postError = `Saved as a draft, not posted: ${errorText(e)}`; }
    }
    nav(`/accounting/journal-vouchers/${id}`, { replace: !!existing || !!postError, state: postError ? { postError } : null });
    onDone?.();
  }
  return (
    <>
      <div className="page-head"><div><h1>{existing ? 'Edit draft journal' : 'New journal voucher'}</h1><p className="muted">Each line has either a debit or a credit. Totals must match before posting.</p></div></div>
      <form className="panel stack" onSubmit={(e) => { e.preventDefault(); void save(false); }}>
        <div className="form-cols">
          <label>Date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
          <label>Currency<select value={currency} onChange={(e) => setHead({ ...head, currency: e.target.value })}>{lk.currencies.map((c) => <option key={c.code}>{c.code}</option>)}</select></label>
          {currency !== lk.base && <label>Rate to {lk.base} (blank = latest rate)<input inputMode="decimal" value={head.exchangeRate} onChange={(e) => setHead({ ...head, exchangeRate: e.target.value })} /></label>}
          <label style={{ gridColumn: 'span 2' }}>Narration<input required maxLength={500} value={head.narration} onChange={(e) => setHead({ ...head, narration: e.target.value })} /></label>
        </div>
        <LinesEditor lines={lines} setLines={setLines} lk={lk} scale={scale} manualOnly />
        <JournalParties lines={lines} lk={lk} inBase={currency === lk.base} />
        <Feedback error={a.error} />
        <div className="row"><button type="submit" disabled={a.busy}>Save draft</button><button type="button" className="primary" disabled={a.busy} onClick={() => void save(true)}>Save and post</button>
          <button type="button" onClick={() => (onDone ? onDone() : nav('/accounting/journal-vouchers'))}>Cancel</button></div>
      </form>
    </>
  );
}

interface JournalDetailData {
  id: string; voucherType: string; voucherNo: string | null; date: string; currency: string; exchangeRate: string; narration: string; state: string; sourceType: string;
  reversalOf: string | null; reversedBy: string | null; amends: string | null; totalBase: string | null; createdBy: string; postedBy: string | null; postedAt: string | null; version: number;
  lines: { lineNo: number; accountId: string; accountCode: string; accountName: string; partyId: string | null; partyName: string | null; costCenterId: string | null; costCenterCode: string | null; description: string | null; debit: string; credit: string; debitBase: string | null; creditBase: string | null; isSystem: boolean }[];
  totals: { debit: string; credit: string; debitBase: string; creditBase: string; balanced: boolean };
  approval: { id: string; state: string; expiresAt: string } | null;
  can: { edit: boolean; post: boolean; reverse: boolean; recall: boolean };
}

function JournalDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<JournalDetailData>(`/accounting/journals/${id}`);
  const nav = useNavigate();
  const a = useAction();
  const [editing, setEditing] = useState(false);
  const [rev, setRev] = useState({ reason: '', date: '' });
  const loc = useLocation();
  const postError = (loc.state as { postError?: string } | null)?.postError;
  if (!data) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  if (editing) return <JournalEditor existing={data} onDone={() => { setEditing(false); reload(); }} />;
  return (
    <>
      <div className="page-head">
        <div><h1>{data.voucherNo ?? `${data.voucherType} draft`}</h1>
          <p className="muted">{data.date.slice(0, 10)} · {data.currency}{data.currency !== 'BDT' && ` @ ${data.exchangeRate}`} · created by {data.createdBy}{data.postedBy && ` · posted by ${data.postedBy} ${fmtDate(data.postedAt)}`}</p></div>
        <span className="status" data-testid="journal-state">{STATE_LABEL[data.state]}</span>
      </div>
      <section className="panel">
        <p>{data.narration}</p>
        {data.reversalOf && <p>Reverses <Link to={`/accounting/journal-vouchers/${data.reversalOf}`}>the original journal</Link>.</p>}
        {data.reversedBy && <p>Reversed by <Link to={`/accounting/journal-vouchers/${data.reversedBy}`}>this reversal</Link>.</p>}
        {data.amends && <p>Corrects <Link to={`/accounting/journal-vouchers/${data.amends}`}>an earlier journal</Link>.</p>}
        {data.state === 'pending_approval' && <p className="small">Waiting for an independent approver in the <Link to="/command-center/approvals-inbox">approvals inbox</Link>. The journal is locked until it is approved or rejected.</p>}
        <div className="table-wrap"><table className="table"><thead><tr><th>#</th><th>Account</th><th>Party</th><th>Cost center</th><th>Description</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Debit (base)</th><th className="num">Credit (base)</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.accountCode} {l.accountName}{l.isSystem && <span className="tag"> FX rounding</span>}</td><td>{l.partyName ?? ''}</td><td>{l.costCenterCode ?? ''}</td><td>{l.description ?? ''}</td>
            <td className="num">{money(l.debit)}</td><td className="num">{money(l.credit)}</td><td className="num">{money(l.debitBase)}</td><td className="num">{money(l.creditBase)}</td></tr>)}</tbody>
          <tfoot><tr><td colSpan={5}>{data.totals.balanced ? <span className="ok">Balanced</span> : <span className="bad">Not balanced</span>}</td><td className="num">{money(data.totals.debit)}</td><td className="num">{money(data.totals.credit)}</td><td className="num">{money(data.totals.debitBase)}</td><td className="num">{money(data.totals.creditBase)}</td></tr></tfoot></table></div>
        <div className="row">
          {data.can.edit && <button onClick={() => setEditing(true)}>Edit draft</button>}
          {data.can.post && <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run<{ state: string; voucherNo?: string }>(`/accounting/journals/${id}/actions/post`, { method: 'POST', body: {} }, (r) => (r.state === 'posted' ? `Posted as ${r.voucherNo}.` : 'Sent for approval.'))) reload(); }}>Post</button>}
          {data.can.edit && <button onClick={async () => { if (await a.run(`/accounting/journals/${id}`, { method: 'DELETE' })) nav('/accounting/journal-vouchers'); }}>Delete draft</button>}
          {data.can.recall && <button onClick={async () => { if (await a.run(`/accounting/journals/${id}/actions/recall`, { method: 'POST', body: {} })) reload(); }}>Back to draft</button>}
        </div>
        {data.can.reverse && (
          <form className="form-cols" style={{ marginTop: 12 }} onSubmit={(e) => e.preventDefault()} aria-label="Reverse or amend">
            <label>Reason<input required minLength={3} value={rev.reason} onChange={(e) => setRev({ ...rev, reason: e.target.value })} /></label>
            <label>Reversal date (blank = same date)<input type="date" value={rev.date} onChange={(e) => setRev({ ...rev, date: e.target.value })} /></label>
            <button disabled={rev.reason.trim().length < 3 || a.busy} onClick={async () => { const r = await a.run<{ reversalId?: string; state?: string }>(`/accounting/journals/${id}/actions/reverse`, { method: 'POST', body: { reason: rev.reason, date: rev.date || undefined } }, (x) => x.state === 'pending_approval' ? 'Sent for approval: this reversal is at or above the approval threshold, so another authorized person must approve it.' : undefined); if (r?.reversalId) nav(`/accounting/journal-vouchers/${r.reversalId}`); }}>Reverse</button>
            <button disabled={rev.reason.trim().length < 3 || a.busy} onClick={async () => { const r = await a.run<{ draftId: string }>(`/accounting/journals/${id}/actions/amend`, { method: 'POST', body: { reason: rev.reason, date: rev.date || undefined } }); if (r) nav(`/accounting/journal-vouchers/${r.draftId}`); }}>Amend (reverse and copy to draft)</button>
          </form>
        )}
        <Feedback error={a.error ?? (data.state === 'draft' ? postError ?? null : null)} message={a.message} />
      </section>
      <History path={`/accounting/journals/${id}/history`} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Opening balances
// ---------------------------------------------------------------------------------------------------
export function OpeningBalancesPage() {
  const lk = useLookups();
  const a = useAction();
  const nav = useNavigate();
  const [date, setDate] = useState(today());
  const [lines, setLines] = useState<Line[]>([blank(), blank(), blank()]);
  const [key] = useState(randomKey('ob'));
  const list = useLoad<Paged<JournalRow>>('/accounting/journals?type=OB&limit=10');
  if (!lk) return <section className="panel"><p role="status">Loading…</p></section>;
  return (
    <>
      <div className="page-head"><div><h1>Opening balances</h1><p className="muted">Enter balances in {lk.base} as of the start date. Any difference is posted to the opening balance equity account. Opening stock is entered through inventory (S220).</p></div></div>
      <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); const r = await a.run<{ id: string }>('/accounting/opening-balances', { method: 'POST', body: { date, narration: `Opening balances as of ${date}`, lines: toBody(lines) }, headers: { 'idempotency-key': key } }); if (r) nav(`/accounting/journal-vouchers/${r.id}`); }}>
        <label className="inline">As of<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <LinesEditor lines={lines} setLines={setLines} lk={lk} scale={lk.currencies.find((c) => c.code === lk.base)?.decimals ?? 2} manualOnly />
        <Feedback error={a.error} />
        <div className="row"><button className="primary" type="submit" disabled={a.busy}>Post opening balances</button></div>
      </form>
      {list.data && list.data.items.length > 0 && <section className="panel" style={{ marginTop: 16 }}><h2>Posted opening vouchers</h2>
        <ul>{list.data.items.map((j) => <li key={j.id}><Link to={`/accounting/journal-vouchers/${j.id}`}>{j.voucherNo ?? 'Draft'}</Link> · {j.date.slice(0, 10)} · {STATE_LABEL[j.state]}</li>)}</ul></section>}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// General ledger and trial balance
// ---------------------------------------------------------------------------------------------------
interface GlRow { journalId: string; date: string; voucherNo: string; narration: string; description: string | null; partyName: string | null; costCenter: string | null; currency: string; debit: string; credit: string; debitBase: string; creditBase: string; balance: string }
export function GeneralLedgerPage() {
  const chart = useLoad<Chart>('/accounting/accounts');
  const [account, setAccount] = useState(''); const [from, setFrom] = useState(''); const [to, setTo] = useState(''); const [offset, setOffset] = useState(0);
  const { data, error } = useLoad<Paged<GlRow> & { opening: string; closing: string; totalDebit: string; totalCredit: string; account: Account }>(account ? `/accounting/general-ledger?accountId=${account}&from=${from}&to=${to}&limit=100&offset=${offset}` : null);
  return (
    <>
      <div className="page-head"><div><h1>General ledger</h1><p className="muted">Posted lines in {chart.data?.baseCurrency ?? 'base currency'} with a running balance (debit positive).</p></div></div>
      <section className="panel">
        <div className="toolbar">
          <label>Account<select aria-label="Account" value={account} onChange={(e) => { setAccount(e.target.value); setOffset(0); }}><option value="">Choose…</option>{chart.data?.accounts.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></label>
          <label>From<input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setOffset(0); }} /></label>
          <label>To<input type="date" value={to} onChange={(e) => { setTo(e.target.value); setOffset(0); }} /></label>
        </div>
        {error && <p className="error">{error}</p>}
        {data && (
          <>
            <div className="table-wrap"><table className="table" aria-label="Ledger lines"><thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th>Party</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
              <tbody><tr><td colSpan={6}><em>Opening balance</em></td><td className="num">{money(data.opening)}</td></tr>
                {data.items.map((r, i) => <tr key={`${r.journalId}-${i}`}><td className="nowrap">{r.date.slice(0, 10)}</td><td><Link to={`/accounting/journal-vouchers/${r.journalId}`}>{r.voucherNo}</Link></td><td>{r.description ?? r.narration}</td><td>{r.partyName ?? ''}</td>
                  <td className="num">{money(r.debitBase)}</td><td className="num">{money(r.creditBase)}</td><td className="num">{money(r.balance)}</td></tr>)}</tbody>
              <tfoot><tr><td colSpan={4}>Totals and closing balance</td><td className="num">{money(data.totalDebit)}</td><td className="num">{money(data.totalCredit)}</td><td className="num" data-testid="gl-closing">{money(data.closing)}</td></tr></tfoot></table></div>
            <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />
          </>
        )}
      </section>
    </>
  );
}

interface TbRow { id: string; code: string; name: string; nature: string; opening: string; debit: string; credit: string; closing: string }
export function TrialBalancePage() {
  const [from, setFrom] = useState(''); const [to, setTo] = useState(''); const [all, setAll] = useState(false);
  const { data, error } = useLoad<{ items: TbRow[]; currency: string; totals: { debit: string; credit: string; closingDebit: string; closingCredit: string }; balanced: boolean }>(`/accounting/trial-balance?from=${from}&to=${to}&all=${all}`);
  const pos = (s: string) => (toUnits(s, 4) > 0n ? s : '0'); const neg = (s: string) => (toUnits(s, 4) < 0n ? s.replace('-', '') : '0');
  return (
    <>
      <div className="page-head"><div><h1>Trial balance</h1><p className="muted">All posted journals in {data?.currency ?? 'base currency'}. Debits must equal credits.</p></div>
        {data && <span className={data.balanced ? 'ok' : 'bad'} data-testid="tb-status">{data.balanced ? 'Balanced' : 'Out of balance'}</span>}</div>
      <section className="panel">
        <div className="toolbar">
          <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          <label className="inline"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show accounts without activity</label>
        </div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table" aria-label="Trial balance"><thead><tr><th>Code</th><th>Account</th><th className="num">Opening</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Closing debit</th><th className="num">Closing credit</th></tr></thead>
          <tbody>{data?.items.map((r) => <tr key={r.id}><td className="ws-code">{r.code}</td><td>{r.name}</td><td className="num">{money(r.opening)}</td><td className="num">{money(r.debit)}</td><td className="num">{money(r.credit)}</td><td className="num">{money(pos(r.closing))}</td><td className="num">{money(neg(r.closing))}</td></tr>)}</tbody>
          {data && <tfoot><tr><td colSpan={3}>Totals</td><td className="num">{money(data.totals.debit)}</td><td className="num">{money(data.totals.credit)}</td><td className="num">{money(data.totals.closingDebit)}</td><td className="num">{money(data.totals.closingCredit)}</td></tr></tfoot>}
        </table></div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Currencies, exchange rates, approval threshold; cost centers
// ---------------------------------------------------------------------------------------------------
export function ExchangeRatesPage() {
  const { data, error, reload } = useLoad<{ baseCurrency: string; approvalThreshold: string | null; currencies: { code: string; name: string; decimals: number }[]; rates: { id: string; currency: string; date: string; rate: string; source: string; createdBy: string | null }[]; canManage: boolean }>('/accounting/exchange-rates');
  const a = useAction();
  const [f, setF] = useState({ currency: 'USD', date: today(), rate: '' });
  const [threshold, setThreshold] = useState<string | null>(null);
  return (
    <>
      <div className="page-head"><div><h1>Currencies and exchange rates</h1><p className="muted">Base currency {data?.baseCurrency}. Rates are base units per 1 unit of foreign currency; a journal uses the latest rate on or before its date unless you enter one. Rates cannot be edited once saved.</p></div></div>
      {error && <p className="error">{error}</p>}
      <div className="grid two">
        <section className="panel"><h2>Rates</h2>
          <div className="table-wrap"><table className="table"><thead><tr><th>Date</th><th>Currency</th><th className="num">Rate</th><th>Source</th><th>By</th></tr></thead>
            <tbody>{data?.rates.map((r) => <tr key={r.id}><td>{r.date.slice(0, 10)}</td><td>{r.currency}</td><td className="num">{r.rate}</td><td>{r.source}</td><td>{r.createdBy ?? ''}</td></tr>)}</tbody></table></div>
          {data && data.rates.length === 0 && <p className="muted">No rates yet.</p>}
        </section>
        <div className="stack">
          {data?.canManage && <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/accounting/exchange-rates', { method: 'POST', body: f })) { setF({ ...f, rate: '' }); reload(); } }}>
            <h2>Add rate</h2>
            <label htmlFor="fx-cur">Currency</label><select id="fx-cur" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{data.currencies.filter((c) => c.code !== data.baseCurrency).map((c) => <option key={c.code} value={c.code}>{c.code} · {c.name}</option>)}</select>
            <label htmlFor="fx-date">Date</label><input id="fx-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
            <label htmlFor="fx-rate">Rate</label><input id="fx-rate" required inputMode="decimal" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} />
            <button className="primary" type="submit">Save rate</button></form>}
          {data && <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run<{ state?: string }>('/accounting/settings', { method: 'PUT', body: { journalApprovalThreshold: threshold || null } }, (x) => x.state === 'pending_approval' ? 'Change sent for approval. It applies only after another authorized person approves it.' : 'Saved.')) { setThreshold(null); reload(); } }}>
            <h2>Journal approval</h2>
            <p className="small">Journals of {data.baseCurrency} {data.approvalThreshold ?? '—'} or more need a second person to approve them. {data.approvalThreshold === null && 'Currently never required.'}</p>
            <label htmlFor="th">Threshold (blank = never)</label><input id="th" inputMode="decimal" value={threshold ?? data.approvalThreshold ?? ''} onChange={(e) => setThreshold(e.target.value)} />
            <button type="submit">Save threshold</button></form>}
          <Feedback error={a.error} message={a.message} />
        </div>
      </div>
    </>
  );
}

export function CostCentersPage() {
  const { data, error, reload } = useLoad<{ items: { id: string; code: string; name: string; state: string }[]; canManage: boolean }>('/cost-centers');
  const a = useAction();
  const [f, setF] = useState({ code: '', name: '' });
  return (
    <>
      <div className="page-head"><div><h1>Cost centers</h1><p className="muted">Tag journal lines by department or activity. Some expense accounts require one.</p></div></div>
      <div className="grid two">
        <section className="panel">{error && <p className="error">{error}</p>}
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Name</th><th>Status</th><th /></tr></thead>
            <tbody>{data?.items.map((c) => <tr key={c.id}><td className="ws-code">{c.code}</td><td>{c.name}</td><td><span className="status">{c.state}</span></td>
              <td>{data.canManage && <button className="link" onClick={async () => { if (await a.run(`/cost-centers/${c.id}`, { method: 'PATCH', body: { state: c.state === 'active' ? 'archived' : 'active' } })) reload(); }}>{c.state === 'active' ? 'Archive' : 'Restore'}</button>}</td></tr>)}</tbody></table></div>
        </section>
        {data?.canManage && <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/cost-centers', { method: 'POST', body: { code: f.code.trim().toUpperCase(), name: f.name } })) { setF({ code: '', name: '' }); reload(); } }}>
          <h2>Add cost center</h2>
          <label htmlFor="cc-code">Code</label><input id="cc-code" required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
          <label htmlFor="cc-name">Name</label><input id="cc-name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <Feedback error={a.error} /><button className="primary" type="submit">Add</button></form>}
      </div>
    </>
  );
}

