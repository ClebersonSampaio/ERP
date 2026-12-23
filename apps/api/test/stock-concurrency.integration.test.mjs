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
const { hashPassword } = require('../dist/auth/password.js');

// Porta distinta da F1 (55432) e da F2 (55433): testes rodam em paralelo.
const PORT = 55434;
let embedded;
let dataDir;
let admin;
let seed;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f3-pg-'));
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
  await admin.query("create role erp_app login password 'erp_app'");
  await admin.query(
    `grant select, insert, update, delete
       on tenants, branches, users, user_roles, refresh_tokens,
          customers, service_locations, assets, catalog_items to erp_app`,
  );
  // Estoque e append-only tambem no grant: sem update/delete para a API.
  await admin.query('grant select, insert on audit_logs, stock_movements to erp_app');

  const mkUser = async (tenantId, email, role) => {
    const { rows: [user] } = await admin.query(
      'insert into users (tenant_id, email, password_hash, name) values ($1, $2, $3, $4) returning id',
      [tenantId, email, hashPassword('secret123'), email],
    );
    await admin.query(
      'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, $3)',
      [tenantId, user.id, role],
    );
    return user.id;
  };
  const mkTenant = async (slug, email) => {
    const { rows: [tenant] } = await admin.query(
      'insert into tenants (slug, name) values ($1, $2) returning id',
      [slug, slug],
    );
    await mkUser(tenant.id, email, 'admin');
    return { tenantId: tenant.id, slug, email };
  };
  seed = { a: await mkTenant('tenant-a', 'a@example.com'), b: await mkTenant('tenant-b', 'b@example.com') };
  await mkUser(seed.a.tenantId, 'attendant@example.com', 'attendant');

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
});

after(async () => {
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('F3: concorrencia nao fura o saldo; ajuste auditado e a unica excecao', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  };
  const login = async (tenant, email = tenant.email) => {
    const res = await call('POST', '/auth/login', {
      body: { tenantSlug: tenant.slug, email, password: 'secret123' },
    });
    assert.equal(res.status, 200);
    return res.json.accessToken;
  };

  try {
    const tokenA = await login(seed.a);
    const tokenAttendant = await login(seed.a, 'attendant@example.com');

    const item = await call('POST', '/catalog-items', {
      token: tokenA,
      body: {
        type: 'product', sku: ' abc-1 ', name: 'Compressor', unit: 'un',
        costCents: 50000, salePriceCents: 89900, minStock: 2,
      },
    });
    assert.equal(item.status, 201);
    assert.equal(item.json.sku, 'ABC-1');
    assert.equal(item.json.cost_cents, 50000);
    assert.equal(item.json.stock_quantity, 0);

    // SKU unico por tenant.
    const dupSku = await call('POST', '/catalog-items', {
      token: tokenA,
      body: { type: 'product', sku: 'ABC-1', name: 'Outro' },
    });
    assert.equal(dupSku.status, 409);
    assert.equal(dupSku.json.code, 'sku_already_registered');

    // Servico nao movimenta estoque.
    const service = await call('POST', '/catalog-items', {
      token: tokenA,
      body: { type: 'service', sku: 'SRV-1', name: 'Instalacao', salePriceCents: 25000 },
    });
    assert.equal(service.status, 201);
    const serviceMovement = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: service.json.id, type: 'entrada', quantity: 1 },
    });
    assert.equal(serviceMovement.status, 400);

    const entrada = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'entrada', quantity: 5, unitCostCents: 50000 },
    });
    assert.equal(entrada.status, 201);
    assert.equal(entrada.json.stock_quantity, 5);
    assert.equal(entrada.json.available_quantity, 5);

    // O teste da fatia: duas vendas concorrentes de 4 sobre saldo 5.
    // O lock na linha do item serializa: uma passa, a outra ve saldo 1.
    const sales = await Promise.all([
      call('POST', '/stock-movements', {
        token: tokenA,
        body: { catalogItemId: item.json.id, type: 'venda_pdv', quantity: 4 },
      }),
      call('POST', '/stock-movements', {
        token: tokenA,
        body: { catalogItemId: item.json.id, type: 'venda_pdv', quantity: 4 },
      }),
    ]);
    assert.deepEqual(sales.map((s) => s.status).sort(), [201, 409]);
    const rejected = sales.find((s) => s.status === 409);
    assert.equal(rejected.json.code, 'insufficient_stock');
    assert.equal(rejected.json.available_quantity, 1);

    // Reserva reduz o disponivel sem baixar o fisico; PDV nao vende reservado.
    const reserva = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'reserva_os', quantity: 1 },
    });
    assert.equal(reserva.status, 201);
    assert.equal(reserva.json.stock_quantity, 1);
    assert.equal(reserva.json.reserved_quantity, 1);
    assert.equal(reserva.json.available_quantity, 0);
    const sellReserved = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'venda_pdv', quantity: 1 },
    });
    assert.equal(sellReserved.status, 409);

    // Baixa da OS consome o fisico e libera a reserva.
    const baixa = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'baixa_os', quantity: 1 },
    });
    assert.equal(baixa.status, 201);
    assert.equal(baixa.json.stock_quantity, 0);
    assert.equal(baixa.json.reserved_quantity, 0);

    // Disponivel 0 <= min_stock 2: aparece no low-stock.
    const lowStock = await call('GET', '/catalog-items/low-stock', { token: tokenA });
    assert.equal(lowStock.status, 200);
    assert.deepEqual(lowStock.json.map((i) => i.id), [item.json.id]);

    // Ajuste: attendant nao pode; admin sem motivo nao pode; com motivo,
    // e a unica via para saldo negativo.
    const attendantAdjust = await call('POST', '/stock-movements', {
      token: tokenAttendant,
      body: { catalogItemId: item.json.id, type: 'ajuste_auditado', quantityDelta: -3, reason: 'inventario' },
    });
    assert.equal(attendantAdjust.status, 403);
    const noReason = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'ajuste_auditado', quantityDelta: -3 },
    });
    assert.equal(noReason.status, 400);
    const ajuste = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'ajuste_auditado', quantityDelta: -3, reason: 'inventario: quebra' },
    });
    assert.equal(ajuste.status, 201);
    assert.equal(ajuste.json.stock_quantity, -3);

    // Estorno nega o ajuste uma unica vez.
    const estorno = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'estorno', reversesMovementId: ajuste.json.id },
    });
    assert.equal(estorno.status, 201);
    assert.equal(estorno.json.stock_quantity, 0);
    const estornoAgain = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: item.json.id, type: 'estorno', reversesMovementId: ajuste.json.id },
    });
    assert.equal(estornoAgain.status, 409);
    assert.equal(estornoAgain.json.code, 'movement_already_reversed');

    // Append-only: nem o dono da tabela altera o livro-razao.
    await assert.rejects(
      admin.query('update stock_movements set quantity_delta = 99 where id = $1', [entrada.json.id]),
      /append-only/,
    );

    // Saldo final conferido pela soma dos movimentos, e isolamento por tenant.
    const final = await call('GET', `/catalog-items/${item.json.id}`, { token: tokenA });
    assert.equal(final.json.stock_quantity, 0);
    assert.equal(final.json.available_quantity, 0);
    const tokenB = await login(seed.b);
    const foreign = await call('GET', `/catalog-items/${item.json.id}`, { token: tokenB });
    assert.equal(foreign.status, 404);
  } finally {
    await app.close();
  }
});
