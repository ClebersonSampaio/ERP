import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AuthService } from '../auth/auth.service';
import type { AuthUser, TokenPair } from '../auth/auth.types';
import { CurrentUser, Public, Roles } from '../auth/decorators';
import { clientIp, type HttpRequestLike } from '../common/client-ip';
import { PortalAuthRateLimitGuard } from '../common/portal-auth-rate-limit.guard';
import { asBody, assertUuid, optString, parsePagination } from '../common/validation';
import { DatabaseService } from '../db/database.service';
import { parseOptionalSignature } from '../public-portal/public-portal.dto';
import { presignS3Url, s3ConfigFromEnv } from '../service-orders/s3-presign';

/**
 * F10: area do cliente logada. Auth em /portal/auth/* (senha ou magic
 * link, rate limit proprio) e dados em /portal/me/*, so papel customer.
 *
 * Isolamento em 3 camadas: (1) RolesGuard exige 'customer' -- staff nao
 * entra aqui e customer nao entra nas rotas internas (RBAC delas);
 * (2) o customer_id vem do BANCO (users.customer_id do usuario do token,
 * relido a cada request), nunca de parametro do cliente, e toda query
 * filtra por ele; (3) app.customer_id no contexto ativa as policies
 * restritivas da migration 0007. Recurso de outro cliente = 404.
 * O portal publico por QR (F8, /public/assets/:qrToken) nao muda.
 */

type Row = Record<string, unknown>;

interface PortalContext {
  userId: string;
  userName: string;
  email: string;
  customerId: string;
  customer: Row;
}

const ORDER_STATUSES = [
  'aberta', 'em_triagem', 'aguardando_aprovacao', 'aprovada',
  'em_andamento', 'aguardando_peca', 'concluida', 'entregue', 'cancelada',
];
const FINANCIAL_STATUSES = ['pending', 'partial', 'paid', 'canceled'];

function mapOrder(row: Row): Row {
  // Sem commission_*/technician_id/approved_ip: dado interno da assistencia.
  const rest = { ...row };
  delete rest.commission_rate_bps;
  delete rest.commission_cents;
  delete rest.technician_id;
  delete rest.approved_ip;
  return {
    ...rest,
    code: Number(row.code),
    parts_total_cents: Number(row.parts_total_cents),
    services_total_cents: Number(row.services_total_cents),
    total_cents: Number(row.total_cents),
    warranty_days: Number(row.warranty_days),
  };
}

function mapItem(row: Row): Row {
  const rest = { ...row };
  delete rest.unit_cost_cents;
  delete rest.catalog_item_id;
  return {
    ...rest,
    quantity: Number(row.quantity),
    unit_price_cents: Number(row.unit_price_cents),
    discount_cents: Number(row.discount_cents),
    line_total_cents: Number(row.line_total_cents),
  };
}

function mapAttachment(row: Row): Row {
  const rest = { ...row };
  delete rest.inline_data;
  delete rest.storage_key;
  delete rest.uploaded_by;
  return {
    ...rest,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
  };
}

function mapFinancial(row: Row): Row {
  const rest = { ...row };
  delete rest.created_by;
  delete rest.notes;
  const amount = Number(row.amount_cents);
  const paid = Number(row.paid_amount_cents);
  return {
    ...rest,
    amount_cents: amount,
    paid_amount_cents: paid,
    open_amount_cents: row.status === 'canceled' ? 0 : amount - paid,
    service_order_code:
      row.service_order_code === null || row.service_order_code === undefined
        ? null
        : Number(row.service_order_code),
  };
}

@Controller('portal')
export class CustomerPortalController {
  constructor(
    private readonly db: DatabaseService,
    private readonly auth: AuthService,
  ) {}

  // ---- Auth do portal -------------------------------------------------

