import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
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
  isUniqueViolation,
  parsePagination,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';
import { lineTotalCents } from '../service-orders/service-orders.domain';
import type { ServiceOrderItemDto } from '../service-orders/service-orders.dto';
import { calculateClosing, requestHash, splitPayments } from './pos.domain';
import {
  parseCashMovement,
  parseCloseCashRegister,
  parseCreateSale,
  parseOpenCashRegister,
  parseUpdateCashRegister,
  parseUpdateSale,
  SETTLED_METHODS,
  type CreateSaleDto,
} from './pos.dto';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const WRITE_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const MANAGER_ROLES: Role[] = ['admin', 'manager'];

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const num = (value: unknown): number => Number(value);
const numOrNull = (value: unknown): number | null => (value === null ? null : Number(value));

function mapRegister(row: Row): Row {
  return {
    ...row,
    opening_amount_cents: num(row.opening_amount_cents),
    expected_amount_cents: numOrNull(row.expected_amount_cents),
    counted_amount_cents: numOrNull(row.counted_amount_cents),
    difference_cents: numOrNull(row.difference_cents),
    ...(row.balance_cents !== undefined ? { balance_cents: num(row.balance_cents) } : {}),
  };
}

function mapCashMovement(row: Row): Row {
  return { ...row, amount_cents: num(row.amount_cents) };
}

function mapSale(row: Row): Row {
  return {
    ...row,
    code: num(row.code),
    parts_total_cents: num(row.parts_total_cents),
    services_total_cents: num(row.services_total_cents),
    subtotal_cents: num(row.subtotal_cents),
    discount_cents: num(row.discount_cents),
    total_cents: num(row.total_cents),
  };
}

function mapSaleItem(row: Row): Row {
  return {
    ...row,
    quantity: num(row.quantity),
    unit_price_cents: num(row.unit_price_cents),
    unit_cost_cents: num(row.unit_cost_cents),
    discount_cents: num(row.discount_cents),
    line_total_cents: num(row.line_total_cents),
  };
}

function mapPayment(row: Row): Row {
  return { ...row, amount_cents: num(row.amount_cents), installments: num(row.installments) };
}

function mapEntry(row: Row): Row {
  return {
    ...row,
    amount_cents: num(row.amount_cents),
    paid_amount_cents: num(row.paid_amount_cents),
  };
}

async function ensureBranch(client: PoolClient, branchId: string | null): Promise<void> {
  if (!branchId) return;
  const { rows } = await client.query('select id from branches where id = $1', [branchId]);
  if (!rows[0]) throw new NotFoundException('branch not found');
}

async function ensureCustomer(client: PoolClient, customerId: string | null): Promise<void> {
  if (!customerId) return;
  const { rows } = await client.query('select id from customers where id = $1', [customerId]);
  if (!rows[0]) throw new NotFoundException('customer not found');
}

function assertBranchScope(user: AuthUser, branchId: string | null): void {
  if (user.branchId && branchId && branchId !== user.branchId) {
    throw new ForbiddenException('branch mismatch');
  }
}

async function lockRegister(client: PoolClient, id: string): Promise<Row> {
  const { rows } = await client.query<Row>(
    'select * from cash_registers where id = $1 for update',
    [id],
  );
  if (!rows[0]) throw new NotFoundException('cash register not found');
  return rows[0];
}

function assertOpen(register: Row): void {
  if (register.status !== 'open') {
    throw new ConflictException({
      message: 'cash register is closed',
      code: 'cash_register_closed',
    });
  }
}

/** Saldo em especie = soma dos movimentos com sinal (livro-razao). */
async function cashBalance(client: PoolClient, registerId: string): Promise<number> {
  const { rows } = await client.query<Row>(
    'select coalesce(sum(amount_cents), 0) as balance from cash_movements where cash_register_id = $1',
    [registerId],
  );
  return num(rows[0].balance);
}

