import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Public } from '../auth/decorators';
import { asBody } from '../common/validation';
import { DatabaseService } from '../db/database.service';

/**
 * F11: POST /webhooks/pix -- baixa automatica do titulo.
 *
 * - Assinatura obrigatoria: header x-pix-signature (ou x-webhook-signature)
 *   = hex HMAC-SHA256(PIX_WEBHOOK_SECRET, corpo cru), prefixo "sha256="
 *   opcional, comparacao timingSafeEqual. Sem segredo configurado a rota
 *   rejeita tudo (503 pix_webhook_not_configured) -- nunca aceita aberto.
 * - Payload aceito: {txid, amount_cents} | {txid, valor: "123.45"} |
 *   formato BCB {pix: [{txid, valor, horario}]}. Status, quando presente,
 *   precisa indicar pagamento (paid/CONCLUIDA/...); outro status = ignorado.
 * - Idempotencia por txid: replay de cobranca ja paga devolve 200
 *   already_paid sem nova baixa nem novo audit. Valor divergente do da
 *   cobranca NAO baixa (amount_mismatch, audit uma vez por valor).
 * - Sem sessao: a transacao roda so com app.pix_txid (migration 0008),
 *   expondo apenas aquela cobranca/titulo. Lock nas duas linhas.
 */

type Row = Record<string, unknown>;

interface PixEvent {
  txid: string;
  amountCents: number;
  paid: boolean;
}

const PAID_STATUSES = new Set([
  'paid', 'concluida', 'concluido', 'completed', 'approved', 'received',
  'pago', 'liquidado', 'settled',
]);

function parseAmountCents(record: Row): number | null {
  if (typeof record.amount_cents === 'number' && Number.isInteger(record.amount_cents)) {
    return record.amount_cents;
  }
  if (typeof record.amountCents === 'number' && Number.isInteger(record.amountCents)) {
    return record.amountCents;
  }
  const valor = record.valor ?? record.amount;
  if (typeof valor === 'string' && /^\d+(\.\d{1,2})?$/.test(valor.trim())) {
    return Math.round(Number(valor) * 100);
  }
  if (typeof valor === 'number' && Number.isFinite(valor) && valor >= 0) {
    return Math.round(valor * 100);
  }
  return null;
}

function parseEvents(rawBody: unknown): PixEvent[] {
  const body = asBody(rawBody);
  const items = Array.isArray(body.pix) ? body.pix : [body];
  if (!items.length || items.length > 50) {
    throw new BadRequestException('pix payload must contain 1 to 50 events');
  }
  return items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestException('each pix event must be a JSON object');
    }
    const record = item as Row;
    const txid = typeof record.txid === 'string' ? record.txid.trim() : '';
    if (!/^[A-Za-z0-9]{1,64}$/.test(txid)) {
      throw new BadRequestException('txid is required (alphanumeric, max 64)');
    }
    const amountCents = parseAmountCents(record);
    if (amountCents === null || amountCents < 0) {
      throw new BadRequestException('amount_cents or valor is required');
    }
    const status =
      typeof record.status === 'string' ? record.status.trim().toLowerCase() : null;
    return { txid, amountCents, paid: status === null || PAID_STATUSES.has(status) };
  });
}

function verifySignature(
  secret: string,
  raw: Buffer,
  provided: string | undefined,
): boolean {
  if (!provided) return false;
  const given = provided.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}

interface WebhookRequest {
  rawBody?: Buffer;
}

@Controller('webhooks')
export class PixWebhookController {
  constructor(private readonly db: DatabaseService) {}

