-- F5: PDV editavel/auditado (caixa, vendas idempotentes) + financeiro.
-- Valores em centavos; caixa e livro-razao (cash_movements append-only,
-- amount_cents com sinal: entrada +, saida -); expected do fechamento =
-- sum(amount_cents) dos movimentos do caixa (abertura + suprimentos
-- - sangrias + vendas/recebimentos em dinheiro - pagamentos em dinheiro).
-- Mesma premissa F1-F4: role de DATABASE_URL sem BYPASSRLS.

create table cash_registers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  branch_id uuid,
  status text not null default 'open' check (status in ('open', 'closed')),
  opening_amount_cents bigint not null default 0 check (opening_amount_cents >= 0),
  -- Preenchidos no fechamento: expected = soma dos movimentos em especie,
  -- difference = counted - expected (sobra +, falta -).
  expected_amount_cents bigint check (expected_amount_cents is null or expected_amount_cents >= 0),
  counted_amount_cents bigint check (counted_amount_cents is null or counted_amount_cents >= 0),
  difference_cents bigint,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  check (
    (status = 'open' and expected_amount_cents is null
      and counted_amount_cents is null and difference_cents is null
      and closed_at is null)
    or (status = 'closed' and expected_amount_cents is not null
      and counted_amount_cents is not null and difference_cents is not null
      and closed_at is not null
      and difference_cents = counted_amount_cents - expected_amount_cents)
  ),
  notes text,
  opened_by uuid,
  closed_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  foreign key (tenant_id, opened_by) references users (tenant_id, id),
  foreign key (tenant_id, closed_by) references users (tenant_id, id),
  unique (tenant_id, id)
);
-- Um unico caixa aberto por tenant/filial (branch null = escopo do tenant).
create unique index cash_registers_one_open_idx
  on cash_registers (tenant_id, branch_id) nulls not distinct
  where status = 'open';
create index cash_registers_tenant_status_idx
  on cash_registers (tenant_id, status, opened_at desc);

create table cash_movements (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  cash_register_id uuid not null,
  actor_user_id uuid,
  type text not null check (type in (
    'abertura', 'suprimento', 'sangria', 'venda_dinheiro',
    'recebimento', 'pagamento', 'ajuste'
  )),
  -- Com sinal; 'ajuste' e a correcao auditada do PATCH (ex.: abertura).
  amount_cents bigint not null,
  check (
    (type in ('abertura', 'suprimento', 'venda_dinheiro', 'recebimento')
      and amount_cents > 0)
    or (type in ('sangria', 'pagamento') and amount_cents < 0)
    or (type = 'ajuste' and amount_cents <> 0)
  ),
  -- Origem (venda/financeiro) sem FK generica: reference_type + id.
  reference_type text check (reference_type is null or btrim(reference_type) <> ''),
  reference_id uuid,
  notes text,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, cash_register_id)
    references cash_registers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, actor_user_id) references users (tenant_id, id),
  unique (tenant_id, id)
);
create index cash_movements_register_idx
  on cash_movements (tenant_id, cash_register_id, created_at);

-- Append-only: correcao e movimento 'ajuste', nunca UPDATE/DELETE.
create function cash_movements_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'cash_movements is append-only';
end;
$$;
create trigger cash_movements_no_update_delete
  before update or delete on cash_movements
  for each row execute function cash_movements_append_only();
revoke update, delete on cash_movements from public;

-- Sequencial humano da venda por tenant (mesmo padrao da OS na F4).
create table sale_sequences (
  tenant_id uuid primary key references tenants (id) on delete cascade,
  last_code bigint not null default 0 check (last_code >= 0)
);

create table sales (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  branch_id uuid,
  cash_register_id uuid not null,
  customer_id uuid,
  -- Venda importada de OS: uma OS gera no maximo uma venda (indice abaixo).
  service_order_id uuid,
  code bigint not null check (code > 0),
  status text not null default 'completed' check (status in ('completed', 'canceled')),
  parts_total_cents bigint not null default 0 check (parts_total_cents >= 0),
  services_total_cents bigint not null default 0 check (services_total_cents >= 0),
  subtotal_cents bigint not null default 0 check (subtotal_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  total_cents bigint not null default 0 check (total_cents >= 0),
  check (subtotal_cents = parts_total_cents + services_total_cents),
  check (total_cents = subtotal_cents - discount_cents),
  notes text,
  seller_id uuid,
  -- Idempotencia do PDV: replay da mesma chave+payload devolve esta venda;
  -- mesma chave com payload diferente (hash diverge) e conflito 409.
  idempotency_key text not null check (btrim(idempotency_key) <> ''),
  request_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  foreign key (tenant_id, cash_register_id)
    references cash_registers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, service_order_id)
    references service_orders (tenant_id, id) on delete restrict,
  foreign key (tenant_id, seller_id) references users (tenant_id, id),
  unique (tenant_id, id),
  constraint sales_tenant_code_unique unique (tenant_id, code),
  constraint sales_tenant_idempotency_unique unique (tenant_id, idempotency_key)
);
create unique index sales_service_order_unique
  on sales (tenant_id, service_order_id)
  where service_order_id is not null and status <> 'canceled';
