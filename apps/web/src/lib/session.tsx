import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, type SessionView, type Workspace } from './api.ts';

interface SessionState {
  status: 'loading' | 'anonymous' | 'ready';
  session: SessionView | null;
  login(email: string, password: string): Promise<void>;
  logout(): Promise<void>;
  switchTo(w: Workspace): Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionView | null>(null);
  const [status, setStatus] = useState<SessionState['status']>('loading');

  useEffect(() => {
    api<SessionView>('/session')
      .then((s) => { setSession(s); setStatus('ready'); })
      .catch((e) => { if (e instanceof ApiError && e.status === 401) setStatus('anonymous'); else setStatus('anonymous'); });
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const s = await api<SessionView>('/auth/login', { method: 'POST', body: { email, password } });
    setSession(s); setStatus('ready');
  }, []);
  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    setSession(null); setStatus('anonymous');
  }, []);
  const switchTo = useCallback(async (w: Workspace) => {
    const s = await api<SessionView>('/session/context', { method: 'POST', body: { tenantId: w.tenantId, companyId: w.companyId } });
    setSession(s);
  }, []);

  return <Ctx.Provider value={{ status, session, login, logout, switchTo }}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}
