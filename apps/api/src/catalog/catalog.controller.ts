import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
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
  optEnum,
  optInt,
  optNumber,
  optString,
  parsePagination,
  reqString,
  type JsonBody,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];
const WRITE_ROLES: Role[] = ['admin', 'manager'];
const ITEM_TYPES = ['product', 'service'] as const;
const MOVEMENT_TYPES = [
  'entrada',
  'reserva_os',
  'baixa_os',
  'venda_pdv',
  'estorno',
  'ajuste_auditado',
] as const;
type MovementType = (typeof MOVEMENT_TYPES)[number];

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

/** Quantidades tem no maximo 3 casas (numeric(14,3)); arredonda p/ comparar. */
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function parseQuantity(body: JsonBody, field: string, signed: boolean): number {
  const value = optNumber(body, field, signed ? -1e9 : 0, 1e9);
  if (value === undefined || value === null || value === 0 || (!signed && value < 0)) {
    throw new BadRequestException(
      signed ? `${field} is required and must be non-zero` : `${field} is required and must be > 0`,
    );
  }
  if (Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-6) {
    throw new BadRequestException(`${field} must have at most 3 decimal places`);
  }
  return round3(value);
}

function nonNull<T>(value: T | null | undefined, field: string): T | undefined {
  if (value === null) throw new BadRequestException(`${field} must not be null`);
  return value;
}

/** DTO de item do catalogo; sku normalizado TRIM/UPPER, valores em centavos. */
function parseCatalogItem(body: JsonBody, partial: boolean): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const type = optEnum(body, 'type', ITEM_TYPES);
  if (!partial && !type) throw new BadRequestException(`type must be one of: ${ITEM_TYPES.join(', ')}`);
  if (type !== undefined) fields.type = type;
  if (!partial || 'sku' in body) {
    const sku = reqString(body, 'sku', 100).toUpperCase();
    if (sku.length > 80) throw new BadRequestException('sku must be at most 80 characters');
    fields.sku = sku;
  }
  if (!partial || 'name' in body) fields.name = reqString(body, 'name');
  const unit = nonNull(optString(body, 'unit', 20), 'unit');
  if (unit !== undefined) fields.unit = unit;
  const costCents = nonNull(optInt(body, 'costCents', 0), 'costCents');
  if (costCents !== undefined) fields.cost_cents = costCents;
  const salePriceCents = nonNull(optInt(body, 'salePriceCents', 0), 'salePriceCents');
  if (salePriceCents !== undefined) fields.sale_price_cents = salePriceCents;
  const minStock = nonNull(optNumber(body, 'minStock', 0, 1e9), 'minStock');
  if (minStock !== undefined) {
    if (Math.abs(minStock * 1000 - Math.round(minStock * 1000)) > 1e-6) {
      throw new BadRequestException('minStock must have at most 3 decimal places');
    }
    fields.min_stock = round3(minStock);
  }
  const isActive = optBool(body, 'isActive');
  if (isActive !== undefined) fields.is_active = isActive;
  if (fields.type === 'service' && typeof fields.min_stock === 'number' && fields.min_stock > 0) {
    throw new BadRequestException('service items cannot have minStock');
  }
  return fields;
}

export interface StockMovementDto {
  catalogItemId: string;
  type: MovementType;
  quantity?: number;
  quantityDelta?: number;
  reason: string | null;
  referenceType: string | null;
  referenceId: string | null;
  reversesMovementId: string | null;
  unitCostCents: number | null;
}

/**
 * DTO de movimentacao: quantity > 0 nos tipos comuns; ajuste_auditado usa
 * quantityDelta com sinal + reason obrigatorio; estorno nega os deltas do
 * movimento apontado por reversesMovementId (sem quantity propria).
 */
