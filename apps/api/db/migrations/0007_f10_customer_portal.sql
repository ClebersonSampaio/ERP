-- F10: login da area do cliente (papel customer vinculado a um customers).
-- Mesma premissa das fatias anteriores: a role de DATABASE_URL nao pode
-- ter BYPASSRLS. Alem do RLS por tenant, o contexto do portal logado
-- (app.customer_id, setado pela API a partir do banco, nunca do cliente)
-- ganha policies RESTRITIVAS: com app.customer_id presente, so linhas
-- daquele cliente passam -- mesmo se uma query esquecer o filtro.
-- Sem app.customer_id (staff, portal publico por QR) nada muda.

-- Vinculo usuario customer -> cliente. FK composta garante mesmo tenant.
-- Varios usuarios podem apontar p/ o mesmo cliente (ex.: socios/familia).
alter table users add column customer_id uuid;
alter table users
  add constraint users_tenant_customer_fk
  foreign key (tenant_id, customer_id) references customers (tenant_id, id)
  on delete set null (customer_id);
create index users_customer_idx on users (tenant_id, customer_id)
  where customer_id is not null;

-- Aprovacao logada distingue-se da aprovacao anonima por QR ('portal').
alter table service_orders
  drop constraint service_orders_approval_channel_check;
alter table service_orders
  add constraint service_orders_approval_channel_check
  check (approval_channel in ('portal', 'portal_login', 'presencial'));

-- Magic link do portal: token curto de uso unico, so o hash em repouso
-- (mesmo padrao dos refresh_tokens). Entrega fora do banco (webhook/e-mail
-- configurado por env na API); o token cru nunca e gravado nem logado.
create table portal_magic_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  token_hash text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users (tenant_id, id)
    on delete cascade,
  unique (tenant_id, id)
);
create index portal_magic_links_user_idx
  on portal_magic_links (tenant_id, user_id, created_at desc);
alter table portal_magic_links enable row level security;
alter table portal_magic_links force row level security;
create policy portal_magic_links_tenant_isolation on portal_magic_links
  for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

-- Titulos antigos sem customer_id herdam o cliente da venda/OS de origem
-- (a API ja grava customer_id nos novos; isto e so o backfill seguro).
update financial_entries fe
   set customer_id = s.customer_id
  from sales s
 where fe.customer_id is null
   and fe.sale_id = s.id and fe.tenant_id = s.tenant_id
   and s.customer_id is not null;
update financial_entries fe
   set customer_id = so.customer_id
  from service_orders so
 where fe.customer_id is null
   and fe.service_order_id = so.id and fe.tenant_id = so.tenant_id;

-- Cliente do contexto do portal logado; null fora dele.
create function app_customer_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.customer_id', true), '')::uuid
$$;

-- Policies restritivas (AND com as permissivas de tenant/QR existentes).
create policy customers_customer_scope on customers as restrictive for all
  using (app_customer_id() is null or id = app_customer_id())
  with check (app_customer_id() is null or id = app_customer_id());

create policy service_locations_customer_scope on service_locations
  as restrictive for all
  using (app_customer_id() is null or customer_id = app_customer_id())
  with check (app_customer_id() is null or customer_id = app_customer_id());

create policy assets_customer_scope on assets as restrictive for all
  using (app_customer_id() is null or customer_id = app_customer_id())
  with check (app_customer_id() is null or customer_id = app_customer_id());

create policy service_orders_customer_scope on service_orders
  as restrictive for all
  using (app_customer_id() is null or customer_id = app_customer_id())
  with check (app_customer_id() is null or customer_id = app_customer_id());

create policy service_order_items_customer_scope on service_order_items
  as restrictive for all
  using (
    app_customer_id() is null
    or exists (
      select 1 from service_orders so
       where so.id = service_order_items.service_order_id
         and so.tenant_id = service_order_items.tenant_id
         and so.customer_id = app_customer_id()
    )
  )
  with check (
    app_customer_id() is null
    or exists (
      select 1 from service_orders so
       where so.id = service_order_items.service_order_id
         and so.tenant_id = service_order_items.tenant_id
         and so.customer_id = app_customer_id()
    )
  );

create policy service_order_attachments_customer_scope
  on service_order_attachments as restrictive for all
  using (
    app_customer_id() is null
    or exists (
      select 1 from service_orders so
       where so.id = service_order_attachments.service_order_id
         and so.tenant_id = service_order_attachments.tenant_id
         and so.customer_id = app_customer_id()
    )
  )
  with check (
    app_customer_id() is null
    or exists (
      select 1 from service_orders so
       where so.id = service_order_attachments.service_order_id
         and so.tenant_id = service_order_attachments.tenant_id
         and so.customer_id = app_customer_id()
    )
  );

-- Financeiro do portal: so receivable do proprio cliente (direto ou via
-- venda/OS de origem, p/ titulos legados sem customer_id). Payable nunca.
create policy financial_entries_customer_scope on financial_entries
  as restrictive for all
  using (
    app_customer_id() is null
    or (
      type = 'receivable'
      and (
        customer_id = app_customer_id()
        or exists (
          select 1 from sales s
           where s.id = financial_entries.sale_id
             and s.tenant_id = financial_entries.tenant_id
             and s.customer_id = app_customer_id()
        )
        or exists (
          select 1 from service_orders so
           where so.id = financial_entries.service_order_id
             and so.tenant_id = financial_entries.tenant_id
             and so.customer_id = app_customer_id()
        )
      )
    )
  )
  with check (app_customer_id() is null);

create policy sales_customer_scope on sales as restrictive for all
  using (app_customer_id() is null or customer_id = app_customer_id())
  with check (app_customer_id() is null);
