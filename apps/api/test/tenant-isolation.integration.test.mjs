import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { DatabaseService } = require('../dist/db/database.service.js');
const { AuthService } = require('../dist/auth/auth.service.js');
const { hashPassword } = require('../dist/auth/password.js');

const PORT = 55432;
let embedded;
let dataDir;
let admin;
let db;
let seed;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f1-pg-'));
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

  admin = new pg.Pool({ connectionString: `postgres://postgres:postgres@localhost:${PORT}/erp_test` });
  admin.on('error', () => undefined);
  await runMigrations(admin);
  // Role da aplicacao: sem superuser/BYPASSRLS, senao o RLS nao se aplica.
  await admin.query("create role erp_app login password 'erp_app'");
  await admin.query(
    'grant select, insert, update, delete on tenants, branches, users, user_roles, refresh_tokens to erp_app',
  );
  await admin.query('grant select, insert on audit_logs to erp_app');
  // F8: a policy de insert publico em audit_logs consulta assets (QR).
  await admin.query('grant select on assets to erp_app');

  const mkTenant = async (slug, email) => {
    const { rows: [tenant] } = await admin.query(
      'insert into tenants (slug, name) values ($1, $2) returning id',
      [slug, slug],
    );
    const { rows: [branch] } = await admin.query(
      'insert into branches (tenant_id, name, code) values ($1, $2, $3) returning id',
      [tenant.id, `${slug} matriz`, 'MATRIZ'],
    );
    const { rows: [user] } = await admin.query(
      'insert into users (tenant_id, email, password_hash, name) values ($1, $2, $3, $4) returning id',
      [tenant.id, email, hashPassword('secret123'), slug],
    );
    await admin.query(
      'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, $3)',
      [tenant.id, user.id, 'admin'],
    );
    return { tenantId: tenant.id, branchId: branch.id, userId: user.id, email };
  };
  seed = { a: await mkTenant('tenant-a', 'a@example.com'), b: await mkTenant('tenant-b', 'b@example.com') };

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
  db = new DatabaseService();
});

after(async () => {
  await db?.onModuleDestroy();
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('isolamento entre tenants (RLS) + refresh rotativo + audit append-only', async () => {
  const auth = new AuthService(db);
  const pair = await auth.login({ tenantSlug: 'tenant-a', email: seed.a.email, password: 'secret123' });
  const claims = JSON.parse(Buffer.from(pair.accessToken.split('.')[1], 'base64url').toString());
  assert.equal(claims.tenant_id, seed.a.tenantId);
  assert.equal(claims.exp - claims.iat, 900);
  assert.deepEqual(claims.roles, ['admin']);

  await db.withTenant({ tenantId: seed.a.tenantId, userId: seed.a.userId }, async (client) => {
    const branches = await client.query('select tenant_id from branches');
    assert.deepEqual(branches.rows.map((r) => r.tenant_id), [seed.a.tenantId]);

    const users = await client.query('select email from users');
    assert.deepEqual(users.rows.map((r) => r.email), [seed.a.email]);

    // Filial do outro tenant: invisivel para update, proibida para insert (WITH CHECK).
    const updated = await client.query('update branches set name = $1 where id = $2', ['hack', seed.b.branchId]);
    assert.equal(updated.rowCount, 0);
    await assert.rejects(
      client.query('insert into branches (tenant_id, name, code) values ($1, $2, $3)', [
        seed.b.tenantId,
        'hack',
        'HACK',
      ]),
      /row-level security/,
    );
  });

  // Transacao acima abortou no insert rejeitado; audit em transacao limpa.
  let logId;
  await db.withTenant({ tenantId: seed.a.tenantId, userId: seed.a.userId }, async (client) => {
    const { rows: [log] } = await client.query(
      `insert into audit_logs (tenant_id, actor_user_id, entity, entity_id, action, before_state, after_state)
       values ($1, $2, 'branch', $3, 'update', '{"name":"antes"}', '{"name":"depois"}') returning id`,
      [seed.a.tenantId, seed.a.userId, seed.a.branchId],
    );
    logId = log.id;
  });
  await assert.rejects(
    db.withTenant({ tenantId: seed.a.tenantId, userId: seed.a.userId }, (client) =>
      client.query('update audit_logs set action = $1 where id = $2', ['create', logId]),
    ),
  );
  const { rows: logs } = await admin.query('select action from audit_logs');
  assert.deepEqual(logs.map((r) => r.action), ['update']);

  const rotated = await auth.refresh(pair.refreshToken);
  assert.notEqual(rotated.refreshToken, pair.refreshToken);
  await assert.rejects(auth.refresh(pair.refreshToken), /reuse/);
  // Reuso revoga a familia: nem o token novo vale mais.
  await assert.rejects(auth.refresh(rotated.refreshToken), /reuse|invalid/);
});

test('HTTP: guards de tenant/RBAC e interceptor de audit em mutation', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  try {
    assert.equal((await fetch(`${base}/branches`)).status, 401);

    const login = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug: 'tenant-a', email: seed.a.email, password: 'secret123' }),
    });
    assert.equal(login.status, 200);
    const { accessToken } = await login.json();
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` };

    const mismatch = await fetch(`${base}/branches`, {
      headers: { ...headers, 'x-tenant-id': seed.b.tenantId },
    });
    assert.equal(mismatch.status, 403);

    const created = await fetch(`${base}/branches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Filial 2', code: 'F2' }),
    });
    assert.equal(created.status, 201);
    const branch = await created.json();
    assert.equal(branch.tenant_id, seed.a.tenantId);

    const patched = await fetch(`${base}/branches/${branch.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'Filial Dois' }),
    });
    assert.equal(patched.status, 200);

    const { rows } = await admin.query(
      "select action, before_state, after_state from audit_logs where entity = 'branch' and entity_id = $1 order by created_at",
      [branch.id],
    );
    assert.deepEqual(rows.map((r) => r.action), ['create', 'update']);
    assert.equal(rows[0].before_state, null);
    assert.equal(rows[0].after_state.name, 'Filial 2');
    assert.equal(rows[1].before_state.name, 'Filial 2');
    assert.equal(rows[1].after_state.name, 'Filial Dois');
  } finally {
    await app.close();
  }
});
