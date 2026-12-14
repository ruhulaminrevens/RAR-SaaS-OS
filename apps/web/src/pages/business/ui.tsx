// Small shared pieces for the S200/S210 screens.
import { useState } from 'react';
import { api, errorText, type ApiInit } from '../../lib/api.ts';
import { fmtDate, useLoad } from '../../lib/useLoad.ts';

export interface Paged<T> { items: T[]; total: number; limit: number; offset: number }

export function Pager({ total, limit, offset, onPage }: { total: number; limit: number; offset: number; onPage: (o: number) => void }) {
  if (total <= limit) return <p className="pager muted">{total} {total === 1 ? 'record' : 'records'}</p>;
  return (
    <nav className="pager" aria-label="Pages">
      <span className="muted">{offset + 1}–{Math.min(offset + limit, total)} of {total}</span>
      <button type="button" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - limit))}>Previous</button>
      <button type="button" disabled={offset + limit >= total} onClick={() => onPage(offset + limit)}>Next</button>
    </nav>
  );
}

/** Runs an API call, keeps busy/error/message state for a form. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function run<T>(path: string, init: ApiInit, ok?: (r: T) => string | void): Promise<T | null> {
    setBusy(true); setError(null); setMessage(null);
    try { const r = await api<T>(path, init); const m = ok?.(r); if (m) setMessage(m); return r; }
    catch (e) { setError(errorText(e)); return null; }
    finally { setBusy(false); }
  }
  return { busy, error, message, run, setError, setMessage };
}

export function Feedback({ error, message }: { error: string | null; message?: string | null }) {
  return <>{message && <p role="status">{message}</p>}{error && <p className="error" role="alert">{error}</p>}</>;
}

interface Hist { seq: number | null; action: string; outcome: string; at: string; actor: string | null; detail: { changed?: Record<string, { from: unknown; to: unknown }> } & Record<string, unknown> }
/** Audit history of one record. */
export function History({ path }: { path: string }) {
  // Loaded when opened, and again on every later open, so it shows changes made on this page.
  const [open, setOpen] = useState(false);
  const { data, error, reload } = useLoad<{ items: Hist[] }>(open ? path : null);
  return (
    <details className="panel" onToggle={(e) => { const o = e.currentTarget.open; if (o && open) reload(); setOpen(o); }}>
      <summary>History</summary>
      {error && <p className="error">{error}</p>}
      <ul className="small">
        {data?.items.map((h, i) => (
          <li key={i}>
            <strong>{h.action}</strong> · {h.actor ?? 'system'} · {fmtDate(h.at)}
            {h.detail?.changed && Object.keys(h.detail.changed).length > 0 && (
              <span className="muted"> — {Object.entries(h.detail.changed).map(([k, v]) => `${k}: ${String(v.from ?? '∅')} → ${String(v.to ?? '∅')}`).join('; ')}</span>
            )}
          </li>
        ))}
      </ul>
      {data && data.items.length === 0 && <p className="muted">No changes recorded.</p>}
    </details>
  );
}

export const today = () => new Date().toISOString().slice(0, 10);
export const randomKey = (p: string) => `${p}-${crypto.randomUUID()}`;
