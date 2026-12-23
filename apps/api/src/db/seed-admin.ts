import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { hashPassword } from '../auth/password';

/**
 * Seed idempotente do tenant + admin inicial (F9).
 *
 *   npm run build -w @erp/api
 *   DATABASE_URL=postgres://... \
 *   SEED_TENANT_SLUG=minha-empresa SEED_TENANT_NAME="Minha Empresa" \
 *   SEED_ADMIN_EMAIL=admin@minha-empresa.com SEED_ADMIN_PASSWORD='<forte, 12+>' \
 *   npm run db:seed-admin -w @erp/api
 *
 * Opcionais: SEED_ADMIN_NAME (default "Administrador"),
 * SEED_BRANCH_CODE + SEED_BRANCH_NAME (cria a filial matriz se nao existir),
 * SEED_ADMIN_RESET_PASSWORD=true (troca a senha de um admin ja existente;
 * sem isso, rodar de novo nao mexe na senha). Nenhuma senha tem default:
 * sem SEED_ADMIN_PASSWORD o seed falha. Rodar 2x nao duplica tenant,
 * usuario, papel nem filial, e reativa o admin se ele estiver inativo.
 * Funciona com a role da aplicacao (RLS): o contexto app.tenant_id e
 * setado na transacao, inclusive ao criar o tenant.
 */
export interface SeedAdminConfig {
  tenantSlug: string;
  tenantName: string;
  adminEmail: string;
  adminPassword: string;
  adminName: string;
  branchCode?: string;
  branchName?: string;
  resetPassword?: boolean;
}

export interface SeedAdminResult {
  tenantId: string;
  tenantCreated: boolean;
  adminId: string;
  adminCreated: boolean;
  branchId: string | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function seedConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SeedAdminConfig {
  const tenantSlug = env.SEED_TENANT_SLUG?.trim().toLowerCase();
  const adminEmail = env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = env.SEED_ADMIN_PASSWORD;
  if (!tenantSlug || !/^[a-z0-9][a-z0-9-]*$/.test(tenantSlug)) {
    throw new Error('SEED_TENANT_SLUG is required (lowercase slug)');
  }
  if (!adminEmail || !EMAIL_RE.test(adminEmail)) {
    throw new Error('SEED_ADMIN_EMAIL is required (valid email)');
  }
  if (!adminPassword || adminPassword.length < 12) {
    throw new Error('SEED_ADMIN_PASSWORD is required (at least 12 characters, no default)');
  }
  const branchCode = env.SEED_BRANCH_CODE?.trim() || undefined;
  const branchName = env.SEED_BRANCH_NAME?.trim() || undefined;
  if (Boolean(branchCode) !== Boolean(branchName)) {
    throw new Error('SEED_BRANCH_CODE and SEED_BRANCH_NAME must be set together');
  }
  return {
    tenantSlug,
    tenantName: env.SEED_TENANT_NAME?.trim() || tenantSlug,
    adminEmail,
    adminPassword,
    adminName: env.SEED_ADMIN_NAME?.trim() || 'Administrador',
    branchCode,
    branchName,
    resetPassword: env.SEED_ADMIN_RESET_PASSWORD === 'true',
  };
}

export async function seedAdmin(pool: Pool, config: SeedAdminConfig): Promise<SeedAdminResult> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows: existing } = await client.query<{ id: string }>(
      'select id from tenants where slug = $1',
      [config.tenantSlug],
    );
    const tenantId = existing[0]?.id ?? randomUUID();
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    let tenantCreated = false;
    if (!existing[0]) {
      await client.query('insert into tenants (id, slug, name) values ($1, $2, $3)', [
        tenantId,
        config.tenantSlug,
        config.tenantName,
      ]);
      tenantCreated = true;
    }

    let branchId: string | null = null;
    if (config.branchCode && config.branchName) {
      const { rows } = await client.query<{ id: string }>(
        `insert into branches (tenant_id, name, code) values ($1, $2, $3)
         on conflict (tenant_id, code) do update set name = excluded.name
         returning id`,
        [tenantId, config.branchName, config.branchCode],
      );
      branchId = rows[0].id;
    }

    const { rows: users } = await client.query<{ id: string }>(
      'select id from users where lower(email) = lower($1)',
      [config.adminEmail],
    );
    let adminId: string;
    let adminCreated = false;
    if (users[0]) {
      adminId = users[0].id;
      await client.query(
        `update users
            set is_active = true,
                password_hash = case when $2 then $3 else password_hash end,
                updated_at = now()
          where id = $1`,
        [adminId, Boolean(config.resetPassword), hashPassword(config.adminPassword)],
      );
      if (config.resetPassword) {
        await client.query(
          'update refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null',
          [adminId],
        );
      }
    } else {
      const { rows } = await client.query<{ id: string }>(
        `insert into users (tenant_id, email, password_hash, name)
         values ($1, $2, $3, $4) returning id`,
        [tenantId, config.adminEmail, hashPassword(config.adminPassword), config.adminName],
      );
      adminId = rows[0].id;
      adminCreated = true;
    }
    await client.query(
      `insert into user_roles (tenant_id, user_id, branch_id, role)
       values ($1, $2, null, 'admin')
       on conflict (tenant_id, user_id, branch_id, role) do nothing`,
      [tenantId, adminId],
    );
    await client.query('commit');
    return { tenantId, tenantCreated, adminId, adminCreated, branchId };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  seedAdmin(pool, seedConfigFromEnv())
    .then(async (result) => {
      console.log(
        `seed ok: tenant ${result.tenantId} (${result.tenantCreated ? 'created' : 'existing'}), ` +
          `admin ${result.adminId} (${result.adminCreated ? 'created' : 'existing'})` +
          (result.branchId ? `, branch ${result.branchId}` : ''),
      );
      await pool.end();
    })
    .catch(async (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      await pool.end();
      process.exit(1);
    });
}