  @Public()
  @UseGuards(PortalAuthRateLimitGuard)
  @Post('auth/login')
  @HttpCode(200)
  login(@Body() rawBody: unknown): Promise<TokenPair> {
    const body = asBody(rawBody);
    return this.auth.portalLogin({
      tenantSlug: typeof body.tenantSlug === 'string' ? body.tenantSlug : '',
      email: typeof body.email === 'string' ? body.email : '',
      password: typeof body.password === 'string' ? body.password : '',
    });
  }

  /** Pede magic link: resposta generica sempre (anti-enumeracao). */
  @Public()
  @UseGuards(PortalAuthRateLimitGuard)
  @Post('auth/magic-link')
  @HttpCode(202)
  async requestMagicLink(@Body() rawBody: unknown): Promise<Row> {
    const body = asBody(rawBody);
    await this.auth.requestMagicLink({
      tenantSlug: typeof body.tenantSlug === 'string' ? body.tenantSlug : '',
      email: typeof body.email === 'string' ? body.email : '',
    });
    return {
      message:
        'Se houver uma conta de cliente com esse e-mail, enviaremos um link de acesso.',
    };
  }

  @Public()
  @UseGuards(PortalAuthRateLimitGuard)
  @Post('auth/magic-link/consume')
  @HttpCode(200)
  consumeMagicLink(@Body() rawBody: unknown): Promise<TokenPair> {
    const body = asBody(rawBody);
    return this.auth.consumeMagicLink(typeof body.token === 'string' ? body.token : '');
  }

  @Public()
  @Post('auth/refresh')
  @HttpCode(200)
  refresh(@Body() rawBody: unknown): Promise<TokenPair> {
    const body = asBody(rawBody);
    return this.auth.portalRefresh(
      typeof body.refreshToken === 'string' ? body.refreshToken : '',
    );
  }

