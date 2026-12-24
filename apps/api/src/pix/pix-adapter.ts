import { ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';

/**
 * F11: adapter de gateway Pix desacoplado. A API so conhece esta
 * interface; o provedor e escolhido por env, nunca fingido:
 *
 * - PIX_PROVIDER=static (+ PIX_KEY, PIX_RECEIVER_NAME, PIX_RECEIVER_CITY):
 *   BR Code estatico (EMV) com valor e txid, pagavel direto na chave Pix
 *   do recebedor. Sem PSP: a confirmacao chega pelo POST /webhooks/pix
 *   (ex.: servico/banco que notifica o recebimento com HMAC).
 * - PIX_PROVIDER=http (+ PIX_GATEWAY_URL, PIX_GATEWAY_API_KEY): POST JSON
 *   {txid, amount_cents, description, expires_in_minutes} com Bearer; a
 *   resposta precisa trazer copy_paste (ou qr_code/pixCopyPaste) e pode
 *   trazer qr_code_base64, txid, provider_charge_id, expires_at. E a
 *   costura p/ um PSP/gateway proprio; mTLS/OAuth de PSP especifico fica
 *   atras desse servico, fora desta API.
 * - Sem PIX_PROVIDER (ou config incompleta): 503 pix_not_configured.
 *   Nunca geramos cobranca "de mentira" nem marcamos nada como pago.
 *
 * PIX_CHARGE_EXPIRES_MINUTES (default 30): janela de reaproveitamento da
 * cobranca pending e expires_at devolvido ao cliente.
 */

export interface PixChargeRequest {
  amountCents: number;
  description: string;
  customerName: string;
}

export interface PixChargeResult {
  provider: string;
  txid: string;
  copyPaste: string;
  qrCodeBase64: string | null;
  providerChargeId: string | null;
  expiresAt: Date;
}

export interface PixGatewayAdapter {
  readonly name: string;
  createCharge(request: PixChargeRequest): Promise<PixChargeResult>;
}

export function pixExpiresMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PIX_CHARGE_EXPIRES_MINUTES ?? 30);
  return Number.isInteger(value) && value >= 1 && value <= 10080 ? value : 30;
}

/** txid Pix: 32 hex (dentro do limite 26-35 do cob, alfanumerico). */
export function newPixTxid(): string {
  return randomUUID().replace(/-/g, '');
}

function notConfigured(detail: string): ServiceUnavailableException {
  return new ServiceUnavailableException({
    message: `Pix nao configurado: ${detail}`,
    code: 'pix_not_configured',
  });
}

// ---- BR Code (EMV) estatico -------------------------------------------

function emv(id: string, value: string): string {
  return `${id}${String(value.length).padStart(2, '0')}${value}`;
}

/** Nome/cidade do BR Code: maiusculas, sem acento, limites do padrao. */
function emvText(value: string, max: number): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, '')
    .trim()
    .slice(0, max);
}

function crc16(payload: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(payload, 'utf8')) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function buildStaticPixCopyPaste(input: {
  key: string;
  receiverName: string;
  receiverCity: string;
  amountCents: number;
  txid: string;
}): string {
  const amount = (input.amountCents / 100).toFixed(2);
  const merchantAccount = emv('00', 'br.gov.bcb.pix') + emv('01', input.key);
  const payload =
    emv('00', '01') +
    emv('01', '12') + // uso unico (valor fechado)
    emv('26', merchantAccount) +
    emv('52', '0000') +
    emv('53', '986') +
    emv('54', amount) +
    emv('58', 'BR') +
    emv('59', emvText(input.receiverName, 25)) +
    emv('60', emvText(input.receiverCity, 15)) +
    emv('62', emv('05', input.txid)) +
    '6304';
  return payload + crc16(payload);
}

async function qrPngBase64(copyPaste: string): Promise<string> {
  const dataUrl = await QRCode.toDataURL(copyPaste, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
  });
  return dataUrl.replace(/^data:image\/png;base64,/, '');
}

class StaticPixAdapter implements PixGatewayAdapter {
  readonly name = 'static';

