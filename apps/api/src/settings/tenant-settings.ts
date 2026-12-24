import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  asBody,
  optBool,
  optEmail,
  optEnum,
  optInt,
  optPhone,
  optString,
  type JsonBody,
} from '../common/validation';
import { PAYMENT_METHODS } from '../pos/pos.dto';
import { SERVICE_ORDER_PRIORITIES } from '../service-orders/service-orders.domain';
import { decryptSecret, encryptSecret, maskSecret, secretLast4 } from './secret-crypto';

/**
 * F12: tenant_settings (migration 0010) -- leitura publica mascarada,
 * merge validado do PATCH e resolucao das credenciais Asaas do tenant
 * (tenant_settings primeiro, fallback .env).
 *
 * integration_settings.asaas guarda apenas ciphertext AES-256-GCM
 * (api_key_encrypted/webhook_token_encrypted) + last4 p/ mascara.
 * Segredo em claro so existe em memoria no adapter/webhook/teste e
 * nunca vai para resposta, audit_logs ou log.
 */

export type Row = Record<string, unknown>;
export type AsaasEnvironment = 'sandbox' | 'production';

export const ASAAS_BASE_URLS: Record<AsaasEnvironment, string> = {
  sandbox: 'https://api-sandbox.asaas.com/v3',
  production: 'https://api.asaas.com/v3',
};

export interface AsaasIntegration {
  enabled?: boolean;
  environment?: AsaasEnvironment;
  base_url?: string | null;
  api_key_encrypted?: string | null;
  api_key_last4?: string | null;
  webhook_token_encrypted?: string | null;
  webhook_token_last4?: string | null;
}

export interface IntegrationSettings {
  asaas?: AsaasIntegration;
  [key: string]: unknown;
}

export interface OperationalSettings {
  service_orders: {
    default_priority: string;
    require_signature: boolean;
    allow_portal_opening: boolean;
  };
  pos: {
    default_payment_method: string;
    allow_discount: boolean;
    max_discount_bps: number;
    require_cash_register: boolean;
  };
  security: {
    password_min_length: number;
    audit_retention_days: number;
  };
}

const OPERATIONAL_DEFAULTS: OperationalSettings = {
  service_orders: {
    default_priority: 'normal',
    require_signature: false,
    allow_portal_opening: true,
  },
  pos: {
    default_payment_method: 'pix',
    allow_discount: true,
    max_discount_bps: 1000,
    require_cash_register: true,
  },
  security: {
    password_min_length: 8,
    audit_retention_days: 365,
  },
};

function asRecord(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
}

export function integrationOf(row: Row | null | undefined): IntegrationSettings {
  return asRecord(row?.integration_settings) as IntegrationSettings;
}

export function asaasOf(row: Row | null | undefined): AsaasIntegration {
  return asRecord(integrationOf(row).asaas) as AsaasIntegration;
}

function operationalOf(row: Row | null | undefined): OperationalSettings {
  const stored = asRecord(row?.operational_settings);
  const merged = structuredClone(OPERATIONAL_DEFAULTS) as unknown as Row;
  for (const section of Object.keys(OPERATIONAL_DEFAULTS)) {
    const values = asRecord(stored[section]);
    const target = merged[section] as Row;
    for (const key of Object.keys(target)) {
      if (key in values && typeof values[key] === typeof target[key]) {
        target[key] = values[key];
      }
    }
  }
  return merged as unknown as OperationalSettings;
}

/** Checklist padrao gravado como [{label, done:false}] (formato da OS). */
export function checklistOf(row: Row | null | undefined): Array<{ label: string; done: boolean }> {
  const value = row?.default_checklist;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === 'string' && item.trim()) {
      return [{ label: item.trim(), done: false }];
    }
    const label = asRecord(item).label;
    return typeof label === 'string' && label.trim()
      ? [{ label: label.trim(), done: false }]
      : [];
  });
}

