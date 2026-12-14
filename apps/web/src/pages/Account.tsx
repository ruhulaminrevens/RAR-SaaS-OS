// My account: two-step verification, password, and signed-in devices.
import { useState, type FormEvent } from 'react';
import { api, errorText } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';
import { fmtDate, useLoad } from '../lib/useLoad.ts';

export function AccountPage() {
  return (
    <>
      <div className="page-head"><div><h1>My account</h1><p className="muted">Security settings for your sign-in. They apply in every company.</p></div></div>
      <div className="grid two-even">
        <MfaPanel />
        <PasswordPanel />
      </div>
      <SessionsPanel />
    </>
  );
}

export function MfaPanel() {
  const { session, refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const enabled = session?.mfa.enabled;

  async function start() {
    setError(null);
    try { setSetup(await api('/me/mfa/setup', { method: 'POST', body: {} })); } catch (e) { setError(errorText(e)); }
  }
  async function enable(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { const r = await api<{ recoveryCodes: string[] }>('/me/mfa/enable', { method: 'POST', body: { code } }); setCodes(r.recoveryCodes); setSetup(null); setCode(''); await refresh(); }
    catch (err) { setError(errorText(err)); }
  }
  async function disable(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { await api('/me/mfa/disable', { method: 'POST', body: { password: pw, code } }); setPw(''); setCode(''); await refresh(); }
    catch (err) { setError(errorText(err)); }
  }

  return (
    <section className="panel" aria-labelledby="mfa-h">
      <h2 id="mfa-h">Two-step verification</h2>
      <p>Status: <span className={`status ${enabled ? 'success' : 'denied'}`}>{enabled ? 'On' : 'Off'}</span>
        {enabled && <span className="muted small"> · {session?.mfa.recoveryCodesLeft} recovery codes left</span>}</p>
      {codes && (
        <div className="callout" role="status">
          <strong>Save these recovery codes now.</strong> They are shown once. Each one signs you in once if you lose your phone.
          <ul className="codes">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
          <button onClick={() => setCodes(null)}>I saved them</button>
        </div>
      )}
      {!enabled && !setup && <><p className="muted small">Owners and admins need this on when the organization requires it.</p><button className="primary" onClick={start}>Turn on</button></>}
      {!enabled && setup && (
        <form className="stack" onSubmit={enable}>
          <p className="small">Add this key to your authenticator app (Google Authenticator, Microsoft Authenticator, Aegis…), then enter the code it shows.</p>
          <p><code className="secret" aria-label="Setup key">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code></p>
          <label htmlFor="mfa-en-code">6-digit code</label>
          <input id="mfa-en-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="primary" type="submit" disabled={code.length !== 6}>Confirm and turn on</button>
        </form>
      )}
      {enabled && !codes && (
        <form className="stack" onSubmit={disable}>
          <label htmlFor="mfa-dis-pw">Password</label>
          <input id="mfa-dis-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          <label htmlFor="mfa-dis-code">Authenticator code</label>
          <input id="mfa-dis-code" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          <button type="submit" disabled={!pw || code.length !== 6}>Turn off</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function PasswordPanel() {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(null); setMsg(null);
    try { await api('/me/password', { method: 'POST', body: { currentPassword: cur, newPassword: next } }); setCur(''); setNext(''); setMsg('Password changed. Your other devices were signed out.'); }
    catch (err) { setError(errorText(err)); }
  }
  return (
    <section className="panel" aria-labelledby="pw-h">
      <h2 id="pw-h">Password</h2>
      <form className="stack" onSubmit={submit}>
        <label htmlFor="pw-cur">Current password</label>
        <input id="pw-cur" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        <label htmlFor="pw-new">New password (at least 10 characters)</label>
        <input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <button type="submit" disabled={!cur || next.length < 10}>Change password</button>
      </form>
      {msg && <p role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

interface Device { id: string; createdAt: string; lastSeenAt: string; userAgent: string | null; ip: string | null; current: boolean }

export function SessionsPanel() {
  const { data, error, reload } = useLoad<{ items: Device[] }>('/me/sessions');
  const [msg, setMsg] = useState<string | null>(null);
  async function revoke(id: string) { await api(`/me/sessions/${id}/actions/revoke`, { method: 'POST', body: {} }).catch(() => {}); reload(); }
  async function revokeOthers() { const r = await api<{ revoked: number }>('/me/sessions/actions/revoke-others', { method: 'POST', body: {} }); setMsg(`${r.revoked} other device(s) signed out.`); reload(); }
  return (
    <section className="panel" aria-labelledby="dev-h">
      <div className="panel-head"><h2 id="dev-h">Signed-in devices</h2>
        <button onClick={revokeOthers} disabled={!data || data.items.length < 2}>Sign out all other devices</button></div>
      {error && <p className="error">{error}</p>}
      {msg && <p role="status" className="small">{msg}</p>}
      <div className="table-wrap">
        <table className="table stack-sm">
          <thead><tr><th>Device</th><th>IP</th><th>Signed in</th><th>Last active</th><th><span className="sr-only">Action</span></th></tr></thead>
          <tbody>
            {data?.items.map((d) => (
              <tr key={d.id}>
                <td>{d.userAgent ? d.userAgent.slice(0, 60) : 'Unknown'} {d.current && <span className="status success">This device</span>}</td>
                <td>{d.ip ?? '—'}</td><td>{fmtDate(d.createdAt)}</td><td>{fmtDate(d.lastSeenAt)}</td>
                <td>{!d.current && <button className="link" onClick={() => revoke(d.id)}>Sign out</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
