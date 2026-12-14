import { useLocation, useOutletContext } from 'react-router-dom';
import type { ShellContext } from '../components/Shell.tsx';

export function PlannedPage() {
  const { modules } = useOutletContext<ShellContext>();
  const { pathname } = useLocation();
  const mod = modules.find((m) => pathname.startsWith(m.route + '/'));
  const item = mod?.items.find((i) => i.route === pathname);
  if (modules.length > 0 && !item) {
    return <section className="panel"><h1>Page not found</h1><p className="muted">This page does not exist or you do not have access to it.</p></section>;
  }
  return (
    <section className="panel">
      <h1>{item?.label ?? 'Loading…'}</h1>
      {mod && <p className="muted">{mod.name} · planned for phase {mod.phase}</p>}
      <p>This screen is part of the approved module catalog but is not built yet. Its data and actions will appear here when its engineering task is delivered.</p>
    </section>
  );
}