  @Public()
  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Body() rawBody: unknown): Promise<void> {
    const body = asBody(rawBody);
    await this.auth.logout(typeof body.refreshToken === 'string' ? body.refreshToken : '');
  }

  // ---- Contexto: customer_id do banco + RLS restritiva ----------------

  /**
   * Roda fn na transacao do tenant; resolve o vinculo users.customer_id
   * do usuario autenticado (403 claro se nao vinculado) e so entao seta
   * app.customer_id, ligando as policies restritivas da 0007.
   */
  private withPortal<T>(
    user: AuthUser,
    fn: (client: PoolClient, ctx: PortalContext) => Promise<T>,
  ): Promise<T> {
    return this.db.withTenant(
      { tenantId: user.tenantId, branchId: user.branchId, userId: user.userId },
      async (client) => {
        const { rows } = await client.query<Row>(
          `select u.id, u.name, u.email, u.is_active, u.customer_id,
                  (select json_agg(ur.role) from user_roles ur
                    where ur.user_id = u.id) as roles
             from users u where u.id = $1`,
          [user.userId],
        );
        const row = rows[0];
        if (!row?.is_active) throw new UnauthorizedException('user is inactive');
        const roles = (row.roles ?? []) as string[];
        if (!roles.includes('customer')) {
          throw new ForbiddenException({
            message: 'this account is not a customer account',
            code: 'not_customer',
          });
        }
        if (!row.customer_id) {
          throw new ForbiddenException({
            message:
              'Sua conta ainda não está vinculada a um cliente. Peça à assistência para vincular seu cadastro.',
            code: 'customer_not_linked',
          });
        }
        const customerId = row.customer_id as string;
        await client.query("select set_config('app.customer_id', $1, true)", [customerId]);
        const { rows: customers } = await client.query<Row>(
          'select * from customers where id = $1',
          [customerId],
        );
        if (!customers[0]) {
          throw new ForbiddenException({
            message: 'linked customer not found',
            code: 'customer_not_linked',
          });
        }
        return fn(client, {
          userId: user.userId,
          userName: row.name as string,
          email: row.email as string,
          customerId,
          customer: customers[0],
        });
      },
    );
  }

  // ---- /portal/me/* ----------------------------------------------------

  @Get('me')
  @Roles('customer')
  me(@CurrentUser() user: AuthUser): Promise<Row> {
    return this.withPortal(user, async (_client, ctx) => ({
      user: { id: ctx.userId, name: ctx.userName, email: ctx.email },
      customer: ctx.customer,
      roles: ['customer'],
    }));
  }

  /** Resumo p/ o painel: contagens, orcamentos pendentes e faturas abertas. */
  @Get('me/dashboard')
  @Roles('customer')
  dashboard(@CurrentUser() user: AuthUser): Promise<Row> {
    return this.withPortal(user, async (client, ctx) => {
      const { rows: counts } = await client.query<Row>(
        `select
           (select count(*) from assets where customer_id = $1) as assets,
           (select count(*) from service_locations
             where customer_id = $1 and is_active) as locations,
           (select count(*) from service_orders where customer_id = $1) as service_orders,
           (select count(*) from service_orders
             where customer_id = $1 and status = 'aguardando_aprovacao') as pending_quotes,
           (select count(*) from financial_entries fe
             where fe.type = 'receivable' and fe.status in ('pending', 'partial')
               and ${this.financialScope('$1', 'fe')}) as open_invoices,
           (select coalesce(sum(amount_cents - paid_amount_cents), 0)
              from financial_entries fe
             where fe.type = 'receivable' and fe.status in ('pending', 'partial')
               and ${this.financialScope('$1', 'fe')}) as open_amount_cents`,
        [ctx.customerId],
      );
      return {
        customer: ctx.customer,
        counts: {
          assets: Number(counts[0].assets),
          locations: Number(counts[0].locations),
          service_orders: Number(counts[0].service_orders),
          pending_quotes: Number(counts[0].pending_quotes),
          open_invoices: Number(counts[0].open_invoices),
          open_amount_cents: Number(counts[0].open_amount_cents),
        },
      };
    });
  }

  @Get('me/assets')
  @Roles('customer')
  assets(@CurrentUser() user: AuthUser): Promise<Row[]> {
    return this.withPortal(user, async (client, ctx) => {
      const { rows } = await client.query<Row>(
        `select a.id, a.customer_id, a.service_location_id, a.category, a.brand,
                a.model, a.description, a.serial_number, a.status,
                a.purchased_at, a.warranty_until, a.created_at, a.updated_at,
                l.label as location_label
           from assets a
           left join service_locations l
             on l.tenant_id = a.tenant_id and l.id = a.service_location_id
          where a.customer_id = $1
          order by a.created_at desc, a.id`,
        [ctx.customerId],
      );
      // qr_token nao sai: e a chave do portal publico, nao dado do painel.
      return rows;
    });
  }

  @Get('me/locations')
  @Roles('customer')
  locations(@CurrentUser() user: AuthUser): Promise<Row[]> {
    return this.withPortal(user, async (client, ctx) => {
      const { rows } = await client.query<Row>(
        `select * from service_locations
          where customer_id = $1 and is_active
          order by is_primary desc, created_at, id`,
        [ctx.customerId],
      );
      return rows.map((row) => ({
        ...row,
        latitude: row.latitude === null ? null : Number(row.latitude),
        longitude: row.longitude === null ? null : Number(row.longitude),
      }));
    });
  }

  @Get('me/service-orders')
  @Roles('customer')
  serviceOrders(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const status = query.status?.trim() || null;
    if (status && !ORDER_STATUSES.includes(status)) {
      throw new BadRequestException(`status must be one of: ${ORDER_STATUSES.join(', ')}`);
    }
    return this.withPortal(user, async (client, ctx) => {
      const { rows } = await client.query<Row>(
        `select so.*, a.serial_number as asset_serial_number,
                a.brand as asset_brand, a.model as asset_model
           from service_orders so
           left join assets a on a.tenant_id = so.tenant_id and a.id = so.asset_id
          where so.customer_id = $1
            and ($2::text is null or so.status = $2)
          order by so.opened_at desc, so.code desc
          limit $3 offset $4`,
        [ctx.customerId, status, limit, offset],
      );
      return rows.map(mapOrder);
    });
  }

  @Get('me/service-orders/:id')
  @Roles('customer')
  serviceOrderDetail(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Promise<Row> {
    assertUuid(id);
    return this.withPortal(user, async (client, ctx) => {
      const order = await this.findOwnOrder(client, ctx, id);
      const { rows: items } = await client.query<Row>(
        `select * from service_order_items
          where service_order_id = $1 order by created_at, id`,
        [id],
      );
      const { rows: attachments } = await client.query<Row>(
        `select * from service_order_attachments
          where service_order_id = $1 and status = 'uploaded'
          order by kind, created_at, id`,
        [id],
      );
      return {
        ...order,
        items: items.map(mapItem),
        attachments: attachments.map(mapAttachment),
      };
    });
  }

  /** URL temporaria do anexo (foto antes/depois, documento, assinatura). */
  @Get('me/service-orders/:id/attachments/:attachmentId/download-url')
  @Roles('customer')
  attachmentDownloadUrl(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(attachmentId, 'attachmentId');
    return this.withPortal(user, async (client, ctx) => {
      await this.findOwnOrder(client, ctx, id);
      const { rows } = await client.query<Row>(
        `select * from service_order_attachments
          where id = $1 and service_order_id = $2`,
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

  /**
   * Aprova o orcamento da propria OS em aguardando_aprovacao (lock +
   * maquina de estados da F4): grava nome/data/IP/canal 'portal_login',
   * assinatura opcional como anexo e auditoria com o usuario ator.
   * Repetir = 409; OS de outro cliente = 404.
   */
  @Post('me/service-orders/:id/approve')
  @HttpCode(200)
  @Roles('customer')
  approve(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Req() req: HttpRequestLike,
  ): Promise<Row> {
    assertUuid(id);
    const body = asBody(rawBody);
    if (body.accepted !== true) {
      throw new BadRequestException('accepted must be true to approve the quote');
    }
    const approvedByName = optString(body, 'approvedByName', 255);
    const signature = parseOptionalSignature(body);
    const ip = clientIp(req);
    return this.withPortal(user, async (client, ctx) => {
      const { rows } = await client.query<Row>(
        `select id, code, status, approved_at, total_cents, branch_id
           from service_orders
          where id = $1 and customer_id = $2
          for update`,
        [id, ctx.customerId],
      );
      const order = rows[0];
      if (!order) throw new NotFoundException('service order not found');
      if (order.status !== 'aguardando_aprovacao') {
        throw new ConflictException(
          order.approved_at
            ? { message: 'quote already approved', code: 'already_approved' }
            : { message: 'no open quote to approve', code: 'no_open_quote' },
        );
      }
      const name = approvedByName ?? ctx.userName;
      const { rows: updated } = await client.query<Row>(
        `update service_orders
            set status = 'aprovada', approved_by_name = $2, approved_at = now(),
                approved_ip = $3::inet, approval_channel = 'portal_login',
                updated_at = now()
          where id = $1 and customer_id = $4 and status = 'aguardando_aprovacao'
          returning code, status, approved_by_name, approved_at,
                    approval_channel, total_cents`,
        [id, name, ip, ctx.customerId],
      );
      if (!updated[0]) {
        throw new ConflictException({
          message: 'quote already approved',
          code: 'already_approved',
        });
      }
      let signatureAttachmentId: string | null = null;
      if (signature) {
        signatureAttachmentId = randomUUID();
        await client.query(
          `insert into service_order_attachments
             (id, tenant_id, service_order_id, kind, storage_key, file_name,
              content_type, size_bytes, status, uploaded_by, uploaded_at,
              inline_data)
           values ($1, $2, $3, 'signature', $4, 'assinatura-portal.svg',
                   'image/svg+xml', $5, 'uploaded', $6, now(), $7)`,
          [
            signatureAttachmentId,
            user.tenantId,
            id,
            `portal/${user.tenantId}/${id}/assinatura-${randomUUID()}.svg`,
            signature.signatureSizeBytes,
            ctx.userId,
            signature.signatureSvg,
          ],
        );
      }
      await client.query(
        `insert into audit_logs
           (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
            before_state, after_state)
         values ($1, $2, $3, 'service_order', $4, 'update', $5, $6)`,
        [
          user.tenantId,
          order.branch_id ?? null,
          ctx.userId,
          id,
          JSON.stringify({ status: 'aguardando_aprovacao', approved_at: null }),
          JSON.stringify({
            status: 'aprovada',
            approved_by_name: updated[0].approved_by_name,
            approved_at: updated[0].approved_at,
            approved_ip: ip,
            approval_channel: 'portal_login',
            customer_id: ctx.customerId,
            signature_attachment_id: signatureAttachmentId,
          }),
        ],
      );
      return {
        status: updated[0].status,
        service_order_code: Number(updated[0].code),
        approved_by_name: updated[0].approved_by_name,
        approved_at: updated[0].approved_at,
        approval_channel: updated[0].approval_channel,
        total_cents: Number(updated[0].total_cents),
      };
    });
  }

  /** Titulos a receber do proprio cliente (nunca payable, nunca de outro). */
  @Get('me/financial-entries')
  @Roles('customer')
  financialEntries(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, string | undefined>,
  ): Promise<Row[]> {
    const { limit, offset } = parsePagination(query);
    const status = query.status?.trim() || null;
    if (status && !FINANCIAL_STATUSES.includes(status)) {
      throw new BadRequestException(
        `status must be one of: ${FINANCIAL_STATUSES.join(', ')}`,
      );
    }
    return this.withPortal(user, async (client, ctx) => {
      const { rows } = await client.query<Row>(
        `select fe.*, so.code as service_order_code
           from financial_entries fe
           left join service_orders so
             on so.tenant_id = fe.tenant_id and so.id = fe.service_order_id
          where fe.type = 'receivable'
            and ${this.financialScope('$1', 'fe')}
            and ($2::text is null or fe.status = $2)
          order by fe.due_date nulls last, fe.created_at desc, fe.id
          limit $3 offset $4`,
        [ctx.customerId, status, limit, offset],
      );
      return rows.map(mapFinancial);
    });
  }

  /** Escopo financeiro: customer_id direto ou via venda/OS do cliente. */
  private financialScope(param: string, alias?: string): string {
    const fe = alias ? `${alias}.` : '';
    return `(
      ${fe}customer_id = ${param}
      or exists (select 1 from sales s
                  where s.id = ${fe}sale_id and s.tenant_id = ${fe}tenant_id
                    and s.customer_id = ${param})
      or exists (select 1 from service_orders so2
                  where so2.id = ${fe}service_order_id
                    and so2.tenant_id = ${fe}tenant_id
                    and so2.customer_id = ${param})
    )`;
  }

  private async findOwnOrder(
    client: PoolClient,
    ctx: PortalContext,
    id: string,
  ): Promise<Row> {
    const { rows } = await client.query<Row>(
      `select so.*, a.serial_number as asset_serial_number,
              a.brand as asset_brand, a.model as asset_model,
              a.category as asset_category,
              l.label as location_label, l.maps_url as location_maps_url
         from service_orders so
         left join assets a on a.tenant_id = so.tenant_id and a.id = so.asset_id
         left join service_locations l
           on l.tenant_id = so.tenant_id and l.id = so.service_location_id
        where so.id = $1 and so.customer_id = $2`,
      [id, ctx.customerId],
    );
    if (!rows[0]) throw new NotFoundException('service order not found');
    return mapOrder(rows[0]);
  }
}