function environmentOf(asaas: AsaasIntegration, env: NodeJS.ProcessEnv): AsaasEnvironment {
  if (asaas.environment === 'sandbox' || asaas.environment === 'production') {
    return asaas.environment;
  }
  return env.ASAAS_BASE_URL?.includes('sandbox') ? 'sandbox' : 'production';
}

/**
 * Base URL Asaas aceita no tenant: oficiais sandbox/prod ou localhost
 * (dev/teste com stub). Bloqueia SSRF via base_url arbitraria gravada
 * pelo admin; o .env (operador) continua livre como antes.
 */
export function assertAsaasBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new BadRequestException('integrations.asaas.baseUrl must be a valid URL');
  }
  const official = Object.values(ASAAS_BASE_URLS).includes(trimmed);
  const localhost =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1');
  if (!official && !localhost) {
    throw new BadRequestException(
      'integrations.asaas.baseUrl must be the Asaas sandbox/production URL (or localhost for tests)',
    );
  }
  return trimmed;
}

export interface AsaasCredentials {
  baseUrl: string;
  apiKey: string;
  environment: AsaasEnvironment;
  source: 'tenant' | 'env';
}

/**
 * Credenciais efetivas do Asaas: tenant_settings primeiro (decifra;
 * chave de criptografia invalida = 503 claro, sem fallback silencioso
 * que esconderia o problema), fallback ASAAS_* do .env.
 * Retorna null quando nada esta configurado.
 */
export function resolveAsaasCredentials(
  integration: IntegrationSettings,
  env: NodeJS.ProcessEnv = process.env,
): AsaasCredentials | null {
  const asaas = asRecord(integration.asaas) as AsaasIntegration;
  const environment = environmentOf(asaas, env);
  if (asaas.api_key_encrypted) {
    const apiKey = decryptSecret(asaas.api_key_encrypted, env);
    const baseUrl =
      (asaas.base_url ? assertAsaasBaseUrl(asaas.base_url) : null) ??
      env.ASAAS_BASE_URL?.trim().replace(/\/+$/, '') ??
      ASAAS_BASE_URLS[environment];
    return { baseUrl, apiKey, environment, source: 'tenant' };
  }
  const envBase = env.ASAAS_BASE_URL?.trim().replace(/\/+$/, '');
  const envKey = env.ASAAS_API_KEY?.trim();
  if (envBase && envKey && /^https?:\/\//.test(envBase)) {
    return { baseUrl: envBase, apiKey: envKey, environment, source: 'env' };
  }
  return null;
}

/**
 * Token do webhook Asaas efetivo: tenant (decifrado) primeiro,
 * fallback ASAAS_WEBHOOK_TOKEN do .env. null = nao configurado.
 */
export function resolveAsaasWebhookToken(
  integration: IntegrationSettings,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const asaas = asRecord(integration.asaas) as AsaasIntegration;
  if (asaas.webhook_token_encrypted) {
    return decryptSecret(asaas.webhook_token_encrypted, env);
  }
  return env.ASAAS_WEBHOOK_TOKEN?.trim() || null;
}

/** Linha de tenant_settings do tenant do contexto RLS (ou null). */
export async function loadTenantSettings(client: PoolClient): Promise<Row | null> {
  const { rows } = await client.query<Row>('select * from tenant_settings limit 1');
  return rows[0] ?? null;
}

/**
 * Resposta publica de GET/PATCH /settings: segredos so mascarados
 * (•••• + last4) + flags de configuracao tenant/env e fonte efetiva.
 * row null = tenant ainda sem linha: defaults (empresa = tenants.name).
 */
