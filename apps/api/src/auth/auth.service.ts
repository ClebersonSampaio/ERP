import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../db/database.service';
import type { AuthUser, Role, TokenPair } from './auth.types';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from './jwt';
import { verifyPassword } from './password';
import { permissionsForRoles } from './permissions';

const REFRESH_TTL_DAYS = 30;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

interface RoleRow {
  role: Role;
  branch_id: string | null;
}

@Injectable()
export class AuthService {
  constructor(private readonly db: DatabaseService) {}

  login(input: {
    tenantSlug: string;
    email: string;
    password: string;
    branchId?: string;
  }): Promise<TokenPair> {
    return this.loginInternal(input, false);
  }

  /** F10: login do portal -- mesmo fluxo, mas exige papel customer. */
  portalLogin(input: {
    tenantSlug: string;
    email: string;
    password: string;
  }): Promise<TokenPair> {
    return this.loginInternal(input, true);
  }

  private async loginInternal(
    input: { tenantSlug: string; email: string; password: string; branchId?: string },
    portal: boolean,
  ): Promise<TokenPair> {
    const [tenant] = await this.db.query<{ id: string }>(
      'select id from tenants where slug = $1',
      [input.tenantSlug?.toLowerCase()],
    );
    if (!tenant) throw new UnauthorizedException('invalid credentials');

    return this.db.withTenant({ tenantId: tenant.id }, async (client) => {
      const { rows: users } = await client.query<{
        id: string;
        password_hash: string;
        is_active: boolean;
      }>('select id, password_hash, is_active from users where lower(email) = lower($1)', [
        input.email,
      ]);
      const user = users[0];
      if (!user?.is_active || !verifyPassword(input.password ?? '', user.password_hash)) {
        throw new UnauthorizedException('invalid credentials');
      }
      const authUser = await this.resolveUser(client, tenant.id, user.id, input.branchId);
      if (portal) this.assertCustomerRole(authUser);
      return this.issueTokens(client, authUser);
    });
  }

  refresh(refreshToken: string): Promise<TokenPair> {
    return this.refreshInternal(refreshToken, false);
  }

  /** F10: refresh do portal -- rotacao identica, exigindo papel customer. */
  portalRefresh(refreshToken: string): Promise<TokenPair> {
    return this.refreshInternal(refreshToken, true);
  }

  private assertCustomerRole(user: AuthUser): void {
    if (!user.roles.includes('customer')) {
      throw new ForbiddenException({
        message: 'this account is not a customer account; use the internal login',
        code: 'not_customer',
      });
    }
  }

  /** Rotacao: refresh usado e revogado e substituido; reuso revoga todos do usuario. */
  private async refreshInternal(refreshToken: string, portal: boolean): Promise<TokenPair> {
    const parsed = this.parseRefreshToken(refreshToken);
    const result = await this.db.withTenant(
      { tenantId: parsed.tenantId },
      async (client): Promise<TokenPair | 'reuse'> => {
        const { rows } = await client.query<{
          id: string;
          user_id: string;
          token_hash: string;
          expires_at: Date;
          revoked_at: Date | null;
        }>(
          'select id, user_id, token_hash, expires_at, revoked_at from refresh_tokens where id = $1 for update',
          [parsed.id],
        );
        const stored = rows[0];
        if (!stored || stored.token_hash !== sha256(parsed.secret)) {
          throw new UnauthorizedException('invalid refresh token');
        }
        if (stored.revoked_at) {
          await client.query(
            'update refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null',
            [stored.user_id],
          );
          // Retorna (nao lanca) para a revogacao commitar; o erro vai depois da transacao.
          return 'reuse';
        }
        if (stored.expires_at.getTime() <= Date.now()) {
          throw new UnauthorizedException('refresh token expired');
        }
        const authUser = await this.resolveUser(client, parsed.tenantId, stored.user_id, parsed.branchId);
        if (portal) this.assertCustomerRole(authUser);
        const pair = await this.issueTokens(client, authUser);
        const newId = this.parseRefreshToken(pair.refreshToken).id;
        await client.query(
          'update refresh_tokens set revoked_at = now(), replaced_by_id = $2 where id = $1',
          [stored.id, newId],
        );
        return pair;
      },
    );
    if (result === 'reuse') throw new UnauthorizedException('refresh token reuse detected');
    return result;
  }

