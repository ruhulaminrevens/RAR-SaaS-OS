export interface Workspace { tenantId: string; tenantSlug: string; tenantName: string; companyId: string; companyCode: string; companyName: string; baseCurrency: string }
export interface SessionView { user: { id: string; email: string; displayName: string }; workspaces: Workspace[]; context: Workspace | null }
export interface NavItem { label: string; route: string; permission: string; available: boolean }
export interface NavModule { id: string; name: string; route: string; phase: string; items: NavItem[] }
export interface Metric { key: string; label: string; value: number; definition: string; source: string }
export interface DashboardData {
  asOf: string;
  company: { code: string; legalName: string; baseCurrency: string; timezone: string };
  metrics: Metric[];
  recent: { action: string; target: string | null; outcome: string; at: string; actor: string | null }[];
  roles: { code: string; name: string }[];
  modules: { total: number; accessible: number; implementedScreens: number; byPhase: Record<string, number> };
  note: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

const csrf = () => document.cookie.split('; ').find((c) => c.startsWith('rar_csrf='))?.slice('rar_csrf='.length) ?? '';

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = csrf();
  const res = await fetch(`/api/v1${path}`, { method, headers, credentials: 'same-origin', signal: init.signal, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.code ?? 'error', data.title ?? 'Request failed');
  return data as T;
}
