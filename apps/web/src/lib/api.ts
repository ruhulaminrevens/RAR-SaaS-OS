export interface Workspace { tenantId: string; tenantSlug: string; tenantName: string; companyId: string; companyCode: string; companyName: string; baseCurrency: string }
export interface SessionView {
  user: { id: string; email: string; displayName: string };
  mfa: { enabled: boolean; recoveryCodesLeft: number };
  workspaces: Workspace[];
  context: Workspace | null;
  sessionId: string;
}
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
  readonly detail?: string;
  readonly headers?: Headers;
  constructor(status: number, code: string, message: string, detail?: string, headers?: Headers) {
    super(message); this.status = status; this.code = code; this.detail = detail; this.headers = headers;
  }
}

const csrf = () => document.cookie.split('; ').find((c) => c.startsWith('rar_csrf='))?.slice('rar_csrf='.length) ?? '';

/**
 * The company this tab is working in. Every request carries it, so the server refuses a write
 * from a tab whose company was switched in another tab (409 context_changed) instead of
 * silently applying it to the other company.
 */
let tabCompany: string | null = null;
export const setTabCompany = (id: string | null) => { tabCompany = id; };

export const CONTEXT_EVENT = 'rar:context-lost';
export const AUTH_EVENT = 'rar:auth-lost';

export interface ApiInit { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string>; raw?: BodyInit }

async function send(path: string, init: ApiInit = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = csrf();
  if (tabCompany) headers['x-rar-company'] = tabCompany;
  const res = await fetch(`/api/v1${path}`, {
    method, headers, credentials: 'same-origin', signal: init.signal,
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new ApiError(res.status, data.code ?? 'error', data.title ?? 'Request failed', data.detail, res.headers);
    if (res.status === 409 && (err.code === 'context_changed' || err.code === 'context_required')) window.dispatchEvent(new CustomEvent(CONTEXT_EVENT));
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new CustomEvent(AUTH_EVENT));
    throw err;
  }
  return res;
}

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const res = await send(path, init);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Like api() but also returns response headers (ETag for optimistic locking). */
export async function apiWithHeaders<T>(path: string, init: ApiInit = {}): Promise<{ data: T; headers: Headers }> {
  const res = await send(path, init);
  return { data: res.status === 204 ? (undefined as T) : ((await res.json()) as T), headers: res.headers };
}

export const errorText = (e: unknown) =>
  e instanceof ApiError ? (e.detail ? `${e.message}: ${e.detail}` : e.message) : 'Could not reach the server. Try again.';
