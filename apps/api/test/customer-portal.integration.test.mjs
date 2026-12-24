import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * F10: login da area do cliente via HTTP contra a API real + Postgres
 * embutido. Cobre vinculo users.customer_id via /users, login por senha
 * e magic link (uso unico, generico), isolamento estrito entre dois
 * clientes (equipamentos/locais/OS/financeiro), aprovacao propria x
 * alheia x repetida, customer barrado nas rotas internas, staff fora do
 * /portal/me/* e o portal QR publico (F8) seguindo mascarado.
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { hashPassword } = require('../dist/auth/password.js');

const PORT = 55439;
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

const portalLogin = (email, password = 'secret123') =>
  call('POST', '/portal/auth/login', {
    body: { tenantSlug: 'tenant-a', email, password },
  });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f10-pg-'));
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
          sales, sale_items, sale_payments, financial_entries,
          portal_magic_links, tenant_settings to erp_app`,
  );
  await admin.query(
    'grant select, insert on audit_logs, stock_movements, cash_movements to erp_app',
  );

  const { rows: [tenant] } = await admin.query(
    "insert into tenants (slug, name) values ('tenant-a', 'Assistencia A') returning id",
  );
  const { rows: [adminUser] } = await admin.query(
    'insert into users (tenant_id, email, password_hash, name) values ($1, $2, $3, $4) returning id',
    [tenant.id, 'admin@example.com', hashPassword('secret123'), 'Admin'],
  );
  await admin.query(
    "insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, 'admin')",
    [tenant.id, adminUser.id],
  );

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'f10-test-secret';
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;
  delete process.env.PORTAL_MAGIC_LINK_WEBHOOK_URL;
  delete process.env.PORTAL_AUTH_RATE_LIMIT_MAX;
  delete process.env.PORTAL_AUTH_IDENTITY_RATE_LIMIT_MAX;

  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const login = await call('POST', '/auth/login', {
    body: { tenantSlug: 'tenant-a', email: 'admin@example.com', password: 'secret123' },
  });
  assert.equal(login.status, 200);
  ctx = { tenantId: tenant.id, adminToken: login.json.accessToken };

  // Dois clientes completos (local, equipamento, OS, financeiro).
  const mkCustomer = async (name, document, serial) => {
    const customer = await call('POST', '/customers', {
      token: ctx.adminToken,
      body: { name, document, email: `${serial.toLowerCase()}@example.com` },
    });
    assert.equal(customer.status, 201, JSON.stringify(customer.json));
    const location = await call('POST', `/customers/${customer.json.id}/locations`, {
      token: ctx.adminToken,
      body: { label: 'Casa', street: 'Rua A', city: 'Sao Paulo', state: 'SP' },
    });
    assert.equal(location.status, 201);
    const asset = await call('POST', '/assets', {
      token: ctx.adminToken,
      body: {
        customerId: customer.json.id,
        serviceLocationId: location.json.id,
        serialNumber: serial,
        brand: 'LG',
        model: 'Dual Inverter',
      },
    });
    assert.equal(asset.status, 201, JSON.stringify(asset.json));
    const order = await call('POST', '/service-orders', {
      token: ctx.adminToken,
      body: {
        serialNumber: serial,
        reportedIssue: 'Nao gela',
        items: [{ type: 'service', description: 'Mao de obra', quantity: 1, unitPriceCents: 20000 }],
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    const quote = await call('PATCH', `/service-orders/${order.json.id}/status`, {
      token: ctx.adminToken,
      body: { status: 'aguardando_aprovacao' },
    });
    assert.equal(quote.status, 200, JSON.stringify(quote.json));
    const invoice = await call('POST', '/financial-entries', {
      token: ctx.adminToken,
      body: {
        type: 'receivable',
        origin: 'service_order',
        serviceOrderId: order.json.id,
        customerId: customer.json.id,
        description: `Fatura ${serial}`,
        amountCents: 20000,
        dueDate: '2027-01-10',
      },
    });
    assert.equal(invoice.status, 201, JSON.stringify(invoice.json));
    return {
      customer: customer.json,
      location: location.json,
      asset: asset.json,
      order: order.json,
      invoice: invoice.json,
    };
  };
  ctx.a = await mkCustomer('Maria Silva', '529.982.247-25', 'F10-A001');
  ctx.b = await mkCustomer('Joao Souza', '111.444.777-35', 'F10-B001');

  // Payable do cliente A: nunca pode aparecer no portal.
  const payable = await call('POST', '/financial-entries', {
    token: ctx.adminToken,
    body: {
      type: 'payable',
      description: 'Fornecedor',
      customerId: ctx.a.customer.id,
      amountCents: 5000,
    },
  });
  assert.equal(payable.status, 201);

  // Anexo "antes" confirmado direto no banco (sem S3 no teste) + laudo.
  await admin.query(
    `insert into service_order_attachments
       (tenant_id, service_order_id, kind, storage_key, file_name,
        content_type, size_bytes, status, uploaded_at)
     values ($1, $2, 'before', 'test/antes.jpg', 'antes.jpg',
             'image/jpeg', 123, 'uploaded', now())`,
    [tenant.id, ctx.a.order.id],
  );
  await admin.query(
    "update service_orders set technical_report = 'Compressor com defeito' where id = $1",
    [ctx.a.order.id],
  );

  // Usuarios customer vinculados via /users (admin), um por cliente +
  // um sem vinculo.
  const mkPortalUser = async (email, customerId) => {
    const created = await call('POST', '/users', {
      token: ctx.adminToken,
      body: {
        name: email,
        email,
        password: 'secret123',
        role: 'customer',
        ...(customerId ? { customerId } : {}),
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.customer_id, customerId ?? null);
    return created.json;
  };
  ctx.userA = await mkPortalUser('maria@example.com', ctx.a.customer.id);
  ctx.userB = await mkPortalUser('joao@example.com', ctx.b.customer.id);
  ctx.userUnlinked = await mkPortalUser('sem-vinculo@example.com', null);

  const loginA = await portalLogin('maria@example.com');
  assert.equal(loginA.status, 200, JSON.stringify(loginA.json));
  ctx.tokenA = loginA.json.accessToken;
  ctx.refreshA = loginA.json.refreshToken;
  const loginB = await portalLogin('joao@example.com');
  assert.equal(loginB.status, 200);
  ctx.tokenB = loginB.json.accessToken;
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('vinculo: customerId so p/ papel customer e cliente do tenant', async () => {
  const staffWithLink = await call('POST', '/users', {
    token: ctx.adminToken,
    body: {
      name: 'X', email: 'x@example.com', password: 'secret123',
      role: 'attendant', customerId: ctx.a.customer.id,
    },
  });
  assert.equal(staffWithLink.status, 400);
  const badCustomer = await call('POST', '/users', {
    token: ctx.adminToken,
    body: {
      name: 'Y', email: 'y@example.com', password: 'secret123',
      role: 'customer', customerId: '00000000-0000-4000-8000-000000000000',
    },
  });
  assert.equal(badCustomer.status, 400);
});

test('login portal: senha ok, errada 401, staff 403, sem vinculo 403 nas rotas', async () => {
  assert.equal((await portalLogin('maria@example.com', 'errada123')).status, 401);
  const staff = await portalLogin('admin@example.com');
  assert.equal(staff.status, 403);
  assert.equal(staff.json.code, 'not_customer');

  const unlinked = await portalLogin('sem-vinculo@example.com');
  assert.equal(unlinked.status, 200);
  const me = await call('GET', '/portal/me', { token: unlinked.json.accessToken });
  assert.equal(me.status, 403);
  assert.equal(me.json.code, 'customer_not_linked');
  const assets = await call('GET', '/portal/me/assets', { token: unlinked.json.accessToken });
  assert.equal(assets.status, 403);
});

test('isolamento: A so ve os proprios dados; detalhe de B e 404', async () => {
  const me = await call('GET', '/portal/me', { token: ctx.tokenA });
  assert.equal(me.status, 200);
  assert.equal(me.json.customer.id, ctx.a.customer.id);

  const assets = await call('GET', '/portal/me/assets', { token: ctx.tokenA });
  assert.deepEqual(assets.json.map((asset) => asset.serial_number), ['F10-A001']);
  assert.equal(assets.json[0].qr_token, undefined);

  const locations = await call('GET', '/portal/me/locations', { token: ctx.tokenA });
  assert.deepEqual(locations.json.map((location) => location.id), [ctx.a.location.id]);

  const orders = await call('GET', '/portal/me/service-orders', { token: ctx.tokenA });
  assert.deepEqual(orders.json.map((order) => order.id), [ctx.a.order.id]);
  assert.equal(orders.json[0].commission_cents, undefined);

  const detail = await call('GET', `/portal/me/service-orders/${ctx.a.order.id}`, {
    token: ctx.tokenA,
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.technical_report, 'Compressor com defeito');
  assert.equal(detail.json.items.length, 1);
  assert.equal(detail.json.items[0].unit_cost_cents, undefined);
  assert.equal(detail.json.attachments.length, 1);
  assert.equal(detail.json.attachments[0].kind, 'before');
  assert.equal(detail.json.attachments[0].storage_key, undefined);

  const otherDetail = await call('GET', `/portal/me/service-orders/${ctx.b.order.id}`, {
    token: ctx.tokenA,
  });
  assert.equal(otherDetail.status, 404);

  const invoices = await call('GET', '/portal/me/financial-entries', { token: ctx.tokenA });
  assert.deepEqual(invoices.json.map((entry) => entry.id), [ctx.a.invoice.id]);
  assert.equal(invoices.json[0].type, 'receivable');
  assert.equal(invoices.json[0].open_amount_cents, 20000);
  assert.equal(invoices.json[0].service_order_code, ctx.a.order.code);

  const dashboard = await call('GET', '/portal/me/dashboard', { token: ctx.tokenA });
  assert.equal(dashboard.json.counts.assets, 1);
  assert.equal(dashboard.json.counts.pending_quotes, 1);
  assert.equal(dashboard.json.counts.open_invoices, 1);
  assert.equal(dashboard.json.counts.open_amount_cents, 20000);

  // B tambem nao ve A.
  const ordersB = await call('GET', '/portal/me/service-orders', { token: ctx.tokenB });
  assert.deepEqual(ordersB.json.map((order) => order.id), [ctx.b.order.id]);
});

test('RBAC: customer barrado nas rotas internas; staff fora do /portal/me', async () => {
  for (const path of ['/customers', '/service-orders', '/financial-entries', '/users', '/branches']) {
    const res = await call('GET', path, { token: ctx.tokenA });
    assert.equal(res.status, 403, `${path} deveria ser 403, foi ${res.status}`);
  }
  const staffInPortal = await call('GET', '/portal/me/assets', { token: ctx.adminToken });
  assert.equal(staffInPortal.status, 403);
  assert.equal((await call('GET', '/portal/me/assets')).status, 401);
});

test('aprovacao: alheia 404, propria ok (portal_login + assinatura), repeticao 409', async () => {
  const other = await call('POST', `/portal/me/service-orders/${ctx.b.order.id}/approve`, {
    token: ctx.tokenA,
    body: { accepted: true, approvedByName: 'Maria Silva' },
  });
  assert.equal(other.status, 404);

  const noAccept = await call('POST', `/portal/me/service-orders/${ctx.a.order.id}/approve`, {
    token: ctx.tokenA,
    body: { accepted: false },
  });
  assert.equal(noAccept.status, 400);

  const approved = await call('POST', `/portal/me/service-orders/${ctx.a.order.id}/approve`, {
    token: ctx.tokenA,
    body: {
      accepted: true,
      approvedByName: 'Maria Silva',
      signature: {
        width: 600,
        height: 220,
        strokes: [[[10, 10], [60, 40], [120, 20]]],
      },
    },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.status, 'aprovada');
  assert.equal(approved.json.approval_channel, 'portal_login');

  const repeat = await call('POST', `/portal/me/service-orders/${ctx.a.order.id}/approve`, {
    token: ctx.tokenA,
    body: { accepted: true, approvedByName: 'Maria Silva' },
  });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.json.code, 'already_approved');

  const { rows } = await admin.query(
    `select approved_by_name, approved_at, approved_ip, approval_channel
       from service_orders where id = $1`,
    [ctx.a.order.id],
  );
  assert.equal(rows[0].approved_by_name, 'Maria Silva');
  assert.ok(rows[0].approved_at);
  assert.ok(rows[0].approved_ip);
  assert.equal(rows[0].approval_channel, 'portal_login');
  const { rows: signatures } = await admin.query(
    `select kind, inline_data from service_order_attachments
      where service_order_id = $1 and kind = 'signature'`,
    [ctx.a.order.id],
  );
  assert.equal(signatures.length, 1);
  assert.ok(signatures[0].inline_data.includes('<svg'));
  const { rows: audit } = await admin.query(
    `select actor_user_id from audit_logs
      where entity = 'service_order' and entity_id = $1
      order by created_at desc limit 1`,
    [ctx.a.order.id],
  );
  assert.equal(audit[0].actor_user_id, ctx.userA.id);
});

test('magic link: pedido generico, token so hasheado, consumo unico', async () => {
  const known = await call('POST', '/portal/auth/magic-link', {
    body: { tenantSlug: 'tenant-a', email: 'maria@example.com' },
  });
  assert.equal(known.status, 202);
  const unknown = await call('POST', '/portal/auth/magic-link', {
    body: { tenantSlug: 'tenant-a', email: 'ninguem@example.com' },
  });
  assert.equal(unknown.status, 202);
  assert.deepEqual(unknown.json, known.json);
  assert.equal(JSON.stringify(known.json).includes('token'), false);

  const { rows } = await admin.query(
    `select id, token_hash from portal_magic_links
      where user_id = $1 and used_at is null order by created_at desc limit 1`,
    [ctx.userA.id],
  );
  assert.equal(rows.length, 1);
  // Hash em repouso: o segredo cru nao esta no banco. P/ consumir no
  // teste, injeta-se um link conhecido (mesmo formato tenant.id.segredo).
  const secret = 'segredo-de-teste-magic-link';
  const { rows: [injected] } = await admin.query(
    `insert into portal_magic_links (tenant_id, user_id, token_hash, expires_at)
     values ($1, $2, $3, now() + interval '15 minutes') returning id`,
    [ctx.tenantId, ctx.userA.id, createHash('sha256').update(secret).digest('hex')],
  );
  const token = `${ctx.tenantId}.${injected.id}.${secret}`;
  const consumed = await call('POST', '/portal/auth/magic-link/consume', { body: { token } });
  assert.equal(consumed.status, 200, JSON.stringify(consumed.json));
  assert.ok(consumed.json.accessToken);
  const reuse = await call('POST', '/portal/auth/magic-link/consume', { body: { token } });
  assert.equal(reuse.status, 401);
  const bogus = await call('POST', '/portal/auth/magic-link/consume', {
    body: { token: `${ctx.tenantId}.${injected.id}.errado` },
  });
  assert.equal(bogus.status, 401);
});

test('refresh do portal rotaciona; logout revoga', async () => {
  const refreshed = await call('POST', '/portal/auth/refresh', {
    body: { refreshToken: ctx.refreshA },
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  const me = await call('GET', '/portal/me', { token: refreshed.json.accessToken });
  assert.equal(me.status, 200);
  const logout = await call('POST', '/portal/auth/logout', {
    body: { refreshToken: refreshed.json.refreshToken },
  });
  assert.equal(logout.status, 204);
  const afterLogout = await call('POST', '/portal/auth/refresh', {
    body: { refreshToken: refreshed.json.refreshToken },
  });
  assert.equal(afterLogout.status, 401);
});

test('portal QR publico (F8) continua mascarado sem login', async () => {
  const { rows } = await admin.query('select qr_token from assets where id = $1', [
    ctx.a.asset.id,
  ]);
  const res = await call('GET', `/public/assets/${rows[0].qr_token}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.asset.serial_number_masked, '***A001');
  assert.equal(res.json.customer.name_masked, 'Maria S***');
  const serialized = JSON.stringify(res.json);
  assert.equal(serialized.includes('52998224725'), false);
  assert.equal(serialized.includes(ctx.a.customer.id), false);
  const notFound = await call('GET', '/public/assets/token-inexistente-1234567890');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.code, 'asset_not_found');
});