async function insertCashMovement(
  client: PoolClient,
  user: AuthUser,
  registerId: string,
  type: string,
  amountCents: number,
  referenceType: string | null,
  referenceId: string | null,
  notes: string | null,
): Promise<Row> {
  const { rows } = await client.query<Row>(
    `insert into cash_movements
       (tenant_id, cash_register_id, actor_user_id, type, amount_cents,
        reference_type, reference_id, notes)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [user.tenantId, registerId, user.userId, type, amountCents, referenceType, referenceId, notes],
  );
  return mapCashMovement(rows[0]);
}

async function registerDetail(client: PoolClient, id: string): Promise<Row> {
  const { rows } = await client.query<Row>('select * from cash_registers where id = $1', [id]);
  if (!rows[0]) throw new NotFoundException('cash register not found');
  const { rows: movements } = await client.query<Row>(
    'select * from cash_movements where cash_register_id = $1 order by created_at, id',
    [id],
  );
  const balance = movements.reduce((sum, row) => sum + num(row.amount_cents), 0);
  return {
    ...mapRegister(rows[0]),
    balance_cents: balance,
    movements: movements.map(mapCashMovement),
  };
}

@Controller('cash-registers')
export class CashRegistersController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const status = query.status?.trim() || null;
    if (status && !['open', 'closed'].includes(status)) {
      throw new BadRequestException('status must be one of: open, closed');
    }
    const branchId = query.branchId?.trim() || null;
    if (branchId) assertUuid(branchId, 'branchId');
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select cr.*,
                coalesce((select sum(cm.amount_cents) from cash_movements cm
                          where cm.cash_register_id = cr.id), 0) as balance_cents
         from cash_registers cr
         where ($1::text is null or cr.status = $1)
           and ($2::uuid is null or cr.branch_id = $2)
         order by cr.opened_at desc limit $3 offset $4`,
        [status, branchId, limit, offset],
      );
      return rows.map(mapRegister);
    });
  }

  @Get('current')
  @Roles(...READ_ROLES)
  current(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row> {
    const branchId = query.branchId?.trim() || user.branchId;
    if (branchId) assertUuid(branchId, 'branchId');
    assertBranchScope(user, branchId);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from cash_registers
         where status = 'open' and branch_id is not distinct from $1`,
        [branchId],
      );
      if (!rows[0]) {
        throw new NotFoundException({
          message: 'no open cash register',
          code: 'cash_register_not_open',
        });
      }
      return registerDetail(client, rows[0].id as string);
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('cash_register', 'cash_registers')
  open(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const dto = parseOpenCashRegister(asBody(rawBody));
    assertBranchScope(user, dto.branchId);
    const branchId = dto.branchId ?? user.branchId;
    return this.db.withTenant(ctx(user), async (client) => {
      await ensureBranch(client, branchId);
      let register: Row;
      try {
        const { rows } = await client.query<Row>(
          `insert into cash_registers
             (tenant_id, branch_id, opening_amount_cents, notes, opened_by)
           values ($1, $2, $3, $4, $5) returning *`,
          [user.tenantId, branchId, dto.openingAmountCents, dto.notes, user.userId],
        );
        register = rows[0];
      } catch (error) {
        if (isUniqueViolation(error, 'cash_registers_one_open_idx')) {
          throw new ConflictException({
            message: 'there is already an open cash register for this branch',
            code: 'cash_register_already_open',
          });
        }
        throw error;
      }
      if (dto.openingAmountCents > 0) {
        await insertCashMovement(
          client, user, register.id as string, 'abertura',
          dto.openingAmountCents, 'cash_register', register.id as string, dto.notes,
        );
      }
      return registerDetail(client, register.id as string);
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), (client) => registerDetail(client, id));
  }

  @Get(':id/movements')
  @Roles(...READ_ROLES)
  movements(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row[]> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows: registers } = await client.query(
        'select id from cash_registers where id = $1',
        [id],
      );
      if (!registers[0]) throw new NotFoundException('cash register not found');
      const { rows } = await client.query<Row>(
        'select * from cash_movements where cash_register_id = $1 order by created_at, id',
        [id],
      );
      return rows.map(mapCashMovement);
    });
  }

  /** Suprimento: entrada de especie no caixa aberto. */
  @Post(':id/supply')
  @Roles(...WRITE_ROLES)
  @Audit('cash_register', 'cash_registers')
  supply(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseCashMovement(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const register = await lockRegister(client, id);
      assertBranchScope(user, register.branch_id as string | null);
      assertOpen(register);
      await insertCashMovement(
        client, user, id, 'suprimento', dto.amountCents, null, null, dto.notes,
      );
      return registerDetail(client, id);
    });
  }

  /** Sangria: retirada de especie, nunca acima do saldo em caixa. */
  @Post(':id/withdrawal')
  @Roles(...WRITE_ROLES)
  @Audit('cash_register', 'cash_registers')
  withdrawal(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseCashMovement(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const register = await lockRegister(client, id);
      assertBranchScope(user, register.branch_id as string | null);
      assertOpen(register);
      const balance = await cashBalance(client, id);
      if (dto.amountCents > balance) {
        throw new ConflictException({
          message: 'withdrawal exceeds cash balance',
          code: 'insufficient_cash',
          balance_cents: balance,
          requested_cents: dto.amountCents,
        });
      }
      await insertCashMovement(
        client, user, id, 'sangria', -dto.amountCents, null, null, dto.notes,
      );
      return registerDetail(client, id);
    });
  }

  /** Fechamento: expected = soma dos movimentos; difference = contado - esperado. */
  @Post(':id/close')
  @Roles(...WRITE_ROLES)
  @Audit('cash_register', 'cash_registers')
  close(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseCloseCashRegister(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const register = await lockRegister(client, id);
      assertBranchScope(user, register.branch_id as string | null);
      assertOpen(register);
      const { rows: movements } = await client.query<Row>(
        'select amount_cents from cash_movements where cash_register_id = $1',
        [id],
      );
      const closing = calculateClosing(
        movements.map((row) => num(row.amount_cents)),
        dto.countedAmountCents,
      );
      await client.query(
        `update cash_registers
         set status = 'closed', expected_amount_cents = $2,
             counted_amount_cents = $3, difference_cents = $4,
             notes = coalesce($5, notes), closed_by = $6,
             closed_at = now(), updated_at = now()
         where id = $1`,
        [
          id,
          closing.expectedAmountCents,
          dto.countedAmountCents,
          closing.differenceCents,
          dto.notes,
          user.userId,
        ],
      );
      return registerDetail(client, id);
    });
  }

  /**
   * PATCH editavel auditado (manager/admin, before/after via interceptor):
   * notes livre; openingAmountCents gera movimento 'ajuste' pelo delta e,
   * se fechado, recalcula expected/difference; countedAmountCents so em
   * caixa fechado, recalculando difference. Movimentos nunca sao editados.
   */
  @Patch(':id')
  @Roles(...MANAGER_ROLES)
  @Audit('cash_register', 'cash_registers')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseUpdateCashRegister(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const register = await lockRegister(client, id);
      const closed = register.status === 'closed';
      if (dto.countedAmountCents !== undefined && !closed) {
        throw new BadRequestException('countedAmountCents requires a closed cash register');
      }
      const openingDelta =
        dto.openingAmountCents === undefined
          ? 0
          : dto.openingAmountCents - num(register.opening_amount_cents);
      if (openingDelta !== 0) {
        const balance = await cashBalance(client, id);
        if (balance + openingDelta < 0) {
          throw new ConflictException({
            message: 'opening adjustment would make cash balance negative',
            code: 'insufficient_cash',
            balance_cents: balance,
          });
        }
        await insertCashMovement(
          client, user, id, 'ajuste', openingDelta,
          'cash_register', id, 'opening amount adjustment (PATCH)',
        );
      }
      const counted = dto.countedAmountCents ?? numOrNull(register.counted_amount_cents);
      let expected = numOrNull(register.expected_amount_cents);
      let difference = numOrNull(register.difference_cents);
      if (closed) {
        expected = await cashBalance(client, id);
        difference = (counted as number) - expected;
      }
      await client.query(
        `update cash_registers
         set notes = $2, opening_amount_cents = $3, expected_amount_cents = $4,
             counted_amount_cents = $5, difference_cents = $6, updated_at = now()
         where id = $1`,
        [
          id,
          dto.notes !== undefined ? dto.notes : register.notes,
          dto.openingAmountCents ?? num(register.opening_amount_cents),
          expected,
          counted,
          difference,
        ],
      );
      return registerDetail(client, id);
    });
  }
}

interface ResolvedSaleItem {
  catalog_item_id: string | null;
  service_order_item_id: string | null;
  type: 'product' | 'service';
  description: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  unit_cost_cents: number;
  discount_cents: number;
  line_total_cents: number;
}

/** Item com catalogo herda tipo/descricao/precos (snapshot, padrao F4). */
async function resolveSaleItem(
  client: PoolClient,
  dto: ServiceOrderItemDto,
): Promise<ResolvedSaleItem> {
  let type = dto.type;
  let description = dto.description;
  let sku: string | null = null;
  let unitPriceCents = dto.unitPriceCents;
  let unitCostCents = dto.unitCostCents;
  if (dto.catalogItemId) {
    const { rows } = await client.query<Row>(
      'select * from catalog_items where id = $1',
      [dto.catalogItemId],
    );
    const catalogItem = rows[0];
    if (!catalogItem) throw new NotFoundException('catalog item not found');
    if (!catalogItem.is_active) {
      throw new ConflictException({
        message: 'catalog item is inactive',
        code: 'catalog_item_inactive',
      });
    }
    if (type && type !== catalogItem.type) {
      throw new BadRequestException('item type does not match catalog item type');
    }
    type = catalogItem.type as 'product' | 'service';
    description = description ?? (catalogItem.name as string);
    sku = catalogItem.sku as string;
    unitPriceCents = unitPriceCents ?? num(catalogItem.sale_price_cents);
    unitCostCents = unitCostCents ?? num(catalogItem.cost_cents);
  }
  const resolved: ResolvedSaleItem = {
    catalog_item_id: dto.catalogItemId,
    service_order_item_id: null,
    type: type as 'product' | 'service',
    description: description as string,
    sku,
    quantity: dto.quantity,
    unit_price_cents: unitPriceCents ?? 0,
    unit_cost_cents: unitCostCents ?? 0,
    discount_cents: dto.discountCents,
    line_total_cents: 0,
  };
  if (resolved.discount_cents > Math.round(resolved.quantity * resolved.unit_price_cents)) {
    throw new BadRequestException('item discountCents exceeds line total');
  }
  resolved.line_total_cents = lineTotalCents({
    type: resolved.type,
    quantity: resolved.quantity,
    unitPriceCents: resolved.unit_price_cents,
    discountCents: resolved.discount_cents,
  });
  return resolved;
}

async function saleDetail(client: PoolClient, id: string): Promise<Row> {
  const { rows } = await client.query<Row>('select * from sales where id = $1', [id]);
  if (!rows[0]) throw new NotFoundException('sale not found');
  const { rows: items } = await client.query<Row>(
    'select * from sale_items where sale_id = $1 order by created_at, id',
    [id],
  );
  const { rows: payments } = await client.query<Row>(
    'select * from sale_payments where sale_id = $1 order by created_at, id',
    [id],
  );
  const { rows: entries } = await client.query<Row>(
    'select * from financial_entries where sale_id = $1 order by created_at, id',
    [id],
  );
  return {
    ...mapSale(rows[0]),
    items: items.map(mapSaleItem),
    payments: payments.map(mapPayment),
    financial_entries: entries.map(mapEntry),
  };
}

@Controller('sales')
export class SalesController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const filters: Record<string, string | null> = {
      customerId: query.customerId?.trim() || null,
      cashRegisterId: query.cashRegisterId?.trim() || null,
      serviceOrderId: query.serviceOrderId?.trim() || null,
    };
    for (const [field, value] of Object.entries(filters)) {
      if (value) assertUuid(value, field);
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from sales
         where ($1::uuid is null or customer_id = $1)
           and ($2::uuid is null or cash_register_id = $2)
           and ($3::uuid is null or service_order_id = $3)
         order by created_at desc, id desc limit $4 offset $5`,
        [filters.customerId, filters.cashRegisterId, filters.serviceOrderId, limit, offset],
      );
      return rows.map(mapSale);
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), (client) => saleDetail(client, id));
  }

  /**
   * Venda atomica e idempotente: exige caixa aberto + Idempotency-Key.
   * Pagamentos somam no maximo o total; a vista (cash/pix/cartao/transferencia)
   * gera receivable baixado e cash entra no caixa; boleto + saldo nao pago
   * viram um unico receivable pendente (vencimento informado ou +30 dias).
   * Produto de catalogo gera stock_movement venda_pdv (nunca vende reservado);
   * na importacao de OS, quantidade ja baixada via baixa_os nao baixa de novo.
   */
  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('sale', 'sales')
  async create(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    const key = idempotencyKey?.trim();
    if (!key || key.length > 200) {
      throw new BadRequestException({
        message: 'Idempotency-Key header is required',
        code: 'idempotency_key_required',
      });
    }
    const dto = parseCreateSale(asBody(rawBody));
    assertBranchScope(user, dto.branchId);
    const hash = requestHash(dto);
    try {
      return await this.db.withTenant(ctx(user), (client) =>
        this.createInTransaction(client, user, dto, key, hash),
      );
    } catch (error) {
      // Corrida com a mesma chave: a transacao perdedora bate no unique;
      // relê a venda vencedora e aplica a mesma regra replay/conflito.
      if (isUniqueViolation(error, 'sales_tenant_idempotency_unique')) {
        return this.db.withTenant(ctx(user), async (client) => {
          const existing = await this.findByIdempotencyKey(client, key);
          if (!existing) throw error;
          return this.replayOrConflict(client, existing, hash);
        });
      }
      if (isUniqueViolation(error, 'sales_service_order_unique')) {
        throw new ConflictException({
          message: 'service order already has a sale',
          code: 'service_order_already_sold',
        });
      }
      throw error;
    }
  }

  private async findByIdempotencyKey(client: PoolClient, key: string): Promise<Row | null> {
    const { rows } = await client.query<Row>(
      'select * from sales where idempotency_key = $1',
      [key],
    );
    return rows[0] ?? null;
  }

  private async replayOrConflict(client: PoolClient, existing: Row, hash: string): Promise<Row> {
    if (existing.request_hash !== hash) {
      throw new ConflictException({
        message: 'Idempotency-Key already used with a different payload',
        code: 'idempotency_conflict',
      });
    }
    return { ...(await saleDetail(client, existing.id as string)), idempotent_replay: true };
  }

  private async createInTransaction(
    client: PoolClient,
    user: AuthUser,
    dto: CreateSaleDto,
    key: string,
    hash: string,
  ): Promise<Row> {
    const existing = await this.findByIdempotencyKey(client, key);
    if (existing) return this.replayOrConflict(client, existing, hash);

    // Caixa aberto obrigatorio: informado ou o aberto da filial.
    let register: Row;
    if (dto.cashRegisterId) {
      register = await lockRegister(client, dto.cashRegisterId);
      assertOpen(register);
    } else {
      const branchId = dto.branchId ?? user.branchId;
      const { rows } = await client.query<Row>(
        `select * from cash_registers
         where status = 'open' and branch_id is not distinct from $1 for update`,
        [branchId],
      );
      if (!rows[0]) {
        throw new ConflictException({
          message: 'no open cash register for this branch',
          code: 'cash_register_not_open',
        });
      }
      register = rows[0];
    }
    const branchId = register.branch_id as string | null;
    assertBranchScope(user, branchId);
    if (dto.branchId && dto.branchId !== branchId) {
      throw new BadRequestException('branchId does not match cash register branch');
    }

    // Itens: direto do DTO ou importados da OS (pecas + servicos + total).
    let customerId = dto.customerId;
    let items: ResolvedSaleItem[];
    const alreadyLowered = new Map<string, number>();
    if (dto.serviceOrderId) {
      const { rows: orders } = await client.query<Row>(
        'select * from service_orders where id = $1 for update',
        [dto.serviceOrderId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundException('service order not found');
      if (order.status === 'cancelada') {
        throw new ConflictException({
          message: 'canceled service order cannot be sold',
          code: 'service_order_canceled',
        });
      }
      const { rows: sold } = await client.query(
        "select id from sales where service_order_id = $1 and status <> 'canceled' limit 1",
        [dto.serviceOrderId],
      );
      if (sold[0]) {
        throw new ConflictException({
          message: 'service order already has a sale',
          code: 'service_order_already_sold',
        });
      }
      if (customerId && customerId !== order.customer_id) {
        throw new BadRequestException('customerId does not match service order customer');
      }
      customerId = order.customer_id as string;
      const { rows: orderItems } = await client.query<Row>(
        'select * from service_order_items where service_order_id = $1 order by created_at, id',
        [dto.serviceOrderId],
      );
      if (!orderItems.length) {
        throw new BadRequestException('service order has no items to import');
      }
      items = orderItems.map((row) => ({
        catalog_item_id: row.catalog_item_id as string | null,
        service_order_item_id: row.id as string,
        type: row.type as 'product' | 'service',
        description: row.description as string,
        sku: row.sku as string | null,
        quantity: num(row.quantity),
        unit_price_cents: num(row.unit_price_cents),
        unit_cost_cents: num(row.unit_cost_cents),
        discount_cents: num(row.discount_cents),
        line_total_cents: num(row.line_total_cents),
      }));
      // Peca ja baixada na OS (baixa_os referenciando a OS) nao baixa de novo.
      const { rows: lowered } = await client.query<Row>(
        `select catalog_item_id, sum(-quantity_delta) as quantity
         from stock_movements
         where type = 'baixa_os' and reference_type = 'service_order'
           and reference_id = $1
         group by catalog_item_id`,
        [dto.serviceOrderId],
      );
      for (const row of lowered) {
        alreadyLowered.set(row.catalog_item_id as string, num(row.quantity));
      }
    } else {
      await ensureCustomer(client, customerId);
      items = [];
      for (const itemDto of dto.items) items.push(await resolveSaleItem(client, itemDto));
    }

    const partsTotal = items
      .filter((item) => item.type === 'product')
      .reduce((sum, item) => sum + item.line_total_cents, 0);
    const servicesTotal = items
      .filter((item) => item.type === 'service')
      .reduce((sum, item) => sum + item.line_total_cents, 0);
    const subtotal = partsTotal + servicesTotal;
    if (dto.discountCents > subtotal) {
      throw new BadRequestException('discountCents exceeds subtotal');
    }
    const total = subtotal - dto.discountCents;
    const split = splitPayments(total, dto.payments);
    if (split.paidCents > total) {
      throw new BadRequestException({
        message: 'payments exceed sale total',
        code: 'payments_exceed_total',
        total_cents: total,
        payments_cents: split.paidCents,
      });
    }

    // Estoque: agrega por item, lock FOR UPDATE em ordem de id (sem deadlock),
    // disponivel = fisico - reservado (padrao F3).
    const stockNeeds = new Map<string, number>();
    for (const item of items) {
      if (item.type !== 'product' || !item.catalog_item_id) continue;
      stockNeeds.set(
        item.catalog_item_id,
        round3((stockNeeds.get(item.catalog_item_id) ?? 0) + item.quantity),
      );
    }
    for (const [itemId, quantity] of stockNeeds) {
      const remainder = round3(quantity - (alreadyLowered.get(itemId) ?? 0));
      if (remainder <= 0) stockNeeds.delete(itemId);
      else stockNeeds.set(itemId, remainder);
    }
    for (const itemId of [...stockNeeds.keys()].sort()) {
      const { rows: catalogRows } = await client.query<Row>(
        'select * from catalog_items where id = $1 for update',
        [itemId],
      );
      if (!catalogRows[0]) throw new NotFoundException('catalog item not found');
      const { rows: balances } = await client.query<Row>(
        `select coalesce(sum(quantity_delta), 0) as stock_quantity,
                coalesce(sum(reserved_delta), 0) as reserved_quantity
         from stock_movements where catalog_item_id = $1`,
        [itemId],
      );
      const stock = round3(num(balances[0].stock_quantity));
      const reserved = round3(num(balances[0].reserved_quantity));
      const available = round3(stock - reserved);
      const requested = stockNeeds.get(itemId) as number;
      if (requested > available) {
        throw new ConflictException({
          message: 'insufficient stock for this sale',
          code: 'insufficient_stock',
          catalog_item_id: itemId,
          stock_quantity: stock,
          reserved_quantity: reserved,
          available_quantity: available,
          requested_quantity: requested,
        });
      }
    }

    const { rows: sequences } = await client.query<Row>(
      `insert into sale_sequences (tenant_id, last_code) values ($1, 1)
       on conflict (tenant_id) do update set last_code = sale_sequences.last_code + 1
       returning last_code`,
      [user.tenantId],
    );
    const code = num(sequences[0].last_code);
    const { rows: sales } = await client.query<Row>(
      `insert into sales
         (tenant_id, branch_id, cash_register_id, customer_id, service_order_id,
          code, parts_total_cents, services_total_cents, subtotal_cents,
          discount_cents, total_cents, notes, seller_id, idempotency_key, request_hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       returning *`,
      [
        user.tenantId, branchId, register.id, customerId, dto.serviceOrderId,
        code, partsTotal, servicesTotal, subtotal, dto.discountCents, total,
        dto.notes, user.userId, key, hash,
      ],
    );
    const sale = sales[0];

    for (const item of items) {
      await client.query(
        `insert into sale_items
           (tenant_id, sale_id, catalog_item_id, service_order_item_id, type,
            description, sku, quantity, unit_price_cents, unit_cost_cents,
            discount_cents, line_total_cents)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          user.tenantId, sale.id, item.catalog_item_id, item.service_order_item_id,
          item.type, item.description, item.sku, item.quantity,
          item.unit_price_cents, item.unit_cost_cents, item.discount_cents,
          item.line_total_cents,
        ],
      );
    }
    for (const payment of dto.payments) {
      await client.query(
        `insert into sale_payments
           (tenant_id, sale_id, method, amount_cents, installments, due_date)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          user.tenantId, sale.id, payment.method, payment.amountCents,
          payment.installments, payment.dueDate,
        ],
      );
    }
    for (const [itemId, quantity] of stockNeeds) {
      await client.query(
        `insert into stock_movements
           (tenant_id, catalog_item_id, branch_id, actor_user_id, type,
            quantity_delta, reserved_delta, reference_type, reference_id)
         values ($1, $2, $3, $4, 'venda_pdv', $5, 0, 'sale', $6)`,
        [user.tenantId, itemId, branchId, user.userId, -quantity, sale.id],
      );
    }
    if (split.cashCents > 0) {
      await insertCashMovement(
        client, user, register.id as string, 'venda_dinheiro', split.cashCents,
        'sale', sale.id as string, `Venda #${code}`,
      );
    }
    // Financeiro: a vista baixado por pagamento; a prazo num receivable unico.
    for (const payment of dto.payments) {
      if (!SETTLED_METHODS.includes(payment.method)) continue;
      await client.query(
        `insert into financial_entries
           (tenant_id, branch_id, customer_id, sale_id, type, origin, status,
            description, category, amount_cents, paid_amount_cents, due_date, paid_at, created_by)
         values ($1, $2, $3, $4, 'receivable', 'sale', 'paid', $5, 'venda_a_vista', $6, $6,
                 current_date, now(), $7)`,
        [
          user.tenantId, branchId, customerId, sale.id,
          `Venda #${code} (${payment.method})`, payment.amountCents, user.userId,
        ],
      );
    }
    if (split.pendingCents > 0) {
      const boletoDue = dto.payments.find((payment) => payment.method === 'boleto')?.dueDate;
      await client.query(
        `insert into financial_entries
           (tenant_id, branch_id, customer_id, sale_id, type, origin, status,
            description, category, amount_cents, due_date, created_by)
         values ($1, $2, $3, $4, 'receivable', 'sale', 'pending', $5, 'venda_a_prazo', $6,
                 coalesce($7::date, current_date + 30), $8)`,
        [
          user.tenantId, branchId, customerId, sale.id,
          `Venda #${code} (a prazo)`, split.pendingCents,
          dto.receivableDueDate ?? boletoDue ?? null, user.userId,
        ],
      );
    }
    return { ...(await saleDetail(client, sale.id as string)), idempotent_replay: false };
  }

  /**
   * PATCH editavel auditado (manager/admin): customer/notes livres;
   * discountCents recalcula o total e ajusta o receivable pendente da venda
   * na mesma transacao. Nao pode reduzir o total abaixo do ja recebido a
   * vista nem abaixo do ja baixado no receivable pendente.
   */
  @Patch(':id')
  @Roles(...MANAGER_ROLES)
  @Audit('sale', 'sales')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseUpdateSale(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        'select * from sales where id = $1 for update',
        [id],
      );
      const sale = rows[0];
      if (!sale) throw new NotFoundException('sale not found');
      if (sale.status === 'canceled') {
        throw new ConflictException({ message: 'sale is canceled', code: 'sale_canceled' });
      }
      if (dto.fields.customer_id !== undefined) {
        await ensureCustomer(client, dto.fields.customer_id as string | null);
      }

      let discount = num(sale.discount_cents);
      let total = num(sale.total_cents);
      if (dto.discountCents !== undefined && dto.discountCents !== discount) {
        discount = dto.discountCents;
        total = num(sale.subtotal_cents) - discount;
        if (total < 0) throw new BadRequestException('discountCents exceeds subtotal');
        const { rows: payments } = await client.query<Row>(
          'select method, amount_cents from sale_payments where sale_id = $1',
          [id],
        );
        const settled = payments
          .filter((row) => SETTLED_METHODS.includes(row.method as never))
          .reduce((sum, row) => sum + num(row.amount_cents), 0);
        const pendingTarget = total - settled;
        if (pendingTarget < 0) {
          throw new ConflictException({
            message: 'discount would make total lower than amount already settled',
            code: 'discount_below_settled',
            settled_cents: settled,
          });
        }
        const { rows: entries } = await client.query<Row>(
          `select * from financial_entries
           where sale_id = $1 and origin = 'sale' and category = 'venda_a_prazo'
             and status <> 'canceled'
           order by created_at, id for update`,
          [id],
        );
        const entry = entries[0];
        if (pendingTarget === 0) {
          if (entry && num(entry.paid_amount_cents) > 0) {
            throw new ConflictException({
              message: 'pending receivable already partially paid',
              code: 'receivable_partially_paid',
            });
          }
          if (entry) {
            await client.query(
              "update financial_entries set status = 'canceled', updated_at = now() where id = $1",
              [entry.id],
            );
          }
        } else if (entry) {
          const paidAmount = num(entry.paid_amount_cents);
          if (pendingTarget < paidAmount) {
            throw new ConflictException({
              message: 'discount would make receivable lower than amount already paid',
              code: 'discount_below_paid',
              paid_amount_cents: paidAmount,
            });
          }
          const status =
            paidAmount === 0 ? 'pending' : paidAmount === pendingTarget ? 'paid' : 'partial';
          await client.query(
            `update financial_entries
             set amount_cents = $2, status = $3,
                 paid_at = case when $3 = 'paid' then coalesce(paid_at, now()) else null end,
                 updated_at = now()
             where id = $1`,
            [entry.id, pendingTarget, status],
          );
        } else {
          await client.query(
            `insert into financial_entries
               (tenant_id, branch_id, customer_id, sale_id, type, origin, status,
                description, category, amount_cents, due_date, created_by)
             values ($1, $2, $3, $4, 'receivable', 'sale', 'pending', $5, 'venda_a_prazo', $6,
                     current_date + 30, $7)`,
            [
              user.tenantId, sale.branch_id,
              dto.fields.customer_id !== undefined
                ? dto.fields.customer_id
                : sale.customer_id,
              id, `Venda #${num(sale.code)} (a prazo)`, pendingTarget, user.userId,
            ],
          );
        }
      }

      await client.query(
        `update sales
         set customer_id = $2, notes = $3, discount_cents = $4,
             total_cents = $5, updated_at = now()
         where id = $1`,
        [
          id,
          dto.fields.customer_id !== undefined ? dto.fields.customer_id : sale.customer_id,
          dto.fields.notes !== undefined ? dto.fields.notes : sale.notes,
          discount,
          total,
        ],
      );
      return saleDetail(client, id);
    });
  }
}
