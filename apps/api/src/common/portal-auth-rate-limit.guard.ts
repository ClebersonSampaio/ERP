import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { clientIp, type HttpRequestLike } from './client-ip';

/**
 * Rate limit dos endpoints de auth do portal do cliente (F10), no mesmo
 * padrao da F8 (janela fixa em memoria, 429 + Retry-After): por IP e por
 * identidade (e-mail ou token, sempre hasheados -- nada cru no mapa).
 * Baldes separados p/ login, pedido de magic link e consumo.
 *
 * Envs (lidas a cada requisicao):
 *   PORTAL_AUTH_RATE_LIMIT_MAX        req/janela por IP (default 20)
 *   PORTAL_AUTH_IDENTITY_RATE_LIMIT_MAX req/janela por e-mail/token (default 10)
 *   PORTAL_AUTH_RATE_LIMIT_WINDOW_MS  janela em ms (default 60000)
 * Limitacao conhecida (igual F8): contador por processo; multi-instancia
 * pede Redis mantendo esta interface.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function hit(key: string, max: number, windowMs: number, now: number): number | null {
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= max) return null;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
}

interface PortalAuthRequest extends HttpRequestLike {
  url?: string;
  body?: Record<string, unknown>;
}

interface RateLimitedResponse {
  setHeader(name: string, value: string): void;
}

@Injectable()
export class PortalAuthRateLimitGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest<PortalAuthRequest>();
    const res = http.getResponse<RateLimitedResponse>();
    const now = Date.now();
    const windowMs = envInt('PORTAL_AUTH_RATE_LIMIT_WINDOW_MS', 60000);
    const ipMax = envInt('PORTAL_AUTH_RATE_LIMIT_MAX', 20);
    const identityMax = envInt('PORTAL_AUTH_IDENTITY_RATE_LIMIT_MAX', 10);
    const scope = req.url?.includes('magic-link')
      ? req.url.includes('consume')
        ? 'magic-consume'
        : 'magic-request'
      : 'login';
    const ip = clientIp(req) ?? 'unknown';
    const identityRaw =
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : typeof req.body?.token === 'string'
          ? req.body.token
          : '';
    const identityKey = createHash('sha256').update(identityRaw).digest('hex');

    if (buckets.size >= 10000) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
    }
    const retryAfter = Math.max(
      hit(`${scope}:ip:${ip}`, ipMax, windowMs, now) ?? 0,
      hit(`${scope}:identity:${identityKey}`, identityMax, windowMs, now) ?? 0,
    );
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      throw new HttpException(
        {
          message: 'too many requests',
          code: 'rate_limited',
          retry_after_seconds: retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}
