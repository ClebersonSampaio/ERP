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
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Audit } from '../audit/audit.interceptor';
import type { AuthUser, Role } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import {
  asBody,
  assertUuid,
  buildUpdate,
  normalizeSerial,
  optInt,
  optNumber,
  optString,
  parsePagination,
} from '../common/validation';
import { clientIp, type HttpRequestLike } from '../common/client-ip';
import { DatabaseService } from '../db/database.service';
import { checklistOf, loadTenantSettings } from '../settings/tenant-settings';
import { presignS3Url, s3ConfigFromEnv } from './s3-presign';
import {
  calculateTotals,
  canTransition,
  lineTotalCents,
  SERVICE_ORDER_STATUSES,
  STATUS_TRANSITIONS,
  type ServiceOrderStatus,
} from './service-orders.domain';
import {
  parseApprove,
  parseCreateServiceOrder,
  parseItem,
  parsePresignUpload,
  parseUpdateServiceOrder,
  parseUpdateStatus,
  type ServiceOrderItemDto,
} from './service-orders.dto';

const READ_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];
const WRITE_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];
const DELETE_ROLES: Role[] = ['admin', 'manager'];
const COMMISSION_ROLES: Role[] = ['admin', 'manager'];
const CLOSED_STATUSES: ServiceOrderStatus[] = ['entregue', 'cancelada'];

type Row = Record<string, unknown>;

const ctx = (user: AuthUser) => ({
  tenantId: user.tenantId,
  branchId: user.branchId,
  userId: user.userId,
});

const ORDER_SELECT = `
  select so.*, c.name as customer_name,
         a.serial_number as asset_serial_number, a.brand as asset_brand,
         a.model as asset_model, u.name as technician_name
  from service_orders so
  join customers c on c.tenant_id = so.tenant_id and c.id = so.customer_id
  left join assets a on a.tenant_id = so.tenant_id and a.id = so.asset_id
  left join users u on u.tenant_id = so.tenant_id and u.id = so.technician_id`;

/** pg devolve bigint/numeric como string; a API expoe numeros. */
function mapOrder(row: Row): Row {
  return {
    ...row,
    code: Number(row.code),
    parts_total_cents: Number(row.parts_total_cents),
    services_total_cents: Number(row.services_total_cents),
    total_cents: Number(row.total_cents),
    commission_rate_bps: Number(row.commission_rate_bps),
    commission_cents: Number(row.commission_cents),
    warranty_days: Number(row.warranty_days),
  };
}

function mapItem(row: Row): Row {
  return {
    ...row,
    quantity: Number(row.quantity),
    unit_price_cents: Number(row.unit_price_cents),
    unit_cost_cents: Number(row.unit_cost_cents),
    discount_cents: Number(row.discount_cents),
    line_total_cents: Number(row.line_total_cents),
  };
}

function mapAttachment(row: Row): Row {
  // inline_data (assinatura do portal, F8) so sai via download-url.
  const rest = { ...row };
  delete rest.inline_data;
  return {
    ...rest,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
  };
}

async function fetchOrder(client: PoolClient, id: string): Promise<Row | null> {
  const { rows } = await client.query<Row>(`${ORDER_SELECT} where so.id = $1`, [id]);
  return rows[0] ? mapOrder(rows[0]) : null;
}

async function lockOrder(client: PoolClient, id: string): Promise<Row> {
  const { rows } = await client.query<Row>(
    'select * from service_orders where id = $1 for update',
    [id],
  );
  if (!rows[0]) throw new NotFoundException('service order not found');
  return rows[0];
}

function assertOpen(order: Row): void {
  if (CLOSED_STATUSES.includes(order.status as ServiceOrderStatus)) {
    throw new ConflictException({
      message: `service order is ${order.status as string} and cannot be changed`,
      code: 'service_order_closed',
      status: order.status,
    });
  }
}

async function ensureCustomer(client: PoolClient, customerId: string): Promise<void> {
  const { rows } = await client.query<{ is_active: boolean }>(
    'select is_active from customers where id = $1',
    [customerId],
  );
  if (!rows[0]) throw new NotFoundException('customer not found');
  if (!rows[0].is_active) throw new BadRequestException('customer is inactive');
}

/**
 * Vinculos da OS: local e equipamento precisam ser do cliente (filtro de
 * assets por customer_id tambem e imposto pela FK composta da migration).
 */
