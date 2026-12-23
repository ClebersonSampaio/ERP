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
import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Audit } from '../audit/audit.interceptor';
import type { AuthUser, Role } from '../auth/auth.types';
import { CurrentUser, Public, Roles } from '../auth/decorators';
import {
  asBody,
  assertUuid,
  buildUpdate,
  isUniqueViolation,
  normalizeSerial,
  optDate,
  optEnum,
  optString,
  parsePagination,
  reqString,
  type JsonBody,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];
const WRITE_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const DELETE_ROLES: Role[] = ['admin', 'manager'];
const ASSET_STATUSES = ['active', 'in_service', 'inactive', 'retired'] as const;

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

/** DTO de equipamento; serial normalizado, qr_token sempre gerado no servidor. */
function parseAsset(body: JsonBody, partial: boolean): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (!partial || 'customerId' in body) {
    fields.customer_id = assertUuid(reqString(body, 'customerId', 36), 'customerId');
  }
  if ('serviceLocationId' in body) {
    const locationId = optString(body, 'serviceLocationId', 36);
    fields.service_location_id = locationId ? assertUuid(locationId, 'serviceLocationId') : null;
  }
  if (!partial || 'serialNumber' in body) {
    fields.serial_number = normalizeSerial(reqString(body, 'serialNumber', 140));
  }
  const optional: Array<[string, string, number]> = [
    ['category', 'category', 120],
    ['brand', 'brand', 120],
    ['model', 'model', 120],
    ['description', 'description', 500],
    ['notes', 'notes', 2000],
  ];
  for (const [input, column, max] of optional) {
    const value = optString(body, input, max);
    if (value !== undefined) fields[column] = value;
  }
  const status = optEnum(body, 'status', ASSET_STATUSES);
  if (status !== undefined) fields.status = status;
  const purchasedAt = optDate(body, 'purchasedAt');
  if (purchasedAt !== undefined) fields.purchased_at = purchasedAt;
  const warrantyUntil = optDate(body, 'warrantyUntil');
  if (warrantyUntil !== undefined) fields.warranty_until = warrantyUntil;
  if (purchasedAt && warrantyUntil && warrantyUntil < purchasedAt) {
    throw new BadRequestException('warrantyUntil must be on or after purchasedAt');
  }
  return fields;
}

async function ensureCustomerAndLocation(
  client: PoolClient,
  customerId: string,
  serviceLocationId: string | null | undefined,
): Promise<void> {
  const { rows } = await client.query<{ is_active: boolean }>(
    'select is_active from customers where id = $1',
    [customerId],
  );
  if (!rows[0]) throw new NotFoundException('customer not found');
  if (!rows[0].is_active) throw new BadRequestException('customer is inactive');
  if (serviceLocationId) {
    const { rows: locations } = await client.query(
      'select id from service_locations where id = $1 and customer_id = $2',
      [serviceLocationId, customerId],
    );
    if (!locations[0]) {
      throw new BadRequestException('serviceLocationId does not belong to this customer');
    }
  }
}

/** Serie ja vinculada neste tenant: conflito com o vinculo atual (busca reversa). */
async function assertSerialAvailable(
  client: PoolClient,
  serial: string,
  exceptAssetId?: string,
): Promise<void> {
  const { rows } = await client.query<{ id: string; customer_id: string }>(
    `select id, customer_id from assets
     where serial_number = $1 and ($2::uuid is null or id <> $2)`,
    [serial, exceptAssetId ?? null],
  );
  if (rows[0]) {
    throw new ConflictException({
      message: 'serial_number already registered for another customer in this tenant',
      code: 'serial_number_already_registered',
      asset_id: rows[0].id,
      customer_id: rows[0].customer_id,
    });
  }
}

