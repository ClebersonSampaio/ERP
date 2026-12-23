-- F3: catalogo (produtos/servicos) e estoque transacional + RLS por tenant_id.
-- Saldo NUNCA e coluna atualizavel: e sempre sum(quantity_delta) /
-- sum(reserved_delta) de stock_movements (append-only). Mesma premissa da
-- F1/F2: a role de DATABASE_URL nao pode ter BYPASSRLS.

create table catalog_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  type text not null check (type in ('product', 'service')),
  -- SKU normalizado (TRIM/UPPER) na API e imposto aqui; unico por tenant.
  sku text not null check (
    sku = upper(btrim(sku)) and length(sku) between 1 and 80
  ),
  name text not null check (btrim(name) <> ''),
  unit text not null default 'un' check (btrim(unit) <> '' and length(unit) <= 20),
  -- Valores monetarios sempre em centavos (CONTEXT.md).
  cost_cents bigint not null default 0 check (cost_cents >= 0),
  sale_price_cents bigint not null default 0 check (sale_price_cents >= 0),
  -- Servico nao tem estoque: min_stock so faz sentido para produto.
  min_stock numeric(14, 3) not null default 0 check (min_stock >= 0),
  check (type = 'product' or min_stock = 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  constraint catalog_items_tenant_sku_unique unique (tenant_id, sku)
);
create index catalog_items_tenant_name_idx on catalog_items (tenant_id, lower(name));
create index catalog_items_tenant_type_idx on catalog_items (tenant_id, type, is_active);

-- Livro-razao do estoque. quantity_delta = variacao do saldo fisico;
-- reserved_delta = variacao do reservado (reserva_os nao baixa o fisico,
-- so reduz o disponivel = fisico - reservado; baixa_os consome o fisico e
-- libera a reserva correspondente).
create table stock_movements (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  catalog_item_id uuid not null,
  branch_id uuid,
  actor_user_id uuid,
  type text not null check (type in (
    'entrada', 'reserva_os', 'baixa_os', 'venda_pdv', 'estorno', 'ajuste_auditado'
  )),
  quantity_delta numeric(14, 3) not null,
  reserved_delta numeric(14, 3) not null default 0,
  check (quantity_delta <> 0 or reserved_delta <> 0),
  -- Sinal coerente com o tipo (estorno nega os deltas do movimento original).
  check (
    (type = 'entrada' and quantity_delta > 0 and reserved_delta = 0)
    or (type = 'reserva_os' and quantity_delta = 0 and reserved_delta > 0)
    or (type = 'baixa_os' and quantity_delta < 0
        and reserved_delta <= 0 and reserved_delta >= quantity_delta)
    or (type = 'venda_pdv' and quantity_delta < 0 and reserved_delta = 0)
    or (type = 'ajuste_auditado' and quantity_delta <> 0 and reserved_delta = 0)
    or type = 'estorno'
  ),
  -- Ajuste exige motivo (auditado); estorno aponta o movimento revertido.
  reason text check (reason is null or btrim(reason) <> ''),
  check (type <> 'ajuste_auditado' or reason is not null),
  reverses_movement_id uuid,
  check ((type = 'estorno') = (reverses_movement_id is not null)),
  -- Origem futura (OS/PDV) sem FK ainda: essas tabelas nascem em fatias seguintes.
  reference_type text check (reference_type is null or btrim(reference_type) <> ''),
  reference_id uuid,
  unit_cost_cents bigint check (unit_cost_cents is null or unit_cost_cents >= 0),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, catalog_item_id)
    references catalog_items (tenant_id, id) on delete restrict,
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  foreign key (tenant_id, actor_user_id) references users (tenant_id, id),
  foreign key (tenant_id, reverses_movement_id)
    references stock_movements (tenant_id, id),
  unique (tenant_id, id)
);
create index stock_movements_item_idx
  on stock_movements (tenant_id, catalog_item_id, created_at);
create index stock_movements_tenant_type_idx
  on stock_movements (tenant_id, type, created_at desc);
-- Um movimento so pode ser estornado uma vez.
create unique index stock_movements_reverses_unique
  on stock_movements (tenant_id, reverses_movement_id)
  where reverses_movement_id is not null;

-- Append-only: correcao e um novo movimento (estorno/ajuste), nunca UPDATE/DELETE.
create function stock_movements_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'stock_movements is append-only';
end;
$$;
create trigger stock_movements_no_update_delete
  before update or delete on stock_movements
  for each row execute function stock_movements_append_only();
revoke update, delete on stock_movements from public;

alter table catalog_items enable row level security;
alter table catalog_items force row level security;
alter table stock_movements enable row level security;
alter table stock_movements force row level security;

create policy catalog_items_tenant_isolation on catalog_items for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

-- Estoque: ler/inserir dentro do tenant; update/delete sem policy (negados) + trigger.
create policy stock_movements_select on stock_movements for select
  using (tenant_id = app_tenant_id());
create policy stock_movements_insert on stock_movements for insert
  with check (tenant_id = app_tenant_id());
