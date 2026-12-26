// S200 business master data screens: customers and suppliers, products and services (variants, SKU,
// barcodes, company settings), categories, brands, units and conversions, tax codes, price lists, import.
import { useState, type FormEvent } from 'react';
import { api, errorText } from '../../lib/api.ts';
import { useLoad } from '../../lib/useLoad.ts';
import { Feedback, History, Pager, randomKey, today, useAction, type Paged } from './ui.tsx';

interface Account { id: string; code: string; name: string; controlKind: string; state: string }
const useAccounts = (enabled = true) => useLoad<{ accounts: Account[] }>(enabled ? '/accounting/accounts?state=active' : null);

// ---------------------------------------------------------------------------------------------------
// Customers and suppliers
// ---------------------------------------------------------------------------------------------------
interface Party {
  id: string; code: string; name: string; partyType: string; isCustomer: boolean; isSupplier: boolean; taxId: string | null; phone: string | null;
  email: string | null; address: string | null; state: string; version: number; configured?: boolean; blocked?: boolean | null;
}
interface PartyCompany { creditLimit: string | null; paymentTermsDays: number; receivableAccountId: string | null; payableAccountId: string | null; blocked: boolean; version: number }

export function PartiesPage() {
  const [q, setQ] = useState(''); const [role, setRole] = useState('all'); const [state, setState] = useState('active'); const [offset, setOffset] = useState(0);
  const { data, error, reload } = useLoad<Paged<Party> & { canManage: boolean }>(`/parties?q=${encodeURIComponent(q)}&role=${role}&state=${state}&limit=20&offset=${offset}`);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  return (
    <>
      <div className="page-head">
        <div><h1>Customers and suppliers</h1><p className="muted">One record per business partner, shared by the companies of this group. Credit, terms and accounts are set per company.</p></div>
        {data?.canManage && <button className="primary" onClick={() => { setCreating(true); setSelected(null); }}>New party</button>}
      </div>
      <div className="grid two">
        <section className="panel">
          <div className="toolbar" role="search">
            <label>Search<input aria-label="Search parties" value={q} placeholder="Code, name, phone, tax ID" onChange={(e) => { setQ(e.target.value); setOffset(0); }} /></label>
            <label>Role<select value={role} onChange={(e) => { setRole(e.target.value); setOffset(0); }}><option value="all">All</option><option value="customer">Customers</option><option value="supplier">Suppliers</option></select></label>
            <label>Status<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}><option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option></select></label>
          </div>
          {error && <p className="error">{error}</p>}
          <div className="table-wrap">
            <table className="table"><thead><tr><th>Code</th><th>Name</th><th>Role</th><th>This company</th></tr></thead>
              <tbody>{data?.items.map((p) => (
                <tr key={p.id} className="clickable" aria-selected={selected === p.id} tabIndex={0} onClick={() => { setSelected(p.id); setCreating(false); }} onKeyDown={(e) => { if (e.key === 'Enter') { setSelected(p.id); setCreating(false); } }}>
                  <td className="ws-code">{p.code}</td><td>{p.name}</td>
                  <td>{[p.isCustomer && 'Customer', p.isSupplier && 'Supplier'].filter(Boolean).join(', ')}</td>
                  <td>{p.configured ? (p.blocked ? <span className="bad">Blocked</span> : 'Set up') : <span className="muted">Not set up</span>}</td>
                </tr>))}</tbody></table>
          </div>
          {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
        </section>
        {creating && <PartyForm onDone={(id) => { setCreating(false); reload(); if (id) setSelected(id); }} />}
        {selected && !creating && <PartyDetail key={selected} id={selected} onChanged={reload} />}
        {!selected && !creating && <section className="panel"><p className="muted">Select a party to see its details.</p></section>}
      </div>
    </>
  );
}

