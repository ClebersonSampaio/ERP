-- F12: configuracoes do sistema e integracoes por tenant.
-- Uma linha por tenant (tenant_id = PK). Segredos de integracao ficam
-- em integration_settings JSONB apenas cifrados (AES-256-GCM na API,
-- chave APP_ENCRYPTION_KEY fora do banco) + last4 p/ mascara; nunca
-- em claro. Mesma premissa das fatias anteriores: a role de
-- DATABASE_URL nao pode ser superuser nem ter BYPASSRLS.
--
-- Webhook Asaas sem sessao: a policy *_pix_webhook expoe (somente
-- select) a linha do tenant dono da cobranca app.pix_txid (funcao da
-- migration 0008), p/ a API resolver o ASAAS_WEBHOOK_TOKEN do tenant
-- antes de validar o header. Sem txid de cobranca existente nao ha
-- linha exposta; o fallback continua sendo o token do .env.

create table tenant_settings (
  tenant_id uuid primary key references tenants (id) on delete cascade,
  -- Empresa & recibos.
  company_name text check (company_name is null or btrim(company_name) <> ''),
  legal_name text check (legal_name is null or btrim(legal_name) <> ''),
  document text check (document is null or document ~ '^[0-9]{11}$|^[0-9]{14}$'),
  email text check (email is null or btrim(email) <> ''),
  phone text check (phone is null or btrim(phone) <> ''),
  address text check (address is null or btrim(address) <> ''),
  logo_url text check (logo_url is null or btrim(logo_url) <> ''),
  receipt_footer text check (receipt_footer is null or btrim(receipt_footer) <> ''),
  -- OS & garantias (defaults aplicados na abertura de OS sem o campo).
  default_warranty_days integer not null default 90
    check (default_warranty_days between 0 and 3650),
  default_commission_bps integer not null default 0
    check (default_commission_bps between 0 and 10000),
  default_checklist jsonb not null default '[]'::jsonb
    check (jsonb_typeof(default_checklist) = 'array'),
  -- Integracoes (ex.: {asaas:{enabled,environment,base_url,
  -- api_key_encrypted,api_key_last4,webhook_token_encrypted,
  -- webhook_token_last4}}). Segredo em claro nunca entra aqui.
  integration_settings jsonb not null default '{}'::jsonb
    check (jsonb_typeof(integration_settings) = 'object'),
  -- PDV & seguranca / operacional ({service_orders,pos,security}).
  operational_settings jsonb not null default '{}'::jsonb
    check (jsonb_typeof(operational_settings) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Tenants existentes nascem com a linha (nome da empresa = tenants.name);
-- tenants novos ganham defaults na leitura e a linha no primeiro PATCH.
insert into tenant_settings (tenant_id, company_name)
select id, name from tenants
on conflict (tenant_id) do nothing;

alter table tenant_settings enable row level security;
alter table tenant_settings force row level security;

create policy tenant_settings_tenant_isolation on tenant_settings for all
  using (tenant_id = app_tenant_id())
  with check (tenant_id = app_tenant_id());

-- Webhook Pix (sem tenant): select apenas da linha do tenant da
-- cobranca do txid do contexto (resolucao do token Asaas do tenant).
create policy tenant_settings_pix_webhook_select on tenant_settings for select
  using (pix_webhook_tenant_matches(tenant_id));
