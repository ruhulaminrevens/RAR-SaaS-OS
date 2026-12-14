// Global command search (Ctrl/⌘+K). Results come from the server, already filtered by
// permission, module entitlement and company isolation.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api.ts';
import { useSession } from '../lib/session.tsx';

interface Result { type: string; title: string; subtitle?: string; link?: string; companyId?: string; tenantId?: string }

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Result[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const { session, switchTo } = useSession();

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const term = q.trim();
    if (!term) { setResults([]); return; }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      api<{ results: Result[] }>(`/search?q=${encodeURIComponent(term)}`, { signal: ctrl.signal })
        .then((r) => { setResults(r.results); setActive(0); }).catch(() => {}).finally(() => setLoading(false));
    }, 150);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q]);

  async function pick(r: Result) {
    onClose();
    if (r.type === 'company' && r.companyId) {
      const w = session?.workspaces.find((x) => x.companyId === r.companyId);
      if (w) { await switchTo(w); navigate('/command-center/executive-overview'); }
    } else if (r.link) navigate(r.link);
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') onClose();
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, results.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    if (e.key === 'Enter' && results[active]) void pick(results[active]);
  }

  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search" onClick={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <input ref={input} aria-label="Search" className="palette-input" placeholder="Search pages, companies, people, branches…" value={q} onChange={(e) => setQ(e.target.value)}
          role="combobox" aria-expanded={results.length > 0} aria-controls="palette-list" aria-activedescendant={results[active] ? `pr-${active}` : undefined} />
        <ul id="palette-list" role="listbox" className="palette-list">
          {results.map((r, i) => (
            <li key={`${r.type}-${r.title}-${i}`} id={`pr-${i}`} role="option" aria-selected={i === active} className={i === active ? 'active' : ''}
              onMouseEnter={() => setActive(i)} onClick={() => pick(r)}>
              <span className="tag">{r.type}</span> <strong>{r.title}</strong> {r.subtitle && <span className="muted small">{r.subtitle}</span>}
            </li>
          ))}
          {q.trim() && !loading && results.length === 0 && <li className="muted">No results.</li>}
        </ul>
        <p className="palette-hint muted small">↑ ↓ to move · Enter to open · Esc to close</p>
      </div>
    </div>
  );
}
