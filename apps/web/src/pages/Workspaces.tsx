import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Workspace } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';

export function WorkspacesPage() {
  const { session, switchTo, logout } = useSession();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  if (!session) return null;
  const groups = new Map<string, Workspace[]>();
  for (const w of session.workspaces) groups.set(w.tenantName, [...(groups.get(w.tenantName) ?? []), w]);

  async function pick(w: Workspace) {
    try { await switchTo(w); navigate('/command-center/executive-overview'); }
    catch { setError('You no longer have access to that company.'); }
  }

  return (
    <main className="auth">
      <section className="auth-card wide" aria-labelledby="ws-title">
        <div className="brand"><span className="brand-mark" aria-hidden="true">R</span> RAR SaaS OS</div>
        <h1 id="ws-title">Choose a company</h1>
        <p className="muted">Signed in as {session.user.displayName}.</p>
        {error && <p className="error" role="alert">{error}</p>}
        {session.workspaces.length === 0 && <p>You are not a member of any company yet. Ask an administrator for an invitation.</p>}
        {[...groups].map(([tenant, list]) => (
          <div key={tenant} className="ws-group">
            <h2>{tenant}</h2>
            <ul className="ws-list">
              {list.map((w) => (
                <li key={w.companyId}>
                  <button className="ws-item" onClick={() => pick(w)} aria-current={session.context?.companyId === w.companyId ? 'true' : undefined}>
                    <span className="ws-code">{w.companyCode}</span>
                    <span className="ws-name">{w.companyName}</span>
                    <span className="muted">{w.baseCurrency}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <button className="link" onClick={logout}>Sign out</button>
      </section>
    </main>
  );
}
