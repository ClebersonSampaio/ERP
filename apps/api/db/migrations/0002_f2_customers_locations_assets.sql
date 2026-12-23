-- F2: clientes, locais de atendimento e equipamentos (assets) + RLS por tenant_id.
-- Mesma premissa da F1: a role de DATABASE_URL nao pode ter BYPASSRLS.

create table customers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  trade_name text,
  -- CPF/CNPJ guardado so com digitos (normalizado na API); unico por tenant.
  document_type text not null check (document_type in ('cpf', 'cnpj')),
  document text not null check (document ~ '^[0-9]{11}$' or document ~ '^[0-9]{14}$'),
  check (
    (document_type = 'cpf' and length(document) = 11)
    or (document_type = 'cnpj' and length(document) = 14)
  ),
  email text,
  phone text,
  mobile text,
  whatsapp text,
  contact_name text,
  zip_code text check (zip_code is null or zip_code ~ '^[0-9]{8}$'),
  street text,
  street_number text,
  complement text,
  neighborhood text,
  city text,
  state text check (state is null or state ~ '^[A-Z]{2}$'),
  country text not null default 'BR' check (country ~ '^[A-Z]{2}$'),
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  constraint customers_tenant_document_unique unique (tenant_id, document)
);
create index customers_tenant_name_idx on customers (tenant_id, lower(name));

create table service_locations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  customer_id uuid not null,
  label text,
  zip_code text check (zip_code is null or zip_code ~ '^[0-9]{8}$'),
  street text,
  street_number text,
  complement text,
  neighborhood text,
  city text,
  state text check (state is null or state ~ '^[A-Z]{2}$'),
  country text not null default 'BR' check (country ~ '^[A-Z]{2}$'),
  latitude numeric(9, 6) check (latitude between -90 and 90),
  longitude numeric(9, 6) check (longitude between -180 and 180),
  check ((latitude is null) = (longitude is null)),
  maps_url text check (maps_url is null or maps_url ~ '^https?://'),
  is_primary boolean not null default false,
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete cascade,
  unique (tenant_id, id),
  -- Permite a FK composta de assets garantindo local do mesmo cliente.
  unique (tenant_id, customer_id, id)
);
create index service_locations_customer_idx
  on service_locations (tenant_id, customer_id, is_primary desc, created_at);

-- maps_url automatico a partir de lat/lng quando nao informado (rota no navegador).
create function service_locations_fill_maps_url() returns trigger
language plpgsql as $$
begin
  if (new.maps_url is null or btrim(new.maps_url) = '')
     and new.latitude is not null and new.longitude is not null then
    new.maps_url := 'https://www.google.com/maps/dir/?api=1&destination='
      || new.latitude::text || ',' || new.longitude::text;
  end if;
  return new;
end;
$$;
create trigger service_locations_maps_url
  before insert or update on service_locations
  for each row execute function service_locations_fill_maps_url();

create table assets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  customer_id uuid not null,
  service_location_id uuid,
  category text,
  brand text,
  model text,
  description text,
  -- Normalizado (TRIM/UPPER) na API e imposto aqui: 1 equipamento = 1 cliente por tenant.
  serial_number text not null check (
    serial_number = upper(btrim(serial_number))
    and length(serial_number) between 1 and 120
  ),
  -- Token opaco do QR code; unico globalmente para a consulta publica mascarada.
  qr_token text not null check (length(qr_token) >= 20),
  status text not null default 'active'
    check (status in ('active', 'in_service', 'inactive', 'retired')),
  purchased_at date,
  warranty_until date,
  check (purchased_at is null or warranty_until is null or warranty_until >= purchased_at),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete cascade,
  foreign key (tenant_id, customer_id, service_location_id)
    references service_locations (tenant_id, customer_id, id)
    on delete set null (service_location_id),
  unique (tenant_id, id),
  constraint assets_tenant_serial_unique unique (tenant_id, serial_number),
  constraint assets_qr_token_unique unique (qr_token)
);
create index assets_customer_idx on assets (tenant_id, customer_id, created_at);
create index assets_location_idx on assets (tenant_id, service_location_id);

alter table customers enable row level security;
alter table customers force row level security;
alter table service_locations enable row level security;
alter table service_locations force row level security;
alter table assets enable row level security;
alter table assets force row level security;

create policy customers_tenant_isolation on customers for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy service_locations_tenant_isolation on service_locations for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy assets_tenant_isolation on assets for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

-- Consulta publica por QR: sem tenant no contexto, so o asset do qr_token
-- informado via set_config('app.qr_token', ...) e o cliente vinculado ficam
-- visiveis (a API mascara os dados antes de responder).
create policy assets_public_qr_select on assets for select
  using (qr_token = nullif(current_setting('app.qr_token', true), ''));
create policy customers_public_qr_select on customers for select
  using (
    exists (
      select 1 from assets a
      where a.tenant_id = customers.tenant_id
        and a.customer_id = customers.id
        and a.qr_token = nullif(current_setting('app.qr_token', true), '')
    )
  );
