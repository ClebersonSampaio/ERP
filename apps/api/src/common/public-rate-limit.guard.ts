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
 * Rate limit dos endpoints publicos do QR (F8): janela fixa em memoria,
 * por IP e por token (hasheado, o token cru nao fica no mapa), com
 * baldes separados para leitura (GET) e aprovacao (POST). Resposta 429
 * com Retry-After e corpo uniforme, sem vazar dados do asset.
 *
 * Limites por env (lidos a cada requisicao, o que tambem permite aos
 * testes E2E apertarem o limite sem reiniciar a API):
 *   PUBLIC_QR_RATE_LIMIT_MAX           req/janela por IP    (default 60)
 *   PUBLIC_QR_TOKEN_RATE_LIMIT_MAX     req/janela por token (default 30)
 *   PUBLIC_QR_APPROVE_RATE_LIMIT_MAX   aprovacoes/janela por IP e token (default 10)
 *   PUBLIC_QR_RATE_LIMIT_WINDOW_MS     janela em ms         (default 60000)
 *
 * Limitacao conhecida: o contador e por processo. Com varias instancias
 * da API o limite efetivo multiplica pelo numero de instancias; nesse
 * cenario, trocar o mapa por Redis (ja previsto no CONTEXT.md, ainda nao
 * usado pela API) mantendo esta interface.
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

/** Registra 1 hit; devolve segundos p/ retry se estourou, senao null. */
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

/** Limpeza oportunista p/ o mapa nao crescer sem fim com IPs/tokens novos. */
function prune(now: number): void {
  if (buckets.size < 10000) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

interface RateLimitedRequest extends HttpRequestLike {
  method: string;
  params: Record<string, string | undefined>;
}

interface RateLimitedResponse {
  setHeader(name: string, value: string): void;
}

@Injectable()
export class PublicRateLimitGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest<RateLimitedRequest>();
    const res = http.getResponse<RateLimitedResponse>();
    const now = Date.now();
    const windowMs = envInt('PUBLIC_QR_RATE_LIMIT_WINDOW_MS', 60000);
    const isApprove = req.method !== 'GET';
    const ipMax = isApprove
      ? envInt('PUBLIC_QR_APPROVE_RATE_LIMIT_MAX', 10)
      : envInt('PUBLIC_QR_RATE_LIMIT_MAX', 60);
    const tokenMax = isApprove
      ? envInt('PUBLIC_QR_APPROVE_RATE_LIMIT_MAX', 10)
      : envInt('PUBLIC_QR_TOKEN_RATE_LIMIT_MAX', 30);
    const scope = isApprove ? 'approve' : 'read';
    const ip = clientIp(req) ?? 'unknown';
    const token = req.params.qrToken ?? '';
    const tokenKey = createHash('sha256').update(token).digest('hex');

    prune(now);
    const retryAfter = Math.max(
      hit(`${scope}:ip:${ip}`, ipMax, windowMs, now) ?? 0,
      hit(`${scope}:token:${tokenKey}`, tokenMax, windowMs, now) ?? 0,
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
