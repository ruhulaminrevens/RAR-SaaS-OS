import { useEffect, useState } from 'react';
import { api, ApiError, type DashboardData } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';

const ACTIONS: Record<string, string> = {
  'auth.login': 'Signed in',
  'session.context.switch': 'Opened this company',
  'dashboard.read': 'Opened the dashboard',
};
const fmtTime = (iso: string, tz: string) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(new Date(iso));

export function DashboardPage() {
  const { session } = useSession();
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    api<DashboardData>('/dashboards/executive-overview/metrics', { signal: ctrl.signal })
      .then(setData)
      .catch((e) => { if (e.name === 'AbortError') return; setError(e instanceof ApiError && e.status === 403 ? 'You do not have access to this dashboard.' : 'The dashboard could not load.'); });
    return () => ctrl.abort();
  }, [reload]);

  if (error) return <section className="panel"><p className="error" role="alert">{error}</p><button onClick={() => setReload((n) => n + 1)}>Try again</button></section>;
  if (!data) return <div className="grid kpis" aria-busy="true">{[0, 1, 2, 3].map((i) => <div key={i} className="kpi skeleton" />)}</div>;

  const tz = data.company.timezone;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Executive overview</h1>
          <p className="muted">{data.company.legalName} · {data.company.code} · {data.company.baseCurrency} · {tz}</p>
        </div>
        <p className="muted small">As of {fmtTime(data.asOf, tz)}</p>
      </div>

      <section className="grid kpis" aria-label="Key figures">
        {data.metrics.map((m) => (
          <article key={m.key} className="kpi">
            <h2>{m.label}</h2>
            <p className="kpi-value">{m.value.toLocaleString('en-US')}</p>
            <p className="kpi-def">{m.definition}</p>
          </article>
        ))}
      </section>

      <div className="grid two">
        <section className="panel" aria-labelledby="recent-h">
          <h2 id="recent-h">Recent activity</h2>
          {data.recent.length === 0 ? <p className="muted">No activity yet.</p> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Result</th></tr></thead>
              <tbody>
                {data.recent.map((r, i) => (
                  <tr key={i}>
                    <td className="nowrap">{fmtTime(r.at, tz)}</td>
                    <td>{r.actor ?? 'System'}</td>
                    <td>{ACTIONS[r.action] ?? r.action}</td>
                    <td><span className={`status ${r.outcome}`}>{r.outcome}</span></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </section>

        <section className="panel" aria-labelledby="ws-h">
          <h2 id="ws-h">Your workspace</h2>
          <dl className="facts">
            <dt>Signed in as</dt><dd>{session?.user.displayName}</dd>
            <dt>Your roles here</dt><dd>{data.roles.map((r) => r.name).join(', ') || 'None'}</dd>
            <dt>Modules you can open</dt><dd>{data.modules.accessible} of {data.modules.total}</dd>
            <dt>Modules by phase</dt>
            <dd className="phases">{Object.entries(data.modules.byPhase).sort().map(([p, n]) => <span key={p} className="tag">{p}: {n}</span>)}</dd>
          </dl>
          <p className="note">{data.note}</p>
        </section>
      </div>
    </>
  );
}
