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
  Res,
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
import {
  asBody,
  assertUuid,
  optEnum,
  optInt,
  optString,
  parsePagination,
  reqString,
} from '../common/validation';
import { DatabaseService } from '../db/database.service';
import { pixAdapterForTenant } from '../pix/pix-adapter';
import {
  checklistOf,
  integrationOf,
  loadTenantSettings,
} from '../settings/tenant-settings';
import { parseOptionalSignature } from '../public-portal/public-portal.dto';
import { presignS3Url, s3ConfigFromEnv } from '../service-orders/s3-presign';
import {
  buildReceiptPdf,
  formatBRL,
  receiptHash,
  type ReceiptData,
} from './receipt-pdf';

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

function mapPixCharge(row: Row): Row {
  return {
    id: row.id,
    financial_entry_id: row.financial_entry_id,
    txid: row.txid,
    status: row.status,
    amount_cents: Number(row.amount_cents),
    copy_paste: row.copy_paste,
    qr_code_base64: row.qr_code_base64,
    provider: row.provider,
    expires_at: row.expires_at,
    paid_at: row.paid_at,
    created_at: row.created_at,
  };
}

interface PortalPhoto {
  fileName: string;
  contentType: string;
  sizeBytes: number | null;
  /** data URL inline (<= 262144 chars, limite da coluna) ou null = presign S3. */
  dataUrl: string | null;
}

const PHOTO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * Fotos da abertura (F11): inline em base64 pequeno (data URL gravada em
 * inline_data, mesmo mecanismo da assinatura) ou, sem dataBase64, anexo
 * pending + URL pre-assinada de upload (fluxo da F4). Max 6 fotos.
 */
function parsePhotos(body: Record<string, unknown>): PortalPhoto[] {
  if (!('photos' in body) || body.photos === undefined) return [];
  if (!Array.isArray(body.photos) || body.photos.length > 6) {
    throw new BadRequestException('photos must be an array with at most 6 entries');
  }
  return body.photos.map((raw) => {
    const photo = asBody(raw);
    const fileName = reqString(photo, 'fileName', 255);
    const contentType = reqString(photo, 'contentType', 120);
    if (!PHOTO_CONTENT_TYPES.includes(contentType)) {
      throw new BadRequestException(
        `photo contentType must be one of: ${PHOTO_CONTENT_TYPES.join(', ')}`,
      );
    }
    let dataUrl: string | null = null;
    let sizeBytes =
      optInt(photo, 'sizeBytes', 0, 100 * 1024 * 1024) ?? null;
    if (photo.dataBase64 !== undefined && photo.dataBase64 !== null) {
      if (typeof photo.dataBase64 !== 'string') {
        throw new BadRequestException('photo dataBase64 must be a string');
      }
      const base64 = photo.dataBase64.replace(/^data:[^;]+;base64,/, '').trim();
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        throw new BadRequestException('photo dataBase64 is not valid base64');
      }
      dataUrl = `data:${contentType};base64,${base64}`;
      if (dataUrl.length > 262144) {
        throw new BadRequestException(
          'inline photo is too large (max ~190 KB); send it via presigned upload instead',
        );
      }
      sizeBytes = Buffer.from(base64, 'base64').length;
    }
    return { fileName, contentType, sizeBytes, dataUrl };
  });
}

