-- F11: portal do cliente completo (abertura de OS, historico, recibo)
-- + Pix automatico (cobranca + webhook com baixa). Mesma premissa das
-- fatias anteriores: a role de DATABASE_URL nao pode ter BYPASSRLS.
--
-- Webhook Pix nao tem sessao nem tenant: o contexto dele e so
-- app.pix_txid (setado pela API DEPOIS de validar a assinatura HMAC).
-- As policies *_pix_webhook expoem apenas a cobranca daquele txid, o
-- titulo dela e o insert de auditoria no tenant dela -- nunca leitura
-- ampla. txid e unico globalmente p/ esse lookup ser inequivoco.

-- Origem da OS: 'portal' = aberta pelo cliente logado (F11); existentes
-- e aberturas internas/mobile ficam 'internal'.
alter table service_orders
  add column source text not null default 'internal'
  check (source in ('internal', 'portal'));
create index service_orders_source_idx
  on service_orders (tenant_id, source, opened_at desc);

-- Cobranca Pix de um titulo a receber. Valor = saldo aberto no momento
-- da geracao; no maximo uma cobranca pending por titulo (indice parcial
-- abaixo) -- gerar de novo reaproveita a ativa (idempotente p/ o cliente).
create table pix_charges (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  customer_id uuid not null,
  financial_entry_id uuid not null,
  -- Identificador da cobranca no Pix/gateway; unico global (webhook).
  txid text not null check (txid ~ '^[A-Za-z0-9]{1,64}$'),
  provider text not null check (btrim(provider) <> ''),
  provider_charge_id text,
  status text not null default 'pending'
    check (status in ('pending', 'paid', 'expired', 'canceled')),
  amount_cents bigint not null check (amount_cents > 0),
  copy_paste text not null check (btrim(copy_paste) <> ''),
  qr_code_base64 text,
  expires_at timestamptz,
  paid_at timestamptz,
  check ((status = 'paid') = (paid_at is not null)),
  -- Ultimo webhook com valor divergente (nao baixou); evita audit repetido
  -- em replay do mesmo payload divergente.
  webhook_mismatch_amount_cents bigint
    check (webhook_mismatch_amount_cents is null
           or webhook_mismatch_amount_cents >= 0),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, customer_id)
    references customers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, financial_entry_id)
    references financial_entries (tenant_id, id) on delete restrict,
  foreign key (tenant_id, created_by) references users (tenant_id, id),
  unique (tenant_id, id),
  constraint pix_charges_txid_unique unique (txid)
);
create unique index pix_charges_one_pending_idx
  on pix_charges (tenant_id, financial_entry_id)
  where status = 'pending';
create index pix_charges_customer_idx
  on pix_charges (tenant_id, customer_id, created_at desc);
create index pix_charges_entry_idx
  on pix_charges (tenant_id, financial_entry_id, created_at desc);

-- TxId do contexto do webhook; null fora dele.
create function app_pix_txid() returns text
language sql stable as $$
  select nullif(current_setting('app.pix_txid', true), '')
$$;

alter table pix_charges enable row level security;
alter table pix_charges force row level security;

-- Tenant (staff/portal logado dentro do tenant).
create policy pix_charges_tenant_isolation on pix_charges for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

-- Portal logado: so cobrancas do proprio cliente (mesmo padrao da 0007).
create policy pix_charges_customer_scope on pix_charges
  as restrictive for all
  using (app_customer_id() is null or customer_id = app_customer_id())
  with check (app_customer_id() is null or customer_id = app_customer_id());

-- Webhook (sem tenant): apenas a cobranca do txid do contexto.
create policy pix_charges_pix_webhook_select on pix_charges for select
  using (txid = app_pix_txid());
create policy pix_charges_pix_webhook_update on pix_charges for update
  using (txid = app_pix_txid())
  with check (txid = app_pix_txid());

-- Checagens do webhook via funcoes SECURITY DEFINER booleanas: as
-- policies abaixo sao avaliadas em TODO insert de audit_logs e em todo
-- acesso a financial_entries; referenciar pix_charges direto exigiria
-- grant de SELECT nela p/ qualquer escrita dessas tabelas (e quebraria
-- a auditoria inteira se o grant faltasse). A funcao so devolve
-- true/false p/ o txid do contexto (setado apos validar a assinatura).
create function pix_webhook_entry_matches(entry_id uuid, entry_tenant_id uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from pix_charges pc
     where pc.financial_entry_id = entry_id
       and pc.tenant_id = entry_tenant_id
       and pc.txid = app_pix_txid()
  )
$$;

create function pix_webhook_tenant_matches(check_tenant_id uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from pix_charges pc
     where pc.tenant_id = check_tenant_id
       and pc.txid = app_pix_txid()
  )
$$;

-- Baixa automatica: update apenas no titulo da cobranca do txid.
-- (A policy restritiva da 0007 exige app.customer_id null, que e o caso.)
create policy financial_entries_pix_webhook_update on financial_entries
  for update
  using (pix_webhook_entry_matches(id, tenant_id))
  with check (pix_webhook_entry_matches(id, tenant_id));
create policy financial_entries_pix_webhook_select on financial_entries
  for select
  using (pix_webhook_entry_matches(id, tenant_id));

-- Auditoria da baixa: insert apenas no tenant da cobranca do txid.
create policy audit_logs_pix_webhook_insert on audit_logs for insert
  with check (pix_webhook_tenant_matches(tenant_id));
