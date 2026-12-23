-- F4: ordens de servico (OS), itens e anexos + RLS por tenant_id.
-- Totais/comissao sao calculados no backend a partir dos itens e gravados
-- na OS (snapshot p/ Kanban/listagem); valores sempre em centavos e
-- comissao em bps (CONTEXT.md). Mesma premissa da F1-F3: a role de
-- DATABASE_URL nao pode ter BYPASSRLS.

-- Sequencial de code por tenant: upsert atomico (insert ... on conflict
-- do update ... returning) serializa aberturas concorrentes sem gaps
-- reaproveitados nem duplicados.
create table service_order_sequences (
  tenant_id uuid primary key references tenants (id) on delete cascade,
  last_code bigint not null default 0 check (last_code >= 0)
);

-- assets precisa de unique (tenant_id, customer_id, id) p/ a FK composta
-- abaixo garantir equipamento do mesmo cliente (service_locations ja tem).
alter table assets
  add constraint assets_tenant_customer_id_unique unique (tenant_id, customer_id, id);

create table service_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  branch_id uuid,
  -- Sequencial humano por tenant (OS #code), unico e nunca reaproveitado.
  code bigint not null check (code > 0),
  customer_id uuid not null,
  service_location_id uuid,
  asset_id uuid,
  technician_id uuid,
  -- OS de garantia/retorno aponta a OS original concluida.
  parent_service_order_id uuid,
  status text not null default 'aberta' check (status in (
    'aberta', 'em_triagem', 'aguardando_aprovacao', 'aprovada',
    'em_andamento', 'aguardando_peca', 'concluida', 'entregue', 'cancelada'
  )),
  priority text not null default 'normal'
    check (priority in ('baixa', 'normal', 'alta', 'urgente')),
  reported_issue text,
  found_issue text,
  technical_report text,
  checklist jsonb not null default '[]'::jsonb
    check (jsonb_typeof(checklist) in ('array', 'object')),
  opened_at timestamptz not null default now(),
  completed_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  check (completed_at is null or completed_at >= opened_at),
  -- Garantia do servico: warranty_until = completed_at + warranty_days
  -- (backend, ao concluir); retorno dentro do prazo vincula a OS mae.
  warranty_days integer not null default 90 check (warranty_days between 0 and 3650),
  warranty_until timestamptz,
  check (warranty_until is null or completed_at is not null),
  -- Aceite do cliente (portal ou presencial), com IP observado no servidor.
  approved_by_name text check (approved_by_name is null or btrim(approved_by_name) <> ''),
  approved_at timestamptz,
  approved_ip inet,
  approval_channel text check (approval_channel in ('portal', 'presencial')),
  check (
    (approved_at is null and approved_by_name is null and approval_channel is null)
    or (approved_at is not null and approved_by_name is not null
        and approval_channel is not null)
  ),
  -- Totais calculados no backend a partir de service_order_items.
  parts_total_cents bigint not null default 0 check (parts_total_cents >= 0),
  services_total_cents bigint not null default 0 check (services_total_cents >= 0),
  total_cents bigint not null default 0 check (total_cents >= 0),
  check (total_cents = parts_total_cents + services_total_cents),
  -- Comissao do tecnico sobre services_total_cents (nunca sobre pecas).
  commission_rate_bps integer not null default 0
    check (commission_rate_bps between 0 and 10000),
  commission_cents bigint not null default 0 check (commission_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete restrict,
  -- Local e equipamento precisam pertencer ao cliente da OS (FK composta).
  foreign key (tenant_id, customer_id, service_location_id)
    references service_locations (tenant_id, customer_id, id)
    on delete set null (service_location_id),
  foreign key (tenant_id, customer_id, asset_id)
    references assets (tenant_id, customer_id, id)
    on delete set null (asset_id),
  foreign key (tenant_id, technician_id) references users (tenant_id, id),
  foreign key (tenant_id, parent_service_order_id)
    references service_orders (tenant_id, id),
  check (parent_service_order_id is null or parent_service_order_id <> id),
  unique (tenant_id, id),
  constraint service_orders_tenant_code_unique unique (tenant_id, code)
);
create index service_orders_kanban_idx
  on service_orders (tenant_id, status, opened_at desc);
create index service_orders_customer_idx
  on service_orders (tenant_id, customer_id, opened_at desc);
create index service_orders_asset_idx
  on service_orders (tenant_id, asset_id, opened_at desc);
create index service_orders_technician_idx
  on service_orders (tenant_id, technician_id, status);
-- Busca de garantia ativa: ultima OS concluida/entregue do equipamento.
create index service_orders_warranty_idx
  on service_orders (tenant_id, asset_id, warranty_until desc)
  where warranty_until is not null;

create table service_order_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  service_order_id uuid not null,
  catalog_item_id uuid,
  -- product = peca (parts_total), service = mao de obra (services_total).
  type text not null check (type in ('product', 'service')),
  -- Snapshot congelado na OS: catalogo pode mudar depois sem reescrever a OS.
  description text not null check (btrim(description) <> ''),
  sku text,
  quantity numeric(14, 3) not null check (quantity > 0),
  unit_price_cents bigint not null default 0 check (unit_price_cents >= 0),
  unit_cost_cents bigint not null default 0 check (unit_cost_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  -- Calculado no backend: round(quantity * unit_price_cents) - discount.
  line_total_cents bigint not null default 0 check (line_total_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, service_order_id)
    references service_orders (tenant_id, id) on delete cascade,
  foreign key (tenant_id, catalog_item_id)
    references catalog_items (tenant_id, id) on delete restrict,
  unique (tenant_id, id)
);
create index service_order_items_order_idx
  on service_order_items (tenant_id, service_order_id, created_at);

-- Fotos antes/depois, assinatura e documentos no S3: a API so emite URLs
-- pre-assinadas (upload/download); o binario nunca passa pelo servidor.
-- status pending = URL emitida, upload ainda nao confirmado pelo cliente.
create table service_order_attachments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  service_order_id uuid not null,
  kind text not null check (kind in ('before', 'after', 'signature', 'document')),
  storage_key text not null check (btrim(storage_key) <> ''),
  file_name text not null check (btrim(file_name) <> ''),
  content_type text not null check (btrim(content_type) <> ''),
  size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  status text not null default 'pending' check (status in ('pending', 'uploaded')),
  uploaded_by uuid,
  uploaded_at timestamptz,
  check ((status = 'uploaded') = (uploaded_at is not null)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, service_order_id)
    references service_orders (tenant_id, id) on delete cascade,
  foreign key (tenant_id, uploaded_by) references users (tenant_id, id),
  unique (tenant_id, id),
  constraint service_order_attachments_key_unique unique (tenant_id, storage_key)
);
create index service_order_attachments_order_idx
  on service_order_attachments (tenant_id, service_order_id, kind, created_at);

alter table service_order_sequences enable row level security;
alter table service_order_sequences force row level security;
alter table service_orders enable row level security;
alter table service_orders force row level security;
alter table service_order_items enable row level security;
alter table service_order_items force row level security;
alter table service_order_attachments enable row level security;
alter table service_order_attachments force row level security;

create policy service_order_sequences_tenant_isolation
  on service_order_sequences for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy service_orders_tenant_isolation on service_orders for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy service_order_items_tenant_isolation on service_order_items for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy service_order_attachments_tenant_isolation
  on service_order_attachments for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