async function ensureRelations(
  client: PoolClient,
  customerId: string,
  serviceLocationId: string | null,
  assetId: string | null,
): Promise<void> {
  if (serviceLocationId) {
    const { rows } = await client.query(
      'select id from service_locations where id = $1 and customer_id = $2',
      [serviceLocationId, customerId],
    );
    if (!rows[0]) {
      throw new BadRequestException('serviceLocationId does not belong to this customer');
    }
  }
  if (assetId) {
    const { rows } = await client.query<{ status: string }>(
      'select status from assets where id = $1 and customer_id = $2',
      [assetId, customerId],
    );
    if (!rows[0]) throw new BadRequestException('assetId does not belong to this customer');
    if (rows[0].status === 'retired') throw new BadRequestException('asset is retired');
  }
}

async function ensureTechnician(
  client: PoolClient,
  technicianId: string | null,
  branchId: string | null,
): Promise<void> {
  if (!technicianId) return;
  const { rows } = await client.query(
    `select u.id from users u
     join user_roles r on r.tenant_id = u.tenant_id and r.user_id = u.id
       and r.role = 'technician'
       and (r.branch_id is null or $2::uuid is null or r.branch_id = $2)
     where u.id = $1 and u.is_active limit 1`,
    [technicianId, branchId],
  );
  if (!rows[0]) {
    throw new BadRequestException('technicianId must be an active user with technician role');
  }
}

async function ensureBranch(client: PoolClient, branchId: string | null): Promise<void> {
  if (!branchId) return;
  const { rows } = await client.query('select id from branches where id = $1', [branchId]);
  if (!rows[0]) throw new NotFoundException('branch not found');
}

async function ensureParent(
  client: PoolClient,
  parentId: string | null,
  customerId: string,
  assetId: string | null,
  selfId?: string,
): Promise<void> {
  if (!parentId) return;
  if (selfId && parentId === selfId) {
    throw new BadRequestException('parentServiceOrderId cannot be the service order itself');
  }
  const { rows } = await client.query<{ customer_id: string; asset_id: string | null }>(
    'select customer_id, asset_id from service_orders where id = $1',
    [parentId],
  );
  if (!rows[0]) throw new NotFoundException('parent service order not found');
  if (rows[0].customer_id !== customerId) {
    throw new BadRequestException('parentServiceOrderId belongs to another customer');
  }
  if (assetId && rows[0].asset_id && rows[0].asset_id !== assetId) {
    throw new BadRequestException('parentServiceOrderId is for another asset');
  }
}

/**
 * Garantia ativa: ultima OS concluida/entregue do mesmo equipamento cujo
 * warranty_until ainda nao venceu. Retorno dentro do prazo vincula a mae.
 */
async function findActiveWarranty(
  client: PoolClient,
  assetId: string | null,
  excludeOrderId?: string,
): Promise<Row | null> {
  if (!assetId) return null;
  const { rows } = await client.query<Row>(
    `select id, code, status, completed_at, warranty_until, technician_id
     from service_orders
     where asset_id = $1
       and status in ('concluida', 'entregue')
       and warranty_until is not null and warranty_until >= now()
       and ($2::uuid is null or id <> $2)
     order by warranty_until desc, completed_at desc limit 1`,
    [assetId, excludeOrderId ?? null],
  );
  if (!rows[0]) return null;
  return {
    active: true,
    parent_service_order_id: rows[0].id,
    parent_code: Number(rows[0].code),
    parent_status: rows[0].status,
    completed_at: rows[0].completed_at,
    warranty_until: rows[0].warranty_until,
  };
}

interface ResolvedItem {
  catalog_item_id: string | null;
  type: 'product' | 'service';
  description: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  unit_cost_cents: number;
  discount_cents: number;
  line_total_cents: number;
}

