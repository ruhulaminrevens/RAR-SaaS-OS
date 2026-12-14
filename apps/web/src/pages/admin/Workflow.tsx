// Approvals inbox, alerts (notification center) and media library.
import { useState, type ChangeEvent } from 'react';
import { api, errorText } from '../../lib/api.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';

interface Approval {
  id: string; kind: string; summary: string; state: string; requestedBy: string; createdAt: string; expiresAt: string;
  requiredApprovals: number; approvalsCount: number; mine: boolean; canDecide: boolean;
}
const STATES = ['pending', 'approved', 'executed', 'rejected', 'failed', 'expired', 'all'];

export function ApprovalsPage() {
  const [state, setState] = useState('pending');
  const { data, error, reload } = useLoad<{ items: Approval[] }>(`/approvals?state=${state}`);
  const [err, setErr] = useState<string | null>(null);
  const [comment, setComment] = useState<Record<string, string>>({});
  async function decide(a: Approval, decision: 'approve' | 'reject') {
    setErr(null);
    try { await api(`/approvals/${a.id}/actions/decide`, { method: 'POST', body: { decision, comment: comment[a.id] || undefined } }); reload(); }
    catch (x) { setErr(errorText(x)); }
  }
  return (
    <>
      <div className="page-head">
        <div><h1>Approvals inbox</h1><p className="muted">Sensitive changes wait here for a second person. You cannot approve your own requests.</p></div>
        <label className="inline">Show <select value={state} onChange={(e) => setState(e.target.value)}>{STATES.map((s) => <option key={s}>{s}</option>)}</select></label>
      </div>
      {error && <p className="error">{error}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      {data && data.items.length === 0 && <section className="panel"><p className="muted">Nothing here.</p></section>}
      <ul className="cards-list">
        {data?.items.map((a) => (
          <li key={a.id} className="panel">
            <div className="panel-head"><h2>{a.summary}</h2><span className="status">{a.state}</span></div>
            <p className="small muted">Requested by {a.mine ? 'you' : a.requestedBy} · {fmtDate(a.createdAt)} · expires {fmtDate(a.expiresAt)} · {a.approvalsCount}/{a.requiredApprovals} approvals</p>
            {a.canDecide && (
              <div className="row">
                <label className="sr-only" htmlFor={`c-${a.id}`}>Comment</label>
                <input id={`c-${a.id}`} placeholder="Comment (optional)" value={comment[a.id] ?? ''} onChange={(e) => setComment({ ...comment, [a.id]: e.target.value })} />
                <button className="primary" onClick={() => decide(a, 'approve')}>Approve</button>
                <button onClick={() => decide(a, 'reject')}>Reject</button>
              </div>
            )}
            {a.state === 'pending' && a.mine && <p className="small">Waiting for another approver.</p>}
          </li>
        ))}
      </ul>
    </>
  );
}

export interface Note { id: string; kind: string; title: string; body: string | null; link: string | null; createdAt: string; readAt: string | null }
export function AlertsPage() {
  const { data, error, reload } = useLoad<{ items: Note[]; unread: number }>('/notifications');
  return (
    <>
      <div className="page-head">
        <div><h1>Alerts</h1><p className="muted">{data ? `${data.unread} unread` : ' '}</p></div>
        <button disabled={!data?.unread} onClick={async () => { await api('/notifications/actions/read-all', { method: 'POST', body: {} }); reload(); }}>Mark all read</button>
      </div>
      {error && <p className="error">{error}</p>}
      <section className="panel">
        {data && data.items.length === 0 && <p className="muted">No alerts.</p>}
        <ul className="note-list">{data?.items.map((n) => (
          <li key={n.id} className={n.readAt ? '' : 'unread'}>
            <strong>{n.title}</strong>{n.body && <p className="small">{n.body}</p>}
            <span className="muted small">{fmtDate(n.createdAt)}</span>
            {!n.readAt && <button className="link" onClick={async () => { await api(`/notifications/${n.id}/actions/read`, { method: 'POST', body: {} }); reload(); }}>Mark read</button>}
          </li>
        ))}</ul>
      </section>
    </>
  );
}

interface FileRow { id: string; name: string; contentType: string; size: number; createdAt: string; uploadedBy: string }
export function MediaLibraryPage() {
  const { data, error, reload } = useLoad<{ items: FileRow[] }>('/files');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]; e.target.value = '';
    if (!f) return;
    setErr(null); setBusy(true);
    try { await api('/files', { method: 'POST', raw: f, headers: { 'content-type': f.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name) } }); reload(); }
    catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="page-head">
        <div><h1>Media library</h1><p className="muted">PDF, PNG, JPEG or CSV, up to 5 MB. Files are visible only in this company.</p></div>
        <label className="button-like">{busy ? 'Uploading…' : 'Upload file'}<input type="file" className="sr-only" accept=".pdf,.png,.jpg,.jpeg,.csv" onChange={upload} disabled={busy} /></label>
      </div>
      {error && <p className="error">{error}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      <section className="panel table-wrap">
        <table className="table stack-sm"><thead><tr><th>Name</th><th>Type</th><th>Size</th><th>Uploaded</th></tr></thead>
          <tbody>{data?.items.map((f) => (
            <tr key={f.id}><td><a href={`/api/v1/files/${f.id}/content`}>{f.name}</a></td><td>{f.contentType}</td><td>{Math.ceil(f.size / 1024)} KB</td><td className="small">{f.uploadedBy} · {fmtDate(f.createdAt)}</td></tr>
          ))}</tbody></table>
        {data && data.items.length === 0 && <p className="muted">No files yet.</p>}
      </section>
    </>
  );
}
