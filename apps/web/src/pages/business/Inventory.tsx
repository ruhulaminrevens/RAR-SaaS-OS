// S220 inventory screens: warehouses, availability, stock ledger, reservations, stock adjustments (incl.
// opening stock, maker-checker, reversal), transfers (dispatch / receive) and valuation with its GL reconciliation.
import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../../lib/api.ts';
import { isDecimal, money, sumDec, toUnits, fromUnits } from '../../lib/decimal.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';
import { Feedback, History, Pager, randomKey, today, useAction, type Paged } from './ui.tsx';
import type { ItemUnit } from './units.tsx';

interface Warehouse { id: string; code: string; name: string; branchId: string | null; branchCode: string | null; address: string | null; state: string; version: number; stockValue: string; itemsInStock: number }
export interface Item { id: string; sku: string; name: string; baseUomId: string; baseUom: string; valuationMethod: string | null; configured: boolean; uoms: ItemUnit[] | null }

const STATE_LABEL: Record<string, string> = { draft: 'Draft', pending_approval: 'Waiting for approval', posted: 'Posted', reversed: 'Reversed', in_transit: 'In transit', received: 'Received', active: 'Active', released: 'Released', expired: 'Expired' };
const REASONS: [string, string][] = [['opening', 'Opening stock'], ['count', 'Stock count difference'], ['found', 'Stock found'], ['damage', 'Damaged'], ['expiry', 'Expired'], ['loss', 'Lost or stolen'], ['other', 'Other']];
const KIND_LABEL: Record<string, string> = { opening: 'Opening', adjustment_in: 'Adjustment in', adjustment_out: 'Adjustment out', transfer_out: 'Transfer out', transfer_in: 'Transfer in', reversal_in: 'Reversal in', reversal_out: 'Reversal out' };
export const qty = (s: string | null | undefined) => (s === null || s === undefined ? '—' : s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));

function useWarehouses() {
  const { data } = useLoad<{ items: Warehouse[] }>('/inventory/warehouses?state=active');
  return data?.items ?? null;
}
export function WarehouseSelect({ id, label, value, onChange, all }: { id: string; label: string; value: string; onChange: (v: string) => void; all?: boolean }) {
  const list = useWarehouses();
  return (
    <label htmlFor={id}>{label}
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} required={!all}>
        <option value="">{all ? 'All warehouses' : 'Choose…'}</option>
        {list?.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
      </select>
    </label>
  );
}

