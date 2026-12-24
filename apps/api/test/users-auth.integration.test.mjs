import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * F9: login/usuarios/RBAC via HTTP contra a API real + Postgres embutido.
 * Cobre seed idempotente do admin, GET /auth/me (papel + permissoes),
 * CRUD /users so p/ admin, e-mail unico por tenant, isolamento entre
 * tenants, ultimo admin protegido e revogacao de refresh em
 * reset/troca de papel/inativacao.
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { seedAdmin, seedConfigFromEnv } = require('../dist/db/seed-admin.js');

const PORT = 55438;
let embedded;
let dataDir;
let admin;
let app;
let base;
let ctx;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
};

const login = (tenantSlug, email, password) =>
  call('POST', '/auth/login', { body: { tenantSlug, email, password } });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f9-pg-'));
  embedded = new EmbeddedPostgres({
    databaseDir: join(dataDir, 'db'),
    user: 'postgres',
    password: 'postgres',
    port: PORT,
    persistent: false,
  });
  await embedded.initialise();
  await embedded.start();
  await embedded.createDatabase('erp_test');

  admin = new pg.Pool({
    connectionString: `postgres://postgres:postgres@localhost:${PORT}/erp_test`,
  });
  admin.on('error', () => undefined);
  await runMigrations(admin);
  await admin.query("create role erp_app login password 'erp_app'");
  await admin.query(
    `grant select, insert, update, delete
       on tenants, branches, users, user_roles, refresh_tokens,
          customers, service_locations, assets, catalog_items,
          service_order_sequences, service_orders, service_order_items,
          service_order_attachments, cash_registers, sale_sequences,
          sales, sale_items, sale_payments, financial_entries to erp_app`,
  );
  await admin.query(
    'grant select, insert on audit_logs, stock_movements, cash_movements to erp_app',
  );

  // Seed como a role da aplicacao (RLS ligado), 2x: idempotente.
  const appPool = new pg.Pool({
    connectionString: `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`,
  });
  appPool.on('error', () => undefined);
  const seedEnv = {
    SEED_TENANT_SLUG: 'tenant-a',
    SEED_TENANT_NAME: 'Assistencia A',
    SEED_ADMIN_EMAIL: 'admin@a.example.com',
    SEED_ADMIN_PASSWORD: 'admin-secret-123',
    SEED_BRANCH_CODE: 'MATRIZ',
    SEED_BRANCH_NAME: 'Matriz',
  };
  const first = await seedAdmin(appPool, seedConfigFromEnv(seedEnv));
  assert.equal(first.tenantCreated, true);
  assert.equal(first.adminCreated, true);
  assert.ok(first.branchId);
  // Segunda vez com outra senha: nao duplica nem troca a senha.
  const second = await seedAdmin(
    appPool,
    seedConfigFromEnv({ ...seedEnv, SEED_ADMIN_PASSWORD: 'outra-senha-456' }),
  );
  assert.equal(second.tenantCreated, false);
  assert.equal(second.adminCreated, false);
  assert.equal(second.adminId, first.adminId);
  assert.equal(second.branchId, first.branchId);
  const { rows: counts } = await admin.query(
    `select (select count(*) from tenants) as tenants,
            (select count(*) from users) as users,
            (select count(*) from user_roles) as roles,
            (select count(*) from branches) as branches`,
  );
  assert.deepEqual(
    [counts[0].tenants, counts[0].users, counts[0].roles, counts[0].branches].map(Number),
    [1, 1, 1, 1],
  );
  await appPool.end();

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'f9-test-secret';
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const adminLogin = await login('tenant-a', 'admin@a.example.com', 'admin-secret-123');
  assert.equal(adminLogin.status, 200);
  ctx = { tenantId: first.tenantId, adminId: first.adminId, admin: adminLogin.json };
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('GET /auth/me: usuario + papel + permissoes; sem token 401', async () => {
  const me = await call('GET', '/auth/me', { token: ctx.admin.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, 'admin@a.example.com');
  assert.equal(me.json.tenant.slug, 'tenant-a');
  assert.deepEqual(me.json.roles, ['admin']);
  assert.ok(me.json.permissions.includes('users:manage'));
  assert.ok(me.json.permissions.includes('pos:edit'));
  assert.equal(me.json.password_hash, undefined);

  assert.equal((await call('GET', '/auth/me')).status, 401);
  assert.equal((await call('GET', '/users')).status, 401);
});

test('CRUD /users (admin): criar, listar, editar, papel, duplicado 409', async () => {
  const created = await call('POST', '/users', {
    token: ctx.admin.accessToken,
    body: {
      name: 'Ana Atendente',
      email: 'Ana@A.example.com',
      password: 'ana-secret-123',
      role: 'attendant',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.email, 'ana@a.example.com');
  assert.deepEqual(created.json.roles, ['attendant']);
  assert.equal(created.json.password_hash, undefined);
  ctx.ana = created.json;

  const dup = await call('POST', '/users', {
    token: ctx.admin.accessToken,
    body: { name: 'Outra', email: 'ana@a.example.com', password: 'x-secret-123', role: 'manager' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'email_in_use');

  const weak = await call('POST', '/users', {
    token: ctx.admin.accessToken,
    body: { name: 'Fraco', email: 'fraco@a.example.com', password: '123', role: 'manager' },
  });
  assert.equal(weak.status, 400);

  const list = await call('GET', '/users?role=attendant', { token: ctx.admin.accessToken });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.map((u) => u.email), ['ana@a.example.com']);

  const edited = await call('PATCH', `/users/${ctx.ana.id}`, {
    token: ctx.admin.accessToken,
    body: { name: 'Ana Souza' },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.name, 'Ana Souza');

  // Auditoria da criacao sem vazar hash.
  const { rows: audit } = await admin.query(
    "select after_state from audit_logs where entity = 'user' and entity_id = $1 and action = 'create'",
    [ctx.ana.id],
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].after_state.password_hash, undefined);
});

test('RBAC: nao-admin nao acessa /users; permissoes do attendant', async () => {
  const anaLogin = await login('tenant-a', 'ana@a.example.com', 'ana-secret-123');
  assert.equal(anaLogin.status, 200);
  ctx.anaTokens = anaLogin.json;

  for (const [method, path, body] of [
    ['GET', '/users'],
    ['GET', `/users/${ctx.ana.id}`],
    ['POST', '/users', { name: 'X', email: 'x@a.example.com', password: 'x-secret-123', role: 'admin' }],
    ['PATCH', `/users/${ctx.ana.id}`, { role: 'admin' }],
    ['POST', `/users/${ctx.ana.id}/deactivate`],
    ['POST', `/users/${ctx.ana.id}/reset-password`, { password: 'novo-secret-123' }],
    ['DELETE', `/users/${ctx.ana.id}`],
  ]) {
    const res = await call(method, path, { token: ctx.anaTokens.accessToken, body });
    assert.equal(res.status, 403, `${method} ${path}`);
  }

  const me = await call('GET', '/auth/me', { token: ctx.anaTokens.accessToken });
  assert.deepEqual(me.json.roles, ['attendant']);
  assert.ok(me.json.permissions.includes('pos:write'));
  assert.ok(!me.json.permissions.includes('users:manage'));
  assert.ok(!me.json.permissions.includes('pos:edit'));
});

test('troca de papel revoga refresh e vale no proximo login', async () => {
  const changed = await call('PATCH', `/users/${ctx.ana.id}/role`, {
    token: ctx.admin.accessToken,
    body: { role: 'technician' },
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.json.roles, ['technician']);

  const refresh = await call('POST', '/auth/refresh', {
    body: { refreshToken: ctx.anaTokens.refreshToken },
  });
  assert.equal(refresh.status, 401);

  const relogin = await login('tenant-a', 'ana@a.example.com', 'ana-secret-123');
  assert.equal(relogin.status, 200);
  ctx.anaTokens = relogin.json;
  const me = await call('GET', '/auth/me', { token: ctx.anaTokens.accessToken });
  assert.deepEqual(me.json.roles, ['technician']);
  assert.ok(!me.json.permissions.includes('pos:read'));
  // Technician nao entra no PDV (rota de vendas).
  assert.equal((await call('GET', '/sales', { token: ctx.anaTokens.accessToken })).status, 403);
});

test('reset de senha revoga refresh; senha antiga morre, nova entra', async () => {
  const reset = await call('POST', `/users/${ctx.ana.id}/reset-password`, {
    token: ctx.admin.accessToken,
    body: { password: 'ana-nova-456' },
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.password_hash, undefined);

  assert.equal(
    (await call('POST', '/auth/refresh', { body: { refreshToken: ctx.anaTokens.refreshToken } }))
      .status,
    401,
  );
  assert.equal((await login('tenant-a', 'ana@a.example.com', 'ana-secret-123')).status, 401);
  const relogin = await login('tenant-a', 'ana@a.example.com', 'ana-nova-456');
  assert.equal(relogin.status, 200);
  ctx.anaTokens = relogin.json;
});

test('inativar revoga sessao e bloqueia login/me; reativar libera', async () => {
  const off = await call('POST', `/users/${ctx.ana.id}/deactivate`, {
    token: ctx.admin.accessToken,
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.is_active, false);

  assert.equal(
    (await call('POST', '/auth/refresh', { body: { refreshToken: ctx.anaTokens.refreshToken } }))
      .status,
    401,
  );
  assert.equal((await login('tenant-a', 'ana@a.example.com', 'ana-nova-456')).status, 401);
  // Access token ainda vigente (15m) nao passa no /auth/me.
  assert.equal((await call('GET', '/auth/me', { token: ctx.anaTokens.accessToken })).status, 401);

  const on = await call('POST', `/users/${ctx.ana.id}/activate`, { token: ctx.admin.accessToken });
  assert.equal(on.status, 200);
  assert.equal(on.json.is_active, true);
  assert.equal((await login('tenant-a', 'ana@a.example.com', 'ana-nova-456')).status, 200);
});

test('ultimo admin ativo nao pode ser inativado nem rebaixado', async () => {
  const demote = await call('PATCH', `/users/${ctx.adminId}/role`, {
    token: ctx.admin.accessToken,
    body: { role: 'manager' },
  });
  assert.equal(demote.status, 409);
  assert.equal(demote.json.code, 'last_admin');

  const off = await call('POST', `/users/${ctx.adminId}/deactivate`, {
    token: ctx.admin.accessToken,
  });
  assert.equal(off.status, 409);
  assert.equal(off.json.code, 'last_admin');
});

test('isolamento: admin de outro tenant nao ve nem edita; customer sem area interna', async () => {
  const appPool = new pg.Pool({
    connectionString: `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`,
  });
  appPool.on('error', () => undefined);
  await seedAdmin(
    appPool,
    seedConfigFromEnv({
      SEED_TENANT_SLUG: 'tenant-b',
      SEED_ADMIN_EMAIL: 'admin@b.example.com',
      SEED_ADMIN_PASSWORD: 'admin-b-secret-123',
    }),
  );
  await appPool.end();

  const bLogin = await login('tenant-b', 'admin@b.example.com', 'admin-b-secret-123');
  assert.equal(bLogin.status, 200);
  const listB = await call('GET', '/users', { token: bLogin.json.accessToken });
  assert.deepEqual(listB.json.map((u) => u.email), ['admin@b.example.com']);
  assert.equal(
    (await call('GET', `/users/${ctx.ana.id}`, { token: bLogin.json.accessToken })).status,
    404,
  );
  assert.equal(
    (
      await call('PATCH', `/users/${ctx.ana.id}`, {
        token: bLogin.json.accessToken,
        body: { name: 'Hack' },
      })
    ).status,
    404,
  );
  // Mesmo e-mail em outro tenant: permitido.
  const sameEmail = await call('POST', '/users', {
    token: bLogin.json.accessToken,
    body: { name: 'Ana B', email: 'ana@a.example.com', password: 'ana-b-secret-1', role: 'customer' },
  });
  assert.equal(sameEmail.status, 201);

  const customerLogin = await login('tenant-b', 'ana@a.example.com', 'ana-b-secret-1');
  assert.equal(customerLogin.status, 200);
  const me = await call('GET', '/auth/me', { token: customerLogin.json.accessToken });
  assert.deepEqual(me.json.roles, ['customer']);
  // F10+F11: customer tem permissoes do portal logado, nenhuma interna.
  assert.deepEqual(me.json.permissions, [
    'portal:approve',
    'portal:financial:read',
    'portal:history:read',
    'portal:pix:pay',
    'portal:read',
    'portal:receipts:read',
    'portal:service_orders:create',
  ]);
  assert.equal((await call('GET', '/branches', { token: customerLogin.json.accessToken })).status, 403);
  assert.equal((await call('GET', '/users', { token: customerLogin.json.accessToken })).status, 403);
});
