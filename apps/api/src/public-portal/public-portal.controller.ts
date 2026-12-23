import {
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Public } from '../auth/decorators';
import { clientIp, type HttpRequestLike } from '../common/client-ip';
import { PublicRateLimitGuard } from '../common/public-rate-limit.guard';
import { asBody } from '../common/validation';
import { DatabaseService } from '../db/database.service';
import { parsePublicApprove } from './public-portal.dto';

/**
 * Area do cliente (F8): portal publico pelo QR do equipamento, sem login.
 * Tudo roda no contexto withPublicQrToken (RLS por app.qr_token, policies
 * da F2 + 0006): so o asset daquele token, suas OS e itens ficam visiveis.
 * Respostas mascaradas (sem documento/endereco/contatos/ids internos) e
 * token invalido/inexistente sempre com o mesmo 404 (anti-enumeracao),
 * atras do rate limit por IP/token.
 */

type Row = Record<string, unknown>;

/** 404 uniforme: nao distingue token malformado, inexistente ou sem acesso. */
const assetNotFound = (): NotFoundException =>
  new NotFoundException({ message: 'asset not found', code: 'asset_not_found' });

const maskSerial = (serial: string): string =>
  serial.length <= 4 ? '***' : `***${serial.slice(-4)}`;

const maskName = (name: string): string => {
  const [first, second] = name.trim().split(/\s+/);
  if (!second) return `${first.slice(0, 2)}***`;
  return `${first} ${second[0]}***`;
};

interface PublicAssetRow {
  id: string;
  tenant_id: string;
  category: string | null;
  brand: string | null;
  model: string | null;
  status: string;
  serial_number: string;
  purchased_at: string | null;
  warranty_until: string | null;
  customer_name: string;
  tenant_name: string;
}

async function findAsset(client: PoolClient, qrToken: string): Promise<PublicAssetRow> {
  const { rows } = await client.query<PublicAssetRow>(
    `select a.id, a.tenant_id, a.category, a.brand, a.model, a.status,
            a.serial_number, a.purchased_at, a.warranty_until,
            c.name as customer_name, t.name as tenant_name
     from assets a
     join customers c on c.tenant_id = a.tenant_id and c.id = a.customer_id
     join tenants t on t.id = a.tenant_id
     where a.qr_token = $1`,
    [qrToken],
  );
  if (!rows[0]) throw assetNotFound();
  return rows[0];
}

const ORDER_SUMMARY_SELECT = `
  select id, code, status, priority, reported_issue, found_issue,
         opened_at, completed_at, warranty_until,
         approved_by_name, approved_at, approval_channel,
         parts_total_cents, services_total_cents, total_cents
  from service_orders`;

function mapOrderSummary(row: Row): Row {
  return {
    code: Number(row.code),
    status: row.status,
    opened_at: row.opened_at,
    completed_at: row.completed_at,
    warranty_until: row.warranty_until,
    total_cents: Number(row.total_cents),
  };
}

@Controller('public/assets')
@UseGuards(PublicRateLimitGuard)
export class PublicAssetsController {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Equipamento mascarado + garantia ativa + historico resumido de OS +
   * orcamento aberto (aguardando_aprovacao) com itens/totais, ou o ultimo
   * orcamento ja aprovado. Sem ids internos nem dados pessoais alem do
   * nome/serie mascarados (mesmo mascaramento da F2).
   */
  @Public()
  @Get(':qrToken')
  async byQrToken(@Param('qrToken') qrToken: string): Promise<Row> {
    if (qrToken.length > 512) throw assetNotFound();
    return this.db.withPublicQrToken(qrToken, async (client) => {
      const asset = await findAsset(client, qrToken);

      const { rows: orders } = await client.query<Row>(
        `${ORDER_SUMMARY_SELECT}
         where asset_id = $1
         order by opened_at desc, code desc limit 10`,
        [asset.id],
      );
      const openQuoteRow = orders.find((row) => row.status === 'aguardando_aprovacao');
      // Orcamento aberto pode estar fora dos 10 recentes em historico longo.
      const { rows: openRows } = openQuoteRow
        ? { rows: [openQuoteRow] }
        : await client.query<Row>(
            `${ORDER_SUMMARY_SELECT}
             where asset_id = $1 and status = 'aguardando_aprovacao'
             order by opened_at desc, code desc limit 1`,
            [asset.id],
          );
      const open = openRows[0] ?? null;

      let openQuote: Row | null = null;
      if (open) {
        const { rows: items } = await client.query<Row>(
          `select type, description, sku, quantity, unit_price_cents,
                  discount_cents, line_total_cents
           from service_order_items
           where service_order_id = $1
           order by created_at, id`,
          [open.id],
        );
        openQuote = {
          code: Number(open.code),
          status: open.status,
          opened_at: open.opened_at,
          reported_issue: open.reported_issue,
          found_issue: open.found_issue,
          items: items.map((item) => ({
            type: item.type,
            description: item.description,
            sku: item.sku,
            quantity: Number(item.quantity),
            unit_price_cents: Number(item.unit_price_cents),
            discount_cents: Number(item.discount_cents),
            line_total_cents: Number(item.line_total_cents),
          })),
          parts_total_cents: Number(open.parts_total_cents),
          services_total_cents: Number(open.services_total_cents),
          total_cents: Number(open.total_cents),
        };
      }

      // Garantia ativa: servico concluido/entregue ainda no prazo tem
      // prioridade; senao, a garantia do equipamento (assets.warranty_until).
      const { rows: warrantyRows } = await client.query<Row>(
        `select code, warranty_until from service_orders
         where asset_id = $1
           and status in ('concluida', 'entregue')
           and warranty_until is not null and warranty_until >= now()
         order by warranty_until desc, completed_at desc limit 1`,
        [asset.id],
      );
      const assetWarrantyActive = asset.warranty_until !== null
        && new Date(asset.warranty_until) >= new Date(new Date().toDateString());
      const warranty = warrantyRows[0]
        ? {
            active: true,
            until: warrantyRows[0].warranty_until,
            source: 'service_order',
            service_order_code: Number(warrantyRows[0].code),
          }
        : assetWarrantyActive
          ? {
              active: true,
              until: asset.warranty_until,
              source: 'asset',
              service_order_code: null,
            }
          : { active: false, until: null, source: null, service_order_code: null };

      const approvedRow = open
        ? undefined
        : orders.find((row) => row.approved_at !== null);
      return {
        asset: {
          category: asset.category,
          brand: asset.brand,
          model: asset.model,
          status: asset.status,
          serial_number_masked: maskSerial(asset.serial_number),
          purchased_at: asset.purchased_at,
          warranty_until: asset.warranty_until,
        },
        customer: { name_masked: maskName(asset.customer_name) },
        tenant: { name: asset.tenant_name },
        warranty,
        service_orders: orders.map(mapOrderSummary),
        open_quote: openQuote,
        approved_quote: approvedRow
          ? {
              code: Number(approvedRow.code),
              status: approvedRow.status,
              approved_by_name_masked: maskName(approvedRow.approved_by_name as string),
              approved_at: approvedRow.approved_at,
              approval_channel: approvedRow.approval_channel,
              total_cents: Number(approvedRow.total_cents),
            }
          : null,
      };
    });
  }

