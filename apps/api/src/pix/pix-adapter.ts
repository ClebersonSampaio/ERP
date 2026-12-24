import {
  BadGatewayException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import {
  resolveAsaasCredentials,
  type AsaasCredentials,
  type IntegrationSettings,
} from '../settings/tenant-settings';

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
 * - F12: credenciais Asaas do tenant_settings (admin, cifradas) tem
 *   prioridade sobre o .env (pixAdapterForTenant); enabled=false nas
 *   configuracoes desativa o Asaas do tenant mesmo com env presente.
 * - PIX_PROVIDER=asaas (+ ASAAS_BASE_URL, ASAAS_API_KEY): AsaasPixAdapter
 *   (cliente por CPF/CNPJ, cobranca PIX com externalReference = titulo,
 *   txid = payment.id "pay_..."); confirmacao via POST /webhooks/pix com
 *   header asaas-access-token == ASAAS_WEBHOOK_TOKEN.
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
  /** Titulo (financial_entries.id); externalReference no Asaas. */
  financialEntryId?: string;
  customerId?: string;
  /** CPF/CNPJ do cliente (customers.document, so digitos). */
  customerDocument?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  /** Vencimento do titulo (financial_entries.due_date). */
  dueDate?: string | Date | null;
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


// ---- Asaas (PIX_PROVIDER=asaas) ----------------------------------------

type JsonRow = Record<string, unknown>;

function asaasUnavailable(detail: string): ServiceUnavailableException {
  // Nunca vaza corpo da resposta nem a API key: so o status/origem.
  return new ServiceUnavailableException({
    message: `gateway Pix (Asaas) indisponivel: ${detail}`,
    code: 'pix_gateway_unavailable',
  });
}

/** Hoje (YYYY-MM-DD) em America/Sao_Paulo, fuso do vencimento Asaas. */
function todaySaoPaulo(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function toDateOnly(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return match ? match[1] : null;
}

/** dueDate Asaas: vencimento do titulo; vencido/ausente = amanha. */
export function asaasDueDate(
  dueDate: string | Date | null | undefined,
  now: Date = new Date(),
): string {
  const today = todaySaoPaulo(now);
  const wanted = toDateOnly(dueDate);
  if (wanted && wanted >= today) return wanted;
  const tomorrow = new Date(`${today}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  return tomorrow.toISOString().slice(0, 10);
}

/**
 * Cobranca Pix no Asaas v3: reaproveita/cria o cliente por CPF/CNPJ,
 * reaproveita pagamento PENDING do mesmo titulo/valor (externalReference)
 * ou cria billingType=PIX, e busca o QR (encodedImage/payload).
 * txid devolvido = payment.id (ex.: pay_123...), gravado em pix_charges.
 */
export class AsaasPixAdapter implements PixGatewayAdapter {
  readonly name = 'asaas';

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async request(path: string, init?: RequestInit): Promise<JsonRow> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'ERP/1.0',
          access_token: this.apiKey,
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw asaasUnavailable('sem resposta (rede/timeout)');
    }
    if (!response.ok) {
      throw asaasUnavailable(`respondeu ${response.status}`);
    }
    const data = (await response.json().catch(() => null)) as JsonRow | null;
    if (!data || typeof data !== 'object') {
      throw asaasUnavailable('resposta invalida');
    }
    return data;
  }

  private async customerId(request: PixChargeRequest): Promise<string> {
    const document = (request.customerDocument ?? '').replace(/\D/g, '');
    if (document.length !== 11 && document.length !== 14) {
      throw new UnprocessableEntityException({
        message: 'cliente sem CPF/CNPJ valido para gerar cobranca Pix',
        code: 'customer_document_required',
      });
    }
    const found = await this.request(
      `/customers?cpfCnpj=${encodeURIComponent(document)}&limit=1`,
    );
    const existing = Array.isArray(found.data) ? (found.data[0] as JsonRow) : null;
    if (existing && typeof existing.id === 'string' && existing.id) {
      return existing.id;
    }
    const phone = (request.customerPhone ?? '').replace(/\D/g, '');
    const created = await this.request('/customers', {
      method: 'POST',
      body: JSON.stringify({
        name: request.customerName,
        cpfCnpj: document,
        ...(request.customerEmail ? { email: request.customerEmail } : {}),
        ...(phone.length >= 10 ? { mobilePhone: phone } : {}),
        ...(request.customerId ? { externalReference: request.customerId } : {}),
      }),
    });
    if (typeof created.id !== 'string' || !created.id) {
      throw asaasUnavailable('nao retornou o cliente criado');
    }
    return created.id;
  }

  /** Pagamento PENDING ja aberto p/ o titulo/valor (retry sem duplicar). */
  private async pendingPaymentId(
    request: PixChargeRequest,
  ): Promise<string | null> {
    if (!request.financialEntryId) return null;
    const query = new URLSearchParams({
      externalReference: request.financialEntryId,
      billingType: 'PIX',
      status: 'PENDING',
      limit: '10',
    });
    const listed = await this.request(`/payments?${query.toString()}`);
    const items = Array.isArray(listed.data) ? (listed.data as JsonRow[]) : [];
    const match = items.find(
      (item) =>
        typeof item.id === 'string' &&
        typeof item.value === 'number' &&
        Math.round(item.value * 100) === request.amountCents,
    );
    return match ? (match.id as string) : null;
  }

  async createCharge(request: PixChargeRequest): Promise<PixChargeResult> {
    const customer = await this.customerId(request);
    let paymentId = await this.pendingPaymentId(request);
    if (!paymentId) {
      const payment = await this.request('/payments', {
        method: 'POST',
        body: JSON.stringify({
          customer,
          billingType: 'PIX',
          value: request.amountCents / 100,
          dueDate: asaasDueDate(request.dueDate),
          ...(request.financialEntryId
            ? { externalReference: request.financialEntryId }
            : {}),
          description: request.description.slice(0, 500),
        }),
      });
      paymentId = typeof payment.id === 'string' ? payment.id : null;
    }
    if (!paymentId || !/^[A-Za-z0-9_-]{1,64}$/.test(paymentId)) {
      throw asaasUnavailable('nao retornou payment.id valido');
    }
    const qr = await this.request(
      `/payments/${encodeURIComponent(paymentId)}/pixQrCode`,
    );
    const copyPaste = typeof qr.payload === 'string' ? qr.payload : '';
    if (!copyPaste) {
      throw asaasUnavailable('nao retornou o payload do QR Pix');
    }
    const encodedImage =
      typeof qr.encodedImage === 'string' && qr.encodedImage
        ? qr.encodedImage.replace(/^data:image\/png;base64,/, '')
        : null;
    const expiration =
      typeof qr.expirationDate === 'string'
        ? new Date(qr.expirationDate)
        : null;
    return {
      provider: this.name,
      txid: paymentId,
      copyPaste,
      qrCodeBase64: encodedImage ?? (await qrPngBase64(copyPaste)),
      providerChargeId: paymentId,
      expiresAt:
        expiration && expiration.getTime() > Date.now()
          ? expiration
          : new Date(Date.now() + pixExpiresMinutes() * 60_000),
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
  if (provider === 'asaas') {
    const baseUrl = env.ASAAS_BASE_URL?.trim().replace(/\/+$/, '');
    const apiKey = env.ASAAS_API_KEY?.trim();
    if (!baseUrl || !apiKey || !/^https?:\/\//.test(baseUrl)) {
      throw notConfigured(
        'PIX_PROVIDER=asaas exige ASAAS_BASE_URL (sandbox/prod) e ASAAS_API_KEY',
      );
    }
    return new AsaasPixAdapter(baseUrl, apiKey);
  }
  throw notConfigured('defina PIX_PROVIDER=static, PIX_PROVIDER=http ou PIX_PROVIDER=asaas');
}

/**
 * F12: adapter efetivo do tenant. Credenciais Asaas gravadas pelo
 * admin em tenant_settings (cifradas) vem primeiro; sem elas, vale o
 * comportamento anterior por env (PIX_PROVIDER). enabled=false
 * desativa o Asaas do tenant: com PIX_PROVIDER=asaas no env vira 503
 * claro; com outro provider no env, ele continua valendo.
 */
export function pixAdapterForTenant(
  integration: IntegrationSettings,
  env: NodeJS.ProcessEnv = process.env,
): PixGatewayAdapter {
  const asaas =
    integration.asaas && typeof integration.asaas === 'object'
      ? integration.asaas
      : {};
  if (asaas.enabled === false) {
    if (env.PIX_PROVIDER?.trim().toLowerCase() === 'asaas') {
      throw notConfigured(
        'integracao Asaas desativada nas configuracoes do tenant (Configuracoes > Integracoes)',
      );
    }
    return pixAdapterFromEnv(env);
  }
  // Decifra se houver segredo do tenant (503 claro se a chave de
  // criptografia nao confere); null = nada configurado.
  const credentials = resolveAsaasCredentials(integration, env);
  if (credentials?.source === 'tenant') {
    return new AsaasPixAdapter(credentials.baseUrl, credentials.apiKey);
  }
  if (asaas.enabled === true) {
    if (credentials) return new AsaasPixAdapter(credentials.baseUrl, credentials.apiKey);
    throw notConfigured(
      'integracao Asaas ativada sem credenciais: informe a API key em Configuracoes > Integracoes ou ASAAS_BASE_URL/ASAAS_API_KEY no .env',
    );
  }
  return pixAdapterFromEnv(env);
}

export interface AsaasConnectionTest {
  ok: true;
  environment: string;
  base_url: string;
  source: string;
  account: { id: string | null; name: string | null; email: string | null };
}

/**
 * F12: POST /settings/test-asaas -- chamada real e leve ao Asaas
 * (GET /myAccount) com as credenciais efetivas. Falha = 502 claro
 * com o status, sem vazar corpo da resposta nem a API key; nunca
 * finge sucesso.
 */
export async function testAsaasConnection(
  credentials: Omit<AsaasCredentials, 'source'> & { source: string },
  fetchFn: typeof fetch = fetch,
): Promise<AsaasConnectionTest> {
  let response: Response;
  try {
    response = await fetchFn(`${credentials.baseUrl}/myAccount`, {
      headers: {
        accept: 'application/json',
        'user-agent': 'ERP/1.0',
        access_token: credentials.apiKey,
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new BadGatewayException({
      message: 'Asaas inacessivel (rede/timeout) ao testar a conexao',
      code: 'asaas_connection_failed',
    });
  }
  if (!response.ok) {
    throw new BadGatewayException({
      message: `Asaas respondeu ${response.status} ao testar a conexao (verifique ambiente e API key)`,
      code: 'asaas_connection_failed',
      asaas_status: response.status,
    });
  }
  const data = (await response.json().catch(() => null)) as JsonRow | null;
  if (!data || typeof data !== 'object') {
    throw new BadGatewayException({
      message: 'Asaas retornou resposta invalida ao testar a conexao',
      code: 'asaas_connection_failed',
    });
  }
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value ? value : null;
  return {
    ok: true,
    environment: credentials.environment,
    base_url: credentials.baseUrl,
    source: credentials.source,
    account: { id: text(data.id), name: text(data.name), email: text(data.email) },
  };
}
