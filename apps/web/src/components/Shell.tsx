import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, type NavModule, type Workspace } from '../lib/api.ts';
import { CommandPalette } from './CommandPalette.tsx';
import { NotificationBell } from './NotificationBell.tsx';
import { useSession } from '../lib/session.tsx';

export interface ShellContext { modules: NavModule[] }

export function Shell() {
  const { session, switchTo, logout, stale, resync } = useSession();
  const [palette, setPalette] = useState(false);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [modules, setModules] = useState<NavModule[] | null>(null);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [drawer, setDrawer] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const drawerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    api<{ modules: NavModule[] }>('/navigation', { signal: ctrl.signal })
      .then((r) => setModules(r.modules))
      .catch((e) => {
        if (e instanceof ApiError && e.code === 'mfa_setup_required') setMfaRequired(true);
        else if (e.name !== 'AbortError') setError(true);
      });
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(true); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => { setDrawer(false); }, [location.pathname]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); };
    document.addEventListener('keydown', onKey);
    drawerRef.current?.querySelector<HTMLElement>('input, a, button')?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  const filtered = useMemo(() => {
    if (!modules) return [];
    const q = query.trim().toLowerCase();
    if (!q) return modules;
    return modules
      .map((m) => ({ ...m, items: m.name.toLowerCase().includes(q) ? m.items : m.items.filter((i) => i.label.toLowerCase().includes(q)) }))
      .filter((m) => m.items.length > 0);
  }, [modules, query]);

  if (!session?.context) return null;
  const ctx = session.context;
  const activeModule = modules?.find((m) => location.pathname.startsWith(m.route + '/'));
  const activeItem = activeModule?.items.find((i) => i.route === location.pathname);

  async function onSwitch(id: string) {
    const target = session!.workspaces.find((w) => w.companyId === id);
    if (target) { await switchTo(target as Workspace); navigate('/command-center/executive-overview'); }
  }

  const groups = new Map<string, Workspace[]>();
  for (const w of session.workspaces) groups.set(w.tenantName, [...(groups.get(w.tenantName) ?? []), w]);

  return (
    <div className={`shell${drawer ? ' drawer-open' : ''}`}>
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar" ref={drawerRef} aria-label="Main navigation">
        <div className="brand"><span className="brand-mark" aria-hidden="true">R</span> RAR SaaS OS</div>
        <label className="sr-only" htmlFor="nav-search">Search menu</label>
        <input id="nav-search" className="nav-search" type="search" placeholder="Search menu" value={query} onChange={(e) => setQuery(e.target.value)} />
        <nav className="nav-scroll">
          {mfaRequired && <p className="small">Your role needs two-step verification. <Link to="/account">Turn it on</Link> to open the menu.</p>}
          {error && <p className="error small">Menu failed to load.</p>}
          {!modules && !error && !mfaRequired && <p className="muted small">Loading menu…</p>}
          <ul className="nav-modules">
            {filtered.map((m) => {
              const expanded = query ? true : open[m.id] ?? activeModule?.id === m.id;
              return (
                <li key={m.id}>
                  <button className={`nav-module${activeModule?.id === m.id ? ' active' : ''}`} aria-expanded={expanded} aria-controls={`nav-${m.id}`}
                    onClick={() => setOpen((o) => ({ ...o, [m.id]: !expanded }))}>
                    <span>{m.name}</span>
                    <span className="chev" aria-hidden="true">{expanded ? '−' : '+'}</span>
                  </button>
                  {expanded && (
                    <ul id={`nav-${m.id}`} className="nav-items">
                      {m.items.map((i) => (
                        <li key={i.route}>
                          <NavLink to={i.route} className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}>
                            {i.label}{!i.available && <span className="tag" title={`Planned for phase ${m.phase}`}>{m.phase}</span>}
                          </NavLink>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>
      </aside>
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <div className="main-col">
        <header className="topbar">
          <button className="icon-btn menu-btn" onClick={() => setDrawer(true)} aria-label="Open menu">☰</button>
          <nav aria-label="Breadcrumb" className="crumbs">
            <span>{ctx.companyName}</span>
            {activeModule && <><span aria-hidden="true">/</span><span>{activeModule.name}</span></>}
            {activeItem && <><span aria-hidden="true">/</span><span aria-current="page">{activeItem.label}</span></>}
          </nav>
          <button className="search-btn" onClick={() => setPalette(true)} aria-keyshortcuts="Control+K" aria-label="Search (Ctrl+K)"><span aria-hidden="true">⌕</span><span className="search-label">Search</span><kbd>Ctrl K</kbd></button>
          <div className="topbar-right">
            <label className="sr-only" htmlFor="company-switch">Company</label>
            <select id="company-switch" className="company-switch" value={ctx.companyId} onChange={(e) => onSwitch(e.target.value)}>
              {[...groups].map(([tenant, list]) => (
                <optgroup key={tenant} label={tenant}>
                  {list.map((w) => <option key={w.companyId} value={w.companyId}>{w.companyCode} · {w.companyName}</option>)}
                </optgroup>
              ))}
            </select>
            <NotificationBell />
            <Link className="user" to="/account" title={`${session.user.email} · My account`}>{session.user.displayName}</Link>
            <button className="link" onClick={logout}>Sign out</button>
          </div>
        </header>
        {stale && (
          <div className="stale-banner" role="alert">
            {stale === 'company' ? 'You switched company in another tab. This tab is paused so nothing is saved to the wrong company.' : 'You signed out in another tab.'}
            <button onClick={() => (stale === 'company' ? resync() : window.location.assign('/login'))}>{stale === 'company' ? 'Continue with current company' : 'Sign in again'}</button>
          </div>
        )}
        {palette && <CommandPalette onClose={() => setPalette(false)} />}
        <main id="main" className="content" tabIndex={-1} inert={stale ? true : undefined}>
          <Outlet context={{ modules: modules ?? [] } satisfies ShellContext} />
        </main>
      </div>
    </div>
  );
}