/** Search-as-you-type item picker (SKU, name or barcode). */
export function ItemPicker({ value, onChange, label = 'Item' }: { value: Item | null; onChange: (i: Item | null) => void; label?: string }) {
  const [q, setQ] = useState('');
  const { data } = useLoad<{ items: Item[] }>(`/inventory/items?q=${encodeURIComponent(q)}`);
  const options = [...(value && !data?.items.some((i) => i.id === value.id) ? [value] : []), ...(data?.items ?? [])];
  return (
    <div className="item-picker">
      <input aria-label={`${label} search`} placeholder="Search SKU, name or barcode" value={q} onChange={(e) => setQ(e.target.value)} />
      <select aria-label={label} value={value?.id ?? ''} onChange={(e) => onChange(options.find((i) => i.id === e.target.value) ?? null)}>
        <option value="">Choose item…</option>
        {options.map((i) => <option key={i.id} value={i.id} disabled={!i.configured}>{i.sku} · {i.name}{i.configured ? '' : ' (not set up for this company)'}</option>)}
      </select>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// Warehouses
// ---------------------------------------------------------------------------------------------------
export function WarehousesPage() {
  const { data, error, reload } = useLoad<{ items: Warehouse[]; branches: { id: string; code: string; name: string }[]; canManage: boolean }>('/inventory/warehouses');
  const a = useAction();
  const [f, setF] = useState({ code: '', name: '', branchId: '' });
  const [edit, setEdit] = useState<Warehouse | null>(null);
  return (
    <>
      <div className="page-head"><div><h1>Warehouses</h1><p className="muted">Stock locations of this company. A warehouse with stock, reservations or open documents cannot be archived.</p></div></div>
      {error && <p className="error">{error}</p>}
      <div className="grid two">
        <section className="panel table-wrap">
          <table className="table" aria-label="Warehouses"><thead><tr><th>Code</th><th>Name</th><th>Branch</th><th className="num">Items in stock</th><th className="num">Stock value</th><th>State</th></tr></thead>
            <tbody>{data?.items.map((w) => (
              <tr key={w.id} className="clickable" tabIndex={0} onClick={() => setEdit(w)} onKeyDown={(e) => { if (e.key === 'Enter') setEdit(w); }} aria-selected={edit?.id === w.id}>
                <td className="ws-code">{w.code}</td><td>{w.name}</td><td>{w.branchCode ?? ''}</td><td className="num">{w.itemsInStock}</td><td className="num">{money(w.stockValue)}</td><td>{w.state}</td>
              </tr>))}</tbody></table>
        </section>
        <div className="stack">
          {data?.canManage && (
            <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/inventory/warehouses', { method: 'POST', body: { ...f, branchId: f.branchId || null } }, () => 'Warehouse created.')) { setF({ code: '', name: '', branchId: '' }); reload(); } }}>
              <h2>New warehouse</h2>
              <label>Code<input required maxLength={20} pattern="[A-Z0-9][A-Z0-9\-]{0,19}" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></label>
              <label>Name<input required maxLength={100} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
              <label>Branch<select value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}><option value="">None</option>{data.branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></label>
              <button className="primary" disabled={a.busy}>Create</button>
              <Feedback error={a.error} message={a.message} />
            </form>
          )}
          {edit && data?.canManage && (
            <section className="panel stack" aria-label="Edit warehouse">
              <h2>{edit.code}</h2>
              <label>Name<input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
              <div className="row">
                <button onClick={async () => { if (await a.run(`/inventory/warehouses/${edit.id}`, { method: 'PATCH', body: { name: edit.name }, headers: { 'if-match': `"${edit.version}"` } }, () => 'Saved.')) { setEdit(null); reload(); } }}>Save</button>
                <button onClick={async () => { if (await a.run(`/inventory/warehouses/${edit.id}`, { method: 'PATCH', body: { state: edit.state === 'active' ? 'archived' : 'active' }, headers: { 'if-match': `"${edit.version}"` } }, () => 'Saved.')) { setEdit(null); reload(); } }}>{edit.state === 'active' ? 'Archive' : 'Reactivate'}</button>
              </div>
              <History path={`/inventory/warehouses/${edit.id}/history`} />
            </section>
          )}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------------------------------
interface Avail { warehouseId: string; warehouseCode: string; variantId: string; sku: string; name: string; uom: string; onHand: string; reserved: string; available: string; value: string; unitCost: string | null; valuationMethod: string; reorderLevel: string | null; belowReorder: boolean }
export function AvailabilityPage() {
  const [q, setQ] = useState(''); const [wh, setWh] = useState(''); const [offset, setOffset] = useState(0);
  const { data, error } = useLoad<Paged<Avail>>(`/inventory/availability?q=${encodeURIComponent(q)}&warehouseId=${wh}&limit=50&offset=${offset}`);
  return (
    <>
      <div className="page-head"><div><h1>Availability</h1><p className="muted">Available = on hand − active reservations. Quantities in each item's base unit.</p></div></div>
      <section className="panel">
        <div className="toolbar">
          <input aria-label="Search items" placeholder="Search SKU or name" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} />
          <WarehouseSelect id="av-wh" label="Warehouse" value={wh} onChange={(v) => { setWh(v); setOffset(0); }} all />
        </div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table" aria-label="Availability"><thead><tr><th>SKU</th><th>Item</th><th>Warehouse</th><th className="num">On hand</th><th className="num">Reserved</th><th className="num">Available</th><th className="num">Unit cost</th><th className="num">Value</th></tr></thead>
          <tbody>{data?.items.map((r) => (
            <tr key={`${r.warehouseId}-${r.variantId}`}><td className="ws-code"><Link to={`/inventory/stock-ledger?variantId=${r.variantId}`}>{r.sku}</Link></td><td>{r.name}{r.belowReorder && <span className="tag bad"> below reorder</span>}</td><td>{r.warehouseCode}</td>
              <td className="num">{qty(r.onHand)} {r.uom}</td><td className="num">{qty(r.reserved)}</td><td className="num"><strong>{qty(r.available)}</strong></td><td className="num">{r.unitCost ?? '—'}</td><td className="num">{money(r.value)}</td></tr>))}</tbody></table></div>
        {data && data.items.length === 0 && <p className="muted">No stock yet. Post opening stock under Adjustments.</p>}
        {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Stock ledger
// ---------------------------------------------------------------------------------------------------
interface Movement { id: string; date: string; kind: string; warehouseCode: string; quantity: string; value: string; docType: string; docId: string; balanceQuantity: string; balanceValue: string; createdBy: string | null }
export function StockLedgerPage() {
  const [params] = useSearchParams();
  const initial = params.get('variantId');
  const [item, setItem] = useState<Item | null>(null);
  const [wh, setWh] = useState(''); const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const variantId = item?.id ?? initial;
  const { data, error } = useLoad<{ item: { sku: string; name: string; uom: string }; opening: { quantity: string; value: string }; items: Movement[]; closing: { quantity: string; value: string } }>(
    variantId ? `/inventory/stock-ledger?variantId=${variantId}&warehouseId=${wh}&from=${from}&to=${to}` : null);
  const docLink = (m: Movement) => (m.docType === 'adjustment' ? `/inventory/adjustments/${m.docId}` : `/inventory/transfers/${m.docId}`);
  return (
    <>
      <div className="page-head"><div><h1>Stock ledger</h1><p className="muted">Every movement of one item, append-only, with running quantity and value.</p></div></div>
      <section className="panel">
        <div className="toolbar">
          <ItemPicker value={item} onChange={setItem} />
          <WarehouseSelect id="sl-wh" label="Warehouse" value={wh} onChange={setWh} all />
          <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
        {error && <p className="error">{error}</p>}
        {!variantId && <p className="muted">Choose an item.</p>}
        {data && (
          <>
            <h2>{data.item.sku} · {data.item.name} <span className="muted small">({data.item.uom})</span></h2>
            <div className="table-wrap"><table className="table" aria-label="Stock ledger"><thead><tr><th>Date</th><th>Movement</th><th>Warehouse</th><th className="num">Quantity</th><th className="num">Value</th><th className="num">Balance qty</th><th className="num">Balance value</th><th>By</th></tr></thead>
              <tbody>
                <tr><td colSpan={5}>Opening</td><td className="num">{qty(data.opening.quantity)}</td><td className="num">{money(data.opening.value)}</td><td /></tr>
                {data.items.map((m) => <tr key={m.id}><td>{m.date.slice(0, 10)}</td><td><Link to={docLink(m)}>{KIND_LABEL[m.kind] ?? m.kind}</Link></td><td>{m.warehouseCode}</td>
                  <td className="num">{qty(m.quantity)}</td><td className="num">{money(m.value)}</td><td className="num">{qty(m.balanceQuantity)}</td><td className="num">{money(m.balanceValue)}</td><td>{m.createdBy ?? ''}</td></tr>)}
              </tbody>
              <tfoot><tr><td colSpan={5}>Closing</td><td className="num" data-testid="ledger-closing-qty">{qty(data.closing.quantity)}</td><td className="num">{money(data.closing.value)}</td><td /></tr></tfoot></table></div>
          </>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------------------------------
interface Reservation { id: string; warehouseCode: string; sku: string; name: string; quantity: string; sourceType: string; sourceRef: string; note: string | null; expiresAt: string | null; state: string; createdBy: string; createdAt: string; releaseReason: string | null }
export function ReservationsPage() {
  const [state, setState] = useState('active'); const [offset, setOffset] = useState(0);
  const { data, error, reload } = useLoad<Paged<Reservation> & { canManage: boolean }>(`/inventory/reservations?state=${state}&limit=25&offset=${offset}`);
  const a = useAction();
  const [item, setItem] = useState<Item | null>(null);
  const [f, setF] = useState({ warehouseId: '', quantity: '', sourceRef: '', expiresAt: '', note: '' });
  return (
    <>
      <div className="page-head"><div><h1>Reservations</h1><p className="muted">Reserved stock cannot be issued or transferred by anyone else until it is released or expires.</p></div></div>
      <div className="grid two">
        <section className="panel">
          <div className="toolbar"><label>Show<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}>{['active', 'expired', 'released', 'all'].map((s) => <option key={s} value={s}>{STATE_LABEL[s] ?? 'All'}</option>)}</select></label></div>
          {error && <p className="error">{error}</p>}
          <div className="table-wrap"><table className="table" aria-label="Reservations"><thead><tr><th>Item</th><th>Warehouse</th><th className="num">Quantity</th><th>For</th><th>Expires</th><th>State</th><th /></tr></thead>
            <tbody>{data?.items.map((r) => <tr key={r.id}><td>{r.sku} · {r.name}</td><td>{r.warehouseCode}</td><td className="num">{qty(r.quantity)}</td><td>{r.sourceRef}</td><td>{r.expiresAt ? fmtDate(r.expiresAt) : '—'}</td><td>{STATE_LABEL[r.state]}</td>
              <td>{data.canManage && r.state === 'active' && <button onClick={async () => { const reason = window.prompt('Reason for releasing this reservation') ?? ''; if (reason.trim().length >= 3 && await a.run(`/inventory/reservations/${r.id}/actions/release`, { method: 'POST', body: { reason } }, () => 'Released.')) reload(); }}>Release</button>}</td></tr>)}</tbody></table></div>
          {data && data.items.length === 0 && <p className="muted">No reservations.</p>}
          {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
        </section>
        {data?.canManage && (
          <form className="panel stack" onSubmit={async (e) => {
            e.preventDefault();
            if (!item) { a.setError('Choose an item'); return; }
            const body = { warehouseId: f.warehouseId, variantId: item.id, quantity: f.quantity, sourceRef: f.sourceRef, note: f.note || null, expiresAt: f.expiresAt ? new Date(f.expiresAt).toISOString() : null };
            if (await a.run('/inventory/reservations', { method: 'POST', body }, () => 'Reserved.')) { setF({ ...f, quantity: '', sourceRef: '', note: '' }); reload(); }
          }}>
            <h2>Reserve stock</h2>
            <ItemPicker value={item} onChange={setItem} />
            <WarehouseSelect id="rs-wh" label="Warehouse" value={f.warehouseId} onChange={(v) => setF({ ...f, warehouseId: v })} />
            <label>Quantity ({item?.baseUom ?? 'base unit'})<input required inputMode="decimal" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></label>
            <label>Reserved for (order or reference)<input required maxLength={100} value={f.sourceRef} onChange={(e) => setF({ ...f, sourceRef: e.target.value })} /></label>
            <label>Expires (optional)<input type="datetime-local" value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} /></label>
            <label>Note<input maxLength={300} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
            <button className="primary" disabled={a.busy}>Reserve</button>
            <Feedback error={a.error} message={a.message} />
          </form>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Stock document lines editor (adjustments: signed quantity + unit cost for stock in; transfers: positive)
// ---------------------------------------------------------------------------------------------------
interface DocLine { item: Item | null; uomId: string; quantity: string; unitCost: string }
const blankLine = (): DocLine => ({ item: null, uomId: '', quantity: '', unitCost: '' });
function LinesEditor({ lines, setLines, kind, scale }: { lines: DocLine[]; setLines: (l: DocLine[]) => void; kind: 'adjustment' | 'transfer'; scale: number }) {
  const set = (i: number, p: Partial<DocLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const lineValue = (l: DocLine) => {
    if (kind !== 'adjustment' || !isDecimal(l.quantity.replace(/^-/, '')) || l.quantity.startsWith('-') || !isDecimal(l.unitCost)) return null;
    const u = toUnits(l.quantity, 6) * toUnits(l.unitCost, 6); // scale 12
    const div = 10n ** BigInt(12 - scale);
    return fromUnits((u + div / 2n) / div, scale);                // half-up, as the server rounds
  };
  const incoming = lines.map(lineValue).filter((x): x is string => x !== null);
  return (
    <div className="table-wrap">
      <table className="table lines" aria-label="Lines"><thead><tr><th>Item</th><th>Unit</th><th className="num">Quantity{kind === 'adjustment' ? ' (+ in / − out)' : ''}</th>{kind === 'adjustment' && <><th className="num">Unit cost (stock in)</th><th className="num">Value</th></>}<th /></tr></thead>
        <tbody>{lines.map((l, i) => (
          <tr key={i}>
            <td><ItemPicker label={`Line ${i + 1} item`} value={l.item} onChange={(it) => set(i, { item: it, uomId: it?.baseUomId ?? '' })} /></td>
            <td><select aria-label={`Line ${i + 1} unit`} value={l.uomId} onChange={(e) => set(i, { uomId: e.target.value })}>{(l.item?.uoms ?? []).map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}</select></td>
            <td className="num"><input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" value={l.quantity} onChange={(e) => set(i, { quantity: e.target.value })} /></td>
            {kind === 'adjustment' && <>
              <td className="num"><input aria-label={`Line ${i + 1} unit cost`} inputMode="decimal" disabled={l.quantity.trim().startsWith('-')} value={l.quantity.trim().startsWith('-') ? '' : l.unitCost} onChange={(e) => set(i, { unitCost: e.target.value })} placeholder={l.quantity.trim().startsWith('-') ? 'at cost' : ''} /></td>
              <td className="num">{l.quantity.trim().startsWith('-') ? <span className="muted">at cost</span> : money(lineValue(l))}</td>
            </>}
            <td><button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button></td>
          </tr>))}</tbody>
        {kind === 'adjustment' && <tfoot><tr><td colSpan={4}>Stock in</td><td className="num" data-testid="adj-in-total">{money(sumDec(incoming, scale))}</td><td /></tr></tfoot>}
      </table>
      <button type="button" onClick={() => setLines([...lines, blankLine()])}>Add line</button>
    </div>
  );
}
const linesBody = (lines: DocLine[], kind: 'adjustment' | 'transfer') => lines.filter((l) => l.item).map((l) => ({
  variantId: l.item!.id, uomId: l.uomId || undefined, quantity: l.quantity.trim(),
  ...(kind === 'adjustment' && !l.quantity.trim().startsWith('-') ? { unitCost: l.unitCost.trim() } : {}),
}));

// ---------------------------------------------------------------------------------------------------
// Adjustments
// ---------------------------------------------------------------------------------------------------
interface AdjRow { id: string; date: string; reason: string; narration: string; state: string; totalValue: string | null; warehouseCode: string; voucherNo: string | null; lines: number; createdBy: string }
export function AdjustmentsPage() {
  const { id } = useParams();
  if (id === 'new') return <AdjustmentEditor />;
  if (id) return <AdjustmentDetail id={id} />;
  return <AdjustmentList />;
}
function AdjustmentList() {
  const [state, setState] = useState('all'); const [offset, setOffset] = useState(0);
  const { data, error } = useLoad<Paged<AdjRow> & { can: { create: boolean } }>(`/inventory/adjustments?state=${state}&limit=25&offset=${offset}`);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><h1>Stock adjustments</h1><p className="muted">Opening stock, count differences, damage and losses. Each posted adjustment books its inventory journal (IV) in the same step.</p></div>
        {data?.can.create && <Link to="/inventory/adjustments/new"><button className="primary">New adjustment</button></Link>}</div>
      <section className="panel">
        <div className="toolbar"><label>State<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}>{['all', 'draft', 'pending_approval', 'posted', 'reversed'].map((s) => <option key={s} value={s}>{STATE_LABEL[s] ?? 'All'}</option>)}</select></label></div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table" aria-label="Adjustments"><thead><tr><th>Date</th><th>Reason</th><th>Narration</th><th>Warehouse</th><th>Voucher</th><th className="num">Value</th><th>State</th></tr></thead>
          <tbody>{data?.items.map((r) => <tr key={r.id} className="clickable" tabIndex={0} onClick={() => nav(`/inventory/adjustments/${r.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') nav(`/inventory/adjustments/${r.id}`); }}>
            <td>{r.date.slice(0, 10)}</td><td>{REASONS.find(([k]) => k === r.reason)?.[1]}</td><td>{r.narration}</td><td>{r.warehouseCode}</td><td>{r.voucherNo ?? ''}</td><td className="num">{money(r.totalValue)}</td><td>{STATE_LABEL[r.state]}</td></tr>)}</tbody></table></div>
        {data && data.items.length === 0 && <p className="muted">No adjustments yet.</p>}
        {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
      </section>
    </>
  );
}

interface AdjDetail {
  id: string; warehouseId: string; warehouseCode: string; date: string; reason: string; narration: string; state: string; totalValue: string | null; journalId: string | null; voucherNo: string | null;
  reversalJournalId: string | null; reversalVoucherNo: string | null; reversalDate: string | null; reversalReason: string | null; createdBy: string; postedBy: string | null; postedAt: string | null; version: number;
  lines: { lineNo: number; variantId: string; sku: string; name: string; uomId: string; uom: string; enteredQuantity: string; quantity: string; baseUom: string; unitCost: string | null; value: string | null }[];
  approval: { id: string; state: string } | null;
  can: { edit: boolean; post: boolean; reverse: boolean; recall: boolean };
}

function AdjustmentEditor({ existing, onDone }: { existing?: AdjDetail; onDone?: () => void }) {
  const nav = useNavigate();
  const a = useAction();
  const [head, setHead] = useState({ warehouseId: existing?.warehouseId ?? '', date: existing?.date.slice(0, 10) ?? today(), reason: existing?.reason ?? 'opening', narration: existing?.narration ?? '' });
  const [lines, setLines] = useState<DocLine[]>(existing
    ? existing.lines.map((l) => ({ item: { id: l.variantId, sku: l.sku, name: l.name, baseUomId: '', baseUom: l.baseUom, valuationMethod: null, configured: true, uoms: [{ id: l.uomId, code: l.uom }] }, uomId: l.uomId, quantity: l.enteredQuantity, unitCost: l.unitCost ?? '' }))
    : [blankLine()]);
  const [key] = useState(randomKey('adj'));
  async function save(post: boolean) {
    const body = { ...head, lines: linesBody(lines, 'adjustment') };
    let id = existing?.id;
    if (existing) { if (!(await a.run(`/inventory/adjustments/${existing.id}`, { method: 'PUT', body, headers: { 'if-match': `"${existing.version}"` } }))) return; }
    else { const r = await a.run<{ id: string }>('/inventory/adjustments', { method: 'POST', body, headers: { 'idempotency-key': key } }); if (!r) return; id = r.id; }
    let postError: string | undefined;
    if (post) { try { await api(`/inventory/adjustments/${id}/actions/post`, { method: 'POST', body: {} }); } catch (e) { postError = `Saved as a draft, not posted: ${errorText(e)}`; } }
    nav(`/inventory/adjustments/${id}`, { replace: !!existing || !!postError, state: postError ? { postError } : null });
    onDone?.();
  }
  return (
    <>
      <div className="page-head"><div><h1>{existing ? 'Edit draft adjustment' : 'New stock adjustment'}</h1><p className="muted">Positive quantities add stock at the unit cost you enter; negative quantities take stock out at its current cost.</p></div></div>
      <form className="panel stack" onSubmit={(e) => { e.preventDefault(); void save(false); }}>
        <div className="form-cols">
          <WarehouseSelect id="adj-wh" label="Warehouse" value={head.warehouseId} onChange={(v) => setHead({ ...head, warehouseId: v })} />
          <label>Date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
          <label>Reason<select value={head.reason} onChange={(e) => setHead({ ...head, reason: e.target.value })}>{REASONS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label style={{ gridColumn: 'span 2' }}>Narration<input required maxLength={500} value={head.narration} onChange={(e) => setHead({ ...head, narration: e.target.value })} /></label>
        </div>
        <LinesEditor lines={lines} setLines={setLines} kind="adjustment" scale={2} />
        <Feedback error={a.error} />
        <div className="row"><button type="submit" disabled={a.busy}>Save draft</button><button type="button" className="primary" disabled={a.busy} onClick={() => void save(true)}>Save and post</button>
          <button type="button" onClick={() => (onDone ? onDone() : nav('/inventory/adjustments'))}>Cancel</button></div>
      </form>
    </>
  );
}

function AdjustmentDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<AdjDetail>(`/inventory/adjustments/${id}`);
  const nav = useNavigate();
  const a = useAction();
  const [editing, setEditing] = useState(false);
  const [rev, setRev] = useState({ reason: '', date: '' });
  const loc = useLocation();
  const postError = (loc.state as { postError?: string } | null)?.postError;
  if (!data) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  if (editing) return <AdjustmentEditor existing={data} onDone={() => { setEditing(false); reload(); }} />;
  return (
    <>
      <div className="page-head">
        <div><h1>{REASONS.find(([k]) => k === data.reason)?.[1]} · {data.warehouseCode}</h1>
          <p className="muted">{data.date.slice(0, 10)} · created by {data.createdBy}{data.postedBy && ` · posted by ${data.postedBy} ${fmtDate(data.postedAt)}`}</p></div>
        <span className="status" data-testid="adj-state">{STATE_LABEL[data.state]}</span>
      </div>
      <section className="panel">
        <p>{data.narration}</p>
        {data.voucherNo && <p>Inventory journal <Link to={`/accounting/journal-vouchers/${data.journalId}`} data-testid="adj-voucher">{data.voucherNo}</Link>{data.reversalVoucherNo && <> · reversed by <Link to={`/accounting/journal-vouchers/${data.reversalJournalId}`}>{data.reversalVoucherNo}</Link> on {data.reversalDate?.slice(0, 10)} ({data.reversalReason})</>}</p>}
        {data.state === 'pending_approval' && <p className="small">Waiting for an independent approver in the <Link to="/command-center/approvals-inbox">approvals inbox</Link>. Nothing is booked until it is approved.</p>}
        <div className="table-wrap"><table className="table" aria-label="Adjustment lines"><thead><tr><th>#</th><th>Item</th><th className="num">Quantity</th><th className="num">Base quantity</th><th className="num">Unit cost</th><th className="num">Value</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num">{qty(l.enteredQuantity)} {l.uom}</td><td className="num">{qty(l.quantity)} {l.baseUom}</td><td className="num">{l.unitCost ?? 'at cost'}</td><td className="num">{money(l.value)}</td></tr>)}</tbody>
          <tfoot><tr><td colSpan={5}>Net value</td><td className="num" data-testid="adj-total">{money(data.totalValue)}</td></tr></tfoot></table></div>
        <div className="row">
          {data.can.edit && <button onClick={() => setEditing(true)}>Edit draft</button>}
          {data.can.post && <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run<{ state: string; voucherNo?: string }>(`/inventory/adjustments/${id}/actions/post`, { method: 'POST', body: {} }, (r) => (r.state === 'posted' ? `Posted${r.voucherNo ? ` as ${r.voucherNo}` : ''}.` : 'Sent for approval.'))) reload(); }}>Post</button>}
          {data.can.edit && <button onClick={async () => { if (await a.run(`/inventory/adjustments/${id}`, { method: 'DELETE' })) nav('/inventory/adjustments'); }}>Delete draft</button>}
          {data.can.recall && <button onClick={async () => { if (await a.run(`/inventory/adjustments/${id}/actions/recall`, { method: 'POST', body: {} })) reload(); }}>Back to draft</button>}
        </div>
        {data.can.reverse && (
          <form className="form-cols" style={{ marginTop: 12 }} onSubmit={(e) => e.preventDefault()} aria-label="Reverse adjustment">
            <label>Reason<input required minLength={3} value={rev.reason} onChange={(e) => setRev({ ...rev, reason: e.target.value })} /></label>
            <label>Reversal date (blank = same date)<input type="date" value={rev.date} onChange={(e) => setRev({ ...rev, date: e.target.value })} /></label>
            <button disabled={rev.reason.trim().length < 3 || a.busy} onClick={async () => { if (await a.run<{ state?: string }>(`/inventory/adjustments/${id}/actions/reverse`, { method: 'POST', body: { reason: rev.reason, date: rev.date || undefined } }, (x) => x?.state === 'pending_approval' ? 'Sent for approval: this reversal is at or above the approval threshold, so another authorized person must approve it.' : 'Reversed.')) reload(); }}>Reverse</button>
          </form>
        )}
        <Feedback error={a.error ?? (data.state === 'draft' ? postError ?? null : null)} message={a.message} />
      </section>
      <History path={`/inventory/adjustments/${id}/history`} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------------------------------
interface TrfRow { id: string; date: string; receiveDate: string | null; narration: string; state: string; totalValue: string | null; fromCode: string; toCode: string; lines: number }
export function TransfersPage() {
  const { id } = useParams();
  if (id === 'new') return <TransferEditor />;
  if (id) return <TransferDetail id={id} />;
  return <TransferList />;
}
function TransferList() {
  const [state, setState] = useState('all'); const [offset, setOffset] = useState(0);
  const { data, error } = useLoad<Paged<TrfRow> & { can: { create: boolean } }>(`/inventory/transfers?state=${state}&limit=25&offset=${offset}`);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><h1>Transfers</h1><p className="muted">Move stock between warehouses at cost: dispatch takes it out of the source, receive puts it into the destination. In-transit stock stays in the company's valuation.</p></div>
        {data?.can.create && <Link to="/inventory/transfers/new"><button className="primary">New transfer</button></Link>}</div>
      <section className="panel">
        <div className="toolbar"><label>State<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}>{['all', 'draft', 'in_transit', 'received'].map((s) => <option key={s} value={s}>{STATE_LABEL[s] ?? 'All'}</option>)}</select></label></div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table" aria-label="Transfers"><thead><tr><th>Date</th><th>From</th><th>To</th><th>Narration</th><th className="num">Value</th><th>State</th></tr></thead>
          <tbody>{data?.items.map((r) => <tr key={r.id} className="clickable" tabIndex={0} onClick={() => nav(`/inventory/transfers/${r.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') nav(`/inventory/transfers/${r.id}`); }}>
            <td>{r.date.slice(0, 10)}</td><td>{r.fromCode}</td><td>{r.toCode}</td><td>{r.narration}</td><td className="num">{money(r.totalValue)}</td><td>{STATE_LABEL[r.state]}</td></tr>)}</tbody></table></div>
        {data && data.items.length === 0 && <p className="muted">No transfers yet.</p>}
        {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
      </section>
    </>
  );
}
interface TrfDetail { id: string; fromWarehouseId: string; fromCode: string; toWarehouseId: string; toCode: string; date: string; receiveDate: string | null; narration: string; state: string; totalValue: string | null; createdBy: string; dispatchedBy: string | null; dispatchedAt: string | null; receivedBy: string | null; receivedAt: string | null; version: number;
  lines: { lineNo: number; variantId: string; sku: string; name: string; uomId: string; uom: string; enteredQuantity: string; quantity: string; baseUom: string; value: string | null }[]; can: { edit: boolean; dispatch: boolean; receive: boolean } }
function TransferEditor({ existing, onDone }: { existing?: TrfDetail; onDone?: () => void }) {
  const nav = useNavigate(); const a = useAction();
  const [head, setHead] = useState({ fromWarehouseId: existing?.fromWarehouseId ?? '', toWarehouseId: existing?.toWarehouseId ?? '', date: existing?.date.slice(0, 10) ?? today(), narration: existing?.narration ?? '' });
  const [lines, setLines] = useState<DocLine[]>(existing
    ? existing.lines.map((l) => ({ item: { id: l.variantId, sku: l.sku, name: l.name, baseUomId: '', baseUom: l.baseUom, valuationMethod: null, configured: true, uoms: [{ id: l.uomId, code: l.uom }] }, uomId: l.uomId, quantity: l.enteredQuantity, unitCost: '' }))
    : [blankLine()]);
  const [key] = useState(randomKey('trf'));
  async function save() {
    const body = { ...head, lines: linesBody(lines, 'transfer') };
    if (existing) { if (await a.run(`/inventory/transfers/${existing.id}`, { method: 'PUT', body, headers: { 'if-match': `"${existing.version}"` } })) onDone?.(); return; }
    const r = await a.run<{ id: string }>('/inventory/transfers', { method: 'POST', body, headers: { 'idempotency-key': key } });
    if (r) nav(`/inventory/transfers/${r.id}`);
  }
  return (
    <>
      <div className="page-head"><div><h1>{existing ? 'Edit draft transfer' : 'New transfer'}</h1></div></div>
      <form className="panel stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="form-cols">
          <WarehouseSelect id="trf-from" label="From warehouse" value={head.fromWarehouseId} onChange={(v) => setHead({ ...head, fromWarehouseId: v })} />
          <WarehouseSelect id="trf-to" label="To warehouse" value={head.toWarehouseId} onChange={(v) => setHead({ ...head, toWarehouseId: v })} />
          <label>Dispatch date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
          <label style={{ gridColumn: 'span 2' }}>Narration<input required maxLength={500} value={head.narration} onChange={(e) => setHead({ ...head, narration: e.target.value })} /></label>
        </div>
        <LinesEditor lines={lines} setLines={setLines} kind="transfer" scale={2} />
        <Feedback error={a.error} />
        <div className="row"><button type="submit" className="primary" disabled={a.busy}>Save draft</button><button type="button" onClick={() => (onDone ? onDone() : nav('/inventory/transfers'))}>Cancel</button></div>
      </form>
    </>
  );
}
function TransferDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<TrfDetail>(`/inventory/transfers/${id}`);
  const nav = useNavigate(); const a = useAction();
  const [editing, setEditing] = useState(false);
  const [recvDate, setRecvDate] = useState('');
  if (!data) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  if (editing) return <TransferEditor existing={data} onDone={() => { setEditing(false); reload(); }} />;
  return (
    <>
      <div className="page-head">
        <div><h1>Transfer {data.fromCode} → {data.toCode}</h1>
          <p className="muted">{data.date.slice(0, 10)} · created by {data.createdBy}{data.dispatchedBy && ` · dispatched by ${data.dispatchedBy} ${fmtDate(data.dispatchedAt)}`}{data.receivedBy && ` · received by ${data.receivedBy} on ${data.receiveDate?.slice(0, 10)}`}</p></div>
        <span className="status" data-testid="trf-state">{STATE_LABEL[data.state]}</span>
      </div>
      <section className="panel">
        <p>{data.narration}</p>
        <div className="table-wrap"><table className="table" aria-label="Transfer lines"><thead><tr><th>#</th><th>Item</th><th className="num">Quantity</th><th className="num">Base quantity</th><th className="num">Value at cost</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num">{qty(l.enteredQuantity)} {l.uom}</td><td className="num">{qty(l.quantity)} {l.baseUom}</td><td className="num">{money(l.value)}</td></tr>)}</tbody>
          <tfoot><tr><td colSpan={4}>Total</td><td className="num" data-testid="trf-total">{money(data.totalValue)}</td></tr></tfoot></table></div>
        <div className="row">
          {data.can.edit && <button onClick={() => setEditing(true)}>Edit draft</button>}
          {data.can.dispatch && <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run(`/inventory/transfers/${id}/actions/dispatch`, { method: 'POST', body: {} }, () => 'Dispatched.')) reload(); }}>Dispatch</button>}
          {data.can.edit && <button onClick={async () => { if (await a.run(`/inventory/transfers/${id}`, { method: 'DELETE' })) nav('/inventory/transfers'); }}>Delete draft</button>}
          {data.can.receive && <>
            <label>Receive date (blank = dispatch date)<input type="date" value={recvDate} onChange={(e) => setRecvDate(e.target.value)} /></label>
            <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run(`/inventory/transfers/${id}/actions/receive`, { method: 'POST', body: { date: recvDate || undefined } }, () => 'Received.')) reload(); }}>Receive</button>
          </>}
        </div>
        <Feedback error={a.error} message={a.message} />
      </section>
      <History path={`/inventory/transfers/${id}/history`} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Valuation, reconciliation and settings
// ---------------------------------------------------------------------------------------------------
interface ValRow { variantId: string; sku: string; name: string; uom: string; valuationMethod: string; inventoryAccount: string; onHand: string; value: string; unitCost: string | null }
export function ValuationPage() {
  const { data, error } = useLoad<{ currency: string; items: ValRow[]; totals: { inStock: string; inTransit: string; total: string; generalLedger: string; difference: string; reconciled: boolean } }>('/inventory/valuation');
  const rec = useLoad<{ checks: { check: string; problems: string; detail: string | null }[]; ok: boolean }>('/inventory/reconcile');
  const st = useLoad<{ settings: { adjustmentAccountId: string | null; adjustmentApprovalThreshold: string | null; version: number } | null; accounts: { id: string; code: string; name: string }[]; canManage: boolean }>('/inventory/settings');
  const a = useAction();
  const [f, setF] = useState<{ adjustmentAccountId: string; adjustmentApprovalThreshold: string } | null>(null);
  const form = f ?? { adjustmentAccountId: st.data?.settings?.adjustmentAccountId ?? '', adjustmentApprovalThreshold: st.data?.settings?.adjustmentApprovalThreshold ?? '' };
  return (
    <>
      <div className="page-head"><div><h1>Stock valuation</h1><p className="muted">Value of stock on hand and in transit in {data?.currency ?? 'base currency'}, by the valuation method of each product, against the inventory accounts in the general ledger.</p></div>
        {data && <span className={data.totals.reconciled ? 'ok' : 'bad'} data-testid="valuation-status">{data.totals.reconciled ? 'Ties to the GL' : 'Does not tie to the GL'}</span>}</div>
      {error && <p className="error">{error}</p>}
      <div className="grid two">
        <section className="panel table-wrap">
          <table className="table" aria-label="Valuation"><thead><tr><th>SKU</th><th>Item</th><th>Method</th><th>Account</th><th className="num">On hand</th><th className="num">Unit cost</th><th className="num">Value</th></tr></thead>
            <tbody>{data?.items.map((r) => <tr key={r.variantId}><td className="ws-code">{r.sku}</td><td>{r.name}</td><td>{r.valuationMethod === 'fifo' ? 'FIFO' : 'Weighted average'}</td><td>{r.inventoryAccount}</td><td className="num">{qty(r.onHand)} {r.uom}</td><td className="num">{r.unitCost ?? '—'}</td><td className="num">{money(r.value)}</td></tr>)}</tbody>
            {data && <tfoot>
              <tr><td colSpan={6}>In warehouses</td><td className="num">{money(data.totals.inStock)}</td></tr>
              <tr><td colSpan={6}>In transit</td><td className="num">{money(data.totals.inTransit)}</td></tr>
              <tr><td colSpan={6}><strong>Total stock value</strong></td><td className="num" data-testid="valuation-total"><strong>{money(data.totals.total)}</strong></td></tr>
              <tr><td colSpan={6}>Inventory accounts in the GL</td><td className="num" data-testid="valuation-gl">{money(data.totals.generalLedger)}</td></tr>
              <tr><td colSpan={6}>Difference</td><td className="num">{money(data.totals.difference)}</td></tr>
            </tfoot>}
          </table>
        </section>
        <div className="stack">
          <section className="panel"><h2>Reconciliation</h2>
            {rec.data && <ul className="small" aria-label="Reconciliation checks">{rec.data.checks.map((c) => <li key={c.check}><span className={Number(c.problems) === 0 ? 'ok' : 'bad'}>{Number(c.problems) === 0 ? 'OK' : c.problems}</span> {c.check.replace(/_/g, ' ')}{c.detail && Number(c.problems) !== 0 ? ` (${c.detail})` : ''}</li>)}</ul>}
          </section>
          {st.data && (
            <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/inventory/settings', { method: 'PUT', body: { adjustmentAccountId: form.adjustmentAccountId || null, adjustmentApprovalThreshold: form.adjustmentApprovalThreshold || null } }, (x: { state?: string }) => x.state === 'pending_approval' ? 'Settings saved. The threshold change was sent for approval and applies only after another authorized person approves it.' : 'Settings saved.')) { setF(null); st.reload(); } }}>
              <h2>Settings</h2>
              <label>Stock adjustment account<select disabled={!st.data.canManage} value={form.adjustmentAccountId} onChange={(e) => setF({ ...form, adjustmentAccountId: e.target.value })}><option value="">Not set</option>{st.data.accounts.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}</select></label>
              <label>Approval needed from value (blank = never)<input disabled={!st.data.canManage} inputMode="decimal" value={form.adjustmentApprovalThreshold} onChange={(e) => setF({ ...form, adjustmentApprovalThreshold: e.target.value })} /></label>
              {st.data.canManage && <button disabled={a.busy}>Save settings</button>}
              <Feedback error={a.error} message={a.message} />
            </form>
          )}
        </div>
      </div>
    </>
  );
}
