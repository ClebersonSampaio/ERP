import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Audit } from '../audit/audit.interceptor';
import type { AuthUser, Role } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { hashPassword } from '../auth/password';
import { ALL_ROLES } from '../auth/permissions';
import {
  asBody,
  assertUuid,
  isUniqueViolation,
  optBool,
  optEmail,
  optEnum,
  optString,
  parsePagination,
  reqString,
  type JsonBody,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';

/**
 * F9: gestao de usuarios do tenant, exclusiva do admin (classe inteira).
 * Senha sempre com o hash existente (scrypt c/ salt, auth/password.ts --
 * mesmo padrao de bcrypt/argon2, sem dependencia nova) e nunca devolvida.
 * Trocar papel substitui as atribuicoes por uma unica {role, branchId}
 * (branchId null = todas as filiais). Reset de senha, troca de papel e
 * inativacao revogam os refresh tokens do usuario (access token vigente
 * expira em ate 15m; /auth/me ja rejeita usuario inativo).
 *
 * F10: `customerId` vincula o usuario (papel customer) a um customers do
 * tenant -- e esse vinculo que libera /portal/me/*. So papel customer pode
 * ter customerId; trocar p/ papel interno limpa o vinculo. Mudar o vinculo
 * revoga refresh tokens.
 */

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

const USER_SELECT = `
  select u.id, u.tenant_id, u.email, u.name, u.is_active, u.customer_id,
         c.name as customer_name, u.created_at, u.updated_at,
         coalesce(
           (select json_agg(json_build_object('role', ur.role, 'branch_id', ur.branch_id)
                            order by ur.created_at)
              from user_roles ur where ur.user_id = u.id),
           '[]'::json) as role_assignments
    from users u
    left join customers c on c.tenant_id = u.tenant_id and c.id = u.customer_id`;

function mapUser(row: Row): Row {
  const assignments = (row.role_assignments ?? []) as Array<{ role: Role; branch_id: string | null }>;
  return {
    ...row,
    role_assignments: assignments,
    roles: [...new Set(assignments.map((a) => a.role))],
  };
}

function parsePassword(body: JsonBody, field = 'password'): string {
  const value = body[field];
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw new BadRequestException(`${field} must be between 8 and 128 characters`);
  }
  return value;
}

function parseRoleAssignment(body: JsonBody): { role: Role; branchId: string | null } {
  const role = optEnum(body, 'role', ALL_ROLES);
  if (!role) throw new BadRequestException(`role must be one of: ${ALL_ROLES.join(', ')}`);
  const branchId = optString(body, 'branchId');
  if (branchId) assertUuid(branchId, 'branchId');
  return { role, branchId: branchId ?? null };
}

async function assertBranchExists(client: PoolClient, branchId: string | null): Promise<void> {
  if (!branchId) return;
  const { rows } = await client.query('select 1 from branches where id = $1', [branchId]);
  if (!rows.length) throw new BadRequestException('branchId not found in this tenant');
}

function parseCustomerId(body: JsonBody): string | null | undefined {
  const customerId = optString(body, 'customerId');
  if (customerId) assertUuid(customerId, 'customerId');
  return customerId;
}

async function assertCustomerLinkable(
  client: PoolClient,
  role: Role,
  customerId: string | null | undefined,
): Promise<void> {
  if (!customerId) return;
  if (role !== 'customer') {
    throw new BadRequestException('customerId is only allowed for role customer');
  }
  const { rows } = await client.query('select 1 from customers where id = $1', [customerId]);
  if (!rows.length) throw new BadRequestException('customerId not found in this tenant');
}

async function revokeRefreshTokens(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    'update refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null',
    [userId],
  );
}

async function getUserOr404(client: PoolClient, id: string, lock = false): Promise<Row> {
  const { rows } = await client.query<Row>(
    `${USER_SELECT} where u.id = $1${lock ? ' for update of u' : ''}`,
    [id],
  );
  if (!rows[0]) throw new NotFoundException('user not found');
  return mapUser(rows[0]);
}

/** Nao deixa o tenant sem nenhum admin ativo (inativar/rebaixar o ultimo). */
async function assertNotLastActiveAdmin(
  client: PoolClient,
  target: Row,
  losingAdmin: boolean,
): Promise<void> {
  if (!losingAdmin || !target.is_active) return;
  const roles = target.roles as Role[];
  if (!roles.includes('admin')) return;
  const { rows } = await client.query<{ total: string }>(
    `select count(distinct u.id) as total
       from users u join user_roles ur on ur.user_id = u.id and ur.role = 'admin'
      where u.is_active and u.id <> $1`,
    [target.id],
  );
  if (Number(rows[0].total) === 0) {
    throw new ConflictException({
      message: 'cannot deactivate or demote the last active admin of the tenant',
      code: 'last_admin',
    });
  }
}

function emailConflict(error: unknown): never {
  if (isUniqueViolation(error, 'users_tenant_email_idx')) {
    throw new ConflictException({
      message: 'email already in use in this tenant',
      code: 'email_in_use',
    });
  }
  throw error;
}