function PartyForm({ onDone }: { onDone: (id?: string) => void }) {
  const [f, setF] = useState({ code: '', name: '', isCustomer: true, isSupplier: false, phone: '', email: '', taxId: '', address: '' });
  const a = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await a.run<Party>('/parties', { method: 'POST', body: { ...f, code: f.code.trim().toUpperCase(), phone: f.phone || null, email: f.email || null, taxId: f.taxId || null, address: f.address || null } });
    if (r) onDone(r.id);
  }
  const set = (k: keyof typeof f, v: string | boolean) => setF({ ...f, [k]: v });
  return (
    <form className="panel stack" onSubmit={submit} aria-label="New party">
      <h2>New customer or supplier</h2>
      <label htmlFor="pf-code">Code</label><input id="pf-code" required maxLength={20} value={f.code} onChange={(e) => set('code', e.target.value)} placeholder="C-0002" />
      <label htmlFor="pf-name">Name</label><input id="pf-name" required maxLength={200} value={f.name} onChange={(e) => set('name', e.target.value)} />
      <div className="row"><label className="inline"><input type="checkbox" checked={f.isCustomer} onChange={(e) => set('isCustomer', e.target.checked)} /> Customer</label>
        <label className="inline"><input type="checkbox" checked={f.isSupplier} onChange={(e) => set('isSupplier', e.target.checked)} /> Supplier</label></div>
      <label htmlFor="pf-phone">Phone</label><input id="pf-phone" maxLength={30} value={f.phone} onChange={(e) => set('phone', e.target.value)} />
      <label htmlFor="pf-email">Email</label><input id="pf-email" type="email" maxLength={254} value={f.email} onChange={(e) => set('email', e.target.value)} />
      <label htmlFor="pf-tax">Tax ID (BIN/TIN)</label><input id="pf-tax" maxLength={30} value={f.taxId} onChange={(e) => set('taxId', e.target.value)} />
      <label htmlFor="pf-addr">Address</label><textarea id="pf-addr" rows={2} maxLength={500} value={f.address} onChange={(e) => set('address', e.target.value)} />
      <Feedback error={a.error} />
      <div className="row"><button className="primary" type="submit" disabled={a.busy}>Create</button><button type="button" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function PartyDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data, error, reload } = useLoad<Party & { company: PartyCompany | null; canManage: boolean }>(`/parties/${id}`);
  const accounts = useAccounts();
  const [edit, setEdit] = useState<Partial<Party> | null>(null);
  const [co, setCo] = useState<Partial<PartyCompany & { creditLimit: string }> | null>(null);
  const a = useAction();
  if (!data) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  const save = async (e: FormEvent) => {
    e.preventDefault(); if (!edit) return;
    const r = await a.run(`/parties/${id}`, { method: 'PATCH', body: edit, headers: { 'if-match': `"${data.version}"` } }, () => 'Saved.');
    if (r) { setEdit(null); reload(); onChanged(); }
  };
  const saveCo = async (e: FormEvent) => {
    e.preventDefault(); if (!co) return;
    const body = { creditLimit: co.creditLimit || null, paymentTermsDays: Number(co.paymentTermsDays ?? 0), receivableAccountId: co.receivableAccountId || null, payableAccountId: co.payableAccountId || null, blocked: !!co.blocked };
    const r = await a.run(`/parties/${id}/company-settings`, { method: 'PUT', body, headers: data.company ? { 'if-match': `"${data.company.version}"` } : {} }, () => 'Company settings saved.');
    if (r) { setCo(null); reload(); onChanged(); }
  };
  const ctl = (k: string) => accounts.data?.accounts.filter((x) => x.controlKind === k) ?? [];
  return (
    <section className="stack" aria-label={`Party ${data.code}`}>
      <div className="panel">
        <div className="panel-head"><h2>{data.code} · {data.name}</h2><span className="status">{data.state}</span></div>
        {!edit ? (
          <>
            <dl className="facts">
              <dt>Role</dt><dd>{[data.isCustomer && 'Customer', data.isSupplier && 'Supplier'].filter(Boolean).join(', ')}</dd>
              <dt>Phone</dt><dd>{data.phone ?? '—'}</dd><dt>Email</dt><dd>{data.email ?? '—'}</dd>
              <dt>Tax ID</dt><dd>{data.taxId ?? '—'}</dd><dt>Address</dt><dd>{data.address ?? '—'}</dd><dt>Version</dt><dd>{data.version}</dd>
            </dl>
            {data.canManage && <div className="row"><button onClick={() => setEdit({ name: data.name, phone: data.phone, email: data.email, taxId: data.taxId })}>Edit</button>
              <button onClick={async () => { const r = await a.run(`/parties/${id}`, { method: 'PATCH', body: { state: data.state === 'active' ? 'archived' : 'active' }, headers: { 'if-match': `"${data.version}"` } }); if (r) { reload(); onChanged(); } }}>{data.state === 'active' ? 'Archive' : 'Restore'}</button></div>}
          </>
        ) : (
          <form className="stack" onSubmit={save}>
            <label htmlFor="pe-name">Name</label><input id="pe-name" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
            <label htmlFor="pe-phone">Phone</label><input id="pe-phone" value={edit.phone ?? ''} onChange={(e) => setEdit({ ...edit, phone: e.target.value || null })} />
            <label htmlFor="pe-email">Email</label><input id="pe-email" value={edit.email ?? ''} onChange={(e) => setEdit({ ...edit, email: e.target.value || null })} />
            <label htmlFor="pe-tax">Tax ID</label><input id="pe-tax" value={edit.taxId ?? ''} onChange={(e) => setEdit({ ...edit, taxId: e.target.value || null })} />
            <div className="row"><button className="primary" type="submit" disabled={a.busy}>Save</button><button type="button" onClick={() => setEdit(null)}>Cancel</button></div>
          </form>
        )}
      </div>
      <div className="panel">
        <h2>Settings in this company</h2>
        {!co ? (
          <>
            {data.company ? (
              <dl className="facts">
                <dt>Credit limit</dt><dd className="num">{data.company.creditLimit ?? 'No limit'}</dd>
                <dt>Payment terms</dt><dd>{data.company.paymentTermsDays} days</dd>
                <dt>Receivable account</dt><dd>{accounts.data?.accounts.find((x) => x.id === data.company!.receivableAccountId)?.code ?? '—'}</dd>
                <dt>Payable account</dt><dd>{accounts.data?.accounts.find((x) => x.id === data.company!.payableAccountId)?.code ?? '—'}</dd>
                <dt>Blocked</dt><dd>{data.company.blocked ? 'Yes' : 'No'}</dd>
              </dl>
            ) : <p className="muted">Not set up in this company yet. It must be set up before it can be used on journal lines.</p>}
            {data.canManage && <button onClick={() => setCo({ ...(data.company ?? { paymentTermsDays: 0, blocked: false }), creditLimit: data.company?.creditLimit ?? '' })}>{data.company ? 'Edit settings' : 'Set up in this company'}</button>}
          </>
        ) : (
          <form className="stack" onSubmit={saveCo}>
            <label htmlFor="pc-credit">Credit limit</label><input id="pc-credit" inputMode="decimal" value={co.creditLimit ?? ''} onChange={(e) => setCo({ ...co, creditLimit: e.target.value })} />
            <label htmlFor="pc-terms">Payment terms (days)</label><input id="pc-terms" type="number" min={0} max={365} value={co.paymentTermsDays ?? 0} onChange={(e) => setCo({ ...co, paymentTermsDays: Number(e.target.value) })} />
            {data.isCustomer && <><label htmlFor="pc-recv">Receivable account</label>
              <select id="pc-recv" value={co.receivableAccountId ?? ''} onChange={(e) => setCo({ ...co, receivableAccountId: e.target.value || null })}><option value="">—</option>{ctl('receivable').map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></>}
            {data.isSupplier && <><label htmlFor="pc-pay">Payable account</label>
              <select id="pc-pay" value={co.payableAccountId ?? ''} onChange={(e) => setCo({ ...co, payableAccountId: e.target.value || null })}><option value="">—</option>{ctl('payable').map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></>}
            <label className="inline"><input type="checkbox" checked={!!co.blocked} onChange={(e) => setCo({ ...co, blocked: e.target.checked })} /> Blocked</label>
            <div className="row"><button className="primary" type="submit" disabled={a.busy}>Save settings</button><button type="button" onClick={() => setCo(null)}>Cancel</button></div>
          </form>
        )}
      </div>
      <Feedback error={a.error} message={a.message} />
      <History path={`/parties/${id}/history`} />
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------
// Products and services
// ---------------------------------------------------------------------------------------------------
interface Product {
  id: string; code: string; name: string; kind: 'goods' | 'service'; categoryId: string | null; brandId: string | null; baseUomId: string;
  trackInventory: boolean; description: string | null; state: string; version: number; categoryName?: string; brandName?: string; baseUom?: string; variantCount?: number; configured?: boolean;
}
interface Ref { id: string; code: string; name: string; state: string }
interface Uom extends Ref { dimension: string; decimals: number }
interface Variant { id: string; sku: string; name: string; attributes: Record<string, string>; isDefault: boolean; state: string; barcodes: { barcode: string; symbology: string; uomId: string }[] }
interface ProductCompany { sellable: boolean; purchasable: boolean; salesTaxCodeId: string | null; purchaseTaxCodeId: string | null; valuationMethod: string; reorderLevel: string | null; incomeAccountId: string | null; inventoryAccountId: string | null; cogsAccountId: string | null; expenseAccountId: string | null; version: number }

export function ProductsPage({ kind, title, intro }: { kind: 'goods' | 'service' | 'all'; title: string; intro: string }) {
  const [q, setQ] = useState(''); const [offset, setOffset] = useState(0); const [state, setState] = useState('active');
  const { data, error, reload } = useLoad<Paged<Product> & { canManage: { goods: boolean; service: boolean } }>(`/products?kind=${kind}&q=${encodeURIComponent(q)}&state=${state}&limit=20&offset=${offset}`);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const canCreate = kind === 'all' ? false : data?.canManage[kind];
  return (
    <>
      <div className="page-head"><div><h1>{title}</h1><p className="muted">{intro}</p></div>
        {canCreate && <button className="primary" onClick={() => { setCreating(true); setSelected(null); }}>New {kind === 'service' ? 'service' : 'product'}</button>}</div>
      <div className="grid two">
        <section className="panel">
          <div className="toolbar" role="search">
            <label>Search<input aria-label="Search products" value={q} placeholder="Code, name, SKU or barcode" onChange={(e) => { setQ(e.target.value); setOffset(0); }} /></label>
            <label>Status<select value={state} onChange={(e) => { setState(e.target.value); setOffset(0); }}><option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option></select></label>
          </div>
          {error && <p className="error">{error}</p>}
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Name</th><th>Unit</th><th>Category</th><th className="num">Variants</th></tr></thead>
            <tbody>{data?.items.map((p) => (
              <tr key={p.id} className="clickable" tabIndex={0} aria-selected={selected === p.id} onClick={() => { setSelected(p.id); setCreating(false); }} onKeyDown={(e) => { if (e.key === 'Enter') setSelected(p.id); }}>
                <td className="ws-code">{p.code}</td><td>{p.name}{p.kind === 'service' && <span className="tag"> service</span>}</td><td>{p.baseUom}</td><td>{p.categoryName ?? '—'}</td><td className="num">{p.variantCount}</td>
              </tr>))}</tbody></table></div>
          {data && <Pager total={data.total} limit={data.limit} offset={data.offset} onPage={setOffset} />}
        </section>
        {creating && kind !== 'all' && <ProductForm kind={kind} onDone={(id) => { setCreating(false); reload(); if (id) setSelected(id); }} />}
        {selected && !creating && <ProductDetail key={selected} id={selected} onChanged={reload} />}
        {!selected && !creating && <section className="panel"><p className="muted">Select an item to manage its variants, codes and company settings.</p></section>}
      </div>
    </>
  );
}

function useCatalogRefs() {
  const uoms = useLoad<{ items: Uom[] }>('/uoms');
  const cats = useLoad<{ items: Ref[] }>('/categories?state=active');
  const brands = useLoad<{ items: Ref[] }>('/brands?state=active');
  return { uoms: uoms.data?.items ?? [], cats: cats.data?.items ?? [], brands: brands.data?.items ?? [] };
}

function ProductForm({ kind, onDone }: { kind: 'goods' | 'service'; onDone: (id?: string) => void }) {
  const refs = useCatalogRefs();
  const [f, setF] = useState({ code: '', name: '', baseUomId: '', categoryId: '', brandId: '', description: '' });
  const a = useAction();
  const baseUomId = f.baseUomId || (refs.uoms.find((u) => u.code === 'PCS')?.id ?? '');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await a.run<Product>('/products', { method: 'POST', body: { kind, code: f.code.trim().toUpperCase(), name: f.name, baseUomId, categoryId: f.categoryId || null, brandId: f.brandId || null, description: f.description || null } });
    if (r) onDone(r.id);
  }
  return (
    <form className="panel stack" onSubmit={submit} aria-label="New item">
      <h2>New {kind === 'service' ? 'service' : 'product'}</h2>
      <label htmlFor="prf-code">Code (also the default SKU)</label><input id="prf-code" required maxLength={30} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
      <label htmlFor="prf-name">Name</label><input id="prf-name" required maxLength={200} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <label htmlFor="prf-uom">Base unit</label>
      <select id="prf-uom" required value={baseUomId} onChange={(e) => setF({ ...f, baseUomId: e.target.value })}><option value="">Choose…</option>{refs.uoms.map((u) => <option key={u.id} value={u.id}>{u.code} · {u.name}</option>)}</select>
      {kind === 'goods' && <>
        <label htmlFor="prf-cat">Category</label><select id="prf-cat" value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}><option value="">—</option>{refs.cats.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</select>
        <label htmlFor="prf-brand">Brand</label><select id="prf-brand" value={f.brandId} onChange={(e) => setF({ ...f, brandId: e.target.value })}><option value="">—</option>{refs.brands.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</select>
      </>}
      <label htmlFor="prf-desc">Description</label><textarea id="prf-desc" rows={2} maxLength={2000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      {kind === 'service' && <p className="small muted">Services are never stock-tracked.</p>}
      <Feedback error={a.error} />
      <div className="row"><button className="primary" type="submit" disabled={a.busy}>Create</button><button type="button" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

const trimZeros = (n: string) => (n.includes('.') ? n.replace(/\.?0+$/, '') : n);
/** Cartons and other larger units of one product: "1 CTN = 24 PCS". Purchase and sales documents take either unit. */
function AlternateUnits({ product }: { product: Product }) {
  const { data, reload } = useLoad<{ items: Uom[]; conversions: Conversion[]; canManage: boolean }>('/uoms');
  const a = useAction();
  const [f, setF] = useState({ uomId: '', factor: '' });
  if (!data) return null;
  const base = data.items.find((u) => u.id === product.baseUomId);
  const own = data.conversions.filter((c) => c.productId === product.id);
  const others = data.items.filter((u) => u.id !== product.baseUomId && u.dimension === base?.dimension && !own.some((c) => c.fromUomId === u.id || c.toUomId === u.id));
  const chosen = f.uomId || (others.find((u) => u.code === 'CTN') ?? others[0])?.id || '';
  return (
    <div className="panel">
      <h2>Alternate unit</h2>
      {own.length === 0 && <p className="muted">Only {base?.code}. Add a carton to buy and sell this item in cartons too.</p>}
      <ul>{own.map((c) => <li key={c.id}>1 {c.fromCode} = {trimZeros(c.factor)} {c.toCode}
        {data.canManage && <> <button className="link" aria-label={`Remove ${c.fromCode}`} onClick={async () => { if (await a.run(`/uom-conversions/${c.id}`, { method: 'DELETE' })) reload(); }}>Remove</button></>}</li>)}</ul>
      {data.canManage && others.length > 0 && (
        <form className="form-cols" aria-label="Add alternate unit" onSubmit={async (e) => {
          e.preventDefault();
          if (await a.run('/uom-conversions', { method: 'POST', body: { productId: product.id, fromUomId: chosen, toUomId: product.baseUomId, factor: f.factor.trim() } })) { setF({ uomId: '', factor: '' }); reload(); }
        }}>
          <label>Alternate unit<select value={chosen} onChange={(e) => setF({ ...f, uomId: e.target.value })}>{others.map((u) => <option key={u.id} value={u.id}>{u.code} · {u.name}</option>)}</select></label>
          <label>{base?.code} in one<input required inputMode="decimal" value={f.factor} onChange={(e) => setF({ ...f, factor: e.target.value })} /></label>
          <button type="submit" disabled={a.busy}>Add alternate unit</button>
        </form>)}
      <p className="small muted">Orders already made keep the carton size they were made with.</p>
      <Feedback error={a.error} />
    </div>
  );
}

function ProductDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data, error, reload } = useLoad<Product & { variants: Variant[]; company: ProductCompany | null; canManage: boolean; canManageCodes: boolean; canManageVariants: boolean }>(`/products/${id}`);
  const refs = useCatalogRefs();
  const accounts = useAccounts();
  const taxes = useLoad<{ items: Ref[] }>('/tax-codes');
  const a = useAction();
  const [variant, setVariant] = useState({ sku: '', name: '', size: '' });
  const [barcode, setBarcode] = useState<Record<string, { code: string; sym: string }>>({});
  const [co, setCo] = useState<Partial<ProductCompany> | null>(null);
  if (!data) return <section className="panel">{error ? <p className="error">{error}</p> : <p role="status">Loading…</p>}</section>;
  const uom = (u: string) => refs.uoms.find((x) => x.id === u)?.code ?? '';
  const after = () => { reload(); onChanged(); };
  return (
    <section className="stack" aria-label={`Item ${data.code}`}>
      <div className="panel">
        <div className="panel-head"><h2>{data.code} · {data.name}</h2><span className="status">{data.kind}</span></div>
        <dl className="facts"><dt>Base unit</dt><dd>{uom(data.baseUomId)}</dd><dt>Stock-tracked</dt><dd>{data.trackInventory ? 'Yes (S220 inventory)' : 'No'}</dd><dt>Version</dt><dd>{data.version}</dd></dl>
        {data.canManage && <button onClick={async () => { if (await a.run(`/products/${id}`, { method: 'PATCH', body: { state: data.state === 'active' ? 'archived' : 'active' }, headers: { 'if-match': `"${data.version}"` } })) after(); }}>{data.state === 'active' ? 'Archive' : 'Restore'}</button>}
      </div>
      <div className="panel">
        <h2>Variants, SKU and barcodes</h2>
        <div className="table-wrap"><table className="table"><thead><tr><th>SKU</th><th>Name</th><th>Barcodes</th></tr></thead>
          <tbody>{data.variants.map((v) => (
            <tr key={v.id}><td className="ws-code">{v.sku}{v.isDefault && <span className="tag"> default</span>}</td><td>{v.name}{Object.keys(v.attributes).length > 0 && <span className="muted small"> ({Object.entries(v.attributes).map(([k, x]) => `${k}: ${x}`).join(', ')})</span>}</td>
              <td>
                <div className="badge-row">{v.barcodes.map((b) => <span key={b.barcode} className="tag">{b.barcode} {b.symbology} {uom(b.uomId)}
                  {data.canManageCodes && <button className="link" aria-label={`Remove barcode ${b.barcode}`} onClick={async () => { if (await a.run(`/barcodes/${b.barcode}`, { method: 'DELETE' })) reload(); }}>×</button>}</span>)}</div>
                {data.canManageCodes && <form className="row" onSubmit={async (e) => { e.preventDefault(); const b = barcode[v.id]; if (!b) return; if (await a.run(`/variants/${v.id}/barcodes`, { method: 'POST', body: { barcode: b.code.trim(), symbology: b.sym } })) { setBarcode({ ...barcode, [v.id]: { code: '', sym: b.sym } }); reload(); } }}>
                  <input aria-label={`Barcode for ${v.sku}`} placeholder="Barcode" value={barcode[v.id]?.code ?? ''} onChange={(e) => setBarcode({ ...barcode, [v.id]: { code: e.target.value, sym: barcode[v.id]?.sym ?? 'EAN13' } })} />
                  <select aria-label="Symbology" value={barcode[v.id]?.sym ?? 'EAN13'} onChange={(e) => setBarcode({ ...barcode, [v.id]: { code: barcode[v.id]?.code ?? '', sym: e.target.value } })}>{['EAN13', 'EAN8', 'UPCA', 'CODE128', 'INTERNAL'].map((s) => <option key={s}>{s}</option>)}</select>
                  <button type="submit">Add</button></form>}
              </td></tr>))}</tbody></table></div>
        {data.canManageVariants && (
          <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); if (await a.run(`/products/${id}/variants`, { method: 'POST', body: { sku: variant.sku.trim().toUpperCase(), name: variant.name, attributes: variant.size ? { size: variant.size } : {} } })) { setVariant({ sku: '', name: '', size: '' }); reload(); } }}>
            <label>New SKU<input required value={variant.sku} onChange={(e) => setVariant({ ...variant, sku: e.target.value })} /></label>
            <label>Variant name<input required value={variant.name} onChange={(e) => setVariant({ ...variant, name: e.target.value })} /></label>
            <label>Size (optional)<input value={variant.size} onChange={(e) => setVariant({ ...variant, size: e.target.value })} /></label>
            <button type="submit">Add variant</button>
          </form>
        )}
      </div>
      {data.kind === 'goods' && <AlternateUnits product={data} />}
      <div className="panel">
        <h2>Settings in this company</h2>
        {!co ? (
          <>
            {data.company ? <dl className="facts">
              <dt>Sellable / purchasable</dt><dd>{data.company.sellable ? 'Yes' : 'No'} / {data.company.purchasable ? 'Yes' : 'No'}</dd>
              <dt>Valuation</dt><dd>{data.company.valuationMethod === 'fifo' ? 'FIFO' : 'Weighted average'}</dd>
              <dt>Sales tax</dt><dd>{taxes.data?.items.find((t) => t.id === data.company!.salesTaxCodeId)?.code ?? '—'}</dd>
              <dt>Reorder level</dt><dd>{data.company.reorderLevel ?? '—'}</dd>
            </dl> : <p className="muted">Not set up in this company.</p>}
            {data.canManage && <button onClick={() => setCo(data.company ?? { sellable: true, purchasable: true, valuationMethod: 'weighted_average' })}>{data.company ? 'Edit settings' : 'Set up in this company'}</button>}
          </>
        ) : (
          <form className="stack" onSubmit={async (e) => { e.preventDefault(); const body = { ...co, reorderLevel: co.reorderLevel || null }; delete (body as { version?: number }).version;
            if (await a.run(`/products/${id}/company-settings`, { method: 'PUT', body, headers: data.company ? { 'if-match': `"${data.company.version}"` } : {} }, () => 'Saved.')) { setCo(null); reload(); } }}>
            <label className="inline"><input type="checkbox" checked={!!co.sellable} onChange={(e) => setCo({ ...co, sellable: e.target.checked })} /> Sellable</label>
            <label className="inline"><input type="checkbox" checked={!!co.purchasable} onChange={(e) => setCo({ ...co, purchasable: e.target.checked })} /> Purchasable</label>
            <label htmlFor="pco-val">Valuation method (fixed after the first stock movement)</label>
            <select id="pco-val" value={co.valuationMethod} onChange={(e) => setCo({ ...co, valuationMethod: e.target.value })}><option value="weighted_average">Weighted average</option><option value="fifo">FIFO</option></select>
            <label htmlFor="pco-tax">Sales tax code</label>
            <select id="pco-tax" value={co.salesTaxCodeId ?? ''} onChange={(e) => setCo({ ...co, salesTaxCodeId: e.target.value || null })}><option value="">—</option>{taxes.data?.items.map((t) => <option key={t.id} value={t.id}>{t.code}</option>)}</select>
            <label htmlFor="pco-ptax">Purchase tax code</label>
            <select id="pco-ptax" value={co.purchaseTaxCodeId ?? ''} onChange={(e) => setCo({ ...co, purchaseTaxCodeId: e.target.value || null })}><option value="">—</option>{taxes.data?.items.map((t) => <option key={t.id} value={t.id}>{t.code}</option>)}</select>
            {(['incomeAccountId', 'inventoryAccountId', 'cogsAccountId'] as const).map((k) => (
              <span key={k} className="stack"><label htmlFor={`pco-${k}`}>{{ incomeAccountId: 'Income account', inventoryAccountId: 'Inventory account', cogsAccountId: 'Cost of sales account' }[k]}</label>
                <select id={`pco-${k}`} value={co[k] ?? ''} onChange={(e) => setCo({ ...co, [k]: e.target.value || null })}><option value="">—</option>
                  {accounts.data?.accounts.filter((x) => (k === 'inventoryAccountId' ? x.controlKind === 'inventory' : x.controlKind === 'none')).map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></span>
            ))}
            <label htmlFor="pco-reorder">Reorder level</label><input id="pco-reorder" inputMode="decimal" value={co.reorderLevel ?? ''} onChange={(e) => setCo({ ...co, reorderLevel: e.target.value })} />
            <div className="row"><button className="primary" type="submit" disabled={a.busy}>Save settings</button><button type="button" onClick={() => setCo(null)}>Cancel</button></div>
          </form>
        )}
      </div>
      <Feedback error={a.error} message={a.message} />
      <History path={`/products/${id}/history`} />
    </section>
  );
}

/** Scan or type a barcode / SKU and jump to the item. */
export function SkuBarcodePage() {
  const [code, setCode] = useState('');
  const [hit, setHit] = useState<{ variantId: string; sku: string; name: string; productId: string; productCode: string; byBarcode: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function look(e: FormEvent) {
    e.preventDefault(); setErr(null); setHit(null);
    try { setHit(await api(`/lookup/item?code=${encodeURIComponent(code.trim())}`)); } catch (x) { setErr(errorText(x)); }
  }
  return (
    <>
      <div className="page-head"><div><h1>SKU and barcodes</h1><p className="muted">Scan a barcode or type a SKU. Stock, sales and purchase screens resolve items the same way.</p></div></div>
      <form className="panel toolbar" onSubmit={look}>
        <label>Barcode or SKU<input aria-label="Barcode or SKU" autoFocus value={code} onChange={(e) => setCode(e.target.value)} /></label>
        <button className="primary" type="submit" disabled={!code.trim()}>Look up</button>
      </form>
      {err && <p className="error" role="alert">{err === 'Not found' ? 'No active item has this barcode or SKU.' : err}</p>}
      {hit && <section className="panel" aria-live="polite"><h2>{hit.sku} · {hit.name}</h2><p>Product {hit.productCode}. Matched by {hit.byBarcode ? 'barcode' : 'SKU'}.</p></section>}
      <ProductsPage kind="all" title="All items" intro="Open an item to add variants and barcodes." />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Categories and brands
// ---------------------------------------------------------------------------------------------------
export function RefListPage({ path, title, intro }: { path: 'categories' | 'brands'; title: string; intro: string }) {
  const { data, error, reload } = useLoad<{ items: (Ref & { parentId?: string | null })[]; canManage: boolean }>(`/${path}`);
  const [f, setF] = useState({ code: '', name: '', parentId: '' });
  const a = useAction();
  return (
    <>
      <div className="page-head"><div><h1>{title}</h1><p className="muted">{intro}</p></div></div>
      <div className="grid two">
        <section className="panel">{error && <p className="error">{error}</p>}
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Name</th>{path === 'categories' && <th>Parent</th>}<th>Status</th><th /></tr></thead>
            <tbody>{data?.items.map((r) => <tr key={r.id}><td className="ws-code">{r.code}</td><td>{r.name}</td>
              {path === 'categories' && <td>{data.items.find((x) => x.id === r.parentId)?.code ?? '—'}</td>}
              <td><span className="status">{r.state}</span></td>
              <td>{data.canManage && <button className="link" onClick={async () => { if (await a.run(`/${path}/${r.id}`, { method: 'PATCH', body: { state: r.state === 'active' ? 'archived' : 'active' } })) reload(); }}>{r.state === 'active' ? 'Archive' : 'Restore'}</button>}</td></tr>)}</tbody></table></div>
        </section>
        {data?.canManage && <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run(`/${path}`, { method: 'POST', body: { code: f.code.trim().toUpperCase(), name: f.name, parentId: f.parentId || null } })) { setF({ code: '', name: '', parentId: '' }); reload(); } }}>
          <h2>Add</h2>
          <label htmlFor={`${path}-code`}>Code</label><input id={`${path}-code`} required maxLength={20} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
          <label htmlFor={`${path}-name`}>Name</label><input id={`${path}-name`} required maxLength={100} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          {path === 'categories' && <><label htmlFor="cat-parent">Parent</label><select id="cat-parent" value={f.parentId} onChange={(e) => setF({ ...f, parentId: e.target.value })}><option value="">—</option>{data.items.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}</select></>}
          <Feedback error={a.error} /><button className="primary" type="submit" disabled={a.busy}>Add</button>
        </form>}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Units and conversions
// ---------------------------------------------------------------------------------------------------
interface Conversion { id: string; productId: string | null; productCode: string | null; fromUomId: string; fromCode: string; toUomId: string; toCode: string; factor: string }
export function UnitsPage() {
  const { data, error, reload } = useLoad<{ items: Uom[]; conversions: Conversion[]; canManage: boolean }>('/uoms');
  const a = useAction();
  const [u, setU] = useState({ code: '', name: '', dimension: 'count', decimals: 0 });
  const [c, setC] = useState({ fromUomId: '', toUomId: '', factor: '' });
  const [calc, setCalc] = useState({ qty: '1', from: '', to: '' });
  const [result, setResult] = useState<string | null>(null);
  return (
    <>
      <div className="page-head"><div><h1>Units and conversions</h1><p className="muted">Conversions are exact. Units of different kinds (weight vs count) convert only per product.</p></div></div>
      {error && <p className="error">{error}</p>}
      <div className="grid two-even">
        <section className="panel"><h2>Units</h2>
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Name</th><th>Kind</th><th className="num">Decimals</th></tr></thead>
            <tbody>{data?.items.map((x) => <tr key={x.id}><td className="ws-code">{x.code}</td><td>{x.name}</td><td>{x.dimension}</td><td className="num">{x.decimals}</td></tr>)}</tbody></table></div>
          {data?.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/uoms', { method: 'POST', body: u })) { setU({ code: '', name: '', dimension: 'count', decimals: 0 }); reload(); } }}>
            <label>Code<input required value={u.code} onChange={(e) => setU({ ...u, code: e.target.value })} /></label>
            <label>Name<input required value={u.name} onChange={(e) => setU({ ...u, name: e.target.value })} /></label>
            <label>Kind<select value={u.dimension} onChange={(e) => setU({ ...u, dimension: e.target.value })}>{['count', 'weight', 'volume', 'length', 'area', 'time'].map((d) => <option key={d}>{d}</option>)}</select></label>
            <label>Decimals<input type="number" min={0} max={6} value={u.decimals} onChange={(e) => setU({ ...u, decimals: Number(e.target.value) })} /></label>
            <button type="submit">Add unit</button></form>}
        </section>
        <section className="panel"><h2>Conversions</h2>
          <div className="table-wrap"><table className="table"><thead><tr><th>From</th><th>To</th><th className="num">Factor</th><th>Product</th><th /></tr></thead>
            <tbody>{data?.conversions.map((x) => <tr key={x.id}><td>1 {x.fromCode}</td><td>{x.toCode}</td><td className="num">{x.factor}</td><td>{x.productCode ?? 'All'}</td>
              <td>{data.canManage && <button className="link" onClick={async () => { if (await a.run(`/uom-conversions/${x.id}`, { method: 'DELETE' })) reload(); }}>Remove</button>}</td></tr>)}</tbody></table></div>
          {data?.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/uom-conversions', { method: 'POST', body: c })) { setC({ fromUomId: '', toUomId: '', factor: '' }); reload(); } }}>
            <label>From<select required value={c.fromUomId} onChange={(e) => setC({ ...c, fromUomId: e.target.value })}><option value="">—</option>{data.items.map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}</select></label>
            <label>To<select required value={c.toUomId} onChange={(e) => setC({ ...c, toUomId: e.target.value })}><option value="">—</option>{data.items.map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}</select></label>
            <label>Factor<input required inputMode="decimal" value={c.factor} onChange={(e) => setC({ ...c, factor: e.target.value })} /></label>
            <button type="submit">Add conversion</button></form>}
          <h2 style={{ marginTop: 16 }}>Convert</h2>
          <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); setResult(null); const r = await a.run<{ result: string; rounded: string }>(`/uom-conversions/convert?qty=${encodeURIComponent(calc.qty)}&fromUomId=${calc.from}&toUomId=${calc.to}`, {}); if (r) setResult(r.rounded); }}>
            <label>Quantity<input inputMode="decimal" value={calc.qty} onChange={(e) => setCalc({ ...calc, qty: e.target.value })} /></label>
            <label>From<select value={calc.from} onChange={(e) => setCalc({ ...calc, from: e.target.value })}><option value="">—</option>{data?.items.map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}</select></label>
            <label>To<select value={calc.to} onChange={(e) => setCalc({ ...calc, to: e.target.value })}><option value="">—</option>{data?.items.map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}</select></label>
            <button type="submit" disabled={!calc.from || !calc.to}>Convert</button>
          </form>
          {result && <p role="status">= <strong>{result}</strong> {data?.items.find((x) => x.id === calc.to)?.code}</p>}
        </section>
      </div>
      <Feedback error={a.error} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Tax codes
// ---------------------------------------------------------------------------------------------------
interface TaxCode extends Ref { taxKind: string; currentRate: string | null; rates: { id: string; ratePercent: string; effectiveFrom: string; effectiveTo: string | null }[] }
export function TaxCodesPage() {
  const { data, error, reload } = useLoad<{ items: TaxCode[]; canManage: boolean }>('/tax-codes');
  const a = useAction();
  const [f, setF] = useState({ code: '', name: '', taxKind: 'vat' });
  const [rate, setRate] = useState<Record<string, { ratePercent: string; effectiveFrom: string }>>({});
  return (
    <>
      <div className="page-head"><div><h1>Tax codes</h1><p className="muted">Tax codes belong to this company. Rates are effective-dated: a new rate ends the previous one on its start date.</p></div></div>
      {error && <p className="error">{error}</p>}
      <div className="grid cards">
        {data?.items.map((t) => (
          <section key={t.id} className="panel" aria-label={`Tax code ${t.code}`}>
            <div className="panel-head"><h2>{t.code} · {t.name}</h2><span className="status">{t.taxKind}</span></div>
            <p>Current rate: <strong>{t.currentRate === null ? '—' : `${t.currentRate}%`}</strong></p>
            <div className="table-wrap"><table className="table"><thead><tr><th className="num">Rate %</th><th>From</th><th>Until</th></tr></thead>
              <tbody>{t.rates.map((r) => <tr key={r.id}><td className="num">{r.ratePercent}</td><td>{r.effectiveFrom}</td><td>{r.effectiveTo ?? 'open'}</td></tr>)}</tbody></table></div>
            {data.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); const r = rate[t.id]; if (r && await a.run(`/tax-codes/${t.id}/rates`, { method: 'POST', body: r })) reload(); }}>
              <label>New rate %<input inputMode="decimal" value={rate[t.id]?.ratePercent ?? ''} onChange={(e) => setRate({ ...rate, [t.id]: { ratePercent: e.target.value, effectiveFrom: rate[t.id]?.effectiveFrom ?? today() } })} /></label>
              <label>From<input type="date" value={rate[t.id]?.effectiveFrom ?? today()} onChange={(e) => setRate({ ...rate, [t.id]: { ratePercent: rate[t.id]?.ratePercent ?? '', effectiveFrom: e.target.value } })} /></label>
              <button type="submit">Add rate</button></form>}
          </section>
        ))}
        {data?.canManage && <form className="panel stack" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/tax-codes', { method: 'POST', body: { ...f, code: f.code.trim().toUpperCase() } })) { setF({ code: '', name: '', taxKind: 'vat' }); reload(); } }}>
          <h2>New tax code</h2>
          <label htmlFor="tc-code">Code</label><input id="tc-code" required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
          <label htmlFor="tc-name">Name</label><input id="tc-name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <label htmlFor="tc-kind">Kind</label><select id="tc-kind" value={f.taxKind} onChange={(e) => setF({ ...f, taxKind: e.target.value })}>{['vat', 'supplementary_duty', 'withholding', 'exempt', 'zero_rated'].map((k) => <option key={k}>{k}</option>)}</select>
          <button className="primary" type="submit">Create</button></form>}
      </div>
      <Feedback error={a.error} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Price lists, rules and quote
// ---------------------------------------------------------------------------------------------------
interface PriceList { id: string; code: string; name: string; listType: string; currency: string; pricesIncludeTax: boolean; state: string; version: number; itemCount: number }
interface Rule { id: string; name: string; priority: number; partyName: string | null; sku: string | null; minQty: string; discountPercent: string | null; fixedPrice: string | null; validFrom: string; validTo: string | null; state: string }
interface PriceItem { id: string; variantId: string; sku: string; name: string; uom: string; minQty: string; unitPrice: string; validFrom: string; validTo: string | null }
export function PriceListsPage() {
  const { data, error, reload } = useLoad<{ items: PriceList[]; rules: Rule[]; canManage: boolean }>('/price-lists');
  const [sel, setSel] = useState<string | null>(null);
  const items = useLoad<Paged<PriceItem>>(sel ? `/price-lists/${sel}/items?limit=100` : null);
  const parties = useLoad<Paged<{ id: string; code: string; name: string }>>('/parties?role=customer&limit=200');
  const a = useAction();
  const [nl, setNl] = useState({ code: '', name: '', listType: 'sales', currency: 'BDT' });
  const [ni, setNi] = useState({ sku: '', minQty: '1', unitPrice: '', validFrom: today() });
  const [nr, setNr] = useState({ name: '', partyId: '', discountPercent: '', validFrom: today() });
  const [quote, setQuote] = useState({ sku: '', qty: '1', partyId: '', date: today() });
  const [q, setQ] = useState<{ listPrice: string; unitPrice: string; ruleName: string | null; lineAmount: string; currency: string } | null>(null);
  const current = data?.items.find((x) => x.id === sel);
  async function resolve(sku: string) { const r = await a.run<{ variantId: string; uomId: string }>(`/lookup/item?code=${encodeURIComponent(sku.trim())}`, {}); return r; }
  return (
    <>
      <div className="page-head"><div><h1>Price lists</h1><p className="muted">Company price lists with quantity breaks and dated prices; pricing rules apply discounts or fixed prices by customer, category, brand or item.</p></div></div>
      {error && <p className="error">{error}</p>}
      <div className="grid two">
        <section className="panel">
          <div className="table-wrap"><table className="table"><thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Currency</th><th className="num">Prices</th></tr></thead>
            <tbody>{data?.items.map((l) => <tr key={l.id} className="clickable" tabIndex={0} aria-selected={sel === l.id} onClick={() => setSel(l.id)} onKeyDown={(e) => { if (e.key === 'Enter') setSel(l.id); }}>
              <td className="ws-code">{l.code}</td><td>{l.name}</td><td>{l.listType}</td><td>{l.currency}</td><td className="num">{l.itemCount}</td></tr>)}</tbody></table></div>
          {data?.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/price-lists', { method: 'POST', body: { ...nl, code: nl.code.trim().toUpperCase() } })) { setNl({ code: '', name: '', listType: 'sales', currency: 'BDT' }); reload(); } }}>
            <label>Code<input required value={nl.code} onChange={(e) => setNl({ ...nl, code: e.target.value })} /></label>
            <label>Name<input required value={nl.name} onChange={(e) => setNl({ ...nl, name: e.target.value })} /></label>
            <label>Type<select value={nl.listType} onChange={(e) => setNl({ ...nl, listType: e.target.value })}><option value="sales">Sales</option><option value="purchase">Purchase</option></select></label>
            <label>Currency<input maxLength={3} value={nl.currency} onChange={(e) => setNl({ ...nl, currency: e.target.value.toUpperCase() })} /></label>
            <button type="submit">Add price list</button></form>}
        </section>
        <section className="panel">
          <h2>Price quote</h2>
          <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); setQ(null); if (!sel) return a.setError('Select a price list first.'); const v = await resolve(quote.sku); if (!v) return;
            const r = await a.run<typeof q>(`/price-quote?priceListId=${sel}&variantId=${v.variantId}&uomId=${v.uomId}&qty=${encodeURIComponent(quote.qty)}&date=${quote.date}${quote.partyId ? `&partyId=${quote.partyId}` : ''}`, {}); if (r) setQ(r); }}>
            <label>SKU or barcode<input required value={quote.sku} onChange={(e) => setQuote({ ...quote, sku: e.target.value })} /></label>
            <label>Quantity<input inputMode="decimal" value={quote.qty} onChange={(e) => setQuote({ ...quote, qty: e.target.value })} /></label>
            <label>Customer<select value={quote.partyId} onChange={(e) => setQuote({ ...quote, partyId: e.target.value })}><option value="">Any</option>{parties.data?.items.map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}</select></label>
            <label>Date<input type="date" value={quote.date} onChange={(e) => setQuote({ ...quote, date: e.target.value })} /></label>
            <button type="submit">Quote</button>
          </form>
          {q && <dl className="facts" aria-live="polite"><dt>List price</dt><dd className="num">{q.listPrice} {q.currency}</dd><dt>Unit price</dt><dd className="num"><strong>{q.unitPrice}</strong></dd><dt>Rule</dt><dd>{q.ruleName ?? 'None'}</dd><dt>Line amount</dt><dd className="num">{q.lineAmount}</dd></dl>}
        </section>
      </div>
      {current && (
        <section className="panel" aria-label={`Prices in ${current.code}`} style={{ marginTop: 16 }}>
          <h2>Prices in {current.code} ({current.currency})</h2>
          <div className="table-wrap"><table className="table"><thead><tr><th>SKU</th><th>Name</th><th>Unit</th><th className="num">Min qty</th><th className="num">Unit price</th><th>From</th><th>Until</th></tr></thead>
            <tbody>{items.data?.items.map((i) => <tr key={i.id}><td className="ws-code">{i.sku}</td><td>{i.name}</td><td>{i.uom}</td><td className="num">{i.minQty}</td><td className="num">{i.unitPrice}</td><td>{i.validFrom}</td><td>{i.validTo ?? 'open'}</td></tr>)}</tbody></table></div>
          {data?.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); const v = await resolve(ni.sku); if (!v) return;
            if (await a.run(`/price-lists/${current.id}/items`, { method: 'POST', body: { variantId: v.variantId, uomId: v.uomId, minQty: ni.minQty, unitPrice: ni.unitPrice, validFrom: ni.validFrom } })) { setNi({ ...ni, sku: '', unitPrice: '' }); items.reload(); reload(); } }}>
            <label>SKU<input required value={ni.sku} onChange={(e) => setNi({ ...ni, sku: e.target.value })} /></label>
            <label>Min qty<input inputMode="decimal" value={ni.minQty} onChange={(e) => setNi({ ...ni, minQty: e.target.value })} /></label>
            <label>Unit price<input required inputMode="decimal" value={ni.unitPrice} onChange={(e) => setNi({ ...ni, unitPrice: e.target.value })} /></label>
            <label>From<input type="date" value={ni.validFrom} onChange={(e) => setNi({ ...ni, validFrom: e.target.value })} /></label>
            <button type="submit">Set price</button></form>}
        </section>
      )}
      <section className="panel" style={{ marginTop: 16 }}>
        <h2>Pricing rules</h2>
        <div className="table-wrap"><table className="table"><thead><tr><th>Name</th><th className="num">Priority</th><th>Customer</th><th>Item</th><th className="num">Discount %</th><th className="num">Fixed price</th><th>From</th><th>Status</th></tr></thead>
          <tbody>{data?.rules.map((r) => <tr key={r.id}><td>{r.name}</td><td className="num">{r.priority}</td><td>{r.partyName ?? 'Any'}</td><td>{r.sku ?? 'Any'}</td><td className="num">{r.discountPercent ?? '—'}</td><td className="num">{r.fixedPrice ?? '—'}</td><td>{r.validFrom}</td><td><span className="status">{r.state}</span></td></tr>)}</tbody></table></div>
        {data?.canManage && <form className="form-cols" onSubmit={async (e) => { e.preventDefault(); if (await a.run('/pricing-rules', { method: 'POST', body: { name: nr.name, partyId: nr.partyId || null, discountPercent: nr.discountPercent, validFrom: nr.validFrom, priceListId: sel } })) { setNr({ ...nr, name: '', discountPercent: '' }); reload(); } }}>
          <label>Rule name<input required value={nr.name} onChange={(e) => setNr({ ...nr, name: e.target.value })} /></label>
          <label>Customer<select value={nr.partyId} onChange={(e) => setNr({ ...nr, partyId: e.target.value })}><option value="">Any</option>{parties.data?.items.map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}</select></label>
          <label>Discount %<input required inputMode="decimal" value={nr.discountPercent} onChange={(e) => setNr({ ...nr, discountPercent: e.target.value })} /></label>
          <label>From<input type="date" value={nr.validFrom} onChange={(e) => setNr({ ...nr, validFrom: e.target.value })} /></label>
          <button type="submit">Add rule</button></form>}
      </section>
      <Feedback error={a.error} message={a.message} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------------