  async logout(refreshToken: string): Promise<void> {
    const parsed = this.parseRefreshToken(refreshToken);
    await this.db.withTenant({ tenantId: parsed.tenantId }, async (client) => {
      await client.query(
        'update refresh_tokens set revoked_at = now() where id = $1 and token_hash = $2 and revoked_at is null',
        [parsed.id, sha256(parsed.secret)],
      );
    });
  }

  /** Usuario autenticado + papeis + permissoes (matriz em permissions.ts). */
  async me(user: AuthUser): Promise<Record<string, unknown>> {
    return this.db.withTenant(
      { tenantId: user.tenantId, branchId: user.branchId, userId: user.userId },
      async (client) => {
        const { rows } = await client.query<Record<string, unknown>>(
          `select u.id, u.tenant_id, u.email, u.name, u.is_active, u.customer_id,
                  u.created_at, u.updated_at,
                  json_build_object('id', t.id, 'slug', t.slug, 'name', t.name) as tenant,
                  coalesce(
                    (select json_agg(json_build_object('role', ur.role, 'branch_id', ur.branch_id)
                                     order by ur.created_at)
                       from user_roles ur where ur.user_id = u.id),
                    '[]'::json) as role_assignments
             from users u join tenants t on t.id = u.tenant_id
            where u.id = $1`,
          [user.userId],
        );
        const row = rows[0];
        if (!row?.is_active) throw new UnauthorizedException('user is inactive');
        const assignments = row.role_assignments as Array<{ role: Role; branch_id: string | null }>;
        // Papeis frescos do banco (o token pode ter ate 15m de idade),
        // restritos a filial ativa como no login/refresh.
        const roles = [
          ...new Set(
            assignments
              .filter((a) => a.branch_id === null || user.branchId === null || a.branch_id === user.branchId)
              .map((a) => a.role),
          ),
        ];
        return {
          ...row,
          branch_id: user.branchId,
          roles,
          permissions: permissionsForRoles(roles),
        };
      },
    );
  }