@Controller('assets')
export class AssetsController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const customerId = query.customer_id ?? query.customerId ?? null;
    if (customerId) assertUuid(customerId, 'customer_id');
    const status = query.status ?? null;
    if (status && !ASSET_STATUSES.includes(status as (typeof ASSET_STATUSES)[number])) {
      throw new BadRequestException(`status must be one of: ${ASSET_STATUSES.join(', ')}`);
    }
    const search = (query.search ?? query.q)?.trim() || null;
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from assets
         where ($1::uuid is null or customer_id = $1)
           and ($2::text is null or status = $2)
           and ($3::text is null
             or serial_number ilike '%' || $3 || '%'
             or brand ilike '%' || $3 || '%'
             or model ilike '%' || $3 || '%')
         order by created_at desc limit $4 offset $5`,
        [customerId, status, search, limit, offset],
      );
      return rows;
    });
  }

  /** Busca reversa por serie: equipamento + cliente vinculado. */
  @Get('by-serial/:serial')
  @Roles(...READ_ROLES)
  bySerial(
    @CurrentUser() user: AuthUser,
    @Param('serial') serial: string,
  ): Promise<{ asset: Row; customer: Row }> {
    const normalized = normalizeSerial(decodeURIComponent(serial));
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<{ asset: Row; customer: Row }>(
        `select to_jsonb(a) as asset, to_jsonb(c) as customer
         from assets a join customers c
           on c.tenant_id = a.tenant_id and c.id = a.customer_id
         where a.serial_number = $1`,
        [normalized],
      );
      if (!rows[0]) throw new NotFoundException('asset not found for this serial_number');
      return rows[0];
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>('select * from assets where id = $1', [id]);
      if (!rows[0]) throw new NotFoundException('asset not found');
      return rows[0];
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('asset', 'assets')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const fields = parseAsset(asBody(rawBody), false);
    fields.qr_token = randomBytes(32).toString('base64url');
    return this.db.withTenant(ctx(user), async (client) => {
      await ensureCustomerAndLocation(
        client,
        fields.customer_id as string,
        fields.service_location_id as string | null | undefined,
      );
      await assertSerialAvailable(client, fields.serial_number as string);
      const columns = ['tenant_id', ...Object.keys(fields)];
      const params = [user.tenantId, ...Object.values(fields)];
      const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
      try {
        const { rows } = await client.query<Row>(
          `insert into assets (${columns.join(', ')}) values (${placeholders}) returning *`,
          params,
        );
        return rows[0];
      } catch (error) {
        if (isUniqueViolation(error, 'assets_tenant_serial_unique')) {
          // A transacao abortou; o conflito e montado sem reler o vinculo.
          throw new ConflictException({
            message: 'serial_number already registered for another customer in this tenant',
            code: 'serial_number_already_registered',
          });
        }
        throw error;
      }
    });
  }

  @Patch(':id')
  @Roles(...WRITE_ROLES)
  @Audit('asset', 'assets')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const fields = parseAsset(asBody(rawBody), true);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows: existing } = await client.query<Row>('select * from assets where id = $1', [
        id,
      ]);
      if (!existing[0]) throw new NotFoundException('asset not found');
      const customerId = (fields.customer_id ?? existing[0].customer_id) as string;
      // Troca de cliente sem novo local: o local antigo nao pertence ao novo.
      if (fields.customer_id && fields.customer_id !== existing[0].customer_id
          && !('service_location_id' in fields)) {
        fields.service_location_id = null;
      }
      const locationId = ('service_location_id' in fields
        ? fields.service_location_id
        : existing[0].service_location_id) as string | null;
      await ensureCustomerAndLocation(client, customerId, locationId);
      if (fields.serial_number) {
        await assertSerialAvailable(client, fields.serial_number as string, id);
      }
      const { sql, params } = buildUpdate('assets', id, fields);
      try {
        const { rows } = await client.query<Row>(sql, params);
        return rows[0];
      } catch (error) {
        if (isUniqueViolation(error, 'assets_tenant_serial_unique')) {
          throw new ConflictException({
            message: 'serial_number already registered for another customer in this tenant',
            code: 'serial_number_already_registered',
          });
        }
        throw error;
      }
    });
  }

  /** Soft delete: equipamento aposentado, historico preservado. */
  @Delete(':id')
  @HttpCode(204)
  @Roles(...DELETE_ROLES)
  @Audit('asset', 'assets')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    assertUuid(id);
    await this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query(
        "update assets set status = 'retired', updated_at = now() where id = $1 returning id",
        [id],
      );
      if (!rows[0]) throw new NotFoundException('asset not found');
    });
  }
}

const maskSerial = (serial: string): string =>
  serial.length <= 4 ? '***' : `***${serial.slice(-4)}`;

const maskName = (name: string): string => {
  const [first, second] = name.trim().split(/\s+/);
  if (!second) return `${first.slice(0, 2)}***`;
  return `${first} ${second[0]}***`;
};

/** QR publico: so dados mascarados, sem documento/endereco/contatos. */
@Controller('public/assets')
export class PublicAssetsController {
  constructor(private readonly db: DatabaseService) {}

  @Public()
  @Get(':qrToken')
  async byQrToken(@Param('qrToken') qrToken: string): Promise<Row> {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(qrToken)) {
      throw new NotFoundException('asset not found');
    }
    return this.db.withPublicQrToken(qrToken, async (client) => {
      const { rows } = await client.query<{
        category: string | null;
        brand: string | null;
        model: string | null;
        status: string;
        serial_number: string;
        customer_name: string;
        tenant_name: string;
      }>(
        `select a.category, a.brand, a.model, a.status, a.serial_number,
                c.name as customer_name, t.name as tenant_name
         from assets a
         join customers c on c.tenant_id = a.tenant_id and c.id = a.customer_id
         join tenants t on t.id = a.tenant_id
         where a.qr_token = $1`,
        [qrToken],
      );
      if (!rows[0]) throw new NotFoundException('asset not found');
      const row = rows[0];
      return {
        asset: {
          category: row.category,
          brand: row.brand,
          model: row.model,
          status: row.status,
          serial_number_masked: maskSerial(row.serial_number),
        },
        customer: { name_masked: maskName(row.customer_name) },
        tenant: { name: row.tenant_name },
      };
    });
  }
}
