import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { asBody, optEnum, optString } from '../common/validation';
import { DatabaseService } from '../db/database.service';
import { testAsaasConnection, type AsaasConnectionTest } from '../pix/pix-adapter';
import {
  ASAAS_BASE_URLS,
  assertAsaasBaseUrl,
  integrationOf,
  loadTenantSettings,
  mergeSettingsPatch,
  publicSettings,
  resolveAsaasCredentials,
  type AsaasCredentials,
  type Row,
} from './tenant-settings';

/**
 * F12: configuracoes do sistema e integracoes, exclusivas do admin.
 *
 * - GET /settings: linha do tenant (defaults se ainda nao houver),
 *   segredos de integracao apenas mascarados (•••• + last4).
 * - PATCH /settings: merge parcial validado + audit_logs na mesma
 *   transacao (before/after mascarados, nunca segredo em claro nem
 *   ciphertext). Segredo novo e cifrado AES-256-GCM
 *   (APP_ENCRYPTION_KEY); campo vazio mantem, null/clearX limpa.
 * - POST /settings/test-asaas: GET /myAccount real no Asaas com as
 *   credenciais efetivas (tenant > .env); body opcional
 *   {environment, baseUrl, apiKey} testa valores ainda nao salvos
 *   sem persistir nem logar a chave.
 */

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

async function tenantName(client: PoolClient, tenantId: string): Promise<string | null> {
  const { rows } = await client.query<Row>('select name from tenants where id = $1', [
    tenantId,
  ]);
  return (rows[0]?.name as string | undefined) ?? null;
}

@Controller('settings')
@Roles('admin')
export class SettingsController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  get(@CurrentUser() user: AuthUser): Promise<Row> {
    return this.db.withTenant(ctx(user), async (client) => {
      const row = await loadTenantSettings(client);
      return publicSettings(row, user.tenantId, await tenantName(client, user.tenantId));
    });
  }

  @Patch()
  patch(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    return this.db.withTenant(ctx(user), async (client) => {
      const name = await tenantName(client, user.tenantId);
      const existing = await loadTenantSettings(client);
      // Garante a linha e trava p/ serializar PATCHes concorrentes.
      await client.query(
        `insert into tenant_settings (tenant_id, company_name)
         values ($1, $2) on conflict (tenant_id) do nothing`,
        [user.tenantId, name],
      );
      const { rows } = await client.query<Row>(
        'select * from tenant_settings where tenant_id = $1 for update',
        [user.tenantId],
      );
      const current = rows[0];
      const { columns } = mergeSettingsPatch(current, rawBody);
      const { rows: updated } = await client.query<Row>(
        `update tenant_settings
            set company_name = $2, legal_name = $3, document = $4,
                email = $5, phone = $6, address = $7, logo_url = $8,
                receipt_footer = $9, default_warranty_days = $10,
                default_commission_bps = $11, default_checklist = $12,
                integration_settings = $13, operational_settings = $14,
                updated_at = now()
          where tenant_id = $1
          returning *`,
        [
          user.tenantId,
          columns.company_name,
          columns.legal_name,
          columns.document,
          columns.email,
          columns.phone,
          columns.address,
          columns.logo_url,
          columns.receipt_footer,
          columns.default_warranty_days,
          columns.default_commission_bps,
          JSON.stringify(columns.default_checklist),
          JSON.stringify(columns.integration_settings),
          JSON.stringify(columns.operational_settings),
        ],
      );
      const after = publicSettings(updated[0], user.tenantId, name);
      await client.query(
        `insert into audit_logs
           (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
            before_state, after_state)
         values ($1, $2, $3, 'tenant_settings', $4, $5, $6, $7)`,
        [
          user.tenantId,
          user.branchId,
          user.userId,
          user.tenantId,
          existing ? 'update' : 'create',
          existing ? JSON.stringify(publicSettings(current, user.tenantId, name)) : null,
          JSON.stringify(after),
        ],
      );
      return after;
    });
  }

  @Post('test-asaas')
  @HttpCode(200)
  async testAsaas(
    @CurrentUser() user: AuthUser,
    @Body() rawBody: unknown,
  ): Promise<AsaasConnectionTest> {
    const body =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? asBody(rawBody)
        : {};
    const overrideKey = optString(body, 'apiKey', 512);
    if (overrideKey?.startsWith('••••')) {
      throw new BadRequestException(
        'apiKey must be the full new secret (masked values are not accepted)',
      );
    }
    const overrideBase = optString(body, 'baseUrl', 255);
    const overrideEnvironment = optEnum(body, 'environment', [
      'sandbox',
      'production',
    ] as const);

    const row = await this.db.withTenant(ctx(user), (client) =>
      loadTenantSettings(client),
    );
    let credentials: (Omit<AsaasCredentials, 'source'> & { source: string }) | null;
    if (overrideKey || overrideBase || overrideEnvironment) {
      const saved = resolveAsaasCredentials(integrationOf(row));
      const environment = overrideEnvironment ?? saved?.environment ?? 'sandbox';
      const apiKey = overrideKey ?? saved?.apiKey;
      if (!apiKey) {
        throw new ServiceUnavailableException({
          message:
            'Asaas nao configurado: informe a API key ou salve as credenciais em Integracoes',
          code: 'asaas_not_configured',
        });
      }
      credentials = {
        apiKey,
        environment,
        baseUrl: overrideBase
          ? assertAsaasBaseUrl(overrideBase)
          : overrideEnvironment
            ? ASAAS_BASE_URLS[environment]
            : (saved?.baseUrl ?? ASAAS_BASE_URLS[environment]),
        source: overrideKey ? 'request' : (saved?.source ?? 'request'),
      };
    } else {
      credentials = resolveAsaasCredentials(integrationOf(row));
      if (!credentials) {
        throw new ServiceUnavailableException({
          message:
            'Asaas nao configurado: salve a API key em Integracoes ou defina ASAAS_BASE_URL/ASAAS_API_KEY no .env',
          code: 'asaas_not_configured',
        });
      }
    }
    return testAsaasConnection(credentials);
  }
}
