'use client';

import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { apiFetch, errorMessage } from '../lib/api';
import type { AsaasConnectionTest, TenantSettings } from '../lib/types';
import {
  btnCls,
  btnSecondaryCls,
  ErrorBox,
  Field,
  inputCls,
  Loading,
  NoticeBox,
  Section,
  useRequireAuth,
} from '../lib/ui';

/**
 * F12: Configurações do sistema e integrações (só admin: menu,
 * middleware, guard client e RBAC da API). 4 abas ligadas a
 * GET/PATCH /settings; segredos Asaas nunca voltam completos da API
 * (só máscara) -- campo vazio mantém, "Remover" limpa.
 */

type Tab = 'empresa' | 'integracoes' | 'os' | 'pdv';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'empresa', label: 'Empresa & Recibos' },
  { id: 'integracoes', label: 'Integrações' },
  { id: 'os', label: 'OS & Garantias' },
  { id: 'pdv', label: 'PDV & Segurança' },
];

const PAYMENT_METHODS = [
  { value: 'cash', label: 'Dinheiro' },
  { value: 'pix', label: 'Pix' },
  { value: 'card_credit', label: 'Cartão de crédito' },
  { value: 'card_debit', label: 'Cartão de débito' },
  { value: 'bank_transfer', label: 'Transferência' },
  { value: 'boleto', label: 'Boleto' },
  { value: 'other', label: 'Outro' },
];

interface Form {
  companyName: string;
  legalName: string;
  document: string;
  email: string;
  phone: string;
  address: string;
  logoUrl: string;
  receiptFooter: string;
  defaultWarrantyDays: number;
  defaultCommissionBps: number;
  checklistText: string;
  asaasEnabled: boolean;
  asaasEnvironment: 'sandbox' | 'production';
  asaasBaseUrl: string;
  asaasApiKey: string;
  asaasWebhookToken: string;
  defaultPriority: string;
  requireSignature: boolean;
  allowPortalOpening: boolean;
  defaultPaymentMethod: string;
  allowDiscount: boolean;
  maxDiscountBps: number;
  requireCashRegister: boolean;
  passwordMinLength: number;
  auditRetentionDays: number;
}

function formFrom(settings: TenantSettings): Form {
  const asaas = settings.integrations.asaas;
  return {
    companyName: settings.company_name ?? '',
    legalName: settings.legal_name ?? '',
    document: settings.document ?? '',
    email: settings.email ?? '',
    phone: settings.phone ?? '',
    address: settings.address ?? '',
    logoUrl: settings.logo_url ?? '',
    receiptFooter: settings.receipt_footer ?? '',
    defaultWarrantyDays: settings.default_warranty_days,
    defaultCommissionBps: settings.default_commission_bps,
    checklistText: settings.default_checklist.map((item) => item.label).join('\n'),
    asaasEnabled: asaas.enabled ?? asaas.effective_source !== null,
    asaasEnvironment: asaas.environment,
    asaasBaseUrl: asaas.base_url ?? '',
    asaasApiKey: '',
    asaasWebhookToken: '',
    defaultPriority: settings.operational.service_orders.default_priority,
    requireSignature: settings.operational.service_orders.require_signature,
    allowPortalOpening: settings.operational.service_orders.allow_portal_opening,
    defaultPaymentMethod: settings.operational.pos.default_payment_method,
    allowDiscount: settings.operational.pos.allow_discount,
    maxDiscountBps: settings.operational.pos.max_discount_bps,
    requireCashRegister: settings.operational.pos.require_cash_register,
    passwordMinLength: settings.operational.security.password_min_length,
    auditRetentionDays: settings.operational.security.audit_retention_days,
  };
}

