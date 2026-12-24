import { ApiError } from './api';
import type { TokenPair } from './types';

/**
 * F10: client do portal logado do cliente. Sessao SEPARADA da interna
 * (chaves erp.portal.* no localStorage, sem cookie-espelho de papeis):
 * logar no portal nao derruba a sessao staff e vice-versa. Refresh
 * rotativo via POST /portal/auth/refresh em 401, uma vez por chamada.
 */

const ACCESS_KEY = 'erp.portal.accessToken';
const REFRESH_KEY = 'erp.portal.refreshToken';

export function getPortalAccessToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem(ACCESS_KEY);
}

function getPortalRefreshToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem(REFRESH_KEY);
}

export function savePortalTokens(tokens: TokenPair): void {
  window.localStorage.setItem(ACCESS_KEY, tokens.accessToken);
  window.localStorage.setItem(REFRESH_KEY, tokens.refreshToken);
}

export function clearPortalTokens(): void {
  window.localStorage.removeItem(ACCESS_KEY);
  window.localStorage.removeItem(REFRESH_KEY);
}

let refreshPromise: Promise<boolean> | null = null;

async function tryPortalRefresh(): Promise<boolean> {
  const refreshToken = getPortalRefreshToken();
  if (!refreshToken) return false;
  refreshPromise ??= (async () => {
    try {
      const response = await fetch('/api/portal/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) return false;
      savePortalTokens((await response.json()) as TokenPair);
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export interface PortalApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** false p/ login/magic link (sem Bearer, sem refresh/redirect). */
  auth?: boolean;
}

async function rawFetch(path: string, options: PortalApiOptions): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false) {
    const token = getPortalAccessToken();
    if (token) headers.authorization = `Bearer ${token}`;
  }
  return fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

export async function portalFetch<T>(path: string, options: PortalApiOptions = {}): Promise<T> {
  let response = await rawFetch(path, options);
  if (response.status === 401 && options.auth !== false) {
    if (await tryPortalRefresh()) {
      response = await rawFetch(path, options);
    }
    if (response.status === 401) {
      clearPortalTokens();
      if (window.location.pathname !== '/portal/login') {
        window.location.assign('/portal/login');
      }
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

export async function portalLogin(body: {
  tenantSlug: string;
  email: string;
  password: string;
}): Promise<TokenPair> {
  const tokens = await portalFetch<TokenPair>('/portal/auth/login', {
    method: 'POST',
    body,
    auth: false,
  });
  savePortalTokens(tokens);
  return tokens;
}

/** Pede magic link; a API responde generico (nao revela se a conta existe). */
export function requestMagicLink(body: {
  tenantSlug: string;
  email: string;
}): Promise<{ message: string }> {
  return portalFetch('/portal/auth/magic-link', { method: 'POST', body, auth: false });
}

export async function consumeMagicLink(token: string): Promise<TokenPair> {
  const tokens = await portalFetch<TokenPair>('/portal/auth/magic-link/consume', {
    method: 'POST',
    body: { token },
    auth: false,
  });
  savePortalTokens(tokens);
  return tokens;
}

export async function portalLogout(): Promise<void> {
  const refreshToken = getPortalRefreshToken();
  try {
    if (refreshToken) {
      await portalFetch<void>('/portal/auth/logout', {
        method: 'POST',
        body: { refreshToken },
        auth: false,
      });
    }
  } catch {
    // Logout local mesmo se a API estiver fora.
  } finally {
    clearPortalTokens();
  }
}

/**
 * F11: baixa arquivo binário autenticado (recibo PDF) com a sessão do
 * portal, com o mesmo refresh em 401 do portalFetch. Retorna o blob e o
 * nome sugerido pelo Content-Disposition.
 */
export async function portalFetchBlob(
  path: string,
): Promise<{ blob: Blob; fileName: string }> {
  let response = await rawFetch(path, {});
  if (response.status === 401) {
    if (await tryPortalRefresh()) {
      response = await rawFetch(path, {});
    }
    if (response.status === 401) {
      clearPortalTokens();
      if (window.location.pathname !== '/portal/login') {
        window.location.assign('/portal/login');
      }
    }
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const message =
      typeof data?.message === 'string'
        ? data.message
        : `Erro ${response.status} ao chamar a API`;
    throw new ApiError(response.status, message, data ?? {});
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return { blob: await response.blob(), fileName: match?.[1] ?? 'recibo.pdf' };
}
