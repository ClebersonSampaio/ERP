import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthUser, Role } from './auth.types';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

function secret(): string {
  const value = process.env.JWT_SECRET;
  if (value) return value;
  if (process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET is required');
  return 'dev-only-change-me';
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

function sign(data: string): string {
  return createHmac('sha256', secret()).update(data).digest('base64url');
}

export function signAccessToken(user: AuthUser): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: user.userId,
      tenant_id: user.tenantId,
      branch_id: user.branchId,
      roles: user.roles,
      iat: now,
      exp: now + ACCESS_TOKEN_TTL_SECONDS,
    }),
  );
  return `${header}.${payload}.${sign(`${header}.${payload}`)}`;
}

export function verifyAccessToken(token: string): AuthUser | null {
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) return null;
  const expected = Buffer.from(sign(`${header}.${payload}`));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub: string;
      tenant_id: string;
      branch_id: string | null;
      roles: Role[];
      exp: number;
    };
    if (!claims.sub || !claims.tenant_id || claims.exp <= Math.floor(Date.now() / 1000)) return null;
    return {
      userId: claims.sub,
      tenantId: claims.tenant_id,
      branchId: claims.branch_id ?? null,
      roles: claims.roles ?? [],
    };
  } catch {
    return null;
  }
}
