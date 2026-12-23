import type { JwtClaims, Me, Role, TokenPair } from './types';

/**
 * Client da API via proxy /api (rewrite no next.config.mjs -> API_URL).
 * Access token JWT de 15m + refresh rotativo: em 401 tenta POST /auth/refresh
 * uma única vez (compartilhado entre chamadas concorrentes) e repete a chamada.
 */

const ACCESS_KEY = 'erp.accessToken';
const REFRESH_KEY = 'erp.refreshToken';
/**
 * Cookie-espelho (so papeis, sem token) p/ o middleware/guard de rota do
 * Next decidir redirect sem acesso ao localStorage. E apenas UI: quem
 * autoriza de verdade e a API (RBAC). 30d = TTL do refresh token.
 */
const ROLES_COOKIE = 'erp.roles';

function syncRolesCookie(roles: Role[] | null): void {
  if (typeof document === 'undefined') return;
  document.cookie = roles?.length
    ? `${ROLES_COOKIE}=${roles.join(',')}; path=/; max-age=${30 * 24 * 3600}; samesite=lax`
    : `${ROLES_COOKIE}=; path=/; max-age=0; samesite=lax`;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown>;
  /** Segundos do Retry-After em respostas 429 (rate limit), se houver. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = typeof details.code === 'string' ? details.code : null;
    this.retryAfterSeconds =
      typeof details.retry_after_seconds === 'number' ? details.retry_after_seconds : null;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const allowed = error.details.allowed;
    const suffix = Array.isArray(allowed) && allowed.length
      ? ` Transições permitidas: ${allowed.join(', ')}.`
      : '';
    return `${error.message}${suffix}`;
  }
  return error instanceof Error ? error.message : 'Erro inesperado';
}

export function getAccessToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem(ACCESS_KEY);
}

function getRefreshToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem(REFRESH_KEY);
}

export function saveTokens(tokens: TokenPair): void {
  window.localStorage.setItem(ACCESS_KEY, tokens.accessToken);
  window.localStorage.setItem(REFRESH_KEY, tokens.refreshToken);
  syncRolesCookie(getRoles());
}

export function clearTokens(): void {
  window.localStorage.removeItem(ACCESS_KEY);
  window.localStorage.removeItem(REFRESH_KEY);
  syncRolesCookie(null);
}

/** Sessoes anteriores a F9 nao tem o cookie: recria a partir do token. */
export function ensureRolesCookie(): void {
  if (getAccessToken() && !document.cookie.includes(`${ROLES_COOKIE}=`)) {
    syncRolesCookie(getRoles());
  }
}

/** Claims do JWT só para UI (roles/filial); a API continua sendo a autoridade. */
export function getClaims(): JwtClaims | null {
  const token = getAccessToken();
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json) as JwtClaims;
  } catch {
    return null;
  }
}

export function getRoles(): Role[] {
  return getClaims()?.roles ?? [];
}

export function isManagerOrAdmin(): boolean {
  return getRoles().some((role) => role === 'admin' || role === 'manager');
}

export function hasRole(...roles: Role[]): boolean {
  return getRoles().some((role) => roles.includes(role));
}

/** Rota inicial conforme o papel (customer nao tem area interna). */
export function homeForRoles(roles: Role[]): string {
  return roles.some((role) => role !== 'customer') ? '/kanban' : '/login';
}

let refreshPromise: Promise<boolean> | null = null;

async function tryRefresh(): Promise<boolean> {
  const refreshToken = getRefreshToken();
  if (!refreshToken) return false;
  refreshPromise ??= (async () => {
    try {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) return false;
      saveTokens((await response.json()) as TokenPair);
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  /** false p/ login (sem Bearer e sem refresh/redirect). */
  auth?: boolean;
}

async function rawFetch(path: string, options: ApiOptions): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false) {
    const token = getAccessToken();
    if (token) headers.authorization = `Bearer ${token}`;
  }
  return fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  let response = await rawFetch(path, options);
  if (response.status === 401 && options.auth !== false) {
    if (await tryRefresh()) {
      response = await rawFetch(path, options);
    }
    if (response.status === 401) {
      clearTokens();
      if (window.location.pathname !== '/login') window.location.assign('/login');
    }
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const details = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const rawMessage = details.message;
    const message = Array.isArray(rawMessage)
      ? rawMessage.join('; ')
      : typeof rawMessage === 'string'
        ? rawMessage
        : `Erro ${response.status} ao chamar a API`;
    throw new ApiError(response.status, message, details);
  }
  return data as T;
}

export function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
}

export async function login(body: {
  tenantSlug: string;
  email: string;
  password: string;
  branchId?: string;
}): Promise<TokenPair> {
  const tokens = await apiFetch<TokenPair>('/auth/login', {
    method: 'POST',
    body,
    auth: false,
  });
  saveTokens(tokens);
  return tokens;
}

export async function logout(): Promise<void> {
  const refreshToken = getRefreshToken();
  try {
    if (refreshToken) {
      await apiFetch<void>('/auth/logout', {
        method: 'POST',
        body: { refreshToken },
        auth: false,
      });
    }
  } catch {
    // Logout local mesmo se a API estiver fora.
  } finally {
    clearTokens();
  }
}

/** GET /auth/me: usuario + papel + permissoes (refresh automatico em 401). */
export function fetchMe(): Promise<Me> {
  return apiFetch<Me>('/auth/me');
}