interface ReceiptResponse {
  status(code: number): ReceiptResponse;
  set(headers: Record<string, string>): ReceiptResponse;
  send(body: Buffer): void;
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
        // Foto do portal (F11) ja e data URL; assinatura (F8) e SVG cru.
        const downloadUrl = rows[0].inline_data.startsWith('data:')
          ? rows[0].inline_data
          : `data:${rows[0].content_type as string};base64,${
              Buffer.from(rows[0].inline_data, 'utf8').toString('base64')
            }`;
        return {
          attachment: mapAttachment(rows[0]),
          download_url: downloadUrl,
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

  /**
   * Confirma upload presign de foto da propria OS (fluxo da F4, escopo
   * do cliente): pending -> uploaded. OS/anexo de outro cliente = 404.
   */
  @Post('me/service-orders/:id/attachments/:attachmentId/confirm')
  @HttpCode(200)
  @Roles('customer')
  confirmAttachment(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<Row> {
    assertUuid(id);
    assertUuid(attachmentId, 'attachmentId');
    return this.withPortal(user, async (client, ctx) => {
      await this.findOwnOrder(client, ctx, id);
      const { rows } = await client.query<Row>(
        `update service_order_attachments
            set status = 'uploaded',
                uploaded_at = coalesce(uploaded_at, now()),
                uploaded_by = $3, updated_at = now()
          where id = $1 and service_order_id = $2 returning *`,
        [attachmentId, id, ctx.userId],
      );
      if (!rows[0]) throw new NotFoundException('attachment not found');
      return mapAttachment(rows[0]);
    });
  }

  // ---- F11: abertura de chamado, historico, recibo e Pix ---------------

  /**
   * Cliente abre chamado/OS p/ equipamento proprio: nasce 'aberta',
   * source='portal' (cai no Kanban staff), code sequencial do tenant,
   * vinculo de garantia se houver garantia ativa, fotos inline ou via
   * presign (photo_uploads). Asset/local de outro cliente = 404.
   * Prioridade 'urgente' e reservada a equipe (cliente: baixa/normal/alta).
   */
  @Post('me/service-orders')
  @HttpCode(201)
  @Roles('customer')
  createServiceOrder(
    @CurrentUser() user: AuthUser,
    @Body() rawBody: unknown,
  ): Promise<Row> {
    const body = asBody(rawBody);
    const assetId = assertUuid(reqString(body, 'assetId', 36), 'assetId');
    const locationRaw = optString(body, 'serviceLocationId', 36) ?? null;
    const serviceLocationId = locationRaw
      ? assertUuid(locationRaw, 'serviceLocationId')
      : null;
    const reportedIssue = reqString(body, 'reportedIssue', 5000);
    const priority =
      optEnum(body, 'priority', ['baixa', 'normal', 'alta'] as const) ?? 'normal';
    const photos = parsePhotos(body);
    const needsPresign = photos.some((photo) => !photo.dataUrl);
    const s3Config = needsPresign ? s3ConfigFromEnv() : null;
    if (needsPresign && !s3Config) {
      throw new ServiceUnavailableException({
        message:
          'S3 storage is not configured (S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY); send photos inline (dataBase64)',
        code: 's3_not_configured',
      });
    }
    return this.withPortal(user, async (client, ctx) => {
      const { rows: assets } = await client.query<Row>(
        `select id, status, service_location_id from assets
          where id = $1 and customer_id = $2`,
        [assetId, ctx.customerId],
      );
      if (!assets[0]) throw new NotFoundException('asset not found');
      if (assets[0].status === 'inactive' || assets[0].status === 'retired') {
        throw new ConflictException({
          message: 'asset is inactive or retired',
          code: 'asset_not_active',
        });
      }
      const locationId =
        serviceLocationId ?? (assets[0].service_location_id as string | null);
      if (locationId) {
        const { rows: locations } = await client.query<Row>(
          `select id from service_locations
            where id = $1 and customer_id = $2 and is_active`,
          [locationId, ctx.customerId],
        );
        if (!locations[0]) throw new NotFoundException('service location not found');
      }
      const { rows: warranties } = await client.query<Row>(
        `select id, code, warranty_until from service_orders
          where asset_id = $1 and customer_id = $2
            and status in ('concluida', 'entregue')
            and warranty_until is not null and warranty_until >= now()
          order by warranty_until desc, completed_at desc limit 1`,
        [assetId, ctx.customerId],
      );
      const warranty = warranties[0] ?? null;

      const { rows: sequence } = await client.query<{ last_code: string }>(
        `insert into service_order_sequences (tenant_id, last_code) values ($1, 1)
         on conflict (tenant_id) do update
           set last_code = service_order_sequences.last_code + 1
         returning last_code`,
        [user.tenantId],
      );
      // F12: defaults do tenant (garantia/checklist) na abertura.
      const settings = await loadTenantSettings(client);
      const { rows: created } = await client.query<Row>(
        `insert into service_orders
           (tenant_id, branch_id, code, customer_id, service_location_id,
            asset_id, parent_service_order_id, status, source, priority,
            reported_issue, checklist, warranty_days)
         values ($1, $2, $3, $4, $5, $6, $7, 'aberta', 'portal', $8, $9, $10, $11)
         returning id`,
        [
          user.tenantId,
          user.branchId ?? null,
          Number(sequence[0].last_code),
          ctx.customerId,
          locationId,
          assetId,
          warranty?.id ?? null,
          priority,
          reportedIssue,
          JSON.stringify(checklistOf(settings)),
          Number(settings?.default_warranty_days ?? 90),
        ],
      );
      const orderId = created[0].id as string;

      const attachments: Row[] = [];
      const photoUploads: Row[] = [];
      for (const photo of photos) {
        const safeName = photo.fileName.replace(/[^\w.-]+/g, '_').slice(-120);
        const storageKey = photo.dataUrl
          ? `portal/${user.tenantId}/${orderId}/foto-${randomUUID()}-${safeName}`
          : `tenants/${user.tenantId}/service-orders/${orderId}/before/${randomUUID()}-${safeName}`;
        const { rows } = await client.query<Row>(
          `insert into service_order_attachments
             (tenant_id, service_order_id, kind, storage_key, file_name,
              content_type, size_bytes, status, uploaded_by, uploaded_at,
              inline_data)
           values ($1, $2, 'before', $3, $4, $5, $6, $7, $8,
                   case when $7 = 'uploaded' then now() else null end, $9)
           returning *`,
          [
            user.tenantId,
            orderId,
            storageKey,
            photo.fileName,
            photo.contentType,
            photo.sizeBytes,
            photo.dataUrl ? 'uploaded' : 'pending',
            ctx.userId,
            photo.dataUrl,
          ],
        );
        attachments.push(mapAttachment(rows[0]));
        if (!photo.dataUrl && s3Config) {
          const presigned = presignS3Url(s3Config, 'PUT', storageKey, photo.contentType);
          photoUploads.push({
            attachment_id: rows[0].id,
            upload_url: presigned.url,
            method: 'PUT',
            headers: { 'content-type': photo.contentType },
            expires_at: presigned.expiresAt,
          });
        }
      }

      const order = await this.findOwnOrder(client, ctx, orderId);
      await client.query(
        `insert into audit_logs
           (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
            before_state, after_state)
         values ($1, $2, $3, 'service_order', $4, 'create', null, $5)`,
        [
          user.tenantId,
          user.branchId ?? null,
          ctx.userId,
          orderId,
          JSON.stringify({
            code: order.code,
            status: 'aberta',
            source: 'portal',
            customer_id: ctx.customerId,
            asset_id: assetId,
            service_location_id: locationId,
            priority,
            reported_issue: reportedIssue,
            parent_service_order_id: warranty?.id ?? null,
            attachment_ids: attachments.map((attachment) => attachment.id),
          }),
        ],
      );
      return {
        ...order,
        attachments,
        photo_uploads: photoUploads,
        warranty_alert: warranty
          ? {
              active: true,
              parent_service_order_id: warranty.id,
              parent_code: Number(warranty.code),
              warranty_until: warranty.warranty_until,
            }
          : null,
      };
    });
  }

  /**
   * Historico do equipamento proprio: manutencoes (OS com itens, defeito
   * encontrado e parecer/laudo), garantias (do equipamento e de cada
   * servico) e garantia de servico ativa, se houver. Alheio = 404.
   */
  @Get('me/assets/:id/history')
  @Roles('customer')
  assetHistory(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Promise<Row> {
    assertUuid(id);
    return this.withPortal(user, async (client, ctx) => {
      const { rows: assets } = await client.query<Row>(
        `select a.id, a.customer_id, a.service_location_id, a.category, a.brand,
                a.model, a.description, a.serial_number, a.status,
                a.purchased_at, a.warranty_until, a.created_at, a.updated_at,
                l.label as location_label
           from assets a
           left join service_locations l
             on l.tenant_id = a.tenant_id and l.id = a.service_location_id
          where a.id = $1 and a.customer_id = $2`,
        [id, ctx.customerId],
      );
      if (!assets[0]) throw new NotFoundException('asset not found');
      const { rows: orders } = await client.query<Row>(
        `select so.*,
                (select count(*) from service_order_attachments att
                  where att.service_order_id = so.id
                    and att.status = 'uploaded') as attachments_count
           from service_orders so
          where so.asset_id = $1 and so.customer_id = $2
          order by so.opened_at desc, so.code desc
          limit 100`,
        [id, ctx.customerId],
      );
      const orderIds = orders.map((order) => order.id as string);
      const itemsByOrder = new Map<string, Row[]>();
      if (orderIds.length) {
        const { rows: items } = await client.query<Row>(
          `select * from service_order_items
            where service_order_id = any($1::uuid[])
            order by created_at, id`,
          [orderIds],
        );
        for (const item of items) {
          const key = item.service_order_id as string;
          itemsByOrder.set(key, [...(itemsByOrder.get(key) ?? []), mapItem(item)]);
        }
      }
      const maintenances: Row[] = orders.map((order) => ({
        ...mapOrder(order),
        attachments_count: Number(order.attachments_count),
        items: itemsByOrder.get(order.id as string) ?? [],
      }));
      const active = maintenances.find(
        (order) =>
          (order.status === 'concluida' || order.status === 'entregue') &&
          order.warranty_until != null &&
          new Date(order.warranty_until as string).getTime() >= Date.now(),
      );
      return {
        asset: assets[0],
        asset_warranty_until: assets[0].warranty_until,
        active_service_warranty: active
          ? {
              service_order_id: active.id,
              service_order_code: active.code,
              warranty_until: active.warranty_until,
            }
          : null,
        maintenances,
      };
    });
  }

  /**
   * Recibo em PDF (hash de autenticidade impresso + header x-receipt-hash).
   * entryId resolve, nesta ordem: financial_entry proprio pago; senao OS
   * propria concluida/entregue. ?type=financial_entry|service_order forca
   * a interpretacao. Nao pago/nao concluida = 409; alheio/inexistente = 404.
   */
  @Get('me/receipts/:entryId')
  @Roles('customer')
  async receipt(
    @CurrentUser() user: AuthUser,
    @Param('entryId') entryId: string,
    @Query() query: Record<string, string | undefined>,
    @Res() res: ReceiptResponse,
  ): Promise<void> {
    assertUuid(entryId, 'entryId');
    const type = query.type?.trim() || null;
    if (type && type !== 'financial_entry' && type !== 'service_order') {
      throw new BadRequestException('type must be financial_entry or service_order');
    }
    const data = await this.withPortal(user, async (client, ctx) => {
      const { rows: tenants } = await client.query<Row>(
        'select name from tenants where id = $1',
        [user.tenantId],
      );
      // F12: empresa/rodapé das configuracoes do tenant no recibo.
      const settings = await loadTenantSettings(client);
      const tenantName =
        (settings?.company_name as string | null) ??
        (tenants[0]?.name as string) ??
        'Assistência';
      const receiptFooter = (settings?.receipt_footer as string | null) ?? null;
      const footerLines = receiptFooter ? [receiptFooter] : [];
      const customerDocument =
        typeof ctx.customer.document === 'string' ? ctx.customer.document : null;

      if (type !== 'service_order') {
        const { rows } = await client.query<Row>(
          `select fe.*, so.code as service_order_code
             from financial_entries fe
             left join service_orders so
               on so.tenant_id = fe.tenant_id and so.id = fe.service_order_id
            where fe.id = $1 and fe.type = 'receivable'
              and ${this.financialScope('$2', 'fe')}`,
          [entryId, ctx.customerId],
        );
        if (rows[0]) {
          const entry = rows[0];
          if (entry.status !== 'paid') {
            throw new ConflictException({
              message: 'receipt is available only for paid entries',
              code: 'receipt_not_available',
            });
          }
          const lines: string[] = [];
          if (entry.service_order_code !== null && entry.service_order_code !== undefined) {
            lines.push(`Ordem de serviço: #${Number(entry.service_order_code)}`);
          }
          if (entry.due_date) lines.push(`Vencimento: ${String(entry.due_date).slice(0, 10)}`);
          if (entry.category) lines.push(`Categoria: ${String(entry.category)}`);
          return {
            kind: 'financial_entry',
            reference: `título ${entryId.slice(0, 8)}`,
            tenantName,
            customerName: String(ctx.customer.name),
            customerDocument,
            description: String(entry.description),
            amountCents: Number(entry.paid_amount_cents),
            settledAt: new Date(
              (entry.paid_at as string) ?? (entry.updated_at as string),
            ).toISOString(),
            lines: [...lines, ...footerLines],
          } satisfies ReceiptData;
        }
        if (type === 'financial_entry') {
          throw new NotFoundException('receipt not found');
        }
      }

      const { rows: orders } = await client.query<Row>(
        `select so.*, a.brand as asset_brand, a.model as asset_model,
                a.serial_number as asset_serial_number
           from service_orders so
           left join assets a on a.tenant_id = so.tenant_id and a.id = so.asset_id
          where so.id = $1 and so.customer_id = $2`,
        [entryId, ctx.customerId],
      );
      if (!orders[0]) throw new NotFoundException('receipt not found');
      const order = orders[0];
      if (order.status !== 'concluida' && order.status !== 'entregue') {
        throw new ConflictException({
          message: 'receipt is available only for completed service orders',
          code: 'receipt_not_available',
        });
      }
      const { rows: items } = await client.query<Row>(
        `select description, quantity, line_total_cents from service_order_items
          where service_order_id = $1 order by created_at, id limit 24`,
        [entryId],
      );
      const lines = items.map(
        (item) =>
          `${String(item.description)} x ${Number(item.quantity)} - ${formatBRL(Number(item.line_total_cents))}`,
      );
      const equipment = [order.asset_brand, order.asset_model]
        .filter(Boolean)
        .join(' ');
      if (equipment || order.asset_serial_number) {
        lines.unshift(
          `Equipamento: ${equipment}${order.asset_serial_number ? ` (série ${String(order.asset_serial_number)})` : ''}`,
        );
      }
      if (order.warranty_until) {
        lines.push(
          `Garantia do serviço até: ${new Date(order.warranty_until as string).toISOString().slice(0, 10)}`,
        );
      }
      return {
        kind: 'service_order',
        reference: `OS #${Number(order.code)}`,
        tenantName,
        customerName: String(ctx.customer.name),
        customerDocument,
        description:
          (order.technical_report as string) ??
          (order.found_issue as string) ??
          (order.reported_issue as string) ??
          'Serviço concluído',
        amountCents: Number(order.total_cents),
        settledAt: new Date(
          (order.completed_at as string) ??
            (order.delivered_at as string) ??
            (order.updated_at as string),
        ).toISOString(),
        lines: [...lines, ...footerLines],
      } satisfies ReceiptData;
    });
    const hash = receiptHash(data);
    const pdf = buildReceiptPdf(data, hash);
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="recibo-${entryId.slice(0, 8)}.pdf"`,
        'content-length': String(pdf.length),
        'x-receipt-hash': hash,
      })
      .send(pdf);
  }

  /**
   * Cobranca Pix do saldo aberto de título proprio (pending/partial).
   * Reaproveita cobranca pending vigente do mesmo valor (idempotente);
   * expirada ou de valor divergente e encerrada e uma nova e gerada via
   * adapter (env PIX_PROVIDER; sem config = 503 pix_not_configured).
   * Titulo alheio = 404; pago/cancelado = 409.
   */
  @Post('me/financial-entries/:id/pix')
  @HttpCode(200)
  @Roles('customer')
  async createPixCharge(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Promise<Row> {
    assertUuid(id);
    const loadEntry = async (client: PoolClient, ctx: PortalContext, lock: boolean) => {
      const { rows } = await client.query<Row>(
        `select fe.* from financial_entries fe
          where fe.id = $1 and fe.type = 'receivable'
            and ${this.financialScope('$2', 'fe')}${lock ? ' for update of fe' : ''}`,
        [id, ctx.customerId],
      );
      if (!rows[0]) throw new NotFoundException('financial entry not found');
      return rows[0];
    };
    const openBalance = (entry: Row): number => {
      if (entry.status !== 'pending' && entry.status !== 'partial') {
        throw new ConflictException({
          message: 'financial entry is not open for payment',
          code: 'financial_entry_not_open',
        });
      }
      const balance = Number(entry.amount_cents) - Number(entry.paid_amount_cents);
      if (balance <= 0) {
        throw new ConflictException({
          message: 'financial entry has no open balance',
          code: 'financial_entry_not_open',
        });
      }
      return balance;
    };
    const pendingCharge = async (
      client: PoolClient,
      customerId: string,
    ): Promise<Row | null> => {
      const { rows } = await client.query<Row>(
        `select * from pix_charges
          where financial_entry_id = $1 and customer_id = $2 and status = 'pending'
          order by created_at desc limit 1`,
        [id, customerId],
      );
      return rows[0] ?? null;
    };

    // 1) Valida titulo/saldo e reaproveita cobranca vigente, se houver.
    const first = await this.withPortal(user, async (client, ctx) => {
      const entry = await loadEntry(client, ctx, false);
      const balance = openBalance(entry);
      const { rows } = await client.query<Row>(
        `select * from pix_charges
          where financial_entry_id = $1 and customer_id = $2 and status = 'pending'
          order by created_at desc limit 1`,
        [id, ctx.customerId],
      );
      const existing = rows[0] ?? null;
      const reusable =
        existing &&
        Number(existing.amount_cents) === balance &&
        (!existing.expires_at ||
          new Date(existing.expires_at as string).getTime() > Date.now());
      const settings = await loadTenantSettings(client);
      return {
        entry,
        balance,
        integration: integrationOf(settings),
        customerName: String(ctx.customer.name),
        customerId: ctx.customerId,
        customerDocument: (ctx.customer.document as string) ?? null,
        customerEmail: (ctx.customer.email as string) ?? null,
        customerPhone:
          (ctx.customer.mobile as string) ??
          (ctx.customer.whatsapp as string) ??
          (ctx.customer.phone as string) ??
          null,
        reusable: reusable ? existing : null,
      };
    });
    if (first.reusable) return mapPixCharge(first.reusable);

    // 2) Gera no adapter fora de transacao (gateway HTTP nao segura lock).
    // F12: credenciais Asaas do tenant primeiro, fallback .env.
    const adapter = pixAdapterForTenant(first.integration);
    const generated = await adapter.createCharge({
      amountCents: first.balance,
      description: String(first.entry.description),
      customerName: first.customerName,
      financialEntryId: id,
      customerId: first.customerId,
      customerDocument: first.customerDocument,
      customerEmail: first.customerEmail,
      customerPhone: first.customerPhone,
      dueDate: (first.entry.due_date as string | Date | null) ?? null,
    });

    // 3) Persiste com lock e revalidacao; corrida = reaproveita a vencedora.
    try {
      return await this.withPortal(user, async (client, ctx) => {
        const entry = await loadEntry(client, ctx, true);
        const balance = openBalance(entry);
        if (balance !== first.balance) {
          throw new ConflictException({
            message: 'open balance changed; generate a new Pix charge',
            code: 'pix_balance_changed',
          });
        }
        // Adapter pode reaproveitar cobranca do gateway (Asaas: payment
        // PENDING do titulo) e devolver txid ja gravado aqui (ex.: charge
        // local expirada): renova/reativa essa linha em vez de inserir
        // outra com o mesmo txid (unique global).
        const { rows: sameTxid } = await client.query<Row>(
          'select * from pix_charges where txid = $1 for update',
          [generated.txid],
        );
        const existingTxid = sameTxid[0] ?? null;
        if (
          existingTxid &&
          existingTxid.financial_entry_id === id &&
          existingTxid.customer_id === ctx.customerId &&
          existingTxid.status !== 'paid' &&
          Number(existingTxid.amount_cents) === balance
        ) {
          await client.query(
            `update pix_charges set status = 'canceled', updated_at = now()
              where financial_entry_id = $1 and status = 'pending' and id <> $2`,
            [id, existingTxid.id],
          );
          const { rows: renewed } = await client.query<Row>(
            `update pix_charges
                set status = 'pending', provider = $2, copy_paste = $3,
                    qr_code_base64 = $4, expires_at = $5, updated_at = now()
              where id = $1 returning *`,
            [
              existingTxid.id,
              generated.provider,
              generated.copyPaste,
              generated.qrCodeBase64,
              generated.expiresAt,
            ],
          );
          return mapPixCharge(renewed[0]);
        }
        const { rows: pendings } = await client.query<Row>(
          `select * from pix_charges
            where financial_entry_id = $1 and status = 'pending'
            order by created_at desc limit 1 for update`,
          [id],
        );
        const pending = pendings[0] ?? null;
        if (
          pending &&
          Number(pending.amount_cents) === balance &&
          (!pending.expires_at ||
            new Date(pending.expires_at as string).getTime() > Date.now())
        ) {
          return mapPixCharge(pending);
        }
        if (pending) {
          await client.query(
            `update pix_charges set status = $2, updated_at = now() where id = $1`,
            [
              pending.id,
              pending.expires_at &&
              new Date(pending.expires_at as string).getTime() <= Date.now()
                ? 'expired'
                : 'canceled',
            ],
          );
        }
        const { rows } = await client.query<Row>(
          `insert into pix_charges
             (tenant_id, customer_id, financial_entry_id, txid, provider,
              provider_charge_id, amount_cents, copy_paste, qr_code_base64,
              expires_at, created_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           returning *`,
          [
            user.tenantId,
            ctx.customerId,
            id,
            generated.txid,
            generated.provider,
            generated.providerChargeId,
            balance,
            generated.copyPaste,
            generated.qrCodeBase64,
            generated.expiresAt,
            ctx.userId,
          ],
        );
        await client.query(
          `insert into audit_logs
             (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
              before_state, after_state)
           values ($1, $2, $3, 'pix_charge', $4, 'create', null, $5)`,
          [
            user.tenantId,
            entry.branch_id ?? null,
            ctx.userId,
            rows[0].id,
            JSON.stringify({
              financial_entry_id: id,
              txid: generated.txid,
              provider: generated.provider,
              amount_cents: balance,
              customer_id: ctx.customerId,
            }),
          ],
        );
        return mapPixCharge(rows[0]);
      });
    } catch (error) {
      const pgError = error as { code?: string; constraint?: string };
      if (
        pgError?.code === '23505' &&
        pgError?.constraint === 'pix_charges_one_pending_idx'
      ) {
        const winner = await this.withPortal(user, (client, ctx) =>
          pendingCharge(client, ctx.customerId),
        );
        if (winner) return mapPixCharge(winner);
      }
      if (pgError?.code === '23505' && pgError?.constraint === 'pix_charges_txid_unique') {
        throw new ConflictException({
          message: 'pix txid already exists; try again',
          code: 'pix_txid_conflict',
        });
      }
      throw error;
    }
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
