-- F1: tenancy, auth/RBAC, audit append-only + RLS por tenant_id.
-- A role de DATABASE_URL NAO pode ser superuser nem ter BYPASSRLS,
-- senao o Postgres ignora as policies abaixo.
create extension if not exists pgcrypto;

create type user_role as enum ('admin', 'manager', 'attendant', 'technician', 'customer');

create table tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug = lower(slug) and slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table branches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  name text not null,
  code text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, code)
);

create table users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  email text not null,
  password_hash text not null,
  name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
create unique index users_tenant_email_idx on users (tenant_id, lower(email));

-- branch_id null = papel vale para todas as filiais do tenant.
create table user_roles (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  branch_id uuid,
  role user_role not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade,
  foreign key (tenant_id, branch_id) references branches (tenant_id, id) on delete cascade,
  unique nulls not distinct (tenant_id, user_id, branch_id, role)
);

-- Refresh rotativo: so o hash do segredo fica no banco.
create table refresh_tokens (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  token_hash text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  replaced_by_id uuid references refresh_tokens (id),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade
);
create index refresh_tokens_user_idx on refresh_tokens (tenant_id, user_id);

create table audit_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  branch_id uuid,
  actor_user_id uuid,
  entity text not null,
  entity_id text,
  action text not null check (action in ('create', 'update', 'delete')),
  before_state jsonb,
  after_state jsonb,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id)
);
create index audit_logs_tenant_entity_idx on audit_logs (tenant_id, entity, entity_id, created_at desc);

-- Append-only: nem o dono da tabela altera/apaga (trigger), e sem grant de escrita destrutiva.
create function audit_logs_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_logs is append-only';
end;
$$;
create trigger audit_logs_no_update_delete
  before update or delete on audit_logs
  for each row execute function audit_logs_append_only();
revoke update, delete on audit_logs from public;

-- Contexto da requisicao, setado por transacao (set_config local) na API.
create function app_tenant_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

alter table tenants enable row level security;
alter table tenants force row level security;
alter table branches enable row level security;
alter table branches force row level security;
alter table users enable row level security;
alter table users force row level security;
alter table user_roles enable row level security;
alter table user_roles force row level security;
alter table refresh_tokens enable row level security;
alter table refresh_tokens force row level security;
alter table audit_logs enable row level security;
alter table audit_logs force row level security;

-- Pre-auth (login por slug) nao ha tenant no contexto: so leitura de tenants.
create policy tenants_select on tenants for select
  using (app_tenant_id() is null or id = app_tenant_id());
create policy tenants_write on tenants for all
  using (id = app_tenant_id()) with check (id = app_tenant_id());

create policy branches_tenant_isolation on branches for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy users_tenant_isolation on users for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy user_roles_tenant_isolation on user_roles for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy refresh_tokens_tenant_isolation on refresh_tokens for all
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

-- Audit: ler/inserir dentro do tenant; update/delete sem policy (negados) + trigger.
create policy audit_logs_select on audit_logs for select
  using (tenant_id = app_tenant_id());
create policy audit_logs_insert on audit_logs for insert
  with check (tenant_id = app_tenant_id());