function parseStockMovement(body: JsonBody): StockMovementDto {
  const type = optEnum(body, 'type', MOVEMENT_TYPES);
  if (!type) throw new BadRequestException(`type must be one of: ${MOVEMENT_TYPES.join(', ')}`);
  const dto: StockMovementDto = {
    catalogItemId: assertUuid(reqString(body, 'catalogItemId', 36), 'catalogItemId'),
    type,
    reason: optString(body, 'reason', 500) ?? null,
    referenceType: optString(body, 'referenceType', 40) ?? null,
    referenceId: null,
    reversesMovementId: null,
    unitCostCents: optInt(body, 'unitCostCents', 0) ?? null,
  };
  const referenceId = optString(body, 'referenceId', 36);
  if (referenceId) dto.referenceId = assertUuid(referenceId, 'referenceId');

  if (type === 'ajuste_auditado') {
    dto.quantityDelta = parseQuantity(body, 'quantityDelta', true);
    if (!dto.reason) throw new BadRequestException('reason is required for ajuste_auditado');
  } else if (type === 'estorno') {
    const reverses = optString(body, 'reversesMovementId', 36);
    if (!reverses) throw new BadRequestException('reversesMovementId is required for estorno');
    dto.reversesMovementId = assertUuid(reverses, 'reversesMovementId');
  } else {
    dto.quantity = parseQuantity(body, 'quantity', false);
  }
  return dto;
}

interface Balances {
  stock_quantity: number;
  reserved_quantity: number;
  available_quantity: number;
}

const BALANCE_JOIN = `
  left join (
    select catalog_item_id,
           sum(quantity_delta) as stock_quantity,
           sum(reserved_delta) as reserved_quantity
    from stock_movements group by catalog_item_id
  ) s on s.catalog_item_id = ci.id`;
const ITEM_COLUMNS = `ci.*,
  coalesce(s.stock_quantity, 0) as stock_quantity,
  coalesce(s.reserved_quantity, 0) as reserved_quantity,
  coalesce(s.stock_quantity, 0) - coalesce(s.reserved_quantity, 0) as available_quantity`;

/** pg devolve bigint/numeric como string; a API expoe numeros. */
function mapItem(row: Row): Row {
  return {
    ...row,
    cost_cents: Number(row.cost_cents),
    sale_price_cents: Number(row.sale_price_cents),
    min_stock: Number(row.min_stock),
    stock_quantity: Number(row.stock_quantity ?? 0),
    reserved_quantity: Number(row.reserved_quantity ?? 0),
    available_quantity: Number(row.available_quantity ?? 0),
  };
}

function mapMovement(row: Row, balances?: Balances): Row {
  return {
    ...row,
    quantity_delta: Number(row.quantity_delta),
    reserved_delta: Number(row.reserved_delta),
    unit_cost_cents: row.unit_cost_cents === null ? null : Number(row.unit_cost_cents),
    ...(balances ?? {}),
  };
}

async function balancesOf(client: PoolClient, itemId: string): Promise<Balances> {
  const { rows } = await client.query<Row>(
    `select coalesce(sum(quantity_delta), 0) as stock_quantity,
            coalesce(sum(reserved_delta), 0) as reserved_quantity
     from stock_movements where catalog_item_id = $1`,
    [itemId],
  );
  const stock = round3(Number(rows[0].stock_quantity));
  const reserved = round3(Number(rows[0].reserved_quantity));
  return {
    stock_quantity: stock,
    reserved_quantity: reserved,
    available_quantity: round3(stock - reserved),
  };
}

function insufficient(balances: Balances, requested: number): ConflictException {
  return new ConflictException({
    message: 'insufficient stock for this movement',
    code: 'insufficient_stock',
    ...balances,
    requested_quantity: requested,
  });
}

function skuConflict(error: unknown): unknown {
  if (isUniqueViolation(error, 'catalog_items_tenant_sku_unique')) {
    return new ConflictException({
      message: 'sku already registered for another catalog item in this tenant',
      code: 'sku_already_registered',
    });
  }
  return error;
}

