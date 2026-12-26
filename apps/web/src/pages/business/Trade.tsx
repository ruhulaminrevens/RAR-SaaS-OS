// S300 purchase and S310 sales screens: purchase orders (maker-checker, partial receipt), goods receipts, 3-way
// matching, supplier bills, purchase returns; sales orders (list price, credit warning, reservation, partial delivery),
// deliveries, sales invoices and sales returns. Every posted document links its journal; the server does all checks.
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { money } from '../../lib/decimal.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';
import { Feedback, History, Pager, randomKey, today, useAction, type Paged } from './ui.tsx';
import { ItemPicker, qty, WarehouseSelect, type Item } from './Inventory.tsx';
import { PartyStatus } from './PartyStatus.tsx';
import { defaultUnit, inBaseUnit, Quantity, UnitSelect, type ItemUnit } from './units.tsx';

const STATE: Record<string, string> = { draft: 'Draft', approved: 'Approved', closed: 'Closed', cancelled: 'Cancelled', posted: 'Posted', reversed: 'Reversed', pending_approval: 'Waiting for approval' };
const PROGRESS: Record<string, string> = { none: 'Not yet', partial: 'Partly', full: 'Fully' };
const d10 = (s: string | null | undefined) => (s ? s.slice(0, 10) : '—');

interface Party { id: string; code: string; name: string; blocked: boolean; creditLimit?: string | null }
function PartySelect({ kind, value, onChange }: { kind: 'supplier' | 'customer'; value: string; onChange: (v: string) => void }) {
  const { data } = useLoad<{ items: Party[] }>(kind === 'supplier' ? '/purchase/suppliers' : '/sales/customers');
  return (
    <label>{kind === 'supplier' ? 'Supplier' : 'Customer'}
      <select aria-label={kind === 'supplier' ? 'Supplier' : 'Customer'} required value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose…</option>
        {data?.items.map((p) => <option key={p.id} value={p.id} disabled={p.blocked}>{p.code} · {p.name}{p.blocked ? ' (blocked)' : ''}</option>)}
      </select>
    </label>
  );
}

function ListTable<T extends { id: string }>({ label, rows, cols, to, empty }: { label: string; rows: T[] | undefined; cols: [string, (r: T) => ReactNode, boolean?][]; to: (r: T) => string; empty: string }) {
  const nav = useNavigate();
  return (
    <>
      <div className="table-wrap"><table className="table" aria-label={label}>
        <thead><tr>{cols.map(([h, , num]) => <th key={h} className={num ? 'num' : undefined}>{h}</th>)}</tr></thead>
        <tbody>{rows?.map((r) => (
          <tr key={r.id} className="clickable" tabIndex={0} onClick={() => nav(to(r))} onKeyDown={(e) => { if (e.key === 'Enter') nav(to(r)); }}>
            {cols.map(([h, f, num]) => <td key={h} className={num ? 'num' : undefined}>{f(r)}</td>)}
          </tr>))}</tbody>
      </table></div>
      {rows && rows.length === 0 && <p className="muted">{empty}</p>}
    </>
  );
}