  /**
   * Aprovacao do orcamento aberto pelo portal: so a OS em
   * aguardando_aprovacao deste equipamento transiciona p/ aprovada
   * (maquina de estados da F4), gravando aceite (nome/data/IP/canal
   * 'portal'), assinatura como anexo kind='signature' e auditoria.
   * Repetir a aprovacao ou aprovar sem orcamento aberto = 409 sem
   * alterar estado; token invalido = mesmo 404 uniforme do GET.
   */
  @Public()
  @Post(':qrToken/approve')
  async approve(
    @Param('qrToken') qrToken: string,
    @Body() rawBody: unknown,
    @Req() req: HttpRequestLike,
  ): Promise<Row> {
    if (qrToken.length > 512) throw assetNotFound();
    const dto = parsePublicApprove(asBody(rawBody));
    const ip = clientIp(req);
    return this.db.withPublicQrToken(qrToken, async (client) => {
      const asset = await findAsset(client, qrToken);
      const { rows } = await client.query<Row>(
        `select id, code, status, total_cents from service_orders
         where asset_id = $1 and status = 'aguardando_aprovacao'
         order by opened_at desc, code desc limit 1
         for update`,
        [asset.id],
      );
      const order = rows[0];
      if (!order) {
        const { rows: approved } = await client.query<Row>(
          `select code from service_orders
           where asset_id = $1 and approved_at is not null
           order by approved_at desc limit 1`,
          [asset.id],
        );
        throw new ConflictException(
          approved[0]
            ? { message: 'quote already approved', code: 'already_approved' }
            : { message: 'no open quote to approve', code: 'no_open_quote' },
        );
      }
      const { rows: updated } = await client.query<Row>(
        `update service_orders
         set status = 'aprovada', approved_by_name = $2, approved_at = now(),
             approved_ip = $3::inet, approval_channel = 'portal',
             updated_at = now()
         where id = $1 and status = 'aguardando_aprovacao'
         returning code, status, approved_by_name, approved_at,
                   approval_channel, total_cents`,
        [order.id, dto.approvedByName, ip],
      );
      if (!updated[0]) {
        throw new ConflictException({
          message: 'quote already approved',
          code: 'already_approved',
        });
      }
      // Id gerado aqui: sem policy publica de select em anexos, um
      // RETURNING seria barrado pelo RLS (e o portal nao le anexos).
      const signatureAttachmentId = randomUUID();
      await client.query(
        `insert into service_order_attachments
           (id, tenant_id, service_order_id, kind, storage_key, file_name,
            content_type, size_bytes, status, uploaded_by, uploaded_at,
            inline_data)
         values ($1, $2, $3, 'signature', $4, 'assinatura-portal.svg',
                 'image/svg+xml', $5, 'uploaded', null, now(), $6)`,
        [
          signatureAttachmentId,
          asset.tenant_id,
          order.id,
          `portal/${asset.tenant_id}/${order.id as string}/assinatura-${randomUUID()}.svg`,
          dto.signatureSizeBytes,
          dto.signatureSvg,
        ],
      );
      await client.query(
        `insert into audit_logs
           (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
            before_state, after_state)
         values ($1, null, null, 'service_order', $2, 'update', $3, $4)`,
        [
          asset.tenant_id,
          order.id,
          JSON.stringify({ status: 'aguardando_aprovacao', approved_at: null }),
          JSON.stringify({
            status: 'aprovada',
            approved_by_name: updated[0].approved_by_name,
            approved_at: updated[0].approved_at,
            approved_ip: ip,
            approval_channel: 'portal',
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
}
