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
import {
  asBody,
  assertUuid,
  buildUpdate,
  isUniqueViolation,
  optBool,
  optEmail,
  optNumber,
  optPhone,
  optString,
  parseAddress,
  parseDocument,
  parsePagination,
  reqString,
  type JsonBody,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];
const WRITE_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const DELETE_ROLES: Role[] = ['admin', 'manager'];

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

/** DTO de cliente: documento (CPF/CNPJ), endereco completo e contatos. */
function parseCustomer(body: JsonBody, partial: boolean): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...parseAddress(body) };
  if (!partial || 'name' in body) fields.name = reqString(body, 'name');
  if (!partial || 'document' in body) {
    const { document, documentType } = parseDocument(reqString(body, 'document', 20));
    fields.document = document;
    fields.document_type = documentType;
  }
  const optional: Array<[string, string, (b: JsonBody, f: string) => unknown]> = [
    ['tradeName', 'trade_name', (b, f) => optString(b, f)],
    ['email', 'email', (b, f) => optEmail(b, f)],
    ['phone', 'phone', (b, f) => optPhone(b, f)],
    ['mobile', 'mobile', (b, f) => optPhone(b, f)],
    ['whatsapp', 'whatsapp', (b, f) => optPhone(b, f)],
    ['contactName', 'contact_name', (b, f) => optString(b, f)],
    ['notes', 'notes', (b, f) => optString(b, f, 2000)],
  ];
  for (const [input, column, parse] of optional) {
    const value = parse(body, input);
    if (value !== undefined) fields[column] = value;
  }
  if (partial && 'isActive' in body) fields.is_active = optBool(body, 'isActive');
  return fields;
}

