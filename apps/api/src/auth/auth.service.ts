import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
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

  async login(input: {
    tenantSlug: string;
    email: string;
    password: string;
    branchId?: string;
  }): Promise<TokenPair> {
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
      return this.issueTokens(client, authUser);
    });
  }

  /** Rotacao: refresh usado e revogado e substituido; reuso revoga todos do usuario. */
  async refresh(refreshToken: string): Promise<TokenPair> {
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
          `select u.id, u.tenant_id, u.email, u.name, u.is_active,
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