export default function SettingsPage() {
  const ready = useRequireAuth(['admin']);
  const [tab, setTab] = useState<Tab>('empresa');
  const [settings, setSettings] = useState<TenantSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<TenantSettings>('/settings');
      setSettings(data);
      setForm(formFrom(data));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  if (!ready || !form || !settings) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-6">
        <ErrorBox message={error} />
        <Loading text="Carregando configurações…" />
      </main>
    );
  }

  const asaas = settings.integrations.asaas;
  const webhookUrl =
    typeof window === 'undefined'
      ? asaas.webhook_path
      : `${window.location.origin}/api${asaas.webhook_path}`;

  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((previous) => (previous ? { ...previous, [key]: value } : previous));

  async function save(body: Record<string, unknown>, success: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await apiFetch<TenantSettings>('/settings', {
        method: 'PATCH',
        body,
      });
      setSettings(data);
      setForm(formFrom(data));
      setNotice(success);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const saveEmpresa = () =>
    save(
      {
        companyName: form.companyName,
        legalName: form.legalName,
        document: form.document,
        email: form.email,
        phone: form.phone,
        address: form.address,
        logoUrl: form.logoUrl,
        receiptFooter: form.receiptFooter,
      },
      'Dados da empresa e recibos salvos.',
    );

  const saveIntegracoes = () =>
    save(
      {
        integrations: {
          asaas: {
            enabled: form.asaasEnabled,
            environment: form.asaasEnvironment,
            baseUrl: form.asaasBaseUrl,
            ...(form.asaasApiKey ? { apiKey: form.asaasApiKey } : {}),
            ...(form.asaasWebhookToken
              ? { webhookToken: form.asaasWebhookToken }
              : {}),
          },
        },
      },
      'Integração Asaas salva (segredos cifrados; leitura só mascarada).',
    );

  const clearSecret = (field: 'clearApiKey' | 'clearWebhookToken', label: string) =>
    save(
      { integrations: { asaas: { [field]: true } } },
      `${label} removido do tenant (fallback .env, se houver).`,
    );

  async function testAsaas() {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiFetch<AsaasConnectionTest>('/settings/test-asaas', {
        method: 'POST',
        body: {
          environment: form?.asaasEnvironment,
          ...(form?.asaasBaseUrl ? { baseUrl: form.asaasBaseUrl } : {}),
          ...(form?.asaasApiKey ? { apiKey: form.asaasApiKey } : {}),
        },
      });
      setNotice(
        `Conexão Asaas OK (${result.environment}, fonte: ${result.source}` +
          `${result.account.name ? `, conta: ${result.account.name}` : ''}).`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  }

  const saveOs = () =>
    save(
      {
        defaultWarrantyDays: form.defaultWarrantyDays,
        defaultCommissionBps: form.defaultCommissionBps,
        defaultChecklist: form.checklistText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
        operational: {
          serviceOrders: {
            defaultPriority: form.defaultPriority,
            requireSignature: form.requireSignature,
            allowPortalOpening: form.allowPortalOpening,
          },
        },
      },
      'Defaults de OS e garantias salvos.',
    );

  const savePdv = () =>
    save(
      {
        operational: {
          pos: {
            defaultPaymentMethod: form.defaultPaymentMethod,
            allowDiscount: form.allowDiscount,
            maxDiscountBps: form.maxDiscountBps,
            requireCashRegister: form.requireCashRegister,
          },
          security: {
            passwordMinLength: form.passwordMinLength,
            auditRetentionDays: form.auditRetentionDays,
          },
        },
      },
      'Configurações de PDV e segurança salvas.',
    );

  function onLogoFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setError('Logo deve ser PNG, JPEG ou WebP.');
      return;
    }
    if (file.size > 380_000) {
      setError('Logo muito grande (máx. ~380 KB) ou informe uma URL.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => set('logoUrl', String(reader.result ?? ''));
    reader.onerror = () => setError('Não foi possível ler o arquivo da logo.');
    reader.readAsDataURL(file);
  }

  async function copyWebhookUrl() {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setNotice('URL do webhook copiada.');
    } catch {
      setError('Não foi possível copiar; selecione a URL manualmente.');
    }
  }

  const checkbox = (
    label: string,
    checked: boolean,
    onChange: (value: boolean) => void,
  ) => (
    <label className="flex items-center gap-2 text-sm text-zinc-800">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4"
      />
      {label}
    </label>
  );

  return (
    <main className="mx-auto max-w-4xl px-4 py-6">
      <h1 className="mb-1 text-xl font-semibold text-zinc-900">Configurações</h1>
      <p className="mb-4 text-sm text-zinc-500">
        Sistema e integrações do tenant (somente admin). Alterações são auditadas.
      </p>
      <div className="mb-4 flex flex-wrap gap-1 border-b border-zinc-200">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`rounded-t-md px-3 py-2 text-sm font-medium ${
              tab === item.id
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-700 hover:bg-zinc-100'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
      <ErrorBox message={error} />
      <NoticeBox message={notice} />

      {tab === 'empresa' && (
        <Section title="Empresa & Recibos">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Nome da empresa">
              <input className={inputCls} value={form.companyName}
                onChange={(e) => set('companyName', e.target.value)} />
            </Field>
            <Field label="Razão social">
              <input className={inputCls} value={form.legalName}
                onChange={(e) => set('legalName', e.target.value)} />
            </Field>
            <Field label="CPF/CNPJ">
              <input className={inputCls} value={form.document}
                onChange={(e) => set('document', e.target.value)} />
            </Field>
            <Field label="E-mail">
              <input className={inputCls} type="email" value={form.email}
                onChange={(e) => set('email', e.target.value)} />
            </Field>
            <Field label="Telefone">
              <input className={inputCls} value={form.phone}
                onChange={(e) => set('phone', e.target.value)} />
            </Field>
            <Field label="Endereço">
              <input className={inputCls} value={form.address}
                onChange={(e) => set('address', e.target.value)} />
            </Field>
            <Field label="Logo (URL http(s) ou arquivo PNG/JPEG/WebP)">
              <input className={inputCls} value={form.logoUrl.startsWith('data:') ? '' : form.logoUrl}
                placeholder={form.logoUrl.startsWith('data:') ? 'Logo enviada por arquivo' : 'https://…'}
                onChange={(e) => set('logoUrl', e.target.value)} />
            </Field>
            <Field label="Enviar logo">
              <input className={inputCls} type="file" accept="image/png,image/jpeg,image/webp"
                onChange={onLogoFile} />
            </Field>
          </div>
          {form.logoUrl && (
            <img src={form.logoUrl} alt="Logo da empresa" className="mt-3 max-h-20" />
          )}
          <div className="mt-3">
            <Field label="Rodapé do recibo">
              <textarea className={inputCls} rows={3} value={form.receiptFooter}
                onChange={(e) => set('receiptFooter', e.target.value)} />
            </Field>
          </div>
          <button type="button" className={`${btnCls} mt-4`} disabled={busy}
            onClick={() => void saveEmpresa()}>
            Salvar
          </button>
        </Section>
      )}

      {tab === 'integracoes' && (
        <Section title="Integrações — Asaas Pix">
          <div className="grid gap-3">
            {checkbox('Integração Asaas ativa', form.asaasEnabled, (v) =>
              set('asaasEnabled', v),
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Ambiente">
                <select className={inputCls} value={form.asaasEnvironment}
                  onChange={(e) =>
                    set('asaasEnvironment', e.target.value as Form['asaasEnvironment'])
                  }>
                  <option value="sandbox">Sandbox</option>
                  <option value="production">Produção</option>
                </select>
              </Field>
              <Field label="Base URL (vazio = oficial do ambiente)">
                <input className={inputCls} value={form.asaasBaseUrl}
                  placeholder={asaas.effective_base_url}
                  onChange={(e) => set('asaasBaseUrl', e.target.value)} />
              </Field>
              <Field
                label={`API key do Asaas${
                  asaas.api_key_masked ? ` (atual: ${asaas.api_key_masked})` : ''
                }`}>
                <input className={inputCls} type="password" autoComplete="off"
                  value={form.asaasApiKey}
                  placeholder={asaas.api_key_configured ? 'Deixe vazio para manter' : 'Cole a API key'}
                  onChange={(e) => set('asaasApiKey', e.target.value)} />
              </Field>
              <Field
                label={`Token do webhook${
                  asaas.webhook_token_masked
                    ? ` (atual: ${asaas.webhook_token_masked})`
                    : ''
                }`}>
                <input className={inputCls} type="password" autoComplete="off"
                  value={form.asaasWebhookToken}
                  placeholder={
                    asaas.webhook_token_configured ? 'Deixe vazio para manter' : 'Token do webhook'
                  }
                  onChange={(e) => set('asaasWebhookToken', e.target.value)} />
              </Field>
            </div>
            <p className="text-xs text-zinc-500">
              Fonte efetiva das credenciais:{' '}
              {asaas.effective_source === 'tenant'
                ? 'configurações do tenant'
                : asaas.effective_source === 'env'
                  ? '.env do servidor (fallback)'
                  : 'não configurado'}
              . Segredos são cifrados no servidor e nunca exibidos completos.
            </p>
            <Field label="URL do webhook (configurar no painel Asaas)">
              <div className="flex gap-2">
                <input className={inputCls} readOnly value={webhookUrl} />
                <button type="button" className={btnSecondaryCls}
                  onClick={() => void copyWebhookUrl()}>
                  Copiar
                </button>
              </div>
            </Field>
            <p className="text-xs text-zinc-500">
              No Asaas, aponte o webhook para a URL acima e informe o mesmo token
              no campo de token de autenticação (header asaas-access-token).
              Eventos PAYMENT_RECEIVED/PAYMENT_CONFIRMED baixam o título.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={btnCls} disabled={busy}
                onClick={() => void saveIntegracoes()}>
                Salvar
              </button>
              <button type="button" className={btnSecondaryCls} disabled={testing}
                onClick={() => void testAsaas()}>
                {testing ? 'Testando…' : 'Testar Conexão'}
              </button>
              {asaas.api_key_configured && (
                <button type="button" className={btnSecondaryCls} disabled={busy}
                  onClick={() => void clearSecret('clearApiKey', 'API key')}>
                  Remover API key
                </button>
              )}
              {asaas.webhook_token_configured && (
                <button type="button" className={btnSecondaryCls} disabled={busy}
                  onClick={() => void clearSecret('clearWebhookToken', 'Token do webhook')}>
                  Remover token do webhook
                </button>
              )}
            </div>
          </div>
        </Section>
      )}

      {tab === 'os' && (
        <Section title="OS & Garantias">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Garantia padrão (dias)">
              <input className={inputCls} type="number" min={0} max={3650}
                value={form.defaultWarrantyDays}
                onChange={(e) => set('defaultWarrantyDays', Number(e.target.value))} />
            </Field>
            <Field label={`Comissão padrão (bps — ${form.defaultCommissionBps / 100}%)`}>
              <input className={inputCls} type="number" min={0} max={10000}
                value={form.defaultCommissionBps}
                onChange={(e) => set('defaultCommissionBps', Number(e.target.value))} />
            </Field>
            <Field label="Prioridade padrão da OS">
              <select className={inputCls} value={form.defaultPriority}
                onChange={(e) => set('defaultPriority', e.target.value)}>
                <option value="baixa">Baixa</option>
                <option value="normal">Normal</option>
                <option value="alta">Alta</option>
                <option value="urgente">Urgente</option>
              </select>
            </Field>
          </div>
          <div className="mt-3">
            <Field label="Checklist padrão (um item por linha)">
              <textarea className={inputCls} rows={6} value={form.checklistText}
                onChange={(e) => set('checklistText', e.target.value)} />
            </Field>
          </div>
          <div className="mt-3 grid gap-2">
            {checkbox('Exigir assinatura na entrega', form.requireSignature, (v) =>
              set('requireSignature', v),
            )}
            {checkbox('Permitir abertura de chamado pelo portal do cliente',
              form.allowPortalOpening, (v) => set('allowPortalOpening', v),
            )}
          </div>
          <button type="button" className={`${btnCls} mt-4`} disabled={busy}
            onClick={() => void saveOs()}>
            Salvar
          </button>
        </Section>
      )}

      {tab === 'pdv' && (
        <Section title="PDV & Segurança">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Forma de pagamento padrão">
              <select className={inputCls} value={form.defaultPaymentMethod}
                onChange={(e) => set('defaultPaymentMethod', e.target.value)}>
                {PAYMENT_METHODS.map((method) => (
                  <option key={method.value} value={method.value}>
                    {method.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={`Desconto máximo (bps — ${form.maxDiscountBps / 100}%)`}>
              <input className={inputCls} type="number" min={0} max={10000}
                value={form.maxDiscountBps}
                onChange={(e) => set('maxDiscountBps', Number(e.target.value))} />
            </Field>
            <Field label="Tamanho mínimo da senha">
              <input className={inputCls} type="number" min={8} max={64}
                value={form.passwordMinLength}
                onChange={(e) => set('passwordMinLength', Number(e.target.value))} />
            </Field>
            <Field label="Retenção de auditoria (dias)">
              <input className={inputCls} type="number" min={30} max={3650}
                value={form.auditRetentionDays}
                onChange={(e) => set('auditRetentionDays', Number(e.target.value))} />
            </Field>
          </div>
          <div className="mt-3 grid gap-2">
            {checkbox('Permitir desconto no PDV', form.allowDiscount, (v) =>
              set('allowDiscount', v),
            )}
            {checkbox('Exigir caixa aberto para vender', form.requireCashRegister, (v) =>
              set('requireCashRegister', v),
            )}
          </div>
          <button type="button" className={`${btnCls} mt-4`} disabled={busy}
            onClick={() => void savePdv()}>
            Salvar
          </button>
        </Section>
      )}
    </main>
  );
}
