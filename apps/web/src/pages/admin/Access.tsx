// Access screens (S120): members and roles, invitations, sessions, access review (audit trail).
import { useState, type FormEvent } from 'react';
import { api, errorText } from '../../lib/api.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';

interface Role { id: string; code: string; name: string; privileged: boolean }
interface Member { membershipId: string; userId: string; displayName: string; email: string; state: string; roles: { id: string; name: string }[]; you: boolean }
interface MembersRes { items: Member[]; can: { invite: boolean; assign: boolean; admin: boolean; revoke: boolean } }

export function MembersPage() {
  const { data, error, reload } = useLoad<MembersRes>('/members');
  const roles = useLoad<{ items: Role[] }>(data?.can.assign ? '/roles' : null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<string>) => { setErr(null); setMsg(null); try { setMsg(await fn()); reload(); } catch (x) { setErr(errorText(x)); } };
  const grant = (m: Member, roleId: string) => run(async () => {
    const r = await api<{ status: string }>(`/members/${m.membershipId}/roles`, { method: 'POST', body: { roleId } });
    return r.status === 'pending_approval' ? 'This is a privileged role, so it was sent for approval by another admin.' : 'Role given.';
  });
  const removeRole = (m: Member, roleId: string) => run(async () => { await api(`/members/${m.membershipId}/roles/${roleId}`, { method: 'DELETE' }); return 'Role removed.'; });
  const act = (m: Member, verb: string, label: string) => run(async () => { await api(`/members/${m.membershipId}/actions/${verb}`, { method: 'POST', body: {} }); return label; });

  return (
    <>
      <div className="page-head"><div><h1>Users</h1><p className="muted">People who can work in this company. Privileged roles need a second admin's approval.</p></div></div>
      {error && <p className="error">{error}</p>}
      {msg && <p role="status">{msg}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      <section className="panel table-wrap">
        <table className="table stack-sm">
          <thead><tr><th>Name</th><th>Roles</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {data?.items.map((m) => (
              <tr key={m.membershipId}>
                <td><strong>{m.displayName}</strong>{m.you && <span className="muted small"> (you)</span>}<br /><span className="muted small">{m.email}</span></td>
                <td>
                  <ul className="chips">{m.roles.map((r) => (
                    <li key={r.id}>{r.name}{data.can.assign && !m.you && <button className="chip-x" aria-label={`Remove ${r.name} from ${m.displayName}`} onClick={() => removeRole(m, r.id)}>×</button>}</li>
                  ))}</ul>
                  {data.can.assign && !m.you && roles.data && (
                    <select aria-label={`Give ${m.displayName} a role`} value="" onChange={(e) => e.target.value && grant(m, e.target.value)}>
                      <option value="">Add role…</option>
                      {roles.data.items.filter((r) => !m.roles.some((x) => x.id === r.id)).map((r) => <option key={r.id} value={r.id}>{r.name}{r.privileged ? ' (needs approval)' : ''}</option>)}
                    </select>
                  )}
                </td>
                <td><span className={`status ${m.state === 'active' ? 'success' : 'denied'}`}>{m.state}</span></td>
                <td className="actions">
                  {!m.you && data.can.admin && (m.state === 'active'
                    ? <button className="link" onClick={() => window.confirm(`Suspend ${m.displayName}? They are signed out at once.`) && act(m, 'suspend', 'Suspended and signed out.')}>Suspend</button>
                    : <button className="link" onClick={() => act(m, 'restore', 'Restored.')}>Restore</button>)}
                  {!m.you && data.can.revoke && <button className="link" onClick={() => act(m, 'revoke-sessions', 'Signed out on all devices.')}>Sign out everywhere</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

interface Invitation { id: string; email: string; state: string; expiresAt: string; createdAt: string; role: string; invitedBy: string }
export function InvitationsPage() {
  const { data, error, reload } = useLoad<{ items: Invitation[]; canCreate: boolean }>('/invitations');
  const roles = useLoad<{ items: Role[] }>(data?.canCreate ? '/roles' : null);
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function invite(e: FormEvent) {
    e.preventDefault(); setErr(null); setMsg(null); setLink(null);
    try {
      const r = await api<{ state: string; acceptUrl?: string }>('/invitations', { method: 'POST', body: { email: email.trim(), roleId } });
      if (r.state === 'pending_approval') setMsg('Privileged invitation created. It is sent only after another admin approves it.');
      else { setMsg('Invitation queued for email.'); setLink(r.acceptUrl ?? null); }
      setEmail(''); reload();
    } catch (x) { setErr(errorText(x)); }
  }
  async function act(id: string, verb: 'revoke' | 'resend') {
    setErr(null); setLink(null);
    try { const r = await api<{ acceptUrl?: string }>(`/invitations/${id}/actions/${verb}`, { method: 'POST', body: {} }); if (r.acceptUrl) setLink(r.acceptUrl); reload(); }
    catch (x) { setErr(errorText(x)); }
  }

  return (
    <>
      <div className="page-head"><div><h1>Invitations</h1><p className="muted">Invite links work once and expire after 7 days.</p></div></div>
      <div className="grid two">
        <section className="panel table-wrap">
          {error && <p className="error">{error}</p>}
          <table className="table stack-sm">
            <thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Expires</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{data?.items.map((i) => (
              <tr key={i.id}>
                <td>{i.email}<br /><span className="muted small">by {i.invitedBy}</span></td><td>{i.role}</td>
                <td><span className="status">{i.state.replace('_', ' ')}</span></td><td className="small">{fmtDate(i.expiresAt)}</td>
                <td className="actions">{data.canCreate && i.state === 'active' && <button className="link" onClick={() => act(i.id, 'resend')}>New link</button>}
                  {data.canCreate && ['active', 'pending_approval'].includes(i.state) && <button className="link" onClick={() => act(i.id, 'revoke')}>Revoke</button>}</td>
              </tr>
            ))}</tbody>
          </table>
          {data && data.items.length === 0 && <p className="muted">No invitations yet.</p>}
        </section>
        {data?.canCreate && (
          <form className="panel stack" onSubmit={invite}>
            <h2>Invite someone</h2>
            <label htmlFor="inv-email">Email</label>
            <input id="inv-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            <label htmlFor="inv-role">Role</label>
            <select id="inv-role" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
              <option value="">Choose a role…</option>
              {roles.data?.items.map((r) => <option key={r.id} value={r.id}>{r.name}{r.privileged ? ' (needs approval)' : ''}</option>)}
            </select>
            {err && <p className="error" role="alert">{err}</p>}
            {msg && <p role="status">{msg}</p>}
            {link && <p className="small">Development preview of the emailed link: <code className="wrap">{link}</code></p>}
            <button className="primary" type="submit" disabled={!email || !roleId}>Send invitation</button>
          </form>
        )}
      </div>
    </>
  );
}

interface AuditRow { seq: number; action: string; target: string | null; outcome: string; at: string; actor: string | null }
export function AccessReviewPage() {
  const [before, setBefore] = useState<number | null>(null);
  const { data, error } = useLoad<{ items: AuditRow[]; next: number | null }>(`/audit-events?limit=50${before ? `&before=${before}` : ''}`);
  const [verify, setVerify] = useState<{ checked: number; intact: boolean; firstBroken: number | null } | null>(null);
  return (
    <>
      <div className="page-head">
        <div><h1>Access review</h1><p className="muted">Every sign-in, change and refused action, in a tamper-evident chain.</p></div>
        <button onClick={async () => setVerify(await api('/audit-events/verify'))}>Verify audit chain</button>
      </div>
      {verify && (
        <p role="status" className={verify.intact ? '' : 'error'}>
          {verify.intact ? `Chain intact: ${verify.checked} events checked.` : `Chain broken at event #${verify.firstBroken}. Report this to your administrator.`}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <section className="panel table-wrap">
        <table className="table stack-sm">
          <thead><tr><th>#</th><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Result</th></tr></thead>
          <tbody>{data?.items.map((a) => (
            <tr key={a.seq}><td>{a.seq}</td><td className="nowrap small">{fmtDate(a.at)}</td><td>{a.actor ?? 'System'}</td><td>{a.action}</td><td className="small">{a.target ?? '—'}</td>
              <td><span className={`status ${a.outcome}`}>{a.outcome}</span></td></tr>
          ))}</tbody>
        </table>
        <div className="row">
          {before && <button onClick={() => setBefore(null)}>Newest</button>}
          {data?.next && <button onClick={() => setBefore(data.next)}>Older</button>}
        </div>
      </section>
    </>
  );
}
