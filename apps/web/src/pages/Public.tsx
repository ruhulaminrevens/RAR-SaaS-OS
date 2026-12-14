// Public pages: forgot password, reset password, accept invitation. Tokens travel in the URL
// fragment (#token=...), so they never reach server logs or the Referer header.
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError, errorText, type SessionView } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';
import { AuthCard } from './Login.tsx';

const tokenFromHash = () => new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { setDone((await api<{ status: string }>('/auth/password-reset/request', { method: 'POST', body: { email: email.trim() } })).status); }
    catch (err) { setError(errorText(err)); }
  }
  return (
    <AuthCard title="Reset your password" lead="We will send a reset link to your email. It works once and expires in 30 minutes.">
      {done ? <p role="status">{done}</p> : (
        <form className="stack" onSubmit={submit} noValidate>
          <label htmlFor="fp-email">Email</label>
          <input id="fp-email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" type="submit" disabled={!email}>Send reset link</button>
        </form>
      )}
      <p className="small"><Link to="/login">Back to sign in</Link></p>
    </AuthCard>
  );
}

export function ResetPasswordPage() {
  const [token] = useState(tokenFromHash);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => { if (window.location.hash) history.replaceState(null, '', window.location.pathname); }, []);
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(null);
    if (pw !== pw2) { setError('The two passwords do not match.'); return; }
    try { await api('/auth/password-reset/confirm', { method: 'POST', body: { token, password: pw } }); setDone(true); }
    catch (err) { setError(errorText(err)); }
  }
  if (!token) return <AuthCard title="Reset link missing"><p>Open the link from your email again.</p><Link to="/forgot-password">Request a new link</Link></AuthCard>;
  return (
    <AuthCard title="Choose a new password" lead="At least 10 characters. You will be signed out on all devices.">
      {done ? <p role="status">Password changed. <Link to="/login">Sign in</Link></p> : (
        <form className="stack" onSubmit={submit} noValidate>
          <label htmlFor="rp-1">New password</label>
          <input id="rp-1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          <label htmlFor="rp-2">Repeat new password</label>
          <input id="rp-2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" type="submit" disabled={pw.length < 10 || !pw2}>Change password</button>
        </form>
      )}
    </AuthCard>
  );
}

interface Invitation { email: string; tenantName: string; roleName: string; expiresAt: string; userExists: boolean }

export function InvitePage() {
  const { session, adopt } = useSession();
  const navigate = useNavigate();
  const [token] = useState(tokenFromHash);
  const [inv, setInv] = useState<Invitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');

  useEffect(() => {
    if (!token) return;
    api<Invitation>(`/auth/invitations/lookup?token=${encodeURIComponent(token)}`)
      .then(setInv).catch((e) => setError(e instanceof ApiError && e.status === 404 ? 'This invitation is invalid, used or expired.' : errorText(e)));
  }, [token]);

  async function accept() {
    setError(null);
    try { adopt(await api<SessionView>('/auth/invitations/accept', { method: 'POST', body: { token } })); navigate('/workspaces', { replace: true }); }
    catch (e) { setError(errorText(e)); }
  }
  async function register(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { adopt(await api<SessionView>('/auth/invitations/register', { method: 'POST', body: { token, displayName: name.trim(), password: pw } })); navigate('/', { replace: true }); }
    catch (err) { setError(errorText(err)); }
  }

  if (!token) return <AuthCard title="Invitation link missing"><p>Open the link from your invitation email again.</p></AuthCard>;
  if (!inv) return <AuthCard title="Invitation">{error ? <p className="error" role="alert">{error}</p> : <p role="status">Checking invitation…</p>}</AuthCard>;
  return (
    <AuthCard title={`Join ${inv.tenantName}`} lead={`${inv.email} is invited as ${inv.roleName}.`}>
      {inv.userExists ? (
        session ? (
          <>
            <p>You are signed in as <strong>{session.user.email}</strong>.</p>
            {error && <p className="error" role="alert">{error}</p>}
            <button className="primary" onClick={accept}>Accept invitation</button>
          </>
        ) : <p>You already have an account. <Link to="/login" state={{ from: `/invite#token=${token}` }}>Sign in</Link>, then open this link again.</p>
      ) : (
        <form className="stack" onSubmit={register} noValidate>
          <label htmlFor="inv-name">Your name</label>
          <input id="inv-name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          <label htmlFor="inv-pw">Password (at least 10 characters)</label>
          <input id="inv-pw" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" type="submit" disabled={!name.trim() || pw.length < 10}>Create account and join</button>
        </form>
      )}
    </AuthCard>
  );
}