@Controller('catalog-items')
export class CatalogItemsController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  async list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const type = query.type?.trim() || null;
    if (type && !ITEM_TYPES.includes(type as (typeof ITEM_TYPES)[number])) {
      throw new BadRequestException(`type must be one of: ${ITEM_TYPES.join(', ')}`);
    }
    const search = (query.search ?? query.q)?.trim() || null;
    const includeInactive = query.includeInactive === 'true';
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select ${ITEM_COLUMNS} from catalog_items ci ${BALANCE_JOIN}
         where ($1::boolean or ci.is_active)
           and ($2::text is null or ci.type = $2)
           and ($3::text is null or ci.name ilike '%' || $3 || '%'
                or ci.sku ilike '%' || $3 || '%')
         order by ci.name limit $4 offset $5`,
        [includeInactive, type, search, limit, offset],
      );
      return rows.map(mapItem);
    });
  }

  /** Produtos ativos com disponivel <= min_stock (min_stock > 0). */
  @Get('low-stock')
  @Roles(...READ_ROLES)
  lowStock(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select ${ITEM_COLUMNS} from catalog_items ci ${BALANCE_JOIN}
         where ci.is_active and ci.type = 'product' and ci.min_stock > 0
           and coalesce(s.stock_quantity, 0) - coalesce(s.reserved_quantity, 0) <= ci.min_stock
         order by (coalesce(s.stock_quantity, 0) - coalesce(s.reserved_quantity, 0)
                   - ci.min_stock), ci.name
         limit $1 offset $2`,
        [limit, offset],
      );
      return rows.map(mapItem);
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('catalog_item', 'catalog_items')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const fields = parseCatalogItem(asBody(rawBody), false);
    return this.db.withTenant(ctx(user), async (client) => {
      const columns = ['tenant_id', ...Object.keys(fields)];
      const params = [user.tenantId, ...Object.values(fields)];
      const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
      try {
        const { rows } = await client.query<Row>(
          `insert into catalog_items (${columns.join(', ')}) values (${placeholders}) returning *`,
          params,
        );
        return mapItem(rows[0]);
      } catch (error) {
        throw skuConflict(error);
      }
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select ${ITEM_COLUMNS} from catalog_items ci ${BALANCE_JOIN} where ci.id = $1`,
        [id],
      );
      if (!rows[0]) throw new NotFoundException('catalog item not found');
      return mapItem(rows[0]);
    });
  }

  @Patch(':id')
  @Roles(...WRITE_ROLES)
  @Audit('catalog_item', 'catalog_items')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const fields = parseCatalogItem(asBody(rawBody), true);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows: existing } = await client.query<Row>(
        'select * from catalog_items where id = $1',
        [id],
      );
      if (!existing[0]) throw new NotFoundException('catalog item not found');
      const nextType = (fields.type as string | undefined) ?? (existing[0].type as string);
      const nextMinStock =
        (fields.min_stock as number | undefined) ?? Number(existing[0].min_stock);
      if (nextType === 'service' && nextMinStock > 0) {
        throw new BadRequestException('service items cannot have minStock');
      }
      if (fields.type !== undefined && fields.type !== existing[0].type) {
        const { rows: movements } = await client.query(
          'select 1 from stock_movements where catalog_item_id = $1 limit 1',
          [id],
        );
        if (movements[0]) {
          throw new ConflictException({
            message: 'cannot change type of an item with stock movements',
            code: 'item_has_stock_movements',
          });
        }
      }
      const { sql, params } = buildUpdate('catalog_items', id, fields);
      try {
        const { rows } = await client.query<Row>(sql, params);
        const balances = await balancesOf(client, id);
        return mapItem({ ...rows[0], ...balances });
      } catch (error) {
        throw skuConflict(error);
      }
    });
  }

  /** Soft delete: historico de estoque/OS/PDV nao pode sumir com o item. */
  @Delete(':id')
  @HttpCode(204)
  @Roles(...WRITE_ROLES)
  @Audit('catalog_item', 'catalog_items')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    assertUuid(id);
    await this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query(
        'update catalog_items set is_active = false, updated_at = now() where id = $1 returning id',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('catalog item not found');
    });
  }
}

@Controller('stock-movements')
export class StockMovementsController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  async list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const catalogItemId = query.catalogItemId?.trim() || null;
    if (catalogItemId) assertUuid(catalogItemId, 'catalogItemId');
    const type = query.type?.trim() || null;
    if (type && !MOVEMENT_TYPES.includes(type as MovementType)) {
      throw new BadRequestException(`type must be one of: ${MOVEMENT_TYPES.join(', ')}`);
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from stock_movements
         where ($1::uuid is null or catalog_item_id = $1)
           and ($2::text is null or type = $2)
         order by created_at desc, id desc limit $3 offset $4`,
        [catalogItemId, type, limit, offset],
      );
      return rows.map((row) => mapMovement(row));
    });
  }

  /**
   * Unica porta de escrita do estoque. Lock na linha do item (FOR UPDATE)
   * serializa movimentacoes concorrentes do mesmo item; saldo e calculado
   * dos movimentos dentro da mesma transacao e nunca vira UPDATE de saldo.
   * Saldo negativo so via ajuste_auditado de admin/manager com motivo.
   */
  @Post()
  @Roles(...READ_ROLES)
  @Audit('stock_movement', 'stock_movements')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const dto = parseStockMovement(asBody(rawBody));
    if (dto.type === 'ajuste_auditado' && !user.roles.some((r) => WRITE_ROLES.includes(r))) {
      throw new ForbiddenException('ajuste_auditado requires admin or manager');
    }
    if (dto.type === 'estorno' && !user.roles.some((r) => r !== 'technician' && r !== 'customer')) {
      throw new ForbiddenException('estorno requires admin, manager or attendant');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows: items } = await client.query<Row>(
        'select * from catalog_items where id = $1 for update',
        [dto.catalogItemId],
      );
      const item = items[0];
      if (!item) throw new NotFoundException('catalog item not found');
      if (item.type !== 'product') {
        throw new BadRequestException('service items have no stock movements');
      }
      if (!item.is_active && dto.type !== 'ajuste_auditado' && dto.type !== 'estorno') {
        throw new ConflictException({
          message: 'catalog item is inactive',
          code: 'catalog_item_inactive',
        });
      }

      const balances = await balancesOf(client, dto.catalogItemId);
      let quantityDelta = 0;
      let reservedDelta = 0;
      const quantity = dto.quantity ?? 0;
      switch (dto.type) {
        case 'entrada':
          quantityDelta = quantity;
          break;
        case 'reserva_os':
          if (quantity > balances.available_quantity) throw insufficient(balances, quantity);
          reservedDelta = quantity;
          break;
        case 'baixa_os':
          if (quantity > balances.stock_quantity) throw insufficient(balances, quantity);
          quantityDelta = -quantity;
          reservedDelta = -Math.min(quantity, balances.reserved_quantity);
          break;
        case 'venda_pdv':
          // Reservado para OS nao pode ser vendido no PDV.
          if (quantity > balances.available_quantity) throw insufficient(balances, quantity);
          quantityDelta = -quantity;
          break;
        case 'ajuste_auditado':
          // Excecao auditada: pode deixar o saldo negativo (admin/manager + motivo).
          quantityDelta = dto.quantityDelta ?? 0;
          break;
        case 'estorno': {
          const { rows: originals } = await client.query<Row>(
            'select * from stock_movements where id = $1 and catalog_item_id = $2',
            [dto.reversesMovementId, dto.catalogItemId],
          );
          const original = originals[0];
          if (!original) throw new NotFoundException('movement to reverse not found');
          if (original.type === 'estorno') {
            throw new BadRequestException('cannot reverse an estorno movement');
          }
          const { rows: reversed } = await client.query(
            'select 1 from stock_movements where reverses_movement_id = $1 limit 1',
            [dto.reversesMovementId],
          );
          if (reversed[0]) {
            throw new ConflictException({
              message: 'movement already reversed',
              code: 'movement_already_reversed',
            });
          }
          quantityDelta = round3(-Number(original.quantity_delta));
          reservedDelta = round3(-Number(original.reserved_delta));
          const next: Balances = {
            stock_quantity: round3(balances.stock_quantity + quantityDelta),
            reserved_quantity: round3(balances.reserved_quantity + reservedDelta),
            available_quantity: round3(
              balances.available_quantity + quantityDelta - reservedDelta,
            ),
          };
          if (next.stock_quantity < 0 || next.reserved_quantity < 0 || next.available_quantity < 0) {
            throw insufficient(balances, Math.abs(quantityDelta));
          }
          break;
        }
      }

      try {
        const { rows } = await client.query<Row>(
          `insert into stock_movements
             (tenant_id, catalog_item_id, branch_id, actor_user_id, type,
              quantity_delta, reserved_delta, reason, reverses_movement_id,
              reference_type, reference_id, unit_cost_cents)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           returning *`,
          [
            user.tenantId,
            dto.catalogItemId,
            user.branchId,
            user.userId,
            dto.type,
            quantityDelta,
            reservedDelta,
            dto.reason,
            dto.reversesMovementId,
            dto.referenceType,
            dto.referenceId,
            dto.unitCostCents,
          ],
        );
        return mapMovement(rows[0], {
          stock_quantity: round3(balances.stock_quantity + quantityDelta),
          reserved_quantity: round3(balances.reserved_quantity + reservedDelta),
          available_quantity: round3(
            balances.available_quantity + quantityDelta - reservedDelta,
          ),
        });
      } catch (error) {
        if (isUniqueViolation(error, 'stock_movements_reverses_unique')) {
          throw new ConflictException({
            message: 'movement already reversed',
            code: 'movement_already_reversed',
          });
        }
        throw error;
      }
    });
  }
}
