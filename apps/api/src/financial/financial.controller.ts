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
  parsePagination,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';
import {
  FINANCIAL_ORIGINS,
  FINANCIAL_STATUSES,
  FINANCIAL_TYPES,
  parseCreateFinancialEntry,
  parsePayFinancialEntry,
  parseUpdateFinancialEntry,
} from './financial.dto';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const WRITE_ROLES: Role[] = ['admin', 'manager', 'attendant'];
const MANAGER_ROLES: Role[] = ['admin', 'manager'];

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

function mapEntry(row: Row): Row {
  const amount = Number(row.amount_cents);
  const paid = Number(row.paid_amount_cents);
  return {
    ...row,
    amount_cents: amount,
    paid_amount_cents: paid,
    balance_cents: amount - paid,
  };
}

async function ensureRef(
  client: PoolClient,
  table: string,
  id: string | null,
  label: string,
): Promise<void> {
  if (!id) return;
  const { rows } = await client.query(`select id from ${table} where id = $1`, [id]);
  if (!rows[0]) throw new NotFoundException(`${label} not found`);
}

async function lockEntry(client: PoolClient, id: string): Promise<Row> {
  const { rows } = await client.query<Row>(
    'select * from financial_entries where id = $1 for update',
    [id],
  );
  if (!rows[0]) throw new NotFoundException('financial entry not found');
  return rows[0];
}