create index sales_tenant_created_idx on sales (tenant_id, created_at desc);
create index sales_register_idx on sales (tenant_id, cash_register_id, created_at desc);
create index sales_customer_idx on sales (tenant_id, customer_id, created_at desc);

create table sale_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  sale_id uuid not null,
  catalog_item_id uuid,
  service_order_item_id uuid,
  type text not null check (type in ('product', 'service')),
  description text not null check (btrim(description) <> ''),
  sku text,
  quantity numeric(14, 3) not null check (quantity > 0),
  unit_price_cents bigint not null default 0 check (unit_price_cents >= 0),
  unit_cost_cents bigint not null default 0 check (unit_cost_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  line_total_cents bigint not null default 0 check (line_total_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id) on delete cascade,
  foreign key (tenant_id, catalog_item_id)
    references catalog_items (tenant_id, id) on delete restrict,
  foreign key (tenant_id, service_order_item_id)
    references service_order_items (tenant_id, id) on delete restrict,
  unique (tenant_id, id)
);
create index sale_items_sale_idx on sale_items (tenant_id, sale_id, created_at);

create table sale_payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  sale_id uuid not null,
  -- cash entra no caixa (cash_movements); boleto e a prazo (receivable
  -- pendente); demais sao a vista (receivable ja baixado).
  method text not null check (method in (
    'cash', 'pix', 'card_credit', 'card_debit', 'bank_transfer', 'boleto', 'other'
  )),
  amount_cents bigint not null check (amount_cents > 0),
  installments integer not null default 1 check (installments between 1 and 48),
  due_date date,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id) on delete cascade,
  unique (tenant_id, id)
);
create index sale_payments_sale_idx on sale_payments (tenant_id, sale_id, created_at);

create table financial_entries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  branch_id uuid,
  customer_id uuid,
  sale_id uuid,
  service_order_id uuid,
  type text not null check (type in ('receivable', 'payable')),
  origin text not null default 'manual'
    check (origin in ('sale', 'service_order', 'manual')),
  check (
    (origin = 'sale' and sale_id is not null)
    or (origin = 'service_order' and service_order_id is not null)
    or origin = 'manual'
  ),
  status text not null default 'pending'
    check (status in ('pending', 'partial', 'paid', 'canceled')),
  description text not null check (btrim(description) <> ''),
  category text,
  amount_cents bigint not null check (amount_cents > 0),
  paid_amount_cents bigint not null default 0
    check (paid_amount_cents >= 0 and paid_amount_cents <= amount_cents),
  check (
    (status = 'pending' and paid_amount_cents = 0)
    or (status = 'partial' and paid_amount_cents > 0 and paid_amount_cents < amount_cents)
    or (status = 'paid' and paid_amount_cents = amount_cents)
    or status = 'canceled'
  ),
  due_date date,
  paid_at timestamptz,
  notes text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, sale_id) references sales (tenant_id, id) on delete restrict,
  foreign key (tenant_id, service_order_id)
    references service_orders (tenant_id, id) on delete restrict,
  foreign key (tenant_id, created_by) references users (tenant_id, id),
  unique (tenant_id, id)
);
create index financial_entries_tenant_status_idx
  on financial_entries (tenant_id, type, status, due_date);
create index financial_entries_sale_idx on financial_entries (tenant_id, sale_id);
create index financial_entries_customer_idx
  on financial_entries (tenant_id, customer_id, status);

alter table cash_registers enable row level security;
alter table cash_registers force row level security;
alter table cash_movements enable row level security;
alter table cash_movements force row level security;
alter table sale_sequences enable row level security;
alter table sale_sequences force row level security;
alter table sales enable row level security;
alter table sales force row level security;
alter table sale_items enable row level security;
alter table sale_items force row level security;
alter table sale_payments enable row level security;
alter table sale_payments force row level security;
alter table financial_entries enable row level security;
alter table financial_entries force row level security;

create policy cash_registers_tenant_isolation on cash_registers for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
-- Caixa: ler/inserir dentro do tenant; update/delete sem policy + trigger.
create policy cash_movements_select on cash_movements for select
  using (tenant_id = app_tenant_id());
create policy cash_movements_insert on cash_movements for insert
  with check (tenant_id = app_tenant_id());
create policy sale_sequences_tenant_isolation on sale_sequences for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy sales_tenant_isolation on sales for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy sale_items_tenant_isolation on sale_items for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy sale_payments_tenant_isolation on sale_payments for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy financial_entries_tenant_isolation on financial_entries for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
