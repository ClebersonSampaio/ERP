import * as SecureStore from 'expo-secure-store';
import { getMeta, setMeta } from './db';
import type { JwtClaims, TokenPair } from './types';

/**
 * Client da API (mesmo contrato do web/F6): POST /auth/login
 * {tenantSlug,email,password}, JWT 15m + refresh rotativo em 401.
 * Base configurável via EXPO_PUBLIC_API_URL (device físico: IP da máquina,
 * não localhost). Tokens no SecureStore; fallback SQLite meta onde o
 * SecureStore não existe (web) — sessão/cache permitem abrir offline.
 */

export const API_URL = (
  process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3001'
).replace(/\/+$/, '');

const ACCESS_KEY = 'erp.accessToken';
const REFRESH_KEY = 'erp.refreshToken';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown>;

  constructor(status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = typeof details.code === 'string' ? details.code : null;
  }
}

/** Erro de rede (sem resposta HTTP): sempre retryável no outbox. */
export class NetworkError extends Error {}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const allowed = error.details.allowed;
    const suffix =
      Array.isArray(allowed) && allowed.length
        ? ` Transições permitidas: ${allowed.join(', ')}.`
        : '';
    return `${error.message}${suffix}`;
  }
  return error instanceof Error ? error.message : 'Erro inesperado';
}

async function secureGet(key: string): Promise<string | null> {
  try {
    if (await SecureStore.isAvailableAsync()) return await SecureStore.getItemAsync(key);
  } catch {
    // cai p/ fallback abaixo
  }
  return getMeta(key);
}

async function secureSet(key: string, value: string | null): Promise<void> {
  try {
    if (await SecureStore.isAvailableAsync()) {
      if (value === null) await SecureStore.deleteItemAsync(key);
      else await SecureStore.setItemAsync(key, value);
      await setMeta(key, null);
      return;
    }
  } catch {
    // cai p/ fallback abaixo
  }
  await setMeta(key, value);
}

let accessTokenCache: string | null | undefined;
let refreshTokenCache: string | null | undefined;

export async function loadTokens(): Promise<boolean> {
  accessTokenCache = await secureGet(ACCESS_KEY);
  refreshTokenCache = await secureGet(REFRESH_KEY);
  return !!accessTokenCache || !!refreshTokenCache;
}

export function hasSession(): boolean {
  return !!accessTokenCache || !!refreshTokenCache;
}

async function saveTokens(tokens: TokenPair): Promise<void> {
  accessTokenCache = tokens.accessToken;
  refreshTokenCache = tokens.refreshToken;
  await secureSet(ACCESS_KEY, tokens.accessToken);
  await secureSet(REFRESH_KEY, tokens.refreshToken);
}

export async function clearTokens(): Promise<void> {
  accessTokenCache = null;
  refreshTokenCache = null;
  await secureSet(ACCESS_KEY, null);
  await secureSet(REFRESH_KEY, null);
}

/** Claims do JWT só p/ UI (roles/técnico); a API continua sendo a autoridade. */
export function getClaims(): JwtClaims | null {
  const token = accessTokenCache;
  if (!token) return null;
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    // atob existe no Hermes/RN atual e na web.
    const json = decodeURIComponent(
      atob(padded)
        .split('')
        .map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    );
    return JSON.parse(json) as JwtClaims;
  } catch {
    return null;
  }
}

export function getRoles(): string[] {
  return getClaims()?.roles ?? [];
}

let refreshPromise: Promise<boolean> | null = null;

async function tryRefresh(): Promise<boolean> {
  if (!refreshTokenCache) return false;
  refreshPromise ??= (async () => {
    try {
      const response = await fetch(`${API_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: refreshTokenCache }),
      });
      if (!response.ok) return false;
      await saveTokens((await response.json()) as TokenPair);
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
  /** false p/ login e endpoint público do QR (sem Bearer/refresh). */
  auth?: boolean;
}

async function rawFetch(path: string, options: ApiOptions): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false && accessTokenCache) {
    headers.authorization = `Bearer ${accessTokenCache}`;
  }
  try {
    return await fetch(`${API_URL}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    throw new NetworkError(
      error instanceof Error ? `Sem conexão com a API (${error.message})` : 'Sem conexão com a API',
    );
  }
}

export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  let response = await rawFetch(path, options);
  if (response.status === 401 && options.auth !== false) {
    if (await tryRefresh()) response = await rawFetch(path, options);
    // 401 persistente: não apaga a sessão aqui — o app segue offline e a
    // tela de login é oferecida; o outbox mantém as mutations pendentes.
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

export async function login(body: {
  tenantSlug: string;
  email: string;
  password: string;
}): Promise<TokenPair> {
  const tokens = await apiFetch<TokenPair>('/auth/login', {
    method: 'POST',
    body,
    auth: false,
  });
  await saveTokens(tokens);
  await setMeta('erp.tenantSlug', body.tenantSlug);
  await setMeta('erp.email', body.email);
  return tokens;
}

export async function logout(): Promise<void> {
  const refreshToken = refreshTokenCache;
  try {
    if (refreshToken) {
      await apiFetch<void>('/auth/logout', {
        method: 'POST',
        body: { refreshToken },
        auth: false,
      });
    }
  } catch {
    // Logout local mesmo se a API estiver fora. Cache/outbox são preservados.
  } finally {
    await clearTokens();
  }
}