export function publicSettings(
  row: Row | null,
  tenantId: string,
  tenantName: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Row {
  const asaas = asaasOf(row);
  const environment = environmentOf(asaas, env);
  const envApiKeyConfigured = Boolean(env.ASAAS_API_KEY?.trim() && env.ASAAS_BASE_URL?.trim());
  const envWebhookConfigured = Boolean(env.ASAAS_WEBHOOK_TOKEN?.trim());
  const tenantBaseUrl = asaas.base_url ?? null;
  return {
    tenant_id: tenantId,
    company_name: (row?.company_name as string | null) ?? tenantName,
    legal_name: (row?.legal_name as string | null) ?? null,
    document: (row?.document as string | null) ?? null,
    email: (row?.email as string | null) ?? null,
    phone: (row?.phone as string | null) ?? null,
    address: (row?.address as string | null) ?? null,
    logo_url: (row?.logo_url as string | null) ?? null,
    receipt_footer: (row?.receipt_footer as string | null) ?? null,
    default_warranty_days: Number(row?.default_warranty_days ?? 90),
    default_commission_bps: Number(row?.default_commission_bps ?? 0),
    default_checklist: checklistOf(row),
    integrations: {
      asaas: {
        enabled: asaas.enabled ?? null,
        environment,
        base_url: tenantBaseUrl,
        effective_base_url:
          tenantBaseUrl ??
          env.ASAAS_BASE_URL?.trim().replace(/\/+$/, '') ??
          ASAAS_BASE_URLS[environment],
        api_key_configured: Boolean(asaas.api_key_encrypted),
        api_key_masked: asaas.api_key_encrypted
          ? maskSecret(asaas.api_key_last4 ?? '')
          : null,
        webhook_token_configured: Boolean(asaas.webhook_token_encrypted),
        webhook_token_masked: asaas.webhook_token_encrypted
          ? maskSecret(asaas.webhook_token_last4 ?? '')
          : null,
        env_api_key_configured: envApiKeyConfigured,
        env_webhook_token_configured: envWebhookConfigured,
        effective_source: asaas.api_key_encrypted
          ? 'tenant'
          : envApiKeyConfigured
            ? 'env'
            : null,
        webhook_path: '/webhooks/pix',
      },
    },
    operational: operationalOf(row),
    created_at: (row?.created_at as string | null) ?? null,
    updated_at: (row?.updated_at as string | null) ?? null,
  };
}

// ---- PATCH ------------------------------------------------------------

const TOP_LEVEL_FIELDS = [
  'companyName', 'legalName', 'document', 'email', 'phone', 'address',
  'logoUrl', 'receiptFooter', 'defaultWarrantyDays', 'defaultCommissionBps',
  'defaultChecklist', 'integrations', 'operational',
] as const;

function parseLogoUrl(body: JsonBody): string | null | undefined {
  const value = optString(body, 'logoUrl', 600_000);
  if (value === undefined || value === null) return value;
  const isHttp = /^https?:\/\/[^\s]+$/.test(value);
  const isDataImage = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
  if (!isHttp && !isDataImage) {
    throw new BadRequestException(
      'logoUrl must be an http(s) URL or a data:image/png|jpeg|webp;base64 URL',
    );
  }
  return value;
}

function parseDocument(body: JsonBody): string | null | undefined {
  const value = optString(body, 'document', 20);
  if (value === undefined || value === null) return value;
  const digits = value.replace(/\D/g, '');
  if (digits.length !== 11 && digits.length !== 14) {
    throw new BadRequestException('document must be a CPF (11 digits) or CNPJ (14 digits)');
  }
  return digits;
}

function parseChecklist(body: JsonBody): Array<{ label: string; done: boolean }> | undefined {
  if (!('defaultChecklist' in body)) return undefined;
  const value = body.defaultChecklist;
  if (!Array.isArray(value) || value.length > 100) {
    throw new BadRequestException('defaultChecklist must be an array with at most 100 items');
  }
  return value.map((item) => {
    const label =
      typeof item === 'string'
        ? item.trim()
        : typeof asRecord(item).label === 'string'
          ? (asRecord(item).label as string).trim()
          : '';
    if (!label || label.length > 200) {
      throw new BadRequestException(
        'defaultChecklist items must be strings or {label} with 1 to 200 characters',
      );
    }
    return { label, done: false };
  });
}

function nonNullInt(
  body: JsonBody,
  field: string,
  min: number,
  max: number,
): number | undefined {
  const value = optInt(body, field, min, max);
  if (value === null) throw new BadRequestException(`${field} must not be null`);
  return value;
}

/**
 * Segredo no PATCH: ausente/'' = mantem; null ou clearX = limpa;
 * string nova = cifra (exige APP_ENCRYPTION_KEY valida). Valor
 * mascarado devolvido pelo GET nunca e aceito como segredo novo.
 */
function mergeSecret(
  target: AsaasIntegration,
  body: JsonBody,
  field: 'apiKey' | 'webhookToken',
  clearField: 'clearApiKey' | 'clearWebhookToken',
  encryptedKey: 'api_key_encrypted' | 'webhook_token_encrypted',
  last4Key: 'api_key_last4' | 'webhook_token_last4',
  env: NodeJS.ProcessEnv,
): void {
  const clear = optBool(body, clearField);
  if (clear === true || body[field] === null) {
    target[encryptedKey] = null;
    target[last4Key] = null;
    return;
  }
  if (!(field in body)) return;
  const value = body[field];
  if (typeof value !== 'string') {
    throw new BadRequestException(`integrations.asaas.${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return; // campo vazio na UI = manter o atual
  if (trimmed.startsWith('••••') || trimmed.length > 512) {
    throw new BadRequestException(
      `integrations.asaas.${field} must be the full new secret (masked values are not accepted)`,
    );
  }
  target[encryptedKey] = encryptSecret(trimmed, env);
  target[last4Key] = secretLast4(trimmed);
}

function mergeIntegrations(
  current: IntegrationSettings,
  raw: unknown,
  env: NodeJS.ProcessEnv,
): IntegrationSettings {
  const body = asBody(raw);
  const next: IntegrationSettings = { ...current };
  if (!('asaas' in body)) return next;
  const asaasBody = asBody(body.asaas);
  const asaas: AsaasIntegration = { ...asRecord(current.asaas) } as AsaasIntegration;
  const enabled = optBool(asaasBody, 'enabled');
  if (enabled !== undefined) asaas.enabled = enabled;
  const environment = optEnum(asaasBody, 'environment', ['sandbox', 'production'] as const);
  if (environment !== undefined) asaas.environment = environment;
  if ('baseUrl' in asaasBody) {
    const baseUrl = optString(asaasBody, 'baseUrl', 255);
    asaas.base_url = baseUrl ? assertAsaasBaseUrl(baseUrl) : null;
  }
  mergeSecret(asaas, asaasBody, 'apiKey', 'clearApiKey', 'api_key_encrypted', 'api_key_last4', env);
  mergeSecret(
    asaas, asaasBody, 'webhookToken', 'clearWebhookToken',
    'webhook_token_encrypted', 'webhook_token_last4', env,
  );
  next.asaas = asaas;
  return next;
}

function mergeOperational(current: Row | null, raw: unknown): OperationalSettings {
  const body = asBody(raw);
  const next = operationalOf(current);
  if ('serviceOrders' in body) {
    const section = asBody(body.serviceOrders);
    const priority = optEnum(section, 'defaultPriority', SERVICE_ORDER_PRIORITIES);
    if (priority !== undefined) next.service_orders.default_priority = priority;
    const requireSignature = optBool(section, 'requireSignature');
    if (requireSignature !== undefined) next.service_orders.require_signature = requireSignature;
    const allowPortal = optBool(section, 'allowPortalOpening');
    if (allowPortal !== undefined) next.service_orders.allow_portal_opening = allowPortal;
  }
  if ('pos' in body) {
    const section = asBody(body.pos);
    const method = optEnum(section, 'defaultPaymentMethod', PAYMENT_METHODS);
    if (method !== undefined) next.pos.default_payment_method = method;
    const allowDiscount = optBool(section, 'allowDiscount');
    if (allowDiscount !== undefined) next.pos.allow_discount = allowDiscount;
    const maxDiscount = nonNullInt(section, 'maxDiscountBps', 0, 10000);
    if (maxDiscount !== undefined) next.pos.max_discount_bps = maxDiscount;
    const requireRegister = optBool(section, 'requireCashRegister');
    if (requireRegister !== undefined) next.pos.require_cash_register = requireRegister;
  }
  if ('security' in body) {
    const section = asBody(body.security);
    const passwordMin = nonNullInt(section, 'passwordMinLength', 8, 64);
    if (passwordMin !== undefined) next.security.password_min_length = passwordMin;
    const retention = nonNullInt(section, 'auditRetentionDays', 30, 3650);
    if (retention !== undefined) next.security.audit_retention_days = retention;
  }
  return next;
}

export interface SettingsPatch {
  columns: Row;
}

/**
 * Valida o PATCH e devolve as colunas finais de tenant_settings
 * (merge sobre a linha atual; row null = defaults). Segredos ja
 * cifrados; nada em claro sai daqui alem do que veio no body.
 */
export function mergeSettingsPatch(
  current: Row | null,
  rawBody: unknown,
  env: NodeJS.ProcessEnv = process.env,
): SettingsPatch {
  const body = asBody(rawBody);
  if (!TOP_LEVEL_FIELDS.some((field) => field in body)) {
    throw new BadRequestException(
      `body must contain at least one of: ${TOP_LEVEL_FIELDS.join(', ')}`,
    );
  }
  const columns: Row = {
    company_name: (current?.company_name as string | null) ?? null,
    legal_name: (current?.legal_name as string | null) ?? null,
    document: (current?.document as string | null) ?? null,
    email: (current?.email as string | null) ?? null,
    phone: (current?.phone as string | null) ?? null,
    address: (current?.address as string | null) ?? null,
    logo_url: (current?.logo_url as string | null) ?? null,
    receipt_footer: (current?.receipt_footer as string | null) ?? null,
    default_warranty_days: Number(current?.default_warranty_days ?? 90),
    default_commission_bps: Number(current?.default_commission_bps ?? 0),
    default_checklist: checklistOf(current),
    integration_settings: integrationOf(current),
    operational_settings: operationalOf(current),
  };
  const textFields: Array<[string, string, (b: JsonBody) => string | null | undefined]> = [
    ['companyName', 'company_name', (b) => optString(b, 'companyName', 160)],
    ['legalName', 'legal_name', (b) => optString(b, 'legalName', 200)],
    ['document', 'document', parseDocument],
    ['email', 'email', (b) => optEmail(b)],
    ['phone', 'phone', (b) => optPhone(b, 'phone')],
    ['address', 'address', (b) => optString(b, 'address', 500)],
    ['logoUrl', 'logo_url', parseLogoUrl],
    ['receiptFooter', 'receipt_footer', (b) => optString(b, 'receiptFooter', 1000)],
  ];
  for (const [field, column, parse] of textFields) {
    if (!(field in body)) continue;
    const value = parse(body);
    if (value !== undefined) columns[column] = value;
  }
  const warranty = nonNullInt(body, 'defaultWarrantyDays', 0, 3650);
  if (warranty !== undefined) columns.default_warranty_days = warranty;
  const commission = nonNullInt(body, 'defaultCommissionBps', 0, 10000);
  if (commission !== undefined) columns.default_commission_bps = commission;
  const checklist = parseChecklist(body);
  if (checklist !== undefined) columns.default_checklist = checklist;
  if ('integrations' in body) {
    columns.integration_settings = mergeIntegrations(
      integrationOf(current),
      body.integrations,
      env,
    );
  }
  if ('operational' in body) {
    columns.operational_settings = mergeOperational(current, body.operational);
  }
  return { columns };
}
