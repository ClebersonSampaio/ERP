import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * F11: portal completo + Pix automatico via HTTP contra a API real +
 * Postgres embutido (role sem BYPASSRLS). Cobre abertura de OS pelo
 * cliente (source=portal, foto inline, cai no Kanban, asset/local
 * alheios 404), historico por equipamento, recibo PDF (pago/concluida,
 * hash, 409/404), cobranca Pix (adapter static, reaproveitamento,
 * titulo alheio/pago) e webhook (assinatura, baixa paid/paid_at +
 * audit, replay idempotente, valor divergente sem baixa).
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { hashPassword } = require('../dist/auth/password.js');

const PORT = 55441;
const WEBHOOK_SECRET = 'f11-webhook-secret';
let embedded;
let dataDir;
let admin;
let app;
let base;
let ctx;

const call = async (method, path, { token, body, headers } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
};

const signedWebhook = (payload, secret = WEBHOOK_SECRET) => {
  const raw = JSON.stringify(payload);
  const signature = createHmac('sha256', secret).update(raw).digest('hex');
  return call('POST', '/webhooks/pix', {
    body: payload,
    headers: { 'x-pix-signature': signature },
  });
};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f11-pg-'));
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
          portal_magic_links, pix_charges, tenant_settings to erp_app`,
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
  process.env.JWT_SECRET = 'f11-test-secret';
  process.env.PIX_PROVIDER = 'static';
  process.env.PIX_KEY = 'pix@assistencia.example.com';
  process.env.PIX_RECEIVER_NAME = 'Assistencia A';
  process.env.PIX_RECEIVER_CITY = 'Sao Paulo';
  process.env.PIX_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.RECEIPT_HASH_SECRET = 'f11-receipt-secret';
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;

  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false, rawBody: true });
  app.useBodyParser('json', { limit: '2mb' });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const login = await call('POST', '/auth/login', {
    body: { tenantSlug: 'tenant-a', email: 'admin@example.com', password: 'secret123' },
  });
  assert.equal(login.status, 200);
  ctx = { tenantId: tenant.id, adminToken: login.json.accessToken };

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
    return { customer: customer.json, location: location.json, asset: asset.json };
  };
  ctx.a = await mkCustomer('Maria Silva', '529.982.247-25', 'F11-A001');
  ctx.b = await mkCustomer('Joao Souza', '111.444.777-35', 'F11-B001');

  // OS concluida do A (parecer + garantia ativa) p/ historico/recibo.
  const done = await call('POST', '/service-orders', {
    token: ctx.adminToken,
    body: {
      serialNumber: 'F11-A001',
      reportedIssue: 'Nao gela',
      items: [{ type: 'service', description: 'Troca do compressor', quantity: 1, unitPriceCents: 45000 }],
    },
  });
  assert.equal(done.status, 201, JSON.stringify(done.json));
  ctx.doneOrder = done.json;
  for (const body of [
    { status: 'em_andamento' },
    {
      status: 'concluida',
      foundIssue: 'Compressor queimado',
      technicalReport: 'Compressor substituido e testado',
      warrantyDays: 90,
    },
  ]) {
    const res = await call('PATCH', `/service-orders/${done.json.id}/status`, {
      token: ctx.adminToken,
      body,
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }

  // Titulos: aberto do A (Pix), aberto do B, pago do A (recibo).
  const mkInvoice = async (customerId, description, amountCents, orderId) => {
    const res = await call('POST', '/financial-entries', {
      token: ctx.adminToken,
      body: {
        type: 'receivable',
        origin: orderId ? 'service_order' : 'manual',
        ...(orderId ? { serviceOrderId: orderId } : {}),
        customerId,
        description,
        amountCents,
        dueDate: '2027-01-10',
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  };
  ctx.invoiceA = await mkInvoice(ctx.a.customer.id, 'Fatura OS concluida', 45000, done.json.id);
  ctx.invoiceB = await mkInvoice(ctx.b.customer.id, 'Fatura B', 10000, null);
  ctx.paidInvoice = await mkInvoice(ctx.a.customer.id, 'Fatura ja paga', 12000, null);
  const pay = await call('POST', `/financial-entries/${ctx.paidInvoice.id}/pay`, {
    token: ctx.adminToken,
    body: { amountCents: 12000 },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  assert.equal(pay.json.status, 'paid');

  const mkPortalUser = async (email, customerId) => {
    const created = await call('POST', '/users', {
      token: ctx.adminToken,
      body: { name: email, email, password: 'secret123', role: 'customer', customerId },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const loginRes = await call('POST', '/portal/auth/login', {
      body: { tenantSlug: 'tenant-a', email, password: 'secret123' },
    });
    assert.equal(loginRes.status, 200);
    return loginRes.json.accessToken;
  };
  ctx.tokenA = await mkPortalUser('maria@example.com', ctx.a.customer.id);
  ctx.tokenB = await mkPortalUser('joao@example.com', ctx.b.customer.id);
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('abrir chamado: propria nasce aberta/source=portal, foto inline, Kanban, garantia', async () => {
  const photo = Buffer.from('fake-jpeg-bytes').toString('base64');
  const created = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: {
      assetId: ctx.a.asset.id,
      serviceLocationId: ctx.a.location.id,
      reportedIssue: 'Voltou a nao gelar',
      priority: 'alta',
      photos: [{ fileName: 'foto.jpg', contentType: 'image/jpeg', dataBase64: photo }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.status, 'aberta');
  assert.equal(created.json.source, 'portal');
  assert.equal(created.json.customer_id, ctx.a.customer.id);
  assert.equal(created.json.parent_service_order_id, ctx.doneOrder.id);
  assert.equal(created.json.warranty_alert.active, true);
  assert.equal(created.json.attachments.length, 1);
  assert.equal(created.json.attachments[0].status, 'uploaded');
  assert.equal(created.json.attachments[0].kind, 'before');
  ctx.portalOrder = created.json;

  // Cai no Kanban da equipe, na coluna aberta.
  const kanban = await call('GET', '/service-orders/kanban?limit=100', {
    token: ctx.adminToken,
  });
  assert.equal(kanban.status, 200);
  const aberta = kanban.json.columns.find((column) => column.status === 'aberta');
  const card = aberta.orders.find((order) => order.id === created.json.id);
  assert.ok(card, 'OS do portal deveria estar no Kanban');
  assert.equal(card.source, 'portal');

  // Foto inline baixavel pelo dono.
  const download = await call(
    'GET',
    `/portal/me/service-orders/${created.json.id}/attachments/${created.json.attachments[0].id}/download-url`,
    { token: ctx.tokenA },
  );
  assert.equal(download.status, 200);
  assert.ok(download.json.download_url.startsWith('data:image/jpeg;base64,'));

  const { rows: audit } = await admin.query(
    `select action, after_state from audit_logs
      where entity = 'service_order' and entity_id = $1`,
    [created.json.id],
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'create');
  assert.equal(audit[0].after_state.source, 'portal');
});

test('abrir chamado: asset/local alheios 404, validacoes 400, presign sem S3 503', async () => {
  const otherAsset = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: { assetId: ctx.b.asset.id, reportedIssue: 'X' },
  });
  assert.equal(otherAsset.status, 404);
  const otherLocation = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: {
      assetId: ctx.a.asset.id,
      serviceLocationId: ctx.b.location.id,
      reportedIssue: 'X',
    },
  });
  assert.equal(otherLocation.status, 404);
  const noIssue = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: { assetId: ctx.a.asset.id },
  });
  assert.equal(noIssue.status, 400);
  const urgent = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: { assetId: ctx.a.asset.id, reportedIssue: 'X', priority: 'urgente' },
  });
  assert.equal(urgent.status, 400);
  const badPhoto = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: {
      assetId: ctx.a.asset.id,
      reportedIssue: 'X',
      photos: [{ fileName: 'x.pdf', contentType: 'application/pdf', dataBase64: 'AAAA' }],
    },
  });
  assert.equal(badPhoto.status, 400);
  const presign = await call('POST', '/portal/me/service-orders', {
    token: ctx.tokenA,
    body: {
      assetId: ctx.a.asset.id,
      reportedIssue: 'X',
      photos: [{ fileName: 'foto.jpg', contentType: 'image/jpeg', sizeBytes: 123 }],
    },
  });
  assert.equal(presign.status, 503);
  assert.equal(presign.json.code, 's3_not_configured');
  // Staff nao abre pelo portal.
  const staff = await call('POST', '/portal/me/service-orders', {
    token: ctx.adminToken,
    body: { assetId: ctx.a.asset.id, reportedIssue: 'X' },
  });
  assert.equal(staff.status, 403);
});

test('confirm de anexo presign: proprio confirma, alheio 404', async () => {
  const { rows: [attachment] } = await admin.query(
    `insert into service_order_attachments
       (tenant_id, service_order_id, kind, storage_key, file_name,
        content_type, size_bytes, status)
     values ($1, $2, 'before', 'test/presign.jpg', 'presign.jpg',
             'image/jpeg', 10, 'pending') returning id`,
    [ctx.tenantId, ctx.portalOrder.id],
  );
  const other = await call(
    'POST',
    `/portal/me/service-orders/${ctx.portalOrder.id}/attachments/${attachment.id}/confirm`,
    { token: ctx.tokenB },
  );
  assert.equal(other.status, 404);
  const confirmed = await call(
    'POST',
    `/portal/me/service-orders/${ctx.portalOrder.id}/attachments/${attachment.id}/confirm`,
    { token: ctx.tokenA },
  );
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.equal(confirmed.json.status, 'uploaded');
});

test('historico: manutencoes, parecer e garantia do proprio; alheio 404', async () => {
  const history = await call('GET', `/portal/me/assets/${ctx.a.asset.id}/history`, {
    token: ctx.tokenA,
  });
  assert.equal(history.status, 200, JSON.stringify(history.json));
  assert.equal(history.json.asset.serial_number, 'F11-A001');
  assert.equal(history.json.asset.qr_token, undefined);
  assert.ok(history.json.active_service_warranty);
  assert.equal(
    history.json.active_service_warranty.service_order_id,
    ctx.doneOrder.id,
  );
  const done = history.json.maintenances.find((order) => order.id === ctx.doneOrder.id);
  assert.ok(done);
  assert.equal(done.technical_report, 'Compressor substituido e testado');
  assert.equal(done.found_issue, 'Compressor queimado');
  assert.ok(done.warranty_until);
  assert.equal(done.items.length, 1);
  assert.equal(done.items[0].unit_cost_cents, undefined);
  assert.ok(
    history.json.maintenances.some((order) => order.id === ctx.portalOrder.id),
  );

  const other = await call('GET', `/portal/me/assets/${ctx.b.asset.id}/history`, {
    token: ctx.tokenA,
  });
  assert.equal(other.status, 404);
});

test('recibo PDF: pago e OS concluida com hash; aberto 409; alheio 404', async () => {
  const fetchPdf = async (path, token) => {
    const res = await fetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buffer, headers: res.headers };
  };

  const paid = await fetchPdf(`/portal/me/receipts/${ctx.paidInvoice.id}`, ctx.tokenA);
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('content-type'), 'application/pdf');
  assert.ok(paid.buffer.subarray(0, 5).toString() === '%PDF-');
  const hash = paid.headers.get('x-receipt-hash');
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(paid.buffer.toString('latin1').includes(hash.slice(0, 32)));
  // Hash estavel entre downloads.
  const again = await fetchPdf(`/portal/me/receipts/${ctx.paidInvoice.id}`, ctx.tokenA);
  assert.equal(again.headers.get('x-receipt-hash'), hash);

  const order = await fetchPdf(`/portal/me/receipts/${ctx.doneOrder.id}`, ctx.tokenA);
  assert.equal(order.status, 200);
  assert.ok(order.buffer.subarray(0, 5).toString() === '%PDF-');
  assert.match(order.headers.get('x-receipt-hash'), /^[0-9a-f]{64}$/);

  const open = await call('GET', `/portal/me/receipts/${ctx.invoiceA.id}`, {
    token: ctx.tokenA,
  });
  assert.equal(open.status, 409);
  assert.equal(open.json.code, 'receipt_not_available');

  const openOrder = await call('GET', `/portal/me/receipts/${ctx.portalOrder.id}`, {
    token: ctx.tokenA,
  });
  assert.equal(openOrder.status, 409);

  const other = await call('GET', `/portal/me/receipts/${ctx.paidInvoice.id}`, {
    token: ctx.tokenB,
  });
  assert.equal(other.status, 404);
  const missing = await call(
    'GET',
    '/portal/me/receipts/00000000-0000-4000-8000-000000000000',
    { token: ctx.tokenA },
  );
  assert.equal(missing.status, 404);
});

test('pix: gera cobranca do saldo, reaproveita, alheio 404, pago 409', async () => {
  const charge = await call('POST', `/portal/me/financial-entries/${ctx.invoiceA.id}/pix`, {
    token: ctx.tokenA,
  });
  assert.equal(charge.status, 200, JSON.stringify(charge.json));
  assert.equal(charge.json.amount_cents, 45000);
  assert.equal(charge.json.status, 'pending');
  assert.match(charge.json.txid, /^[A-Za-z0-9]{26,35}$/);
  assert.ok(charge.json.copy_paste.startsWith('000201'));
  assert.ok(charge.json.copy_paste.includes('br.gov.bcb.pix'));
  assert.ok(charge.json.copy_paste.includes('450.00'));
  assert.ok(charge.json.copy_paste.includes(charge.json.txid));
  // QR PNG em base64 (assinatura PNG).
  const png = Buffer.from(charge.json.qr_code_base64, 'base64');
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  ctx.charge = charge.json;

  const again = await call('POST', `/portal/me/financial-entries/${ctx.invoiceA.id}/pix`, {
    token: ctx.tokenA,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.txid, charge.json.txid);
  const { rows } = await admin.query(
    "select count(*)::int as total from pix_charges where financial_entry_id = $1 and status = 'pending'",
    [ctx.invoiceA.id],
  );
  assert.equal(rows[0].total, 1);

  const other = await call('POST', `/portal/me/financial-entries/${ctx.invoiceB.id}/pix`, {
    token: ctx.tokenA,
  });
  assert.equal(other.status, 404);
  const paid = await call('POST', `/portal/me/financial-entries/${ctx.paidInvoice.id}/pix`, {
    token: ctx.tokenA,
  });
  assert.equal(paid.status, 409);
  assert.equal(paid.json.code, 'financial_entry_not_open');
});

test('webhook: assinatura invalida rejeita; divergente nao baixa; baixa + audit; replay idempotente', async () => {
  const payload = { txid: ctx.charge.txid, amount_cents: 45000 };

  const unsigned = await call('POST', '/webhooks/pix', { body: payload });
  assert.equal(unsigned.status, 401);
  const wrongSecret = await signedWebhook(payload, 'segredo-errado');
  assert.equal(wrongSecret.status, 401);

  // Valor divergente: 200 amount_mismatch, titulo continua aberto.
  const mismatch = await signedWebhook({ txid: ctx.charge.txid, amount_cents: 100 });
  assert.equal(mismatch.status, 200, JSON.stringify(mismatch.json));
  assert.equal(mismatch.json.processed[0].result, 'amount_mismatch');
  let { rows } = await admin.query(
    'select status, paid_amount_cents, paid_at from financial_entries where id = $1',
    [ctx.invoiceA.id],
  );
  assert.equal(rows[0].status, 'pending');
  assert.equal(Number(rows[0].paid_amount_cents), 0);
  assert.equal(rows[0].paid_at, null);

  // Baixa correta (formato BCB com valor em reais).
  const paid = await signedWebhook({
    pix: [{ txid: ctx.charge.txid, valor: '450.00', horario: new Date().toISOString() }],
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.processed[0].result, 'paid');
  ({ rows } = await admin.query(
    'select status, paid_amount_cents, paid_at from financial_entries where id = $1',
    [ctx.invoiceA.id],
  ));
  assert.equal(rows[0].status, 'paid');
  assert.equal(Number(rows[0].paid_amount_cents), 45000);
  assert.ok(rows[0].paid_at);
  const paidAt = rows[0].paid_at;

  const { rows: charges } = await admin.query(
    'select status, paid_at from pix_charges where txid = $1',
    [ctx.charge.txid],
  );
  assert.equal(charges[0].status, 'paid');
  assert.ok(charges[0].paid_at);

  const countAudit = async () => {
    const { rows: auditRows } = await admin.query(
      `select count(*)::int as total from audit_logs
        where entity = 'financial_entry' and entity_id = $1
          and after_state->'pix'->>'txid' = $2`,
      [ctx.invoiceA.id, ctx.charge.txid],
    );
    return auditRows[0].total;
  };
  // 1 mismatch + 1 baixa.
  assert.equal(await countAudit(), 2);

  // Replay: 200 already_paid, sem dupla baixa nem novo audit.
  const replay = await signedWebhook(payload);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.processed[0].result, 'already_paid');
  ({ rows } = await admin.query(
    'select status, paid_amount_cents, paid_at from financial_entries where id = $1',
    [ctx.invoiceA.id],
  ));
  assert.equal(rows[0].status, 'paid');
  assert.equal(Number(rows[0].paid_amount_cents), 45000);
  assert.equal(String(rows[0].paid_at), String(paidAt));
  assert.equal(await countAudit(), 2);

  // TxId desconhecido com assinatura valida: 200 not_found, nada muda.
  const unknown = await signedWebhook({ txid: 'a'.repeat(32), amount_cents: 100 });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.processed[0].result, 'not_found');

  // Recibo do titulo baixado via Pix ja disponivel.
  const receipt = await call('GET', `/portal/me/receipts/${ctx.invoiceA.id}`, {
    token: ctx.tokenA,
  });
  assert.equal(receipt.status, 200);
  assert.match(receipt.headers.get('x-receipt-hash'), /^[0-9a-f]{64}$/);
});

test('pix sem configuracao: 503 claro, sem fingir cobranca', async () => {
  const previous = process.env.PIX_PROVIDER;
  delete process.env.PIX_PROVIDER;
  try {
    const res = await call('POST', `/portal/me/financial-entries/${ctx.invoiceB.id}/pix`, {
      token: ctx.tokenB,
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'pix_not_configured');
  } finally {
    process.env.PIX_PROVIDER = previous;
  }
  const { rows } = await admin.query(
    'select count(*)::int as total from pix_charges where financial_entry_id = $1',
    [ctx.invoiceB.id],
  );
  assert.equal(rows[0].total, 0);
});
