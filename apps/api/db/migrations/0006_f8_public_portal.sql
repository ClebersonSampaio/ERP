-- F8: area do cliente (portal publico por QR) + assinatura inline.
-- Mesma premissa das fatias anteriores: a role de DATABASE_URL nao pode
-- ter BYPASSRLS. O contexto publico (withPublicQrToken) nao tem tenant:
-- so app.qr_token. As policies abaixo expoem apenas as OS/itens/anexos do
-- equipamento daquele token -- nunca leitura ampla por tenant. A API
-- mascara os dados e restringe a escrita a aprovacao do orcamento aberto.

-- Token do contexto publico; null fora dele (comparacao com null = false).
create function app_qr_token() returns text
language sql stable as $$
  select nullif(current_setting('app.qr_token', true), '')
$$;

-- Assinatura desenhada no portal: o SVG (gerado no servidor a partir dos
-- tracos) fica inline no anexo kind='signature', sem objeto no S3. Anexos
-- de foto/documento continuam so com storage_key + URL pre-assinada.
alter table service_order_attachments
  add column inline_data text
    check (inline_data is null or length(inline_data) <= 262144);

-- Historico/garantia/orcamento do portal: OS apenas do asset do token.
create policy service_orders_public_qr_select on service_orders for select
  using (
    exists (
      select 1 from assets a
      where a.id = service_orders.asset_id
        and a.tenant_id = service_orders.tenant_id
        and a.qr_token = app_qr_token()
    )
  );

-- Aprovacao via portal: update apenas nas OS do asset do token (a API so
-- transiciona aguardando_aprovacao -> aprovada, com lock e maquina de
-- estados da F4; a policy e o teto de escopo, nao a regra de negocio).
create policy service_orders_public_qr_update on service_orders for update
  using (
    exists (
      select 1 from assets a
      where a.id = service_orders.asset_id
        and a.tenant_id = service_orders.tenant_id
        and a.qr_token = app_qr_token()
    )
  )
  with check (
    exists (
      select 1 from assets a
      where a.id = service_orders.asset_id
        and a.tenant_id = service_orders.tenant_id
        and a.qr_token = app_qr_token()
    )
  );

-- Itens do orcamento aberto: apenas das OS do asset do token.
create policy service_order_items_public_qr_select on service_order_items for select
  using (
    exists (
      select 1
      from service_orders so
      join assets a
        on a.id = so.asset_id and a.tenant_id = so.tenant_id
      where so.id = service_order_items.service_order_id
        and so.tenant_id = service_order_items.tenant_id
        and a.qr_token = app_qr_token()
    )
  );

-- Assinatura do aceite: insert apenas em OS do asset do token.
create policy service_order_attachments_public_qr_insert
  on service_order_attachments for insert
  with check (
    exists (
      select 1
      from service_orders so
      join assets a
        on a.id = so.asset_id and a.tenant_id = so.tenant_id
      where so.id = service_order_attachments.service_order_id
        and so.tenant_id = service_order_attachments.tenant_id
        and a.qr_token = app_qr_token()
    )
  );

-- Auditoria do aceite publico (actor_user_id null, canal portal): insert
-- apenas no tenant do asset do token. Leitura continua so dentro do tenant.
create policy audit_logs_public_qr_insert on audit_logs for insert
  with check (
    exists (
      select 1 from assets a
      where a.tenant_id = audit_logs.tenant_id
        and a.qr_token = app_qr_token()
    )
  );