@Controller('financial-entries')
export class FinancialEntriesController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const type = query.type?.trim() || null;
    if (type && !FINANCIAL_TYPES.includes(type as never)) {
      throw new BadRequestException(`type must be one of: ${FINANCIAL_TYPES.join(', ')}`);
    }
    const status = query.status?.trim() || null;
    if (status && !FINANCIAL_STATUSES.includes(status as never)) {
      throw new BadRequestException(`status must be one of: ${FINANCIAL_STATUSES.join(', ')}`);
    }
    const origin = query.origin?.trim() || null;
    if (origin && !FINANCIAL_ORIGINS.includes(origin as never)) {
      throw new BadRequestException(`origin must be one of: ${FINANCIAL_ORIGINS.join(', ')}`);
    }
    const customerId = query.customerId?.trim() || null;
    if (customerId) assertUuid(customerId, 'customerId');
    const saleId = query.saleId?.trim() || null;
    if (saleId) assertUuid(saleId, 'saleId');
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from financial_entries
         where ($1::text is null or type = $1)
           and ($2::text is null or status = $2)
           and ($3::text is null or origin = $3)
           and ($4::uuid is null or customer_id = $4)
           and ($5::uuid is null or sale_id = $5)
         order by due_date nulls last, created_at desc limit $6 offset $7`,
        [type, status, origin, customerId, saleId, limit, offset],
      );
      return rows.map(mapEntry);
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('financial_entry', 'financial_entries')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const dto = parseCreateFinancialEntry(asBody(rawBody));
    if (user.branchId && dto.branchId && dto.branchId !== user.branchId) {
      throw new ForbiddenException('branch mismatch');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      await ensureRef(client, 'branches', dto.branchId, 'branch');
      await ensureRef(client, 'customers', dto.customerId, 'customer');
      await ensureRef(client, 'sales', dto.saleId, 'sale');
      await ensureRef(client, 'service_orders', dto.serviceOrderId, 'service order');
      const { rows } = await client.query<Row>(
        `insert into financial_entries
           (tenant_id, branch_id, customer_id, sale_id, service_order_id,
            type, origin, description, category, amount_cents, due_date,
            notes, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         returning *`,
        [
          user.tenantId, dto.branchId ?? user.branchId, dto.customerId, dto.saleId,
          dto.serviceOrderId, dto.type, dto.origin, dto.description, dto.category,
          dto.amountCents, dto.dueDate, dto.notes, user.userId,
        ],
      );
      return mapEntry(rows[0]);
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        'select * from financial_entries where id = $1',
        [id],
      );
      if (!rows[0]) throw new NotFoundException('financial entry not found');
      return mapEntry(rows[0]);
    });
  }

  /**
   * PATCH auditado (manager/admin): amountCents nunca abaixo do ja baixado
   * (status recalculado); status so canceled/pending (reativar exige
   * paid_amount = 0; paid nao cancela).
   */
  @Patch(':id')
  @Roles(...MANAGER_ROLES)
  @Audit('financial_entry', 'financial_entries')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseUpdateFinancialEntry(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const entry = await lockEntry(client, id);
      const paidAmount = Number(entry.paid_amount_cents);
      const fields = { ...dto.fields };
      if (fields.customer_id !== undefined) {
        await ensureRef(client, 'customers', fields.customer_id as string | null, 'customer');
      }
      if (dto.amountCents !== undefined) {
        if (entry.status === 'canceled') {
          throw new ConflictException({
            message: 'canceled entry cannot be edited',
            code: 'financial_entry_canceled',
          });
        }
        if (dto.amountCents < paidAmount) {
          throw new ConflictException({
            message: 'amountCents is lower than amount already paid',
            code: 'amount_below_paid',
            paid_amount_cents: paidAmount,
          });
        }
        fields.amount_cents = dto.amountCents;
        fields.status =
          paidAmount === 0 ? 'pending' : paidAmount === dto.amountCents ? 'paid' : 'partial';
      }
      if (dto.status === 'canceled') {
        if (entry.status === 'paid') {
          throw new ConflictException({
            message: 'paid entry cannot be canceled',
            code: 'financial_entry_paid',
          });
        }
        fields.status = 'canceled';
      } else if (dto.status === 'pending') {
        if (paidAmount > 0) {
          throw new ConflictException({
            message: 'entry with payments cannot return to pending',
            code: 'financial_entry_partially_paid',
          });
        }
        fields.status = 'pending';
      }
      const { sql, params } = buildUpdate('financial_entries', id, fields);
      const { rows } = await client.query<Row>(sql, params);
      return mapEntry(rows[0]);
    });
  }

  /** DELETE = cancela (soft, historico preservado); paid nao cancela. */
  @Delete(':id')
  @HttpCode(204)
  @Roles(...MANAGER_ROLES)
  @Audit('financial_entry', 'financial_entries')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    assertUuid(id);
    await this.db.withTenant(ctx(user), async (client) => {
      const entry = await lockEntry(client, id);
      if (entry.status === 'paid') {
        throw new ConflictException({
          message: 'paid entry cannot be canceled',
          code: 'financial_entry_paid',
        });
      }
      await client.query(
        "update financial_entries set status = 'canceled', updated_at = now() where id = $1",
        [id],
      );
    });
  }

  /**
   * Baixa parcial ou total: pending -> partial -> paid, nunca acima do
   * saldo; canceled/paid nao aceitam baixa. Com cashRegisterId, a baixa
   * entra (receivable) ou sai (payable) em especie no caixa aberto.
   */
  @Post(':id/pay')
  @Roles(...WRITE_ROLES)
  @Audit('financial_entry', 'financial_entries')
  pay(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parsePayFinancialEntry(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const entry = await lockEntry(client, id);
      if (entry.status === 'canceled') {
        throw new ConflictException({
          message: 'canceled entry cannot be paid',
          code: 'financial_entry_canceled',
        });
      }
      const amount = Number(entry.amount_cents);
      const paidAmount = Number(entry.paid_amount_cents);
      const balance = amount - paidAmount;
      if (balance <= 0) {
        throw new ConflictException({
          message: 'financial entry already paid',
          code: 'financial_entry_paid',
        });
      }
      if (dto.amountCents > balance) {
        throw new ConflictException({
          message: 'payment exceeds entry balance',
          code: 'overpayment',
          balance_cents: balance,
          requested_cents: dto.amountCents,
        });
      }
      if (dto.cashRegisterId) {
        const { rows: registers } = await client.query<Row>(
          'select * from cash_registers where id = $1 for update',
          [dto.cashRegisterId],
        );
        const register = registers[0];
        if (!register) throw new NotFoundException('cash register not found');
        if (register.status !== 'open') {
          throw new ConflictException({
            message: 'cash register is closed',
            code: 'cash_register_closed',
          });
        }
        const isReceivable = entry.type === 'receivable';
        if (!isReceivable) {
          const { rows: sums } = await client.query<Row>(
            'select coalesce(sum(amount_cents), 0) as balance from cash_movements where cash_register_id = $1',
            [dto.cashRegisterId],
          );
          if (dto.amountCents > Number(sums[0].balance)) {
            throw new ConflictException({
              message: 'payment exceeds cash balance',
              code: 'insufficient_cash',
              balance_cents: Number(sums[0].balance),
            });
          }
        }
        await client.query(
          `insert into cash_movements
             (tenant_id, cash_register_id, actor_user_id, type, amount_cents,
              reference_type, reference_id, notes)
           values ($1, $2, $3, $4, $5, 'financial_entry', $6, $7)`,
          [
            user.tenantId, dto.cashRegisterId, user.userId,
            isReceivable ? 'recebimento' : 'pagamento',
            isReceivable ? dto.amountCents : -dto.amountCents,
            id, dto.notes,
          ],
        );
      }
      const nextPaid = paidAmount + dto.amountCents;
      const status = nextPaid === amount ? 'paid' : 'partial';
      const { rows } = await client.query<Row>(
        `update financial_entries
         set paid_amount_cents = $2, status = $3,
             paid_at = case when $3 = 'paid' then now() else paid_at end,
             notes = coalesce($4, notes), updated_at = now()
         where id = $1 returning *`,
        [id, nextPaid, status, dto.notes],
      );
      return mapEntry(rows[0]);
    });
  }
}
