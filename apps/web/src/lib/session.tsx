import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, AUTH_EVENT, CONTEXT_EVENT, setTabCompany, type SessionView, type Workspace } from './api.ts';

type Status = 'loading' | 'anonymous' | 'mfa' | 'ready';
interface SessionState {
  status: Status;
  session: SessionView | null;
  /** Set when another tab switched company or signed out: this tab must reload before writing. */
  stale: null | 'company' | 'signed-out';
  login(email: string, password: string): Promise<void>;
  verifyMfa(input: { code?: string; recoveryCode?: string }): Promise<void>;
  adopt(s: SessionView): void;
  refresh(): Promise<void>;
  logout(): Promise<void>;
  switchTo(w: Workspace): Promise<void>;
  resync(): Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('rar-session') : null;

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSessionRaw] = useState<SessionView | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [stale, setStale] = useState<SessionState['stale']>(null);
  const current = useRef<SessionView | null>(null);

  const setSession = useCallback((s: SessionView | null) => {
    current.current = s;
    setTabCompany(s?.context?.companyId ?? null);
    setSessionRaw(s);
  }, []);

  const load = useCallback(async () => {
    try {
      const s = await api<SessionView>('/session');
      setSession(s); setStatus('ready'); setStale(null);
    } catch (e) {
      setSession(null);
      setStatus(e instanceof ApiError && e.code === 'mfa_required' ? 'mfa' : 'anonymous');
    }
  }, [setSession]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const me = current.current;
      if (!me) return;
      if (ev.data?.type === 'logout') setStale('signed-out');
      if (ev.data?.type === 'context' && ev.data.companyId !== me.context?.companyId) setStale('company');
    };
    const onLost = () => setStale((s) => s ?? 'company');
    const onAuth = () => { setSession(null); setStatus('anonymous'); };
    channel?.addEventListener('message', onMsg);
    window.addEventListener(CONTEXT_EVENT, onLost);
    window.addEventListener(AUTH_EVENT, onAuth);
    return () => { channel?.removeEventListener('message', onMsg); window.removeEventListener(CONTEXT_EVENT, onLost); window.removeEventListener(AUTH_EVENT, onAuth); };
  }, [setSession]);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<SessionView | { mfaRequired: true }>('/auth/login', { method: 'POST', body: { email, password } });
    if ('mfaRequired' in r) { setStatus('mfa'); return; }
    setSession(r); setStatus('ready'); setStale(null);
  }, [setSession]);
  const verifyMfa = useCallback(async (input: { code?: string; recoveryCode?: string }) => {
    const s = await api<SessionView>('/auth/mfa/verify', { method: 'POST', body: input });
    setSession(s); setStatus('ready'); setStale(null);
  }, [setSession]);
  const adopt = useCallback((s: SessionView) => { setSession(s); setStatus('ready'); setStale(null); }, [setSession]);
  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    channel?.postMessage({ type: 'logout' });
    setSession(null); setStatus('anonymous'); setStale(null);
  }, [setSession]);
  const switchTo = useCallback(async (w: Workspace) => {
    const s = await api<SessionView>('/session/context', { method: 'POST', body: { tenantId: w.tenantId, companyId: w.companyId } });
    setSession(s); setStale(null);
    channel?.postMessage({ type: 'context', companyId: w.companyId });
  }, [setSession]);

  return (
    <Ctx.Provider value={{ status, session, stale, login, verifyMfa, adopt, refresh: load, logout, switchTo, resync: load }}>
      {children}
    </Ctx.Provider>
  );
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}