  @Public()
  @Post('pix')
  @HttpCode(200)
  async pix(
    @Body() rawBody: unknown,
    @Req() req: WebhookRequest,
    @Headers('x-pix-signature') pixSignature?: string,
    @Headers('x-webhook-signature') webhookSignature?: string,
  ): Promise<Row> {
    const secret = process.env.PIX_WEBHOOK_SECRET?.trim();
    if (!secret) {
      throw new ServiceUnavailableException({
        message: 'webhook Pix nao configurado (PIX_WEBHOOK_SECRET)',
        code: 'pix_webhook_not_configured',
      });
    }
    // Corpo cru quando disponivel (main.ts rawBody); fallback p/ o JSON
    // re-serializado (mesma convencao documentada p/ quem assina).
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(rawBody ?? {}), 'utf8');
    if (!verifySignature(secret, raw, pixSignature ?? webhookSignature)) {
      throw new UnauthorizedException({
        message: 'invalid pix webhook signature',
        code: 'invalid_signature',
      });
    }
    const events = parseEvents(rawBody);
    const processed: Row[] = [];
    for (const event of events) {
      processed.push({ txid: event.txid, result: await this.applyEvent(event) });
    }
    return { received: true, processed };
  }

  private applyEvent(event: PixEvent): Promise<string> {
    if (!event.paid) return Promise.resolve('ignored');
    return this.db.withPixTxid(event.txid, async (client) => {
      const { rows: charges } = await client.query<Row>(
        'select * from pix_charges where txid = $1 for update',
        [event.txid],
      );
      const charge = charges[0];
      if (!charge) return 'not_found';
      if (charge.status === 'paid') return 'already_paid';

      const { rows: entries } = await client.query<Row>(
        'select * from financial_entries where id = $1 for update',
        [charge.financial_entry_id],
      );
      const entry = entries[0];
      if (!entry) return 'not_found';

      const chargeAmount = Number(charge.amount_cents);
      const amount = Number(entry.amount_cents);
      const paidAmount = Number(entry.paid_amount_cents);
      const balance = amount - paidAmount;

      const audit = async (after: Row): Promise<void> => {
        await client.query(
          `insert into audit_logs
             (tenant_id, branch_id, actor_user_id, entity, entity_id, action,
              before_state, after_state)
           values ($1, $2, null, 'financial_entry', $3, 'update', $4, $5)`,
          [
            charge.tenant_id,
            entry.branch_id ?? null,
            entry.id,
            JSON.stringify({
              status: entry.status,
              paid_amount_cents: paidAmount,
              paid_at: entry.paid_at,
            }),
            JSON.stringify(after),
          ],
        );
      };

      // Valor divergente (ou titulo ja baixado/cancelado por outro canal
      // com saldo menor que a cobranca): nao baixa; registra uma vez.
      if (event.amountCents !== chargeAmount || balance < event.amountCents
          || entry.status === 'canceled') {
        if (Number(charge.webhook_mismatch_amount_cents ?? -1) !== event.amountCents) {
          await client.query(
            `update pix_charges
                set webhook_mismatch_amount_cents = $2, updated_at = now()
              where id = $1`,
            [charge.id, event.amountCents],
          );
          await audit({
            status: entry.status,
            paid_amount_cents: paidAmount,
            paid_at: entry.paid_at,
            pix: {
              txid: event.txid,
              result: 'amount_mismatch',
              charge_amount_cents: chargeAmount,
              received_amount_cents: event.amountCents,
              entry_balance_cents: balance,
            },
          });
        }
        return 'amount_mismatch';
      }

      const nextPaid = paidAmount + event.amountCents;
      const status = nextPaid === amount ? 'paid' : 'partial';
      const { rows: updated } = await client.query<Row>(
        `update financial_entries
            set paid_amount_cents = $2, status = $3,
                paid_at = case when $3 = 'paid' then now() else paid_at end,
                updated_at = now()
          where id = $1
          returning status, paid_amount_cents, paid_at`,
        [entry.id, nextPaid, status],
      );
      await client.query(
        `update pix_charges
            set status = 'paid', paid_at = now(),
                webhook_mismatch_amount_cents = null, updated_at = now()
          where id = $1`,
        [charge.id],
      );
      await audit({
        status: updated[0].status,
        paid_amount_cents: Number(updated[0].paid_amount_cents),
        paid_at: updated[0].paid_at,
        pix: { txid: event.txid, result: 'paid', amount_cents: event.amountCents },
      });
      return 'paid';
    });
  }
}
