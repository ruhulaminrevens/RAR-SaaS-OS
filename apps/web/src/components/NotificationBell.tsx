import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.ts';
import { fmtDate } from '../lib/useLoad.ts';
import type { Note } from '../pages/admin/Workflow.tsx';

/** Unread count polls every 60 s while the tab is visible; the list opens on click. */
export function NotificationBell() {
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<Note[] | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    const tick = () => { if (!document.hidden) api<{ items: Note[]; unread: number }>('/notifications?unread=1').then((r) => { if (!stop) setUnread(r.unread); }).catch(() => {}); };
    tick();
    const t = setInterval(tick, 60_000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  useEffect(() => {
    if (!open) return;
    api<{ items: Note[]; unread: number }>('/notifications').then((r) => { setItems(r.items.slice(0, 8)); setUnread(r.unread); }).catch(() => {});
    const onDoc = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <div className="bell" ref={box}>
      <button className="icon-btn" aria-label={`Notifications, ${unread} unread`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">🔔</span>{unread > 0 && <span className="badge" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="popover" role="region" aria-label="Notifications">
          {items === null && <p className="muted small">Loading…</p>}
          {items?.length === 0 && <p className="muted small">You are all caught up.</p>}
          <ul className="note-list">{items?.map((n) => (
            <li key={n.id} className={n.readAt ? '' : 'unread'}><strong>{n.title}</strong><br /><span className="muted small">{fmtDate(n.createdAt)}</span></li>
          ))}</ul>
          <Link to="/command-center/alerts" onClick={() => setOpen(false)}>See all alerts</Link>
        </div>
      )}
    </div>
  );
}