export function mapsUrlFor(latitude: number, longitude: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${latitude},${longitude}`;
}

/** DTO de local de atendimento; maps_url gerado de lat/lng se nao informado. */
function parseLocation(body: JsonBody, partial: boolean): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...parseAddress(body) };
  const label = optString(body, 'label', 120);
  if (label !== undefined) fields.label = label;
  const notes = optString(body, 'notes', 2000);
  if (notes !== undefined) fields.notes = notes;
  const isPrimary = optBool(body, 'isPrimary');
  if (isPrimary !== undefined) fields.is_primary = isPrimary;
  if (partial && 'isActive' in body) fields.is_active = optBool(body, 'isActive');

  const latitude = optNumber(body, 'latitude', -90, 90);
  const longitude = optNumber(body, 'longitude', -180, 180);
  if ((latitude === undefined) !== (longitude === undefined) && !partial) {
    throw new BadRequestException('latitude and longitude must be informed together');
  }
  if (latitude !== undefined) fields.latitude = latitude;
  if (longitude !== undefined) fields.longitude = longitude;

  const mapsUrl = optString(body, 'mapsUrl', 2000);
  if (mapsUrl !== undefined) {
    if (mapsUrl !== null && !/^https?:\/\//.test(mapsUrl)) {
      throw new BadRequestException('mapsUrl must be an http(s) URL');
    }
    fields.maps_url = mapsUrl;
  } else if (!partial && typeof latitude === 'number' && typeof longitude === 'number') {
    fields.maps_url = mapsUrlFor(latitude, longitude);
  }
  return fields;
}

async function ensureCustomer(client: PoolClient, customerId: string): Promise<void> {
  const { rows } = await client.query('select id from customers where id = $1', [customerId]);
  if (!rows[0]) throw new NotFoundException('customer not found');
}

async function unsetOtherPrimaries(
  client: PoolClient,
  customerId: string,
  exceptId?: string,
): Promise<void> {
  await client.query(
    `update service_locations set is_primary = false, updated_at = now()
     where customer_id = $1 and is_primary and ($2::uuid is null or id <> $2)`,
    [customerId, exceptId ?? null],
  );
}

@Controller('customers')
export class CustomersController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const search = (query.search ?? query.q)?.trim() || null;
    const includeInactive = query.includeInactive === 'true';
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from customers
         where ($1::boolean or is_active)
           and ($2::text is null
             or name ilike '%' || $2 || '%'
             or trade_name ilike '%' || $2 || '%'
             or email ilike '%' || $2 || '%'
             or document = regexp_replace($2, '\\D', '', 'g'))
         order by name limit $3 offset $4`,
        [includeInactive, search, limit, offset],
      );
      return rows;
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('customer', 'customers')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const fields = parseCustomer(asBody(rawBody), false);
    return this.db.withTenant(ctx(user), async (client) => {
      const columns = ['tenant_id', ...Object.keys(fields)];
      const params = [user.tenantId, ...Object.values(fields)];
      const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
      try {
        const { rows } = await client.query<Row>(
          `insert into customers (${columns.join(', ')}) values (${placeholders}) returning *`,
          params,
        );
        return rows[0];
      } catch (error) {
        if (isUniqueViolation(error, 'customers_tenant_document_unique')) {
          throw new ConflictException({
            message: 'document already registered for another customer in this tenant',
            code: 'document_already_registered',
          });
        }
        throw error;
      }
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>('select * from customers where id = $1', [id]);
      if (!rows[0]) throw new NotFoundException('customer not found');
      return rows[0];
    });
  }

  @Patch(':id')
  @Roles(...WRITE_ROLES)
  @Audit('customer', 'customers')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const fields = parseCustomer(asBody(rawBody), true);
    const { sql, params } = buildUpdate('customers', id, fields);
    return this.db.withTenant(ctx(user), async (client) => {
      try {
        const { rows } = await client.query<Row>(sql, params);
        if (!rows[0]) throw new NotFoundException('customer not found');
        return rows[0];
      } catch (error) {
        if (isUniqueViolation(error, 'customers_tenant_document_unique')) {
          throw new ConflictException({
            message: 'document already registered for another customer in this tenant',
            code: 'document_already_registered',
          });
        }
        throw error;
      }
    });
  }

  /** Soft delete: historico de OS/equipamentos nao pode sumir com o cliente. */
  @Delete(':id')
  @HttpCode(204)
  @Roles(...DELETE_ROLES)
  @Audit('customer', 'customers')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    assertUuid(id);
    await this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query(
        'update customers set is_active = false, updated_at = now() where id = $1 returning id',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('customer not found');
    });
  }

  @Get(':id/locations')
  @Roles(...READ_ROLES)
  listLocations(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row[]> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      await ensureCustomer(client, id);
      const { rows } = await client.query<Row>(
        `select * from service_locations where customer_id = $1
         order by is_primary desc, created_at`,
        [id],
      );
      return rows;
    });
  }

  @Post(':id/locations')
  @Roles(...WRITE_ROLES)
  @Audit('service_location', 'service_locations')
  createLocation(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const fields = parseLocation(asBody(rawBody), false);
    return this.db.withTenant(ctx(user), async (client) => {
      await ensureCustomer(client, id);
      if (fields.is_primary) await unsetOtherPrimaries(client, id);
      const columns = ['tenant_id', 'customer_id', ...Object.keys(fields)];
      const params = [user.tenantId, id, ...Object.values(fields)];
      const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await client.query<Row>(
        `insert into service_locations (${columns.join(', ')}) values (${placeholders}) returning *`,
        params,
      );
      return rows[0];
    });
  }

  @Patch(':id/locations/:locationId')
  @Roles(...WRITE_ROLES)
  @Audit('service_location', 'service_locations')
  updateLocation(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('locationId') locationId: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(locationId, 'locationId');
    const fields = parseLocation(asBody(rawBody), true);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows: existing } = await client.query<Row>(
        'select * from service_locations where id = $1 and customer_id = $2',
        [locationId, id],
      );
      if (!existing[0]) throw new NotFoundException('service location not found');

      // Coordenada mudou (ou maps_url limpo) sem maps_url novo: regenera a rota.
      const coordsTouched = 'latitude' in fields || 'longitude' in fields;
      if (coordsTouched || fields.maps_url === null) {
        const latitude = ('latitude' in fields ? fields.latitude : existing[0].latitude) as
          | number
          | string
          | null;
        const longitude = ('longitude' in fields ? fields.longitude : existing[0].longitude) as
          | number
          | string
          | null;
        if ((latitude === null) !== (longitude === null)) {
          throw new BadRequestException('latitude and longitude must be informed together');
        }
        if (!('maps_url' in fields) || fields.maps_url === null) {
          fields.maps_url =
            latitude === null || longitude === null
              ? null
              : mapsUrlFor(Number(latitude), Number(longitude));
        }
      }
      if (fields.is_primary) await unsetOtherPrimaries(client, id, locationId);
      const { sql, params } = buildUpdate('service_locations', locationId, fields, 'and customer_id = $2', [id]);
      const { rows } = await client.query<Row>(sql, params);
      return rows[0];
    });
  }

  @Delete(':id/locations/:locationId')
  @HttpCode(204)
  @Roles(...DELETE_ROLES)
  @Audit('service_location', 'service_locations')
  async removeLocation(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('locationId') locationId: string,
  ): Promise<void> {
    assertUuid(id);
    assertUuid(locationId, 'locationId');
    await this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query(
        'delete from service_locations where id = $1 and customer_id = $2 returning id',
        [locationId, id],
      );
      if (!rows[0]) throw new NotFoundException('service location not found');
    });
  }
}