@Controller('users')
@Roles('admin')
export class UsersController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const search = query.search?.trim() || null;
    const role = query.role?.trim() || null;
    if (role && !ALL_ROLES.includes(role as Role)) {
      throw new BadRequestException(`role must be one of: ${ALL_ROLES.join(', ')}`);
    }
    let isActive: boolean | null = null;
    if (query.isActive !== undefined) {
      if (query.isActive !== 'true' && query.isActive !== 'false') {
        throw new BadRequestException('isActive must be true or false');
      }
      isActive = query.isActive === 'true';
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `${USER_SELECT}
          where ($1::text is null or u.name ilike '%' || $1 || '%' or u.email ilike '%' || $1 || '%')
            and ($2::boolean is null or u.is_active = $2)
            and ($3::text is null or exists (
                   select 1 from user_roles ur
                    where ur.user_id = u.id and ur.role = $3::user_role))
          order by u.name, u.email limit $4 offset $5`,
        [search, isActive, role, limit, offset],
      );
      return rows.map(mapUser);
    });
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), (client) => getUserOr404(client, id));
  }

  @Post()
  @Audit('user', 'users')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const body = asBody(rawBody);
    const name = reqString(body, 'name');
    const email = optEmail(body);
    if (!email) throw new BadRequestException('email is required');
    const password = parsePassword(body);
    const { role, branchId } = parseRoleAssignment(body);
    const customerId = parseCustomerId(body) ?? null;
    const isActive = optBool(body, 'isActive') ?? true;
    return this.db.withTenant(ctx(user), async (client) => {
      await assertBranchExists(client, branchId);
      await assertCustomerLinkable(client, role, customerId);
      let created: Row;
      try {
        const { rows } = await client.query<Row>(
          `insert into users (tenant_id, email, password_hash, name, is_active, customer_id)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [user.tenantId, email.toLowerCase(), hashPassword(password), name, isActive, customerId],
        );
        created = rows[0];
      } catch (error) {
        emailConflict(error);
      }
      await client.query(
        'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, $3, $4)',
        [user.tenantId, created!.id, branchId, role],
      );
      return getUserOr404(client, String(created!.id));
    });
  }

  /** Editar nome/e-mail, ativar/inativar e/ou trocar papel numa chamada. */
  @Patch(':id')
  @Audit('user', 'users')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const body = asBody(rawBody);
    const name = 'name' in body ? reqString(body, 'name') : undefined;
    const email = optEmail(body);
    if ('email' in body && !email) throw new BadRequestException('email is required');
    const isActive = optBool(body, 'isActive');
    const assignment = 'role' in body ? parseRoleAssignment(body) : undefined;
    const customerId = parseCustomerId(body);
    if (
      name === undefined && email === undefined && isActive === undefined
      && !assignment && customerId === undefined
    ) {
      throw new BadRequestException('no fields to update');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const target = await getUserOr404(client, id, true);
      const losingAdmin =
        isActive === false || (assignment !== undefined && assignment.role !== 'admin');
      await assertNotLastActiveAdmin(client, target, losingAdmin);
      if (assignment) await assertBranchExists(client, assignment.branchId);
      // Papel efetivo apos a edicao decide se o vinculo pode existir:
      // papel interno limpa customer_id; customer mantem/define o vinculo.
      const effectiveRole = assignment?.role ?? (target.roles as Role[])[0];
      const effectiveCustomerId =
        effectiveRole !== 'customer'
          ? null
          : customerId !== undefined
            ? customerId
            : ((target.customer_id as string | null) ?? null);
      await assertCustomerLinkable(client, effectiveRole, effectiveCustomerId);
      const linkChanged = effectiveCustomerId !== (target.customer_id ?? null);
      try {
        await client.query(
          `update users
              set name = coalesce($2, name),
                  email = coalesce($3, email),
                  is_active = coalesce($4, is_active),
                  customer_id = $5,
                  updated_at = now()
            where id = $1`,
          [id, name ?? null, email?.toLowerCase() ?? null, isActive ?? null, effectiveCustomerId],
        );
      } catch (error) {
        emailConflict(error);
      }
      if (assignment) {
        await client.query('delete from user_roles where user_id = $1', [id]);
        await client.query(
          'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, $3, $4)',
          [user.tenantId, id, assignment.branchId, assignment.role],
        );
      }
      if (isActive === false || assignment || linkChanged) await revokeRefreshTokens(client, id);
      return getUserOr404(client, id);
    });
  }

  @Patch(':id/role')
  @Audit('user', 'users')
  changeRole(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    return this.update(user, id, rawBody);
  }

  @Post(':id/activate')
  @HttpCode(200)
  @Audit('user', 'users')
  activate(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    return this.update(user, id, { isActive: true });
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @Audit('user', 'users')
  deactivate(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    return this.update(user, id, { isActive: false });
  }

  /** Delete = inativar (soft), mesmo padrao de customers/assets. */
  @Delete(':id')
  @Audit('user', 'users')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    return this.update(user, id, { isActive: false });
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @Audit('user', 'users')
  resetPassword(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const password = parsePassword(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      await getUserOr404(client, id, true);
      await client.query(
        'update users set password_hash = $2, updated_at = now() where id = $1',
        [id, hashPassword(password)],
      );
      await revokeRefreshTokens(client, id);
      return getUserOr404(client, id);
    });
  }
}
