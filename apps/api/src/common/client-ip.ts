/**
 * IP real do cliente (F8), compartilhado entre aceite presencial (F4),
 * portal publico e rate limit.
 *
 * Sem proxy confiavel configurado, X-Forwarded-For e ignorado: vale o
 * endereco do socket, que o cliente nao forja. Com TRUST_PROXY definido
 * ('true'/'1' = 1 hop, ou o numero de hops confiaveis), o IP sai da
 * cadeia X-Forwarded-For descontando os hops do proxy. Em producao atras
 * do rewrite do Next (apps/web) ou de um reverse proxy, defina
 * TRUST_PROXY=1 (ou o numero de proxies) para o IP gravado/limitado ser
 * o do cliente, e nao o do proxy.
 */

export interface HttpRequestLike {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}

/** Numero de hops confiaveis de TRUST_PROXY (0 = nao confiar em XFF). */
export function trustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TRUST_PROXY?.trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0') return 0;
  if (raw === 'true') return 1;
  const hops = Number(raw);
  return Number.isInteger(hops) && hops > 0 ? hops : 0;
}

const IP_RE = /^[0-9a-fA-F:.]+$/;

function normalizeIp(raw: string | undefined): string | null {
  if (!raw) return null;
  const normalized = raw.trim().replace(/^::ffff:/, '');
  return IP_RE.test(normalized) ? normalized : null;
}

/** IP observado no servidor (nunca o informado pelo cliente no body). */
export function clientIp(req: HttpRequestLike): string | null {
  const remote = normalizeIp(req.socket?.remoteAddress);
  const hops = trustProxyHops();
  if (!hops) return remote;
  const forwarded = req.headers?.['x-forwarded-for'];
  const chain = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? ''))
    .split(',')
    .map((part) => normalizeIp(part))
    .filter((part): part is string => part !== null);
  if (!chain.length) return remote;
  // Cadeia completa = [...XFF, socket]; desconta os hops confiaveis.
  const index = chain.length - hops;
  return chain[Math.max(0, index)] ?? remote;
}