interface Preview { entity: string; total: number; valid: number; invalid: number; canApply: boolean; rows: { row: number; values: Record<string, string>; errors: { field: string; message: string }[] }[] }
const TEMPLATES: Record<string, string> = {
  parties: 'code,name,customer,supplier,phone,email,tax_id,address\nC-0100,Example Customer,yes,no,01700000000,buyer@example.test,,Dhaka',
  products: 'code,name,kind,category,brand,base_uom,barcode,symbology\nP-0100,Example item,goods,FRAG,NOVA,PCS,5901234123457,EAN13',
};
export function ImportPage() {
  const [entity, setEntity] = useState<'parties' | 'products'>('parties');
  const [csv, setCsv] = useState(TEMPLATES.parties!);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [key, setKey] = useState(randomKey('import'));
  const a = useAction();
  return (
    <>
      <div className="page-head"><div><h1>Import</h1><p className="muted">Paste or upload a CSV, preview every row, then apply. Nothing is saved until you apply, and an import is applied all-or-nothing (up to 2,000 rows).</p></div></div>
      <section className="panel stack">
        <div className="toolbar">
          <label>Import<select value={entity} onChange={(e) => { const v = e.target.value as 'parties' | 'products'; setEntity(v); setCsv(TEMPLATES[v]!); setPreview(null); }}><option value="parties">Customers and suppliers</option><option value="products">Products and services</option></select></label>
          <label>CSV file<input type="file" accept=".csv,text/csv" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setCsv(await f.text()); setPreview(null); } }} /></label>
        </div>
        <label htmlFor="imp-csv">CSV content</label>
        <textarea id="imp-csv" rows={8} value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(null); }} spellCheck={false} />
        <div className="row">
          <button onClick={async () => { const r = await a.run<Preview>('/imports/preview', { method: 'POST', body: { entity, csv } }); if (r) { setPreview(r); setKey(randomKey('import')); } }} disabled={a.busy}>Preview</button>
          <button className="primary" disabled={!preview?.canApply || a.busy} onClick={async () => { const r = await a.run<{ created: number; replay: boolean }>('/imports/apply', { method: 'POST', body: { entity, csv, idempotencyKey: key } }, (x) => `${x.created} records ${x.replay ? 'were already imported' : 'imported'}.`); if (r) setPreview(null); }}>Apply import</button>
        </div>
        <Feedback error={a.error} message={a.message} />
      </section>
      {preview && (
        <section className="panel" aria-label="Import preview" style={{ marginTop: 16 }}>
          <h2>{preview.total} rows · <span className="ok">{preview.valid} valid</span> · <span className={preview.invalid ? 'bad' : ''}>{preview.invalid} with errors</span></h2>
          <div className="table-wrap"><table className="table"><thead><tr><th>Row</th><th>Code</th><th>Name</th><th>Problems</th></tr></thead>
            <tbody>{preview.rows.map((r) => <tr key={r.row}><td>{r.row}</td><td className="ws-code">{r.values.code}</td><td>{r.values.name}</td>
              <td>{r.errors.length ? <span className="bad">{r.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}</span> : <span className="ok">OK</span>}</td></tr>)}</tbody></table></div>
        </section>
      )}
    </>
  );
}