  constructor(
    private readonly key: string,
    private readonly receiverName: string,
    private readonly receiverCity: string,
  ) {}

  async createCharge(request: PixChargeRequest): Promise<PixChargeResult> {
    const txid = newPixTxid();
    const copyPaste = buildStaticPixCopyPaste({
      key: this.key,
      receiverName: this.receiverName,
      receiverCity: this.receiverCity,
      amountCents: request.amountCents,
      txid,
    });
    return {
      provider: this.name,
      txid,
      copyPaste,
      qrCodeBase64: await qrPngBase64(copyPaste),
      providerChargeId: null,
      expiresAt: new Date(Date.now() + pixExpiresMinutes() * 60_000),
    };
  }
}

class HttpPixAdapter implements PixGatewayAdapter {
  readonly name = 'http';

  constructor(
    private readonly url: string,
    private readonly apiKey: string,
  ) {}

  async createCharge(request: PixChargeRequest): Promise<PixChargeResult> {
    const txid = newPixTxid();
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          txid,
          amount_cents: request.amountCents,
          description: request.description,
          customer_name: request.customerName,
          expires_in_minutes: pixExpiresMinutes(),
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ServiceUnavailableException({
        message: 'gateway Pix inacessivel',
        code: 'pix_gateway_unavailable',
      });
    }
    if (!response.ok) {
      throw new ServiceUnavailableException({
        message: `gateway Pix respondeu ${response.status}`,
        code: 'pix_gateway_unavailable',
      });
    }
    const data = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const copyPaste = [data?.copy_paste, data?.qr_code, data?.pixCopyPaste].find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (!data || !copyPaste) {
      throw new ServiceUnavailableException({
        message: 'gateway Pix nao retornou copy_paste',
        code: 'pix_gateway_unavailable',
      });
    }
    const gatewayTxid =
      typeof data.txid === 'string' && /^[A-Za-z0-9]{1,64}$/.test(data.txid)
        ? data.txid
        : txid;
    const qrFromGateway = [data.qr_code_base64, data.qrCodeBase64].find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    const expiresAt =
      typeof data.expires_at === 'string' && !Number.isNaN(Date.parse(data.expires_at))
        ? new Date(data.expires_at)
        : new Date(Date.now() + pixExpiresMinutes() * 60_000);
    return {
      provider: this.name,
      txid: gatewayTxid,
      copyPaste,
      qrCodeBase64: qrFromGateway
        ? qrFromGateway.replace(/^data:image\/png;base64,/, '')
        : await qrPngBase64(copyPaste),
      providerChargeId:
        typeof data.provider_charge_id === 'string'
          ? data.provider_charge_id
          : typeof data.id === 'string'
            ? data.id
            : null,
      expiresAt,
    };
  }
}

/** Adapter configurado por env, ou 503 claro (nunca cobranca fingida). */
export function pixAdapterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PixGatewayAdapter {
  const provider = env.PIX_PROVIDER?.trim().toLowerCase();
  if (provider === 'static') {
    const key = env.PIX_KEY?.trim();
    const receiverName = env.PIX_RECEIVER_NAME?.trim();
    const receiverCity = env.PIX_RECEIVER_CITY?.trim();
    if (!key || !receiverName || !receiverCity) {
      throw notConfigured(
        'PIX_PROVIDER=static exige PIX_KEY, PIX_RECEIVER_NAME e PIX_RECEIVER_CITY',
      );
    }
    return new StaticPixAdapter(key, receiverName, receiverCity);
  }
  if (provider === 'http') {
    const url = env.PIX_GATEWAY_URL?.trim();
    const apiKey = env.PIX_GATEWAY_API_KEY?.trim();
    if (!url || !apiKey) {
      throw notConfigured('PIX_PROVIDER=http exige PIX_GATEWAY_URL e PIX_GATEWAY_API_KEY');
    }
    return new HttpPixAdapter(url, apiKey);
  }
  throw notConfigured('defina PIX_PROVIDER=static ou PIX_PROVIDER=http');
}
