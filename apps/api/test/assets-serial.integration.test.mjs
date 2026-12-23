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

// Porta distinta da F1 (55432): os arquivos de teste rodam em paralelo.
const PORT = 55433;
let embedded;
let dataDir;
let admin;
let seed;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f2-pg-'));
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
          customers, service_locations, assets to erp_app`,
  );
  await admin.query('grant select, insert on audit_logs to erp_app');
  // F8: o GET publico do QR tambem le OS/itens do equipamento (portal).
  await admin.query('grant select on service_orders, service_order_items to erp_app');

  const mkTenant = async (slug, email) => {
    const { rows: [tenant] } = await admin.query(
      'insert into tenants (slug, name) values ($1, $2) returning id',
      [slug, slug],
    );
    const { rows: [user] } = await admin.query(
      'insert into users (tenant_id, email, password_hash, name) values ($1, $2, $3, $4) returning id',
      [tenant.id, email, hashPassword('secret123'), slug],
    );
    await admin.query(
      'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, $3)',
      [tenant.id, user.id, 'admin'],
    );
    return { tenantId: tenant.id, userId: user.id, slug, email };
  };
  seed = { a: await mkTenant('tenant-a', 'a@example.com'), b: await mkTenant('tenant-b', 'b@example.com') };

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
});

after(async () => {
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('F2: serial_number duplicado bloqueado no mesmo tenant (e livre em outro)', async () => {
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
  const login = async (tenant) => {
    const res = await call('POST', '/auth/login', {
      body: { tenantSlug: tenant.slug, email: tenant.email, password: 'secret123' },
    });
    assert.equal(res.status, 200);
    return res.json.accessToken;
  };

  try {
    const tokenA = await login(seed.a);

    // Validacao DTO: CPF com digito verificador errado e asset sem cliente.
    const badDoc = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'Invalido', document: '529.982.247-24' },
    });
    assert.equal(badDoc.status, 400);
    const noCustomer = await call('POST', '/assets', {
      token: tokenA,
      body: { serialNumber: 'ABC-123' },
    });
    assert.equal(noCustomer.status, 400);

    const customer1 = await call('POST', '/customers', {
      token: tokenA,
      body: {
        name: 'Maria Silva',
        document: '529.982.247-25',
        email: 'maria@example.com',
        whatsapp: '+55 11 99999-0000',
        zipCode: '01310-100',
        street: 'Av. Paulista',
        streetNumber: '1000',
        city: 'São Paulo',
        state: 'sp',
      },
    });
    assert.equal(customer1.status, 201);
    assert.equal(customer1.json.document, '52998224725');
    assert.equal(customer1.json.document_type, 'cpf');
    assert.equal(customer1.json.state, 'SP');

    // CPF/CNPJ unico por tenant.
    const dupDoc = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'Outra Maria', document: '52998224725' },
    });
    assert.equal(dupDoc.status, 409);
    assert.equal(dupDoc.json.code, 'document_already_registered');

    const customer2 = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'João Souza', document: '111.444.777-35' },
    });
    assert.equal(customer2.status, 201);

    // maps_url gerado automaticamente a partir de lat/lng.
    const location = await call('POST', `/customers/${customer1.json.id}/locations`, {
      token: tokenA,
      body: { label: 'Casa', latitude: -23.5505, longitude: -46.6333, isPrimary: true },
    });
    assert.equal(location.status, 201);
    assert.match(location.json.maps_url, /google\.com\/maps\/dir/);
    assert.match(location.json.maps_url, /-23\.5505,-46\.6333/);

    const asset = await call('POST', '/assets', {
      token: tokenA,
      body: {
        customerId: customer1.json.id,
        serviceLocationId: location.json.id,
        brand: 'Consul',
        model: 'CRM44',
        serialNumber: '  abc-123 ',
      },
    });
    assert.equal(asset.status, 201);
    assert.equal(asset.json.serial_number, 'ABC-123');
    assert.ok(asset.json.qr_token.length >= 20);

    // O teste da fatia: mesma serie (normalizada) para outro cliente do
    // mesmo tenant e bloqueada, apontando o vinculo atual.
    const duplicate = await call('POST', '/assets', {
      token: tokenA,
      body: { customerId: customer2.json.id, serialNumber: 'ABC-123' },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, 'serial_number_already_registered');
    assert.equal(duplicate.json.asset_id, asset.json.id);
    assert.equal(duplicate.json.customer_id, customer1.json.id);
    const { rows: count } = await admin.query(
      'select count(*)::int as n from assets where tenant_id = $1',
      [seed.a.tenantId],
    );
    assert.equal(count[0].n, 1);

    // Busca reversa por serie devolve equipamento + cliente vinculado.
    const bySerial = await call('GET', '/assets/by-serial/%20abc-123%20', { token: tokenA });
    assert.equal(bySerial.status, 200);
    assert.equal(bySerial.json.asset.id, asset.json.id);
    assert.equal(bySerial.json.customer.id, customer1.json.id);

    // Filtro por customer_id.
    const filtered = await call('GET', `/assets?customer_id=${customer2.json.id}`, { token: tokenA });
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.json, []);

    // QR publico: mascarado, sem documento/endereco/contatos.
    const pub = await call('GET', `/public/assets/${asset.json.qr_token}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.asset.serial_number_masked, '***-123');
    assert.equal(pub.json.customer.name_masked, 'Maria S***');
    assert.equal(pub.json.asset.brand, 'Consul');
    assert.ok(!JSON.stringify(pub.json).includes('52998224725'));
    assert.ok(!JSON.stringify(pub.json).includes('ABC-123'));

    // A mesma serie em outro tenant e permitida (unique e por tenant).
    const tokenB = await login(seed.b);
    const customerB = await call('POST', '/customers', {
      token: tokenB,
      body: { name: 'Cliente B', document: '529.982.247-25' },
    });
    assert.equal(customerB.status, 201);
    const assetB = await call('POST', '/assets', {
      token: tokenB,
      body: { customerId: customerB.json.id, serialNumber: 'abc-123' },
    });
    assert.equal(assetB.status, 201);
    assert.notEqual(assetB.json.qr_token, asset.json.qr_token);
  } finally {
    await app.close();
  }
});
