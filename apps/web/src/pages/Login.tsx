import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { errorText } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';

export function AuthCard({ title, lead, children, wide }: { title: string; lead?: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <main className="auth">
      <div className={`auth-card${wide ? ' wide' : ''}`}>
        <div className="brand"><span className="brand-mark" aria-hidden="true">R</span> RAR SaaS OS</div>
        <h1>{title}</h1>
        {lead && <p className="muted">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

export function LoginPage() {
  const { login } = useSession();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await login(email.trim(), password);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Sign in" lead="One platform for all your companies.">
      <form className="stack" onSubmit={submit} noValidate aria-describedby={error ? 'login-error' : undefined}>
        <label htmlFor="email">Email</label>
        <input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="password">Password</label>
        <input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p id="login-error" className="error" role="alert">{error}</p>}
        <button className="primary" type="submit" disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p className="small"><Link to="/forgot-password">Forgot your password?</Link></p>
      {import.meta.env.DEV && <p className="hint">Dev seed: owner@demo.example / ChangeMe-Dev-Only-1</p>}
    </AuthCard>
  );
}

export function MfaPage() {
  const { verifyMfa, logout } = useSession();
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await verifyMfa(useRecovery ? { recoveryCode: value.trim() } : { code: value.replace(/\s/g, '') });
    } catch (err) {
      setError(errorText(err)); setValue('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Two-step verification" lead={useRecovery ? 'Enter one of your recovery codes. Each code works once.' : 'Enter the 6-digit code from your authenticator app.'}>
      <form className="stack" onSubmit={submit} noValidate>
        <label htmlFor="mfa-code">{useRecovery ? 'Recovery code' : 'Code'}</label>
        <input id="mfa-code" autoFocus autoComplete="one-time-code" inputMode={useRecovery ? 'text' : 'numeric'} maxLength={useRecovery ? 20 : 6}
          value={value} onChange={(e) => setValue(e.target.value)} />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" type="submit" disabled={busy || !value}>{busy ? 'Checking…' : 'Verify'}</button>
      </form>
      <div className="row">
        <button className="link" onClick={() => { setUseRecovery(!useRecovery); setValue(''); setError(null); }}>
          {useRecovery ? 'Use authenticator code' : 'Use a recovery code'}
        </button>
        <button className="link" onClick={logout}>Cancel</button>
      </div>
    </AuthCard>
  );
}