function useList<T>(path: string) {
  const [offset, setOffset] = useState(0);
  const [q, setQ] = useState('');
  const sep = path.includes('?') ? '&' : '?';
  const r = useLoad<Paged<T> & { can?: { create: boolean } }>(`${path}${sep}limit=25&offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  const search = <label>Search<input type="search" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} /></label>;
  const pager = r.data && <Pager total={r.data.total} limit={r.data.limit} offset={r.data.offset} onPage={setOffset} />;
  return { ...r, search, pager };
}

const Loading = ({ error }: { error: string | null }) => <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
const Journal = ({ id, no, label = 'Journal' }: { id: string | null; no: string | null; label?: string }) => (no ? <p>{label} <Link to={`/accounting/journal-vouchers/${id}`} data-testid="doc-voucher">{no}</Link></p> : null);

/** Reason form shared by cancel / close / reverse. */
function ReasonAction({ label, path, ok, onDone, withDate }: { label: string; path: string; ok: (r: { state?: string }) => string; onDone: () => void; withDate?: boolean }) {
  const a = useAction();
  const [f, setF] = useState({ reason: '', date: '' });
  return (
    <form className="form-cols" style={{ marginTop: 12 }} aria-label={label} onSubmit={async (e) => {
      e.preventDefault();
      if (await a.run<{ state?: string }>(path, { method: 'POST', body: { reason: f.reason, ...(withDate && f.date ? { date: f.date } : {}) } }, ok)) { setF({ reason: '', date: '' }); onDone(); }
    }}>
      <label>{label} reason<input required minLength={3} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
      {withDate && <label>Date (blank = document date)<input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>}
      <button disabled={a.busy || f.reason.trim().length < 3}>{label}</button>
      <Feedback error={a.error} message={a.message} />
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------
// Order editor (purchase and sales)
// ---------------------------------------------------------------------------------------------------
interface OrderLine { item: Item | null; uomId: string; quantity: string; unitPrice: string; reason: string }
const blank = (): OrderLine => ({ item: null, uomId: '', quantity: '', unitPrice: '', reason: '' });
interface OrderDetailBase { id: string; number: string; warehouseId: string; warehouseCode: string; date: string; narration: string; state: string; netTotal: string; taxTotal: string; grossTotal: string; createdBy: string; approvedBy: string | null; approvedAt: string | null; closeReason: string | null; version: number }

function OrderEditor({ kind, existing, onDone }: { kind: 'purchase' | 'sales'; existing?: OrderDetailBase & { supplierId?: string; customerId?: string; priceListId?: string | null; lines: { variantId: string; sku: string; name: string; quantity: string; uomId: string | null; enteredQuantity: string | null; units: ItemUnit[]; unitPrice: string; listPrice?: string | null; priceOverrideReason?: string | null }[] }; onDone?: () => void }) {
  const nav = useNavigate(); const a = useAction();
  const base = kind === 'purchase' ? '/purchase/orders' : '/sales/orders';
  const page = kind === 'purchase' ? '/purchase/purchase-orders' : '/sales/sales-orders';
  const [head, setHead] = useState({ partyId: existing?.supplierId ?? existing?.customerId ?? '', warehouseId: existing?.warehouseId ?? '', date: existing?.date.slice(0, 10) ?? today(), narration: existing?.narration ?? '', priceListId: existing?.priceListId ?? '' });
  const lists = useLoad<{ items: { id: string; code: string; name: string; listType: string }[] }>(kind === 'sales' ? '/price-lists' : null);
  const [lines, setLines] = useState<OrderLine[]>(existing
    ? existing.lines.map((l) => ({ item: { id: l.variantId, sku: l.sku, name: l.name, baseUomId: l.units[0]!.id, baseUom: l.units[0]!.code, valuationMethod: null, configured: true, uoms: l.units },
      uomId: l.uomId ?? l.units[0]!.id, quantity: l.enteredQuantity ?? l.quantity,
      unitPrice: kind === 'sales' && !l.priceOverrideReason ? '' : l.unitPrice, reason: l.priceOverrideReason ?? '' }))
    : [blank()]);
  const set = (i: number, p: Partial<OrderLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...p } : l)));
  async function save() {
    const body = {
      [kind === 'purchase' ? 'supplierId' : 'customerId']: head.partyId, warehouseId: head.warehouseId, date: head.date, narration: head.narration,
      ...(kind === 'sales' && head.priceListId ? { priceListId: head.priceListId } : {}),
      lines: lines.filter((l) => l.item).map((l) => ({ variantId: l.item!.id, uomId: l.uomId, quantity: l.quantity.trim(),
        ...(l.unitPrice.trim() ? { unitPrice: l.unitPrice.trim() } : {}), ...(kind === 'sales' && l.unitPrice.trim() ? { priceOverrideReason: l.reason.trim() || undefined } : {}) })),
    };
    if (existing) { if (await a.run(`${base}/${existing.id}`, { method: 'PUT', body, headers: { 'if-match': `"${existing.version}"` } })) onDone?.(); return; }
    const r = await a.run<{ id: string }>(base, { method: 'POST', body });
    if (r) nav(`${page}/${r.id}`);
  }
  return (
    <>
      <div className="page-head"><div><h1>{existing ? `Edit draft ${existing.number}` : kind === 'purchase' ? 'New purchase order' : 'New sales order'}</h1>
        <p className="muted">{kind === 'purchase' ? 'Enter pieces or cartons; the price is per piece (base unit). Someone other than you approves the order before goods can be received.'
          : 'Prices come from the customer’s price list. The price is per piece (base unit), also when you enter cartons. Another price needs the price-override permission and a reason. Approval reserves the stock.'}</p></div></div>
      <form className="panel stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="form-cols">
          <PartySelect kind={kind === 'purchase' ? 'supplier' : 'customer'} value={head.partyId} onChange={(v) => setHead({ ...head, partyId: v })} />
          <WarehouseSelect id="order-wh" label="Warehouse" value={head.warehouseId} onChange={(v) => setHead({ ...head, warehouseId: v })} />
          <label>Order date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
          {kind === 'sales' && <label>Price list<select aria-label="Price list" value={head.priceListId} onChange={(e) => setHead({ ...head, priceListId: e.target.value })}>
            <option value="">Customer’s default</option>{lists.data?.items.filter((l) => l.listType !== 'purchase').map((l) => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}</select></label>}
          <label>Narration<input required maxLength={500} value={head.narration} onChange={(e) => setHead({ ...head, narration: e.target.value })} /></label>
        </div>
        <PartyStatus partyId={head.partyId} />
        <div className="table-wrap"><table className="table lines" aria-label="Order lines"><thead><tr><th>Item</th><th className="num">Quantity</th><th className="unit">Unit</th>
          <th className="num">{kind === 'purchase' ? 'Unit price' : 'Unit price (blank = list price)'}</th>{kind === 'sales' && <th>Override reason</th>}<th /></tr></thead>
          <tbody>{lines.map((l, i) => (
            <tr key={i}>
              <td><ItemPicker label={`Line ${i + 1} item`} value={l.item} onChange={(it) => set(i, { item: it, uomId: it?.id === l.item?.id ? l.uomId : it?.baseUomId ?? '' })} /></td>
              <td className="num"><input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" value={l.quantity} onChange={(e) => set(i, { quantity: e.target.value })} />
                <BaseHint quantity={l.quantity} uomId={l.uomId} units={l.item?.uoms} /></td>
              <td className="unit"><UnitSelect label={`Line ${i + 1} unit`} units={l.item?.uoms} value={l.uomId} onChange={(uomId) => set(i, { uomId })} /></td>
              <td className="num"><input aria-label={`Line ${i + 1} unit price`} inputMode="decimal" value={l.unitPrice} onChange={(e) => set(i, { unitPrice: e.target.value })} /></td>
              {kind === 'sales' && <td><input aria-label={`Line ${i + 1} override reason`} disabled={!l.unitPrice.trim()} value={l.reason} onChange={(e) => set(i, { reason: e.target.value })} /></td>}
              <td><button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button></td>
            </tr>))}</tbody></table>
          <button type="button" onClick={() => setLines([...lines, blank()])}>Add line</button></div>
        <Feedback error={a.error} />
        <div className="row"><button type="submit" className="primary" disabled={a.busy}>Save draft</button><button type="button" onClick={() => (onDone ? onDone() : nav(page))}>Cancel</button></div>
      </form>
    </>
  );
}

/** "= 240 PCS" below a quantity entered in another unit. */
function BaseHint({ quantity, uomId, units }: { quantity: string; uomId: string | undefined; units: ItemUnit[] | null | undefined }) {
  const b = inBaseUnit(quantity, uomId, units);
  return b ? <span className="muted small nowrap block">= {b}</span> : null;
}

type Entered = Record<string, { quantity: string; uomId: string }>;
/** Quantity entry against open lines (receive, deliver, bill, invoice, return). */
function QtyLines<L extends { id: string; units: ItemUnit[] }>({ rows, open, describe, values, setValues, label }: { rows: L[]; open: (l: L) => string; describe: (l: L) => ReactNode; values: Entered; setValues: (v: Entered) => void; label: string }) {
  return (
    <div className="table-wrap"><table className="table lines" aria-label={label}><thead><tr><th>Line</th><th className="num">Open</th><th className="num">Quantity now</th><th className="unit">Unit</th></tr></thead>
      <tbody>{rows.map((l, i) => {
        const v = values[l.id] ?? { quantity: '', uomId: defaultUnit(l.units) };
        const set = (p: Partial<typeof v>) => setValues({ ...values, [l.id]: { ...v, ...p } });
        return (
          <tr key={l.id}><td>{describe(l)}</td><td className="num"><Quantity value={open(l)} units={l.units} /></td>
            <td className="num"><input aria-label={`${label} ${i + 1} quantity`} inputMode="decimal" value={v.quantity} onChange={(e) => set({ quantity: e.target.value })} /><BaseHint quantity={v.quantity} uomId={v.uomId} units={l.units} /></td>
            <td className="unit"><UnitSelect label={`${label} ${i + 1} unit`} units={l.units} value={v.uomId} onChange={(uomId) => set({ uomId })} /></td></tr>);
      })}</tbody></table></div>
  );
}
const picked = (values: Entered, key: string) => Object.entries(values).filter(([, v]) => v.quantity.trim() && Number(v.quantity) !== 0).map(([id, v]) => ({ [key]: id, quantity: v.quantity.trim(), uomId: v.uomId }));

// ---------------------------------------------------------------------------------------------------
// Purchase orders and goods receipts
// ---------------------------------------------------------------------------------------------------
interface PoRow { id: string; number: string; date: string; state: string; supplierName: string; warehouseCode: string; grossTotal: string; received: string }
interface PoLine { id: string; uomId: string | null; enteredQuantity: string | null; units: ItemUnit[]; lineNo: number; variantId: string; sku: string; name: string; quantity: string; unitPrice: string; net: string; taxCode: string | null; received: string; openQuantity: string }
interface PoDetail extends OrderDetailBase { supplierId: string; supplierCode: string; supplierName: string; lines: PoLine[]; receipts: { id: string; number: string; date: string; state: string; value: string }[]; can: { edit: boolean; approve: boolean; cancel: boolean; close: boolean; receive: boolean } }

export function PurchaseOrdersPage() {
  const { id } = useParams();
  if (id === 'new') return <OrderEditor kind="purchase" />;
  if (id) return <PurchaseOrderDetail id={id} />;
  return <PurchaseOrderList />;
}
function PurchaseOrderList() {
  const [state, setState] = useState('all');
  const l = useList<PoRow>(`/purchase/orders?state=${state}`);
  return (
    <>
      <div className="page-head"><div><h1>Purchase orders</h1><p className="muted">Draft, approve (by someone else), receive in parts, then bill against the receipts.</p></div>
        {l.data?.can?.create && <Link to="/purchase/purchase-orders/new"><button className="primary">New purchase order</button></Link>}</div>
      <section className="panel">
        <div className="toolbar"><label>State<select value={state} onChange={(e) => setState(e.target.value)}>{['all', 'draft', 'approved', 'closed', 'cancelled'].map((s) => <option key={s} value={s}>{STATE[s] ?? 'All'}</option>)}</select></label>{l.search}</div>
        {l.error && <p className="error">{l.error}</p>}
        <ListTable label="Purchase orders" rows={l.data?.items} to={(r) => `/purchase/purchase-orders/${r.id}`} empty="No purchase orders yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], ['Supplier', (r) => r.supplierName], ['Warehouse', (r) => r.warehouseCode], ['Total', (r) => money(r.grossTotal), true], ['Received', (r) => PROGRESS[r.received]], ['State', (r) => STATE[r.state]]]} />
        {l.pager}
      </section>
    </>
  );
}
function PurchaseOrderDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<PoDetail>(`/purchase/orders/${id}`);
  const nav = useNavigate(); const a = useAction();
  const [editing, setEditing] = useState(false);
  const [recv, setRecv] = useState<Entered>({});
  const [recvDate, setRecvDate] = useState(today());
  const [key, setKey] = useState(randomKey('grn'));
  if (!data) return <Loading error={error} />;
  if (editing) return <OrderEditor kind="purchase" existing={data} onDone={() => { setEditing(false); reload(); }} />;
  const open = data.lines.filter((l) => Number(l.openQuantity) > 0);
  return (
    <>
      <div className="page-head"><div><h1>Purchase order {data.number}</h1>
        <p className="muted">{data.supplierCode} · {data.supplierName} · {d10(data.date)} · {data.warehouseCode} · created by {data.createdBy}{data.approvedBy && ` · approved by ${data.approvedBy} ${fmtDate(data.approvedAt)}`}</p></div>
        <span className="status" data-testid="po-state">{STATE[data.state]}</span></div>
      <section className="panel">
        <p>{data.narration}{data.closeReason && <> · <em>{data.closeReason}</em></>}</p>
        <div className="table-wrap"><table className="table" aria-label="Purchase order lines"><thead><tr><th>#</th><th>Item</th><th className="num">Ordered</th><th className="num">Unit price</th><th>Tax</th><th className="num">Net</th><th className="num">Received</th><th className="num">Open</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.id}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td><td className="num">{money(l.unitPrice, 4)}</td><td>{l.taxCode ?? '—'}</td><td className="num">{money(l.net)}</td><td className="num"><Quantity value={l.received} units={l.units} /></td><td className="num"><Quantity value={l.openQuantity} units={l.units} /></td></tr>)}</tbody>
          <tfoot><tr><td colSpan={5}>Net {money(data.netTotal)} · VAT {money(data.taxTotal)}</td><td className="num" data-testid="po-total" colSpan={3}>{money(data.grossTotal)}</td></tr></tfoot></table></div>
        {data.state === 'draft' && <PartyStatus partyId={data.supplierId} />}
        <div className="row">
          {data.can.edit && <button onClick={() => setEditing(true)}>Edit draft</button>}
          {data.can.approve && <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run(`/purchase/orders/${id}/actions/approve`, { method: 'POST', body: {} }, () => 'Approved.')) reload(); }}>Approve</button>}
          {data.can.edit && <button onClick={async () => { if (await a.run(`/purchase/orders/${id}`, { method: 'DELETE' })) nav('/purchase/purchase-orders'); }}>Delete draft</button>}
        </div>
        {data.state === 'draft' && !data.can.approve && <p className="small muted">Another person with approval rights approves this order.</p>}
        <Feedback error={a.error} message={a.message} />
        {data.can.cancel && <ReasonAction label="Cancel order" path={`/purchase/orders/${id}/actions/cancel`} ok={() => 'Cancelled.'} onDone={reload} />}
        {data.can.close && <ReasonAction label="Close order" path={`/purchase/orders/${id}/actions/close`} ok={() => 'Closed; the rest will not be received.'} onDone={reload} />}
      </section>
      {data.can.receive && (
        <form className="panel stack" aria-label="Receive goods" onSubmit={async (e) => {
          e.preventDefault();
          const r = await a.run<{ number: string }>(`/purchase/orders/${id}/actions/receive`, { method: 'POST', body: { date: recvDate, lines: picked(recv, 'orderLineId') }, headers: { 'idempotency-key': key } }, (x) => `Received as ${x.number}.`);
          if (r) { setRecv({}); setKey(randomKey('grn')); reload(); }
        }}>
          <h2>Receive goods</h2>
          <label>Receipt date<input type="date" required value={recvDate} onChange={(e) => setRecvDate(e.target.value)} /></label>
          <PartyStatus partyId={data.supplierId} />
          <QtyLines label="Receive line" rows={open} open={(l) => l.openQuantity} describe={(l) => `${l.lineNo}. ${l.sku} · ${l.name}`} values={recv} setValues={setRecv} />
          <button className="primary" disabled={a.busy || picked(recv, 'x').length === 0}>Post goods receipt</button>
        </form>
      )}
      {data.receipts.length > 0 && <section className="panel"><h2>Goods receipts</h2><ul>{data.receipts.map((r) => <li key={r.id}><Link to={`/purchase/goods-receipts/${r.id}`}>{r.number}</Link> · {d10(r.date)} · {money(r.value)} · {STATE[r.state]}</li>)}</ul></section>}
      <History path={`/purchase/orders/${id}/history`} />
    </>
  );
}

interface GrnRow { id: string; number: string; date: string; orderNumber: string; supplierName: string; warehouseCode: string; state: string; value: string; voucherNo: string | null }
export function GoodsReceiptsPage() {
  const { id } = useParams();
  if (id) return <GoodsReceiptDetail id={id} />;
  return <GoodsReceiptList />;
}
function GoodsReceiptList() {
  const l = useList<GrnRow>('/purchase/receipts');
  return (
    <>
      <div className="page-head"><div><h1>Goods receipts</h1><p className="muted">Receipts are posted from an approved purchase order: stock in at the order price, credited to goods received not invoiced (GRNI). A wrong receipt is corrected with a purchase return.</p></div></div>
      <section className="panel"><div className="toolbar">{l.search}</div>{l.error && <p className="error">{l.error}</p>}
        <ListTable label="Goods receipts" rows={l.data?.items} to={(r) => `/purchase/goods-receipts/${r.id}`} empty="No goods received yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], ['Order', (r) => r.orderNumber], ['Supplier', (r) => r.supplierName], ['Warehouse', (r) => r.warehouseCode], ['Voucher', (r) => r.voucherNo ?? ''], ['Value', (r) => money(r.value), true]]} />
        {l.pager}</section>
    </>
  );
}
interface GrnDetail { id: string; number: string; orderId: string; orderNumber: string; supplierCode: string; supplierName: string; warehouseCode: string; date: string; state: string; value: string; journalId: string | null; voucherNo: string | null; createdBy: string;
  lines: { id: string; lineNo: number; sku: string; name: string; units: ItemUnit[]; quantity: string; unitCost: string; value: string; billed: string; returned: string; openToBill: string }[]; can: { bill: boolean; return: boolean } }
function GoodsReceiptDetail({ id }: { id: string }) {
  const { data, error } = useLoad<GrnDetail>(`/purchase/receipts/${id}`);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div className="page-head"><div><h1>Goods receipt {data.number}</h1><p className="muted">{data.supplierCode} · {data.supplierName} · {d10(data.date)} · {data.warehouseCode} · order <Link to={`/purchase/purchase-orders/${data.orderId}`}>{data.orderNumber}</Link> · by {data.createdBy}</p></div>
        <span className="status">{STATE[data.state]}</span></div>
      <section className="panel">
        <Journal id={data.journalId} no={data.voucherNo} label="Inventory journal" />
        <div className="table-wrap"><table className="table" aria-label="Receipt lines"><thead><tr><th>#</th><th>Item</th><th className="num">Received</th><th className="num">Unit cost</th><th className="num">Value</th><th className="num">Billed</th><th className="num">Returned</th><th className="num">Open to bill</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.id}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td><td className="num">{money(l.unitCost, 4)}</td><td className="num">{money(l.value)}</td><td className="num"><Quantity value={l.billed} units={l.units} /></td><td className="num"><Quantity value={l.returned} units={l.units} /></td><td className="num"><Quantity value={l.openToBill} units={l.units} /></td></tr>)}</tbody>
          <tfoot><tr><td colSpan={4}>Total</td><td className="num" data-testid="grn-total">{money(data.value)}</td><td colSpan={3} /></tr></tfoot></table></div>
        <div className="row">{data.can.bill && <Link to="/purchase/supplier-bills/new"><button>Book supplier bill</button></Link>}{data.can.return && <Link to="/purchase/purchase-returns/new"><button>Return goods</button></Link>}</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Three-way matching, supplier bills, purchase returns
// ---------------------------------------------------------------------------------------------------
interface MatchRow { receiptLineId: string; units: ItemUnit[]; receiptNumber: string; date: string; orderNumber: string; supplierId: string; supplierCode: string; sku: string; name: string; ordered: string; orderPrice: string; received: string; billed: string; returned: string; openToBill: string }
export function MatchingPage() {
  const [show, setShow] = useState('open');
  const { data, error } = useLoad<{ items: MatchRow[] }>(`/purchase/matching?show=${show}`);
  return (
    <>
      <div className="page-head"><div><h1>Three-way matching</h1><p className="muted">Order, receipt and bill side by side. A bill line must match the order price and cannot exceed what was received and kept.</p></div></div>
      <section className="panel">
        <div className="toolbar"><label>Show<select value={show} onChange={(e) => setShow(e.target.value)}><option value="open">Not fully billed</option><option value="all">All receipts</option></select></label></div>
        {error && <p className="error">{error}</p>}
        <div className="table-wrap"><table className="table" aria-label="Three-way matching"><thead><tr><th>Receipt</th><th>Order</th><th>Supplier</th><th>Item</th><th className="num">Ordered</th><th className="num">Order price</th><th className="num">Received</th><th className="num">Returned</th><th className="num">Billed</th><th className="num">Open to bill</th></tr></thead>
          <tbody>{data?.items.map((r) => <tr key={r.receiptLineId}><td>{r.receiptNumber}</td><td>{r.orderNumber}</td><td>{r.supplierCode}</td><td>{r.sku} · {r.name}</td><td className="num"><Quantity value={r.ordered} units={r.units} /></td><td className="num">{money(r.orderPrice, 4)}</td><td className="num"><Quantity value={r.received} units={r.units} /></td><td className="num"><Quantity value={r.returned} units={r.units} /></td><td className="num"><Quantity value={r.billed} units={r.units} /></td><td className="num"><Quantity value={r.openToBill} units={r.units} /></td></tr>)}</tbody></table></div>
        {data && data.items.length === 0 && <p className="muted">Everything received has been billed.</p>}
      </section>
    </>
  );
}

interface BillRow { id: string; number: string; supplierRef: string; date: string; dueDate: string; supplierName: string; grossTotal: string; state: string; voucherNo: string | null }
export function SupplierBillsPage() {
  const { id } = useParams();
  if (id === 'new') return <BillEditor />;
  if (id) return <BillDetail id={id} />;
  return <BillList />;
}
function BillList() {
  const l = useList<BillRow>('/purchase/bills');
  return (
    <>
      <div className="page-head"><div><h1>Supplier bills</h1><p className="muted">Bills are matched to goods receipts: Dr GRNI and input VAT, Cr the supplier’s payable.</p></div>
        {l.data?.can?.create && <Link to="/purchase/supplier-bills/new"><button className="primary">New bill</button></Link>}</div>
      <section className="panel"><div className="toolbar">{l.search}</div>{l.error && <p className="error">{l.error}</p>}
        <ListTable label="Supplier bills" rows={l.data?.items} to={(r) => `/purchase/supplier-bills/${r.id}`} empty="No bills yet."
          cols={[['Number', (r) => r.number], ['Supplier invoice', (r) => r.supplierRef], ['Date', (r) => d10(r.date)], ['Due', (r) => d10(r.dueDate)], ['Supplier', (r) => r.supplierName], ['Voucher', (r) => r.voucherNo ?? ''], ['Total', (r) => money(r.grossTotal), true], ['State', (r) => STATE[r.state]]]} />
        {l.pager}</section>
    </>
  );
}
function BillEditor() {
  const nav = useNavigate(); const a = useAction();
  const [head, setHead] = useState({ supplierId: '', supplierRef: '', date: today(), narration: '' });
  const [vals, setVals] = useState<Entered>({});
  const [key] = useState(randomKey('bill'));
  const { data } = useLoad<{ items: MatchRow[] }>(head.supplierId ? `/purchase/matching?supplierId=${head.supplierId}&show=open` : null);
  return (
    <>
      <div className="page-head"><div><h1>New supplier bill</h1><p className="muted">Pick the receipt lines this supplier invoice covers. The price is the order price; VAT uses the rate on the bill date.</p></div></div>
      <form className="panel stack" onSubmit={async (e) => {
        e.preventDefault();
        const r = await a.run<{ id: string }>('/purchase/bills', { method: 'POST', body: { ...head, narration: head.narration || undefined, lines: picked(vals, 'receiptLineId') }, headers: { 'idempotency-key': key } });
        if (r) nav(`/purchase/supplier-bills/${r.id}`);
      }}>
        <div className="form-cols">
          <PartySelect kind="supplier" value={head.supplierId} onChange={(v) => { setHead({ ...head, supplierId: v }); setVals({}); }} />
          <label>Supplier invoice number<input required maxLength={100} value={head.supplierRef} onChange={(e) => setHead({ ...head, supplierRef: e.target.value })} /></label>
          <label>Bill date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
        </div>
        <PartyStatus partyId={head.supplierId} />
        {data && <QtyLines label="Bill line" rows={data.items.map((m) => ({ ...m, id: m.receiptLineId }))} open={(m) => m.openToBill} values={vals} setValues={setVals}
          describe={(m) => `${m.receiptNumber} · ${m.sku} · ${m.name} @ ${money(m.orderPrice, 4)}`} />}
        {data && data.items.length === 0 && <p className="muted">Nothing from this supplier is waiting to be billed.</p>}
        <Feedback error={a.error} />
        <div className="row"><button className="primary" disabled={a.busy || picked(vals, 'x').length === 0}>Post bill</button><button type="button" onClick={() => nav('/purchase/supplier-bills')}>Cancel</button></div>
      </form>
    </>
  );
}
interface InvoiceLike { id: string; number: string; date: string; dueDate: string; netTotal: string; taxTotal: string; grossTotal: string; state: string; journalId: string | null; voucherNo: string | null; reversalJournalId: string | null; reversalVoucherNo: string | null; reversalReason: string | null; createdBy: string;
  lines: { lineNo: number; sku: string; name: string; units: ItemUnit[]; quantity: string; unitPrice: string; taxRate: string; net: string; tax: string; gross: string; receiptNumber?: string; deliveryNumber?: string }[]; can: { reverse: boolean } }
function InvoiceLikeDetail({ title, sub, data, reload, reversePath }: { title: string; sub: ReactNode; data: InvoiceLike; reload: () => void; reversePath: string }) {
  return (
    <>
      <div className="page-head"><div><h1>{title}</h1><p className="muted">{sub} · {d10(data.date)} · due {d10(data.dueDate)} · by {data.createdBy}</p></div><span className="status" data-testid="doc-state">{STATE[data.state]}</span></div>
      <section className="panel">
        <Journal id={data.journalId} no={data.voucherNo} />
        {data.reversalVoucherNo && <p>Reversed by <Link to={`/accounting/journal-vouchers/${data.reversalJournalId}`}>{data.reversalVoucherNo}</Link> ({data.reversalReason}). The number is not reused.</p>}
        <div className="table-wrap"><table className="table" aria-label="Lines"><thead><tr><th>#</th><th>Source</th><th>Item</th><th className="num">Quantity</th><th className="num">Unit price</th><th className="num">VAT %</th><th className="num">Net</th><th className="num">VAT</th><th className="num">Gross</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.receiptNumber ?? l.deliveryNumber}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td><td className="num">{money(l.unitPrice, 4)}</td><td className="num">{qty(l.taxRate)}</td><td className="num">{money(l.net)}</td><td className="num">{money(l.tax)}</td><td className="num">{money(l.gross)}</td></tr>)}</tbody>
          <tfoot><tr><td colSpan={6}>Total</td><td className="num">{money(data.netTotal)}</td><td className="num">{money(data.taxTotal)}</td><td className="num" data-testid="doc-total">{money(data.grossTotal)}</td></tr></tfoot></table></div>
        {data.can.reverse && <ReasonAction label="Reverse" withDate path={reversePath} onDone={reload}
          ok={(r) => (r.state === 'pending_approval' ? 'Sent for approval: at or above the approval threshold another authorized person must approve the reversal.' : 'Reversed.')} />}
      </section>
    </>
  );
}
function BillDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<InvoiceLike & { supplierRef: string; supplierCode: string; supplierName: string }>(`/purchase/bills/${id}`);
  if (!data) return <Loading error={error} />;
  return <><InvoiceLikeDetail title={`Supplier bill ${data.number}`} sub={`${data.supplierCode} · ${data.supplierName} · invoice ${data.supplierRef}`} data={data} reload={reload} reversePath={`/purchase/bills/${id}/actions/reverse`} /></>;
}

interface ReturnRow { id: string; number: string; date: string; reason: string; supplierName?: string; customerName?: string; debitNote?: string; creditNote?: string; stockValue: string; voucherNo: string | null }
interface ReturnDetail { id: string; number: string; date: string; reason: string; supplierCode?: string; supplierName?: string; customerCode?: string; customerName?: string; netTotal: string; taxTotal: string; grossTotal: string; stockValue: string; journalId: string | null; voucherNo: string | null; createdBy: string;
  lines: { lineNo: number; receiptNumber?: string; deliveryNumber?: string; sku: string; name: string; units: ItemUnit[]; quantity: string; creditedQuantity: string; unitPrice: string; net: string; tax: string; gross: string; stockValue: string | null }[] }
function ReturnView({ kind, id }: { kind: 'purchase' | 'sales'; id: string }) {
  const { data, error } = useLoad<ReturnDetail>(`/${kind}/returns/${id}`);
  if (!data) return <Loading error={error} />;
  const note = kind === 'purchase' ? 'Debit note' : 'Credit note';
  return (
    <>
      <div className="page-head"><div><h1>{kind === 'purchase' ? 'Purchase return' : 'Sales return'} {data.number}</h1>
        <p className="muted">{data.supplierCode ?? data.customerCode} · {data.supplierName ?? data.customerName} · {d10(data.date)} · {data.reason} · by {data.createdBy}</p></div></div>
      <section className="panel">
        <Journal id={data.journalId} no={data.voucherNo} />
        <p>Stock value {money(data.stockValue)} · {note} <strong data-testid="note-total">{money(data.grossTotal)}</strong> (net {money(data.netTotal)}, VAT {money(data.taxTotal)})</p>
        <div className="table-wrap"><table className="table" aria-label="Return lines"><thead><tr><th>#</th><th>Source</th><th>Item</th><th className="num">Returned</th><th className="num">On {note.toLowerCase()}</th><th className="num">Unit price</th><th className="num">Gross</th><th className="num">Stock value</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.receiptNumber ?? l.deliveryNumber}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td><td className="num"><Quantity value={l.creditedQuantity} units={l.units} /></td><td className="num">{money(l.unitPrice, 4)}</td><td className="num">{money(l.gross)}</td><td className="num">{money(l.stockValue)}</td></tr>)}</tbody></table></div>
      </section>
    </>
  );
}
function ReturnList({ kind }: { kind: 'purchase' | 'sales' }) {
  const l = useList<ReturnRow>(`/${kind}/returns`);
  const page = kind === 'purchase' ? '/purchase/purchase-returns' : '/sales/returns';
  return (
    <>
      <div className="page-head"><div><h1>{kind === 'purchase' ? 'Purchase returns' : 'Sales returns'}</h1>
        <p className="muted">{kind === 'purchase' ? 'Goods sent back to the supplier. The billed part becomes a debit note at the order price; any cost difference goes to the purchase variance account.'
          : 'Goods taken back from the customer at their original issue cost. The invoiced part becomes a credit note at the order price.'}</p></div>
        {l.data?.can?.create && <Link to={`${page}/new`}><button className="primary">New return</button></Link>}</div>
      <section className="panel"><div className="toolbar">{l.search}</div>{l.error && <p className="error">{l.error}</p>}
        <ListTable label={kind === 'purchase' ? 'Purchase returns' : 'Sales returns'} rows={l.data?.items} to={(r) => `${page}/${r.id}`} empty="No returns yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], [kind === 'purchase' ? 'Supplier' : 'Customer', (r) => r.supplierName ?? r.customerName], ['Reason', (r) => r.reason], ['Voucher', (r) => r.voucherNo ?? ''],
            ['Stock value', (r) => money(r.stockValue), true], [kind === 'purchase' ? 'Debit note' : 'Credit note', (r) => money(r.debitNote ?? r.creditNote), true]]} />
        {l.pager}</section>
    </>
  );
}
function ReturnEditor({ kind }: { kind: 'purchase' | 'sales' }) {
  const nav = useNavigate(); const a = useAction();
  const [head, setHead] = useState({ partyId: '', date: today(), reason: '' });
  const [vals, setVals] = useState<Entered>({});
  const [key] = useState(randomKey('ret'));
  const page = kind === 'purchase' ? '/purchase/purchase-returns' : '/sales/returns';
  const src = useLoad<{ items: (MatchRow & InvRow)[] }>(head.partyId
    ? (kind === 'purchase' ? `/purchase/matching?supplierId=${head.partyId}&show=all` : `/sales/invoiceable?customerId=${head.partyId}&show=all`) : null);
  const rows = (src.data?.items ?? []).map((m) => kind === 'purchase'
    ? { ...m, id: m.receiptLineId, open: String(Number(m.received) - Number(m.returned)), label: `${m.receiptNumber} · ${m.sku} · ${m.name}` }
    : { ...m, id: m.deliveryLineId, open: String(Number(m.delivered) - Number(m.returned)), label: `${m.deliveryNumber} · ${m.sku} · ${m.name}` }).filter((r) => Number(r.open) > 0);
  return (
    <>
      <div className="page-head"><div><h1>New {kind === 'purchase' ? 'purchase' : 'sales'} return</h1></div></div>
      <form className="panel stack" onSubmit={async (e) => {
        e.preventDefault();
        const r = await a.run<{ id: string }>(`/${kind}/returns`, { method: 'POST', headers: { 'idempotency-key': key },
          body: { [kind === 'purchase' ? 'supplierId' : 'customerId']: head.partyId, date: head.date, reason: head.reason, lines: picked(vals, kind === 'purchase' ? 'receiptLineId' : 'deliveryLineId') } });
        if (r) nav(`${page}/${r.id}`);
      }}>
        <div className="form-cols">
          <PartySelect kind={kind === 'purchase' ? 'supplier' : 'customer'} value={head.partyId} onChange={(v) => { setHead({ ...head, partyId: v }); setVals({}); }} />
          <label>Return date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
          <label>Reason<input required minLength={3} maxLength={300} value={head.reason} onChange={(e) => setHead({ ...head, reason: e.target.value })} /></label>
        </div>
        <PartyStatus partyId={head.partyId} />
        {src.data && <QtyLines label="Return line" rows={rows} open={(r) => r.open} describe={(r) => r.label} values={vals} setValues={setVals} />}
        {src.data && rows.length === 0 && <p className="muted">Nothing to return for this {kind === 'purchase' ? 'supplier' : 'customer'}.</p>}
        <Feedback error={a.error} />
        <div className="row"><button className="primary" disabled={a.busy || picked(vals, 'x').length === 0}>Post return</button><button type="button" onClick={() => nav(page)}>Cancel</button></div>
      </form>
    </>
  );
}
export function PurchaseReturnsPage() {
  const { id } = useParams();
  if (id === 'new') return <ReturnEditor kind="purchase" />;
  if (id) return <ReturnView kind="purchase" id={id} />;
  return <ReturnList kind="purchase" />;
}

// ---------------------------------------------------------------------------------------------------
// Sales orders, deliveries, invoices, returns
// ---------------------------------------------------------------------------------------------------
interface SoRow { id: string; number: string; date: string; state: string; customerName: string; warehouseCode: string; grossTotal: string; delivered: string }
interface SoLine { id: string; uomId: string | null; enteredQuantity: string | null; units: ItemUnit[]; lineNo: number; variantId: string; sku: string; name: string; quantity: string; unitPrice: string; listPrice: string | null; priceOverrideReason: string | null; net: string; taxCode: string | null; delivered: string; openQuantity: string; reserved: string | null }
interface SoDetail extends OrderDetailBase { customerId: string; customerCode: string; priceListId: string | null; customerName: string; priceListCode: string | null; creditLimit: string | null; creditExposure: string | null; lines: SoLine[];
  deliveries: { id: string; number: string; date: string; state: string; cost: string }[]; can: { edit: boolean; approve: boolean; cancel: boolean; close: boolean; deliver: boolean } }

export function SalesOrdersPage() {
  const { id } = useParams();
  if (id === 'new') return <OrderEditor kind="sales" />;
  if (id) return <SalesOrderDetail id={id} />;
  return <SalesOrderList />;
}
function SalesOrderList() {
  const [state, setState] = useState('all');
  const l = useList<SoRow>(`/sales/orders?state=${state}`);
  return (
    <>
      <div className="page-head"><div><h1>Sales orders</h1><p className="muted">Approval (by someone else) reserves the stock; deliveries can be partial. A crossed credit limit is shown as a warning.</p></div>
        {l.data?.can?.create && <Link to="/sales/sales-orders/new"><button className="primary">New sales order</button></Link>}</div>
      <section className="panel">
        <div className="toolbar"><label>State<select value={state} onChange={(e) => setState(e.target.value)}>{['all', 'draft', 'approved', 'closed', 'cancelled'].map((s) => <option key={s} value={s}>{STATE[s] ?? 'All'}</option>)}</select></label>{l.search}</div>
        {l.error && <p className="error">{l.error}</p>}
        <ListTable label="Sales orders" rows={l.data?.items} to={(r) => `/sales/sales-orders/${r.id}`} empty="No sales orders yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], ['Customer', (r) => r.customerName], ['Warehouse', (r) => r.warehouseCode], ['Total', (r) => money(r.grossTotal), true], ['Delivered', (r) => PROGRESS[r.delivered]], ['State', (r) => STATE[r.state]]]} />
        {l.pager}
      </section>
    </>
  );
}
function SalesOrderDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<SoDetail>(`/sales/orders/${id}`);
  const nav = useNavigate(); const a = useAction();
  const [editing, setEditing] = useState(false);
  const [dv, setDv] = useState<Entered>({});
  const [dvDate, setDvDate] = useState(today());
  const [key, setKey] = useState(randomKey('dlv'));
  if (!data) return <Loading error={error} />;
  if (editing) return <OrderEditor kind="sales" existing={data} onDone={() => { setEditing(false); reload(); }} />;
  const open = data.lines.filter((l) => Number(l.openQuantity) > 0);
  return (
    <>
      <div className="page-head"><div><h1>Sales order {data.number}</h1>
        <p className="muted">{data.customerCode} · {data.customerName} · {d10(data.date)} · {data.warehouseCode}{data.priceListCode && ` · price list ${data.priceListCode}`} · created by {data.createdBy}{data.approvedBy && ` · approved by ${data.approvedBy} ${fmtDate(data.approvedAt)}`}</p></div>
        <span className="status" data-testid="so-state">{STATE[data.state]}</span></div>
      <section className="panel">
        <p>{data.narration}{data.closeReason && <> · <em>{data.closeReason}</em></>}</p>
        {data.creditLimit && <p className="small">Credit used at approval: {money(data.creditExposure)} of limit {money(data.creditLimit)}</p>}
        <div className="table-wrap"><table className="table" aria-label="Sales order lines"><thead><tr><th>#</th><th>Item</th><th className="num">Ordered</th><th className="num">Unit price</th><th>Tax</th><th className="num">Net</th><th className="num">Delivered</th><th className="num">Reserved</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.id}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td>
            <td className="num">{money(l.unitPrice, 4)}{l.priceOverrideReason && <span className="muted small" title={l.priceOverrideReason}> (list {money(l.listPrice, 4)})</span>}</td><td>{l.taxCode ?? '—'}</td>
            <td className="num">{money(l.net)}</td><td className="num"><Quantity value={l.delivered} units={l.units} /></td><td className="num"><Quantity value={l.reserved ?? '0'} units={l.units} /></td></tr>)}</tbody>
          <tfoot><tr><td colSpan={5}>Net {money(data.netTotal)} · VAT {money(data.taxTotal)}</td><td className="num" data-testid="so-total" colSpan={3}>{money(data.grossTotal)}</td></tr></tfoot></table></div>
        {data.state === 'draft' && <PartyStatus partyId={data.customerId} credit={data.grossTotal} />}
        <div className="row">
          {data.can.edit && <button onClick={() => setEditing(true)}>Edit draft</button>}
          {data.can.approve && <button className="primary" disabled={a.busy} onClick={async () => { if (await a.run<{ overLimitBy: string | null }>(`/sales/orders/${id}/actions/approve`, { method: 'POST', body: {} },
            (r) => `Approved; stock reserved.${r.overLimitBy ? ` Credit limit crossed by ${money(r.overLimitBy)}.` : ''}`)) reload(); }}>Approve</button>}
          {data.can.edit && <button onClick={async () => { if (await a.run(`/sales/orders/${id}`, { method: 'DELETE' })) nav('/sales/sales-orders'); }}>Delete draft</button>}
        </div>
        {data.state === 'draft' && !data.can.approve && <p className="small muted">Another person with approval rights approves this order.</p>}
        <Feedback error={a.error} message={a.message} />
        {data.can.cancel && <ReasonAction label="Cancel order" path={`/sales/orders/${id}/actions/cancel`} ok={() => 'Cancelled; reservations released.'} onDone={reload} />}
        {data.can.close && <ReasonAction label="Close order" path={`/sales/orders/${id}/actions/close`} ok={() => 'Closed; the rest is released.'} onDone={reload} />}
      </section>
      {data.can.deliver && (
        <form className="panel stack" aria-label="Deliver goods" onSubmit={async (e) => {
          e.preventDefault();
          const r = await a.run<{ number: string }>(`/sales/orders/${id}/actions/deliver`, { method: 'POST', body: { date: dvDate, lines: picked(dv, 'orderLineId') }, headers: { 'idempotency-key': key } }, (x) => `Delivered as ${x.number}.`);
          if (r) { setDv({}); setKey(randomKey('dlv')); reload(); }
        }}>
          <h2>Deliver goods</h2>
          <label>Delivery date<input type="date" required value={dvDate} onChange={(e) => setDvDate(e.target.value)} /></label>
          <PartyStatus partyId={data.customerId} />
          <QtyLines label="Deliver line" rows={open} open={(l) => l.openQuantity} describe={(l) => `${l.lineNo}. ${l.sku} · ${l.name}`} values={dv} setValues={setDv} />
          <button className="primary" disabled={a.busy || picked(dv, 'x').length === 0}>Post delivery</button>
        </form>
      )}
      {data.deliveries.length > 0 && <section className="panel"><h2>Deliveries</h2><ul>{data.deliveries.map((d) => <li key={d.id}><Link to={`/sales/delivery-orders/${d.id}`}>{d.number}</Link> · {d10(d.date)} · cost {money(d.cost)} · {STATE[d.state]}</li>)}</ul></section>}
      <History path={`/sales/orders/${id}/history`} />
    </>
  );
}

interface DlvRow { id: string; number: string; date: string; orderNumber: string; customerName: string; warehouseCode: string; state: string; cost: string; voucherNo: string | null }
export function DeliveriesPage() {
  const { id } = useParams();
  if (id) return <DeliveryDetail id={id} />;
  return <DeliveryList />;
}
function DeliveryList() {
  const l = useList<DlvRow>('/sales/deliveries');
  return (
    <>
      <div className="page-head"><div><h1>Delivery orders</h1><p className="muted">Deliveries are posted from an approved sales order: stock out at cost against cost of goods sold. After dispatch, corrections go through a sales return.</p></div></div>
      <section className="panel"><div className="toolbar">{l.search}</div>{l.error && <p className="error">{l.error}</p>}
        <ListTable label="Deliveries" rows={l.data?.items} to={(r) => `/sales/delivery-orders/${r.id}`} empty="No deliveries yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], ['Order', (r) => r.orderNumber], ['Customer', (r) => r.customerName], ['Warehouse', (r) => r.warehouseCode], ['Voucher', (r) => r.voucherNo ?? ''], ['Cost', (r) => money(r.cost), true]]} />
        {l.pager}</section>
    </>
  );
}
interface DlvDetail { id: string; number: string; orderId: string; orderNumber: string; customerCode: string; customerName: string; warehouseCode: string; date: string; state: string; cost: string; journalId: string | null; voucherNo: string | null; createdBy: string;
  lines: { id: string; lineNo: number; sku: string; name: string; units: ItemUnit[]; quantity: string; unitPrice: string; cost: string; invoiced: string; returned: string; openToInvoice: string }[]; can: { invoice: boolean; return: boolean } }
function DeliveryDetail({ id }: { id: string }) {
  const { data, error } = useLoad<DlvDetail>(`/sales/deliveries/${id}`);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div className="page-head"><div><h1>Delivery {data.number}</h1><p className="muted">{data.customerCode} · {data.customerName} · {d10(data.date)} · {data.warehouseCode} · order <Link to={`/sales/sales-orders/${data.orderId}`}>{data.orderNumber}</Link> · by {data.createdBy}</p></div>
        <span className="status">{STATE[data.state]}</span></div>
      <section className="panel">
        <Journal id={data.journalId} no={data.voucherNo} label="Inventory journal" />
        <div className="table-wrap"><table className="table" aria-label="Delivery lines"><thead><tr><th>#</th><th>Item</th><th className="num">Delivered</th><th className="num">Order price</th><th className="num">Cost</th><th className="num">Invoiced</th><th className="num">Returned</th><th className="num">Open to invoice</th></tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.id}><td>{l.lineNo}</td><td>{l.sku} · {l.name}</td><td className="num"><Quantity value={l.quantity} units={l.units} /></td><td className="num">{money(l.unitPrice, 4)}</td><td className="num">{money(l.cost)}</td><td className="num"><Quantity value={l.invoiced} units={l.units} /></td><td className="num"><Quantity value={l.returned} units={l.units} /></td><td className="num"><Quantity value={l.openToInvoice} units={l.units} /></td></tr>)}</tbody>
          <tfoot><tr><td colSpan={4}>Cost</td><td className="num" data-testid="dlv-cost">{money(data.cost)}</td><td colSpan={3} /></tr></tfoot></table></div>
        <div className="row">{data.can.invoice && <Link to="/invoicing/sales-invoices/new"><button>Invoice</button></Link>}{data.can.return && <Link to="/sales/returns/new"><button>Take back goods</button></Link>}</div>
      </section>
    </>
  );
}

interface InvRow { deliveryLineId: string; units: ItemUnit[]; deliveryNumber: string; date: string; orderNumber: string; customerId: string; customerCode: string; sku: string; name: string; delivered: string; unitPrice: string; invoiced: string; returned: string; openToInvoice: string }
interface SiRow { id: string; number: string; date: string; dueDate: string; customerName: string; grossTotal: string; state: string; voucherNo: string | null }
export function SalesInvoicesPage() {
  const { id } = useParams();
  if (id === 'new') return <InvoiceEditor />;
  if (id) return <InvoiceDetail id={id} />;
  return <InvoiceList />;
}
function InvoiceList() {
  const l = useList<SiRow>('/sales/invoices');
  return (
    <>
      <div className="page-head"><div><h1>Sales invoices</h1><p className="muted">Invoices bill delivered goods at the order price: Dr the customer’s receivable, Cr revenue and output VAT.</p></div>
        {l.data?.can?.create && <Link to="/invoicing/sales-invoices/new"><button className="primary">New invoice</button></Link>}</div>
      <section className="panel"><div className="toolbar">{l.search}</div>{l.error && <p className="error">{l.error}</p>}
        <ListTable label="Sales invoices" rows={l.data?.items} to={(r) => `/invoicing/sales-invoices/${r.id}`} empty="No invoices yet."
          cols={[['Number', (r) => r.number], ['Date', (r) => d10(r.date)], ['Due', (r) => d10(r.dueDate)], ['Customer', (r) => r.customerName], ['Voucher', (r) => r.voucherNo ?? ''], ['Total', (r) => money(r.grossTotal), true], ['State', (r) => STATE[r.state]]]} />
        {l.pager}</section>
    </>
  );
}
function InvoiceEditor() {
  const nav = useNavigate(); const a = useAction();
  const [head, setHead] = useState({ customerId: '', date: today() });
  const [vals, setVals] = useState<Entered>({});
  const [key] = useState(randomKey('inv'));
  const { data } = useLoad<{ items: InvRow[] }>(head.customerId ? `/sales/invoiceable?customerId=${head.customerId}&show=open` : null);
  return (
    <>
      <div className="page-head"><div><h1>New sales invoice</h1><p className="muted">Pick the delivered lines to invoice. VAT uses the rate on the invoice date.</p></div></div>
      <form className="panel stack" onSubmit={async (e) => {
        e.preventDefault();
        const r = await a.run<{ id: string }>('/sales/invoices', { method: 'POST', body: { ...head, lines: picked(vals, 'deliveryLineId') }, headers: { 'idempotency-key': key } });
        if (r) nav(`/invoicing/sales-invoices/${r.id}`);
      }}>
        <div className="form-cols">
          <PartySelect kind="customer" value={head.customerId} onChange={(v) => { setHead({ ...head, customerId: v }); setVals({}); }} />
          <label>Invoice date<input type="date" required value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} /></label>
        </div>
        <PartyStatus partyId={head.customerId} />
        {data && <QtyLines label="Invoice line" rows={data.items.map((m) => ({ ...m, id: m.deliveryLineId }))} open={(m) => m.openToInvoice} values={vals} setValues={setVals}
          describe={(m) => `${m.deliveryNumber} · ${m.sku} · ${m.name} @ ${money(m.unitPrice, 4)}`} />}
        {data && data.items.length === 0 && <p className="muted">Nothing delivered to this customer is waiting to be invoiced.</p>}
        <Feedback error={a.error} />
        <div className="row"><button className="primary" disabled={a.busy || picked(vals, 'x').length === 0}>Post invoice</button><button type="button" onClick={() => nav('/invoicing/sales-invoices')}>Cancel</button></div>
      </form>
    </>
  );
}
function InvoiceDetail({ id }: { id: string }) {
  const { data, error, reload } = useLoad<InvoiceLike & { customerCode: string; customerName: string }>(`/sales/invoices/${id}`);
  if (!data) return <Loading error={error} />;
  return <InvoiceLikeDetail title={`Sales invoice ${data.number}`} sub={`${data.customerCode} · ${data.customerName}`} data={data} reload={reload} reversePath={`/sales/invoices/${id}/actions/reverse`} />;
}
export function SalesReturnsPage() {
  const { id } = useParams();
  if (id === 'new') return <ReturnEditor kind="sales" />;
  if (id) return <ReturnView kind="sales" id={id} />;
  return <ReturnList kind="sales" />;
}
