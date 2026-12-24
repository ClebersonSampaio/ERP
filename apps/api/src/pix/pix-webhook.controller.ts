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
import {
  integrationOf,
  resolveAsaasWebhookToken,
} from '../settings/tenant-settings';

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
 *
 * Asaas (PIX_PROVIDER=asaas, header asaas-access-token presente, ou corpo
 * {event, payment}): valida o header (timing-safe; invalido/ausente =
 * 401, sem token configurado = 503) contra o token efetivo -- F12:
 * primeiro o ASAAS_WEBHOOK_TOKEN do tenant dono da cobranca
 * (payment.id = txid -> tenant_settings, policy da migration 0010;
 * a leitura pre-auth expoe so o ciphertext p/ este processo e nada
 * e devolvido), fallback ASAAS_WEBHOOK_TOKEN do .env. Evento sem
 * payment.id de cobranca existente so valida pelo token do .env.
 * PAYMENT_RECEIVED/PAYMENT_CONFIRMED baixam
 * pelo txid = payment.id (idempotente: replay = already_paid, sem nova
 * baixa/audit); demais eventos = 200 ignorado. txid sem pix_charge
 * correspondente NAO baixa (externalReference sozinho nao vincula: sem
 * charge nao ha tenant/valor conferiveis sob RLS) = 200 not_found.
 */

type Row = Record<string, unknown>;

interface PixEvent {
  txid: string;
  /** null = valor nao informado; usa o valor da cobranca. */
  amountCents: number | null;
  paid: boolean;
  paidAt?: Date | null;
  provider?: string;
  event?: string;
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
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(txid)) {
      throw new BadRequestException('txid is required (max 64)');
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


function timingSafeStringEqual(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** paymentDate/confirmedDate Asaas: data ou datetime; data pura = meio-dia -03. */
function parseAsaasPaidAt(payment: Row): Date | null {
  for (const value of [payment.paymentDate, payment.confirmedDate]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const text = value.trim();
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text)
      ? new Date(`${text}T12:00:00-03:00`)
      : new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

const ASAAS_PAID_EVENTS = new Set(['PAYMENT_RECEIVED', 'PAYMENT_CONFIRMED']);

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
    @Headers('asaas-access-token') asaasAccessToken?: string,
  ): Promise<Row> {
    if (this.isAsaasWebhook(rawBody, asaasAccessToken)) {
      return this.asaasWebhook(rawBody, asaasAccessToken);
    }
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


  private isAsaasWebhook(rawBody: unknown, asaasAccessToken?: string): boolean {
    if (process.env.PIX_PROVIDER?.trim().toLowerCase() === 'asaas') return true;
    if (asaasAccessToken !== undefined) return true;
    const body =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Row)
        : null;
    return Boolean(
      body &&
        typeof body.event === 'string' &&
        body.payment &&
        typeof body.payment === 'object',
    );
  }

  /**
   * F12: token efetivo do webhook -- tenant da cobranca (txid) primeiro,
   * fallback .env. A consulta roda com app.pix_txid: a policy da 0010
   * so expoe a linha daquele tenant; sem cobranca, so o .env valida.
   */
  private async asaasWebhookToken(txid: string): Promise<string | null> {
    if (/^[A-Za-z0-9_-]{1,64}$/.test(txid)) {
      const row = await this.db.withPixTxid(txid, async (client) => {
        const { rows } = await client.query<Row>(
          `select integration_settings from tenant_settings
            where tenant_id = (select tenant_id from pix_charges where txid = $1)`,
          [txid],
        );
        return rows[0] ?? null;
      });
      if (row) return resolveAsaasWebhookToken(integrationOf(row));
    }
    return process.env.ASAAS_WEBHOOK_TOKEN?.trim() || null;
  }

  private async asaasWebhook(
    rawBody: unknown,
    asaasAccessToken?: string,
  ): Promise<Row> {
    const body = asBody(rawBody);
    const event = typeof body.event === 'string' ? body.event.trim() : '';
    if (!event) {
      throw new BadRequestException('event is required');
    }
    const payment =
      body.payment && typeof body.payment === 'object' && !Array.isArray(body.payment)
        ? (body.payment as Row)
        : null;
    const txid = typeof payment?.id === 'string' ? payment.id.trim() : '';
    const token = await this.asaasWebhookToken(txid);
    if (!token) {
      throw new ServiceUnavailableException({
        message:
          'webhook Asaas nao configurado (token do tenant em Configuracoes > Integracoes ou ASAAS_WEBHOOK_TOKEN)',
        code: 'pix_webhook_not_configured',
      });
    }
    if (!timingSafeStringEqual(asaasAccessToken, token)) {
      throw new UnauthorizedException({
        message: 'invalid asaas webhook token',
        code: 'invalid_webhook_token',
      });
    }
    if (!ASAAS_PAID_EVENTS.has(event)) {
      return { received: true, ignored: true, event };
    }
    if (!payment || !/^[A-Za-z0-9_-]{1,64}$/.test(txid)) {
      throw new BadRequestException('payment.id is required (max 64)');
    }
    const value = payment.value;
    const amountCents =
      typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value * 100)
        : null;
    const result = await this.applyEvent({
      txid,
      amountCents,
      paid: true,
      paidAt: parseAsaasPaidAt(payment),
      provider: 'asaas',
      event,
    });
    return { received: true, processed: [{ txid, result }] };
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
      const receivedAmount = event.amountCents ?? chargeAmount;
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
      if (receivedAmount !== chargeAmount || balance < receivedAmount
          || entry.status === 'canceled') {
        if (Number(charge.webhook_mismatch_amount_cents ?? -1) !== receivedAmount) {
          await client.query(
            `update pix_charges
                set webhook_mismatch_amount_cents = $2, updated_at = now()
              where id = $1`,
            [charge.id, receivedAmount],
          );
          await audit({
            status: entry.status,
            paid_amount_cents: paidAmount,
            paid_at: entry.paid_at,
            pix: {
              txid: event.txid,
              result: 'amount_mismatch',
              charge_amount_cents: chargeAmount,
              received_amount_cents: receivedAmount,
              entry_balance_cents: balance,
            },
          });
        }
        return 'amount_mismatch';
      }

      const nextPaid = paidAmount + receivedAmount;
      const status = nextPaid === amount ? 'paid' : 'partial';
      const { rows: updated } = await client.query<Row>(
        `update financial_entries
            set paid_amount_cents = $2, status = $3,
                paid_at = case when $3 = 'paid'
                               then coalesce($4::timestamptz, now())
                               else paid_at end,
                updated_at = now()
          where id = $1
          returning status, paid_amount_cents, paid_at`,
        [entry.id, nextPaid, status, event.paidAt ?? null],
      );
      await client.query(
        `update pix_charges
            set status = 'paid', paid_at = coalesce($2::timestamptz, now()),
                webhook_mismatch_amount_cents = null, updated_at = now()
          where id = $1`,
        [charge.id, event.paidAt ?? null],
      );
      await audit({
        status: updated[0].status,
        paid_amount_cents: Number(updated[0].paid_amount_cents),
        paid_at: updated[0].paid_at,
        pix: {
          txid: event.txid,
          result: 'paid',
          amount_cents: receivedAmount,
          ...(event.provider ? { provider: event.provider } : {}),
          ...(event.event ? { event: event.event } : {}),
        },
      });
      return 'paid';
    });
  }
}