  /**
   * F10 magic link: pede um token curto de uso unico p/ o e-mail.
   * Resposta sempre generica (anti-enumeracao): nao revela se o tenant,
   * o usuario ou o vinculo customer existem. O token cru NUNCA volta na
   * resposta nem vai p/ log; so o hash fica no banco. Entrega: POST p/
   * PORTAL_MAGIC_LINK_WEBHOOK_URL (env; header x-webhook-secret se
   * PORTAL_MAGIC_LINK_WEBHOOK_SECRET definido) com {email, tenantSlug,
   * token, expiresAt, magicLinkUrl?} -- quem opera pluga o provedor de
   * e-mail/WhatsApp nesse webhook. Sem webhook, o token e criado mas nao
   * entregue (login por senha continua disponivel).
   */
  async requestMagicLink(input: { tenantSlug: string; email: string }): Promise<void> {
    const tenantSlug = input.tenantSlug?.trim().toLowerCase();
    const email = input.email?.trim().toLowerCase();
    if (!tenantSlug || !email) return;
    const [tenant] = await this.db.query<{ id: string }>(
      'select id from tenants where slug = $1',
      [tenantSlug],
    );
    if (!tenant) return;
    const ttlMinutes = Math.min(
      60,
      Math.max(1, Number(process.env.PORTAL_MAGIC_LINK_TTL_MINUTES) || 15),
    );
    const delivery = await this.db.withTenant({ tenantId: tenant.id }, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `select u.id from users u
          where lower(u.email) = $1 and u.is_active and u.customer_id is not null
            and exists (select 1 from user_roles ur
                         where ur.user_id = u.id and ur.role = 'customer')`,
        [email],
      );
      if (!rows[0]) return null;
      // Um link vivo por usuario: pedir de novo invalida o anterior.
      await client.query(
        'update portal_magic_links set used_at = now() where user_id = $1 and used_at is null',
        [rows[0].id],
      );
      const secret = randomBytes(32).toString('base64url');
      const { rows: inserted } = await client.query<{ id: string; expires_at: Date }>(
        `insert into portal_magic_links (tenant_id, user_id, token_hash, expires_at)
         values ($1, $2, $3, now() + ($4 || ' minutes')::interval)
         returning id, expires_at`,
        [tenant.id, rows[0].id, sha256(secret), String(ttlMinutes)],
      );
      return {
        token: `${tenant.id}.${inserted[0].id}.${secret}`,
        expiresAt: inserted[0].expires_at,
      };
    });
    if (!delivery) return;
    const webhookUrl = process.env.PORTAL_MAGIC_LINK_WEBHOOK_URL?.trim();
    if (!webhookUrl) return;
    const webUrl = process.env.PORTAL_WEB_URL?.trim().replace(/\/+$/, '');
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(process.env.PORTAL_MAGIC_LINK_WEBHOOK_SECRET
            ? { 'x-webhook-secret': process.env.PORTAL_MAGIC_LINK_WEBHOOK_SECRET }
            : {}),
        },
        body: JSON.stringify({
          email,
          tenantSlug,
          token: delivery.token,
          expiresAt: delivery.expiresAt,
          ...(webUrl
            ? { magicLinkUrl: `${webUrl}/portal/login?magicToken=${encodeURIComponent(delivery.token)}` }
            : {}),
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Sem detalhe (e sem token) no log; o cliente pode pedir de novo.
      console.error('portal magic link delivery failed');
    }
  }

  /** Consome o magic link (uso unico, lock) e emite o par de tokens. */
  async consumeMagicLink(token: string): Promise<TokenPair> {
    const [tenantId, id, secret] = (token ?? '').split('.');
    if (!tenantId || !id || !secret) {
      throw new UnauthorizedException('invalid or expired magic link');
    }
    return this.db.withTenant({ tenantId }, async (client) => {
      const { rows } = await client.query<{
        user_id: string;
        token_hash: string;
        expires_at: Date;
        used_at: Date | null;
      }>(
        'select user_id, token_hash, expires_at, used_at from portal_magic_links where id = $1 for update',
        [id],
      );
      const stored = rows[0];
      if (
        !stored
        || stored.token_hash !== sha256(secret)
        || stored.used_at
        || stored.expires_at.getTime() <= Date.now()
      ) {
        throw new UnauthorizedException('invalid or expired magic link');
      }
      await client.query('update portal_magic_links set used_at = now() where id = $1', [id]);
      const authUser = await this.resolveUser(client, tenantId, stored.user_id, null);
      this.assertCustomerRole(authUser);
      return this.issueTokens(client, authUser);
    });
  }

  private async resolveUser(
    client: PoolClient,
    tenantId: string,
    userId: string,
    requestedBranchId?: string | null,
  ): Promise<AuthUser> {
    const { rows: active } = await client.query<{ is_active: boolean }>(
      'select is_active from users where id = $1',
      [userId],
    );
    if (!active[0]?.is_active) throw new UnauthorizedException('user is inactive');
    const { rows } = await client.query<RoleRow>(
      'select role, branch_id from user_roles where user_id = $1',
      [userId],
    );
    if (!rows.length) throw new UnauthorizedException('user has no role');
    const hasGlobal = rows.some((r) => r.branch_id === null);
    const branches = [...new Set(rows.map((r) => r.branch_id).filter(Boolean))] as string[];

    let branchId: string | null;
    if (requestedBranchId) {
      if (!hasGlobal && !branches.includes(requestedBranchId)) {
        throw new BadRequestException('branch not allowed for this user');
      }
      branchId = requestedBranchId;
    } else if (hasGlobal) {
      branchId = null;
    } else if (branches.length === 1) {
      branchId = branches[0];
    } else {
      throw new BadRequestException('branchId is required for this user');
    }

    const roles = [
      ...new Set(
        rows
          .filter((r) => r.branch_id === null || branchId === null || r.branch_id === branchId)
          .map((r) => r.role),
      ),
    ];
    return { userId, tenantId, branchId, roles };
  }

  private async issueTokens(client: PoolClient, user: AuthUser): Promise<TokenPair> {
    const secret = randomBytes(32).toString('base64url');
    const { rows } = await client.query<{ id: string }>(
      `insert into refresh_tokens (tenant_id, user_id, token_hash, expires_at)
       values ($1, $2, $3, now() + ($4 || ' days')::interval) returning id`,
      [user.tenantId, user.userId, sha256(secret), String(REFRESH_TTL_DAYS)],
    );
    return {
      accessToken: signAccessToken(user),
      // branchId viaja no refresh para a rotacao manter a filial ativa.
      refreshToken: `${user.tenantId}.${rows[0].id}.${user.branchId ?? ''}.${secret}`,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  private parseRefreshToken(token: string): {
    tenantId: string;
    id: string;
    branchId: string | null;
    secret: string;
  } {
    const [tenantId, id, branchId, secret] = (token ?? '').split('.');
    if (!tenantId || !id || !secret) throw new UnauthorizedException('invalid refresh token');
    return { tenantId, id, branchId: branchId || null, secret };
  }
}