/** Item com catalogo herda tipo/descricao/precos (snapshot); DTO pode sobrescrever preco. */
async function resolveItem(client: PoolClient, dto: ServiceOrderItemDto): Promise<ResolvedItem> {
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
    unitPriceCents = unitPriceCents ?? Number(catalogItem.sale_price_cents);
    unitCostCents = unitCostCents ?? Number(catalogItem.cost_cents);
  }
  const resolved: ResolvedItem = {
    catalog_item_id: dto.catalogItemId,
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

async function insertItems(
  client: PoolClient,
  tenantId: string,
  orderId: string,
  dtos: ServiceOrderItemDto[],
): Promise<Row[]> {
  const inserted: Row[] = [];
  for (const dto of dtos) {
    const item = await resolveItem(client, dto);
    const { rows } = await client.query<Row>(
      `insert into service_order_items
         (tenant_id, service_order_id, catalog_item_id, type, description, sku,
          quantity, unit_price_cents, unit_cost_cents, discount_cents, line_total_cents)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
      [
        tenantId,
        orderId,
        item.catalog_item_id,
        item.type,
        item.description,
        item.sku,
        item.quantity,
        item.unit_price_cents,
        item.unit_cost_cents,
        item.discount_cents,
        item.line_total_cents,
      ],
    );
    inserted.push(mapItem(rows[0]));
  }
  return inserted;
}

/** Recalcula totais/comissao dos itens e grava na OS (mesma transacao). */
async function recalcTotals(
  client: PoolClient,
  orderId: string,
  commissionRateBps: number,
): Promise<void> {
  const { rows } = await client.query<Row>(
    'select type, quantity, unit_price_cents, discount_cents from service_order_items where service_order_id = $1',
    [orderId],
  );
  const totals = calculateTotals(
    rows.map((row) => ({
      type: row.type as 'product' | 'service',
      quantity: Number(row.quantity),
      unitPriceCents: Number(row.unit_price_cents),
      discountCents: Number(row.discount_cents),
    })),
    commissionRateBps,
  );
  await client.query(
    `update service_orders
     set parts_total_cents = $2, services_total_cents = $3, total_cents = $4,
         commission_rate_bps = $5, commission_cents = $6, updated_at = now()
     where id = $1`,
    [
      orderId,
      totals.partsTotalCents,
      totals.servicesTotalCents,
      totals.totalCents,
      commissionRateBps,
      totals.commissionCents,
    ],
  );
}

async function orderDetail(client: PoolClient, id: string): Promise<Row> {
  const order = await fetchOrder(client, id);
  if (!order) throw new NotFoundException('service order not found');
  const { rows: items } = await client.query<Row>(
    'select * from service_order_items where service_order_id = $1 order by created_at, id',
    [id],
  );
  const { rows: attachments } = await client.query<Row>(
    'select * from service_order_attachments where service_order_id = $1 order by created_at, id',
    [id],
  );
  const warrantyAlert = await findActiveWarranty(
    client,
    (order.asset_id as string | null) ?? null,
    id,
  );
  return {
    ...order,
    items: items.map(mapItem),
    attachments: attachments.map(mapAttachment),
    warranty_alert: warrantyAlert,
  };
}

interface OrderFilters {
  status: ServiceOrderStatus | null;
  technicianId: string | null;
  customerId: string | null;
  serialNumber: string | null;
  branchId: string | null;
  search: string | null;
}

function parseFilters(query: Record<string, string | undefined>): OrderFilters {
  const status = query.status?.trim() || null;
  if (status && !SERVICE_ORDER_STATUSES.includes(status as ServiceOrderStatus)) {
    throw new BadRequestException(
      `status must be one of: ${SERVICE_ORDER_STATUSES.join(', ')}`,
    );
  }
  const uuidFilter = (value: string | undefined, field: string): string | null => {
    const trimmed = value?.trim() || null;
    return trimmed ? assertUuid(trimmed, field) : null;
  };
  const serialRaw = query.serialNumber ?? query.serial_number ?? query.serial;
  return {
    status: status as ServiceOrderStatus | null,
    technicianId: uuidFilter(query.technicianId ?? query.technician_id, 'technicianId'),
    customerId: uuidFilter(query.customerId ?? query.customer_id, 'customerId'),
    serialNumber: serialRaw?.trim() ? normalizeSerial(serialRaw) : null,
    branchId: uuidFilter(query.branchId ?? query.branch_id, 'branchId'),
    search: (query.search ?? query.q)?.trim() || null,
  };
}

const FILTER_WHERE = `
  where ($1::text is null or so.status = $1)
    and ($2::uuid is null or so.technician_id = $2)
    and ($3::uuid is null or so.customer_id = $3)
    and ($4::text is null or a.serial_number = $4)
    and ($5::uuid is null or so.branch_id = $5)
    and ($6::text is null or c.name ilike '%' || $6 || '%'
         or a.serial_number ilike '%' || $6 || '%'
         or so.code::text = $6)`;

const filterParams = (filters: OrderFilters): unknown[] => [
  filters.status,
  filters.technicianId,
  filters.customerId,
  filters.serialNumber,
  filters.branchId,
  filters.search,
];

function assertCommissionRole(user: AuthUser): void {
  if (!user.roles.some((role) => COMMISSION_ROLES.includes(role))) {
    throw new ForbiddenException('commissionRateBps requires admin or manager');
  }
}

@Controller('service-orders')
export class ServiceOrdersController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const filters = parseFilters(query);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `${ORDER_SELECT} ${FILTER_WHERE}
         order by so.opened_at desc, so.code desc limit $7 offset $8`,
        [...filterParams(filters), limit, offset],
      );
      return rows.map(mapOrder);
    });
  }

  /** Kanban agrupado por status (limit = maximo por coluna). */
  @Get('kanban')
  @Roles(...READ_ROLES)
  kanban(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<{ columns: Array<{ status: string; count: number; orders: Row[] }> }> {
    const { limit } = parsePagination(query);
    const filters = parseFilters(query);
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `select * from (
           select ranked.*,
                  row_number() over (
                    partition by ranked.status
                    order by ranked.opened_at desc, ranked.code desc
                  ) as rn,
                  count(*) over (partition by ranked.status) as column_count
           from (${ORDER_SELECT} ${FILTER_WHERE}) ranked
         ) board where rn <= $7
         order by array_position($8::text[], status), opened_at desc, code desc`,
        [...filterParams(filters), limit, [...SERVICE_ORDER_STATUSES]],
      );
      const statuses = filters.status ? [filters.status] : [...SERVICE_ORDER_STATUSES];
      return {
        columns: statuses.map((status) => {
          const columnRows = rows.filter((row) => row.status === status);
          return {
            status,
            count: columnRows.length ? Number(columnRows[0].column_count) : 0,
            orders: columnRows.map((row) => {
              const order = { ...row };
              delete order.rn;
              delete order.column_count;
              return mapOrder(order);
            }),
          };
        }),
      };
    });
  }

  /**
   * Busca reversa por serie p/ abrir OS: equipamento + cliente
   * autopreenchidos, alerta de garantia ativa e historico recente.
   */
  @Get('by-serial/:serial')
  @Roles(...READ_ROLES)
  bySerial(
    @CurrentUser() user: AuthUser,
    @Param('serial') serial: string,
  ): Promise<Row> {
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
      const asset = rows[0].asset;
      const { rows: history } = await client.query<Row>(
        `${ORDER_SELECT} where so.asset_id = $1
         order by so.opened_at desc, so.code desc limit 10`,
        [asset.id],
      );
      return {
        asset,
        customer: rows[0].customer,
        warranty_alert: await findActiveWarranty(client, asset.id as string),
        service_orders: history.map(mapOrder),
      };
    });
  }

  @Post()
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  create(@CurrentUser() user: AuthUser, @Body() rawBody: unknown): Promise<Row> {
    const dto = parseCreateServiceOrder(asBody(rawBody));
    if ((dto.commissionRateBps ?? 0) > 0) assertCommissionRole(user);
    if (user.branchId && dto.branchId && dto.branchId !== user.branchId) {
      throw new ForbiddenException('branch mismatch');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      let customerId = dto.customerId;
      let assetId = dto.assetId;
      let serviceLocationId = dto.serviceLocationId;

      // Abertura por serie: equipamento e cliente vem do cadastro (F2).
      if (dto.serialNumber) {
        const { rows } = await client.query<Row>(
          'select id, customer_id, service_location_id from assets where serial_number = $1',
          [dto.serialNumber],
        );
        if (!rows[0]) throw new NotFoundException('asset not found for this serial_number');
        if (customerId && customerId !== rows[0].customer_id) {
          throw new ConflictException({
            message: 'serial_number belongs to another customer',
            code: 'serial_number_belongs_to_another_customer',
            customer_id: rows[0].customer_id,
            asset_id: rows[0].id,
          });
        }
        if (assetId && assetId !== rows[0].id) {
          throw new BadRequestException('assetId does not match serialNumber');
        }
        customerId = rows[0].customer_id as string;
        assetId = rows[0].id as string;
        serviceLocationId =
          serviceLocationId ?? (rows[0].service_location_id as string | null);
      }
      const finalCustomerId = customerId as string;
      await ensureCustomer(client, finalCustomerId);
      await ensureRelations(client, finalCustomerId, serviceLocationId, assetId);
      const branchId = dto.branchId ?? user.branchId;
      await ensureBranch(client, branchId);
      await ensureTechnician(client, dto.technicianId, branchId);

      const warrantyAlert = await findActiveWarranty(client, assetId);
      const parentId =
        dto.parentServiceOrderId ??
        (warrantyAlert?.parent_service_order_id as string | undefined) ??
        null;
      await ensureParent(client, parentId, finalCustomerId, assetId);

      // F12: defaults do tenant quando o campo nao veio na abertura.
      const settings = await loadTenantSettings(client);
      const checklist = dto.checklist ?? checklistOf(settings);
      const warrantyDays =
        dto.warrantyDays ?? Number(settings?.default_warranty_days ?? 90);
      const commissionRateBps =
        dto.commissionRateBps ?? Number(settings?.default_commission_bps ?? 0);
      const operational = (settings?.operational_settings ?? {}) as Row;
      const serviceOrdersSettings = (operational.service_orders ?? {}) as Row;
      const priority =
        dto.priority ??
        (typeof serviceOrdersSettings.default_priority === 'string'
          ? serviceOrdersSettings.default_priority
          : 'normal');

      // Code sequencial por tenant, atomico sob concorrencia.
      const { rows: sequence } = await client.query<{ last_code: string }>(
        `insert into service_order_sequences (tenant_id, last_code) values ($1, 1)
         on conflict (tenant_id) do update
           set last_code = service_order_sequences.last_code + 1
         returning last_code`,
        [user.tenantId],
      );

      const { rows } = await client.query<Row>(
        `insert into service_orders
           (tenant_id, branch_id, code, customer_id, service_location_id, asset_id,
            technician_id, parent_service_order_id, priority, reported_issue,
            found_issue, technical_report, checklist, warranty_days,
            commission_rate_bps)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         returning id`,
        [
          user.tenantId,
          branchId,
          Number(sequence[0].last_code),
          finalCustomerId,
          serviceLocationId,
          assetId,
          dto.technicianId,
          parentId,
          priority,
          dto.reportedIssue,
          dto.foundIssue,
          dto.technicalReport,
          JSON.stringify(checklist),
          warrantyDays,
          commissionRateBps,
        ],
      );
      const orderId = rows[0].id as string;
      await insertItems(client, user.tenantId, orderId, dto.items);
      await recalcTotals(client, orderId, commissionRateBps);
      const detail = await orderDetail(client, orderId);
      return { ...detail, warranty_alert: warrantyAlert };
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), (client) => orderDetail(client, id));
  }

  @Patch(':id')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseUpdateServiceOrder(asBody(rawBody));
    if (dto.fields.commission_rate_bps !== undefined) assertCommissionRole(user);
    if (
      user.branchId
      && dto.fields.branch_id !== undefined
      && dto.fields.branch_id !== user.branchId
    ) {
      throw new ForbiddenException('branch mismatch');
    }
    if (!Object.keys(dto.fields).length && dto.items === undefined) {
      throw new BadRequestException('no fields to update');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      assertOpen(existing);
      const fields = { ...dto.fields };
      const customerId = (fields.customer_id ?? existing.customer_id) as string;
      // Troca de cliente sem novo vinculo: equipamento/local antigos saem.
      if (fields.customer_id && fields.customer_id !== existing.customer_id) {
        if (!('asset_id' in fields)) fields.asset_id = null;
        if (!('service_location_id' in fields)) fields.service_location_id = null;
        if (!('parent_service_order_id' in fields)) fields.parent_service_order_id = null;
      }
      const assetId = ('asset_id' in fields ? fields.asset_id : existing.asset_id) as
        | string
        | null;
      const serviceLocationId = (
        'service_location_id' in fields
          ? fields.service_location_id
          : existing.service_location_id
      ) as string | null;
      const branchId = ('branch_id' in fields ? fields.branch_id : existing.branch_id) as
        | string
        | null;
      const technicianId = (
        'technician_id' in fields ? fields.technician_id : existing.technician_id
      ) as string | null;
      const parentId = (
        'parent_service_order_id' in fields
          ? fields.parent_service_order_id
          : existing.parent_service_order_id
      ) as string | null;

      await ensureCustomer(client, customerId);
      await ensureRelations(client, customerId, serviceLocationId, assetId);
      await ensureBranch(client, branchId);
      await ensureTechnician(client, technicianId, branchId);
      await ensureParent(client, parentId, customerId, assetId, id);

      if (Object.keys(fields).length) {
        const { sql, params } = buildUpdate('service_orders', id, fields);
        await client.query(sql, params);
      }
      if (dto.items !== undefined) {
        await client.query('delete from service_order_items where service_order_id = $1', [
          id,
        ]);
        await insertItems(client, user.tenantId, id, dto.items);
      }
      const commissionRateBps =
        (fields.commission_rate_bps as number | undefined)
        ?? Number(existing.commission_rate_bps);
      if (dto.items !== undefined || fields.commission_rate_bps !== undefined) {
        await recalcTotals(client, id, commissionRateBps);
      }
      return orderDetail(client, id);
    });
  }

  /** DELETE cancela a OS (historico preservado); terminal nao cancela. */
  @Delete(':id')
  @HttpCode(204)
  @Roles(...DELETE_ROLES)
  @Audit('service_order', 'service_orders')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    assertUuid(id);
    await this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      if (CLOSED_STATUSES.includes(existing.status as ServiceOrderStatus)) {
        throw new ConflictException({
          message: `service order is ${existing.status as string} and cannot be cancelled`,
          code: 'service_order_closed',
          status: existing.status,
        });
      }
      await client.query(
        `update service_orders
         set status = 'cancelada', cancelled_at = now(), updated_at = now()
         where id = $1`,
        [id],
      );
    });
  }

  /** Maquina de estados do Kanban (transicao invalida = 409 + permitidas). */
  @Patch(':id/status')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseUpdateStatus(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      const from = existing.status as ServiceOrderStatus;
      if (!canTransition(from, dto.status)) {
        throw new ConflictException({
          message: `cannot move service order from ${from} to ${dto.status}`,
          code: 'invalid_status_transition',
          from,
          to: dto.status,
          allowed: STATUS_TRANSITIONS[from],
        });
      }
      if (dto.status === 'aprovada' && !existing.approved_at) {
        throw new ConflictException({
          message: 'approval must be recorded via POST /service-orders/:id/approve',
          code: 'approval_required',
          from,
          to: dto.status,
        });
      }
      const technicalReport =
        dto.technicalReport === undefined
          ? (existing.technical_report as string | null)
          : dto.technicalReport;
      if (dto.status === 'concluida' && !technicalReport?.trim()) {
        throw new BadRequestException('technicalReport is required to complete a service order');
      }

      const fields: Record<string, unknown> = { status: dto.status };
      if (dto.foundIssue !== undefined) fields.found_issue = dto.foundIssue;
      if (dto.technicalReport !== undefined) fields.technical_report = dto.technicalReport;
      if (dto.checklist !== undefined) fields.checklist = JSON.stringify(dto.checklist);
      if (dto.warrantyDays !== undefined) fields.warranty_days = dto.warrantyDays;

      const sets = Object.keys(fields).map((column, index) => `${column} = $${index + 2}`);
      const params: unknown[] = [id, ...Object.values(fields)];
      // Carimbos de ciclo de vida por transicao (reabertura limpa os da conclusao).
      if (dto.status === 'concluida' && from !== 'concluida') {
        const warrantyDays = dto.warrantyDays ?? Number(existing.warranty_days);
        params.push(warrantyDays);
        sets.push(
          'completed_at = now()',
          `warranty_until = now() + ($${params.length}::integer * interval '1 day')`,
        );
      }
      if (dto.status === 'em_andamento' && from === 'concluida') {
        sets.push('completed_at = null', 'warranty_until = null', 'delivered_at = null');
      }
      if (dto.status === 'entregue') sets.push('delivered_at = now()');
      if (dto.status === 'cancelada') sets.push('cancelled_at = now()');
      if (dto.status === 'aberta' && from === 'cancelada') sets.push('cancelled_at = null');
      await client.query(
        `update service_orders set ${sets.join(', ')}, updated_at = now() where id = $1`,
        params,
      );
      return orderDetail(client, id);
    });
  }

  /** Aceite do cliente: registra nome/canal/IP e move p/ aprovada. */
  @Post(':id/approve')
  @Roles('admin', 'manager', 'attendant')
  @Audit('service_order', 'service_orders')
  approve(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Req() req: HttpRequestLike,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseApprove(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      if (existing.approved_at) {
        throw new ConflictException({
          message: 'service order already approved',
          code: 'already_approved',
          approved_by_name: existing.approved_by_name,
          approved_at: existing.approved_at,
          approval_channel: existing.approval_channel,
        });
      }
      const from = existing.status as ServiceOrderStatus;
      if (from !== 'aguardando_aprovacao') {
        throw new ConflictException({
          message: `cannot approve service order in status ${from}`,
          code: 'invalid_status_transition',
          from,
          to: 'aprovada',
          allowed: STATUS_TRANSITIONS[from],
        });
      }
      await client.query(
        `update service_orders
         set status = 'aprovada', approved_by_name = $2, approved_at = now(),
             approved_ip = $3::inet, approval_channel = $4, updated_at = now()
         where id = $1`,
        [id, dto.approvedByName, clientIp(req), dto.approvalChannel],
      );
      return orderDetail(client, id);
    });
  }

  @Get(':id/items')
  @Roles(...READ_ROLES)
  listItems(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row[]> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      if (!(await fetchOrder(client, id))) {
        throw new NotFoundException('service order not found');
      }
      const { rows } = await client.query<Row>(
        'select * from service_order_items where service_order_id = $1 order by created_at, id',
        [id],
      );
      return rows.map(mapItem);
    });
  }

  @Post(':id/items')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  addItem(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parseItem(asBody(rawBody));
    return this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      assertOpen(existing);
      const [item] = await insertItems(client, user.tenantId, id, [dto]);
      await recalcTotals(client, id, Number(existing.commission_rate_bps));
      const order = await fetchOrder(client, id);
      return { ...item, order_totals: orderTotals(order as Row) };
    });
  }

  @Patch(':id/items/:itemId')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  updateItem(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(itemId, 'itemId');
    const body = asBody(rawBody);
    const description = optString(body, 'description', 255);
    if (description === null) throw new BadRequestException('description must not be null');
    const quantity = optNumber(body, 'quantity', 0, 1e9);
    if (quantity !== undefined && (quantity === null || quantity <= 0)) {
      throw new BadRequestException('quantity must be > 0');
    }
    if (
      quantity !== undefined
      && quantity !== null
      && Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-6
    ) {
      throw new BadRequestException('quantity must have at most 3 decimal places');
    }
    const cents = (field: string): number | undefined => {
      const value = optInt(body, field, 0);
      if (value === null) throw new BadRequestException(`${field} must not be null`);
      return value;
    };
    const patch = {
      description,
      quantity: quantity === undefined || quantity === null
        ? undefined
        : Math.round(quantity * 1000) / 1000,
      unitPriceCents: cents('unitPriceCents'),
      unitCostCents: cents('unitCostCents'),
      discountCents: cents('discountCents'),
    };
    if (Object.values(patch).every((value) => value === undefined)) {
      throw new BadRequestException('no fields to update');
    }
    return this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      assertOpen(existing);
      const { rows: items } = await client.query<Row>(
        'select * from service_order_items where id = $1 and service_order_id = $2',
        [itemId, id],
      );
      if (!items[0]) throw new NotFoundException('service order item not found');
      const current = mapItem(items[0]);
      const next = {
        type: current.type as 'product' | 'service',
        quantity: patch.quantity ?? (current.quantity as number),
        unitPriceCents: patch.unitPriceCents ?? (current.unit_price_cents as number),
        discountCents: patch.discountCents ?? (current.discount_cents as number),
      };
      if (next.discountCents > Math.round(next.quantity * next.unitPriceCents)) {
        throw new BadRequestException('discountCents exceeds line total');
      }
      const { rows } = await client.query<Row>(
        `update service_order_items
         set description = $3, quantity = $4, unit_price_cents = $5,
             unit_cost_cents = $6, discount_cents = $7, line_total_cents = $8,
             updated_at = now()
         where id = $1 and service_order_id = $2 returning *`,
        [
          itemId,
          id,
          patch.description ?? current.description,
          next.quantity,
          next.unitPriceCents,
          patch.unitCostCents ?? current.unit_cost_cents,
          next.discountCents,
          lineTotalCents(next),
        ],
      );
      await recalcTotals(client, id, Number(existing.commission_rate_bps));
      const order = await fetchOrder(client, id);
      return { ...mapItem(rows[0]), order_totals: orderTotals(order as Row) };
    });
  }

  @Delete(':id/items/:itemId')
  @HttpCode(204)
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  async removeItem(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ): Promise<void> {
    assertUuid(id);
    assertUuid(itemId, 'itemId');
    await this.db.withTenant(ctx(user), async (client) => {
      const existing = await lockOrder(client, id);
      assertOpen(existing);
      const { rows } = await client.query(
        'delete from service_order_items where id = $1 and service_order_id = $2 returning id',
        [itemId, id],
      );
      if (!rows[0]) throw new NotFoundException('service order item not found');
      await recalcTotals(client, id, Number(existing.commission_rate_bps));
    });
  }

  @Get(':id/attachments')
  @Roles(...READ_ROLES)
  listAttachments(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<Row[]> {
    assertUuid(id);
    return this.db.withTenant(ctx(user), async (client) => {
      if (!(await fetchOrder(client, id))) {
        throw new NotFoundException('service order not found');
      }
      const { rows } = await client.query<Row>(
        'select * from service_order_attachments where service_order_id = $1 order by created_at, id',
        [id],
      );
      return rows.map(mapAttachment);
    });
  }

  /**
   * Emite URL pre-assinada de upload (PUT direto no S3) e registra o anexo
   * como pending; o cliente confirma em .../confirm apos o PUT.
   */
  @Post(':id/attachments/presign-upload')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  presignUpload(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    assertUuid(id);
    const dto = parsePresignUpload(asBody(rawBody));
    const config = s3ConfigFromEnv();
    if (!config) {
      throw new ServiceUnavailableException({
        message: 'S3 storage is not configured (S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY)',
        code: 's3_not_configured',
      });
    }
    return this.db.withTenant(ctx(user), async (client) => {
      if (!(await fetchOrder(client, id))) {
        throw new NotFoundException('service order not found');
      }
      const safeName = dto.fileName.replace(/[^\w.-]+/g, '_').slice(-120);
      const storageKey =
        `tenants/${user.tenantId}/service-orders/${id}/${dto.kind}/${randomUUID()}-${safeName}`;
      const { rows } = await client.query<Row>(
        `insert into service_order_attachments
           (tenant_id, service_order_id, kind, storage_key, file_name,
            content_type, size_bytes, uploaded_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
        [
          user.tenantId,
          id,
          dto.kind,
          storageKey,
          dto.fileName,
          dto.contentType,
          dto.sizeBytes,
          user.userId,
        ],
      );
      const presigned = presignS3Url(config, 'PUT', storageKey, dto.contentType);
      return {
        attachment: mapAttachment(rows[0]),
        upload_url: presigned.url,
        method: 'PUT',
        headers: { 'content-type': dto.contentType },
        expires_at: presigned.expiresAt,
      };
    });
  }

  @Post(':id/attachments/:attachmentId/confirm')
  @Roles(...WRITE_ROLES)
  @Audit('service_order', 'service_orders')
  confirmUpload(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(attachmentId, 'attachmentId');
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        `update service_order_attachments
         set status = 'uploaded',
             uploaded_at = coalesce(uploaded_at, now()),
             uploaded_by = $3, updated_at = now()
         where id = $1 and service_order_id = $2 returning *`,
        [attachmentId, id, user.userId],
      );
      if (!rows[0]) throw new NotFoundException('attachment not found');
      return mapAttachment(rows[0]);
    });
  }

  /**
   * URL de download (GET), so p/ anexo ja confirmado: pre-assinada do S3,
   * ou data URL p/ anexo inline (assinatura do portal, F8, sem S3).
   */
  @Get(':id/attachments/:attachmentId/download-url')
  @Roles(...READ_ROLES)
  downloadUrl(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(attachmentId, 'attachmentId');
    return this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query<Row>(
        'select * from service_order_attachments where id = $1 and service_order_id = $2',
        [attachmentId, id],
      );
      if (!rows[0]) throw new NotFoundException('attachment not found');
      if (rows[0].status !== 'uploaded') {
        throw new ConflictException({
          message: 'attachment upload was not confirmed yet',
          code: 'attachment_not_uploaded',
        });
      }
      if (typeof rows[0].inline_data === 'string' && rows[0].inline_data) {
        const encoded = Buffer.from(rows[0].inline_data, 'utf8').toString('base64');
        return {
          attachment: mapAttachment(rows[0]),
          download_url: `data:${rows[0].content_type as string};base64,${encoded}`,
          expires_at: null,
        };
      }
      const config = s3ConfigFromEnv();
      if (!config) {
        throw new ServiceUnavailableException({
          message: 'S3 storage is not configured (S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY)',
          code: 's3_not_configured',
        });
      }
      const presigned = presignS3Url(config, 'GET', rows[0].storage_key as string);
      return {
        attachment: mapAttachment(rows[0]),
        download_url: presigned.url,
        expires_at: presigned.expiresAt,
      };
    });
  }

  /** Remove o registro do anexo; o objeto no S3 sai por lifecycle do bucket. */
  @Delete(':id/attachments/:attachmentId')
  @HttpCode(204)
  @Roles(...DELETE_ROLES)
  @Audit('service_order', 'service_orders')
  async removeAttachment(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<void> {
    assertUuid(id);
    assertUuid(attachmentId, 'attachmentId');
    await this.db.withTenant(ctx(user), async (client) => {
      const { rows } = await client.query(
        'delete from service_order_attachments where id = $1 and service_order_id = $2 returning id',
        [attachmentId, id],
      );
      if (!rows[0]) throw new NotFoundException('attachment not found');
    });
  }
}

function orderTotals(order: Row): Row {
  return {
    parts_total_cents: order.parts_total_cents,
    services_total_cents: order.services_total_cents,
    total_cents: order.total_cents,
    commission_rate_bps: order.commission_rate_bps,
    commission_cents: order.commission_cents,
  };
}
