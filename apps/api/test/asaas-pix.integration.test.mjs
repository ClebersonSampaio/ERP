import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * Asaas: adapter Pix (cliente por CPF/CNPJ reaproveitado, cobranca
 * billingType=PIX com externalReference = titulo, txid = payment.id,
 * qr_code_base64/copy_paste do pixQrCode) + webhook asaas-access-token
 * (token invalido bloqueado sem baixa; PAYMENT_RECEIVED baixa paid/
 * paid_at/paid_amount_cents + audit; duplicada ignorada). Asaas e um
 * stub HTTP local -- nenhuma chamada a rede real.
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { hashPassword } = require('../dist/auth/password.js');

const PORT = 55442;
const WEBHOOK_TOKEN = 'asaas-webhook-token-test';
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64');
let embedded;
let dataDir;
let admin;
let app;
let base;
let asaasServer;
let ctx;
const asaasCalls = [];
let asaasCustomerCreated = false;
let asaasPaymentCreated = false;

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
  return { status: res.status, json, text };
};

before(async () => {
  // Stub da API Asaas v3.
  asaasServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : null;
      asaasCalls.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        accessToken: req.headers.access_token,
        body,
      });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && url.pathname === '/v3/customers') {
        return send(200, { data: asaasCustomerCreated ? [{ id: 'cus_123' }] : [] });
      }
      if (req.method === 'POST' && url.pathname === '/v3/customers') {
        asaasCustomerCreated = true;
        return send(200, { id: 'cus_123' });
      }
      if (req.method === 'GET' && url.pathname === '/v3/payments') {
        return send(200, {
          data: asaasPaymentCreated
            ? [{ id: 'pay_123abc', value: 450, status: 'PENDING' }]
            : [],
        });
      }
      if (req.method === 'POST' && url.pathname === '/v3/payments') {
        asaasPaymentCreated = true;
        return send(200, { id: 'pay_123abc', status: 'PENDING' });
      }
      if (req.method === 'GET' && url.pathname === '/v3/payments/pay_123abc/pixQrCode') {
        return send(200, { encodedImage: PNG_BASE64, payload: '000201-asaas-copy-paste' });
      }
      return send(404, { errors: [{ description: 'not found' }] });
    });
  });
  await new Promise((resolve) => asaasServer.listen(0, '127.0.0.1', resolve));
  const asaasBase = `http://127.0.0.1:${asaasServer.address().port}/v3`;

  dataDir = mkdtempSync(join(tmpdir(), 'erp-asaas-pg-'));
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
  const { rows: [customer] } = await admin.query(
    `insert into customers (tenant_id, name, document_type, document, email, mobile)
     values ($1, 'Maria Silva', 'cpf', '52998224725', 'maria@example.com', '11999998888')
     returning id`,
    [tenant.id],
  );
  const { rows: [user] } = await admin.query(
    `insert into users (tenant_id, email, password_hash, name, customer_id)
     values ($1, 'maria@example.com', $2, 'Maria Silva', $3) returning id`,
    [tenant.id, hashPassword('secret123'), customer.id],
  );
  await admin.query(
    "insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, 'customer')",
    [tenant.id, user.id],
  );
  const mkEntry = async (description, amountCents) => {
    const { rows: [entry] } = await admin.query(
      `insert into financial_entries
         (tenant_id, customer_id, type, origin, description, amount_cents, due_date)
       values ($1, $2, 'receivable', 'manual', $3, $4, '2027-01-10') returning id`,
      [tenant.id, customer.id, description, amountCents],
    );
    return entry;
  };
  ctx = {
    tenantId: tenant.id,
    customerId: customer.id,
    entry: await mkEntry('Fatura Asaas', 45000),
    entryNoConfig: await mkEntry('Fatura sem config', 10000),
  };

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-jwt-secret';
  process.env.PIX_PROVIDER = 'asaas';
  process.env.ASAAS_BASE_URL = asaasBase;
  process.env.ASAAS_API_KEY = 'asaas-api-key-test';
  process.env.ASAAS_WEBHOOK_TOKEN = WEBHOOK_TOKEN;
  delete process.env.PIX_WEBHOOK_SECRET;
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;

  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false, rawBody: true });
  app.useBodyParser('json', { limit: '2mb' });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const login = await call('POST', '/portal/auth/login', {
    body: { tenantSlug: 'tenant-a', email: 'maria@example.com', password: 'secret123' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  ctx.token = login.json.accessToken;
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  asaasServer?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('asaas: cobranca via adapter + webhook token invalido bloqueado e baixa duplicada ignorada', async () => {
  // Sem ASAAS_API_KEY: 503 pix_not_configured, sem cobranca fingida.
  const apiKey = process.env.ASAAS_API_KEY;
  delete process.env.ASAAS_API_KEY;
  try {
    const noConfig = await call(
      'POST',
      `/portal/me/financial-entries/${ctx.entryNoConfig.id}/pix`,
      { token: ctx.token },
    );
    assert.equal(noConfig.status, 503, JSON.stringify(noConfig.json));
    assert.equal(noConfig.json.code, 'pix_not_configured');
  } finally {
    process.env.ASAAS_API_KEY = apiKey;
  }

  // Gera cobranca: cliente criado por CPF, pagamento PIX, QR do Asaas.
  const charge = await call('POST', `/portal/me/financial-entries/${ctx.entry.id}/pix`, {
    token: ctx.token,
  });
  assert.equal(charge.status, 200, JSON.stringify(charge.json));
  assert.equal(charge.json.provider, 'asaas');
  assert.equal(charge.json.txid, 'pay_123abc');
  assert.equal(charge.json.copy_paste, '000201-asaas-copy-paste');
  assert.equal(charge.json.qr_code_base64, PNG_BASE64);
  assert.equal(charge.json.amount_cents, 45000);

  const customerPost = asaasCalls.find(
    (c) => c.method === 'POST' && c.path === '/v3/customers',
  );
  assert.equal(customerPost.body.cpfCnpj, '52998224725');
  assert.equal(customerPost.body.name, 'Maria Silva');
  assert.equal(customerPost.body.mobilePhone, '11999998888');
  assert.equal(customerPost.accessToken, 'asaas-api-key-test');
  const paymentPost = asaasCalls.find(
    (c) => c.method === 'POST' && c.path === '/v3/payments',
  );
  assert.equal(paymentPost.body.customer, 'cus_123');
  assert.equal(paymentPost.body.billingType, 'PIX');
  assert.equal(paymentPost.body.value, 450);
  assert.equal(paymentPost.body.dueDate, '2027-01-10');
  assert.equal(paymentPost.body.externalReference, ctx.entry.id);

  // Charge local expirada: reaproveita cliente e payment PENDING do
  // Asaas (sem novo POST /customers nem /payments), mesmo txid.
  await admin.query(
    "update pix_charges set expires_at = now() - interval '1 minute' where txid = 'pay_123abc'",
  );
  const renewed = await call('POST', `/portal/me/financial-entries/${ctx.entry.id}/pix`, {
    token: ctx.token,
  });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
  assert.equal(renewed.json.txid, 'pay_123abc');
  assert.equal(
    asaasCalls.filter((c) => c.method === 'POST' && c.path === '/v3/customers').length,
    1,
  );
  assert.equal(
    asaasCalls.filter((c) => c.method === 'POST' && c.path === '/v3/payments').length,
    1,
  );
  const { rows: chargeRows } = await admin.query(
    'select count(*)::int as total from pix_charges where financial_entry_id = $1',
    [ctx.entry.id],
  );
  assert.equal(chargeRows[0].total, 1);

  const webhook = (body, token) =>
    call('POST', '/webhooks/pix', {
      body,
      headers: token === undefined ? {} : { 'asaas-access-token': token },
    });
  const paidPayload = {
    event: 'PAYMENT_RECEIVED',
    payment: {
      id: 'pay_123abc',
      externalReference: ctx.entry.id,
      value: 450,
      status: 'RECEIVED',
      paymentDate: '2026-12-24',
    },
  };
  const entryState = async () => {
    const { rows } = await admin.query(
      `select status, paid_amount_cents,
              to_char(paid_at at time zone 'America/Sao_Paulo', 'YYYY-MM-DD') as paid_date
         from financial_entries where id = $1`,
      [ctx.entry.id],
    );
    return rows[0];
  };

  // Token invalido/ausente: 401 e nenhuma baixa.
  assert.equal((await webhook(paidPayload, 'token-errado')).status, 401);
  assert.equal((await webhook(paidPayload)).status, 401);
  assert.equal((await entryState()).status, 'pending');
  assert.equal(Number((await entryState()).paid_amount_cents), 0);

  // Evento nao-pago com token valido: 200 ignorado, sem baixa.
  const ignored = await webhook(
    { event: 'PAYMENT_CREATED', payment: paidPayload.payment },
    WEBHOOK_TOKEN,
  );
  assert.equal(ignored.status, 200, JSON.stringify(ignored.json));
  assert.equal(ignored.json.ignored, true);
  assert.equal((await entryState()).status, 'pending');

  // PAYMENT_RECEIVED: baixa paid + paid_amount_cents + paid_at + audit.
  const paid = await webhook(paidPayload, WEBHOOK_TOKEN);
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.processed[0].result, 'paid');
  const afterPaid = await entryState();
  assert.equal(afterPaid.status, 'paid');
  assert.equal(Number(afterPaid.paid_amount_cents), 45000);
  assert.equal(afterPaid.paid_date, '2026-12-24');

  const countAudit = async () => {
    const { rows } = await admin.query(
      `select count(*)::int as total from audit_logs
        where entity = 'financial_entry' and entity_id = $1
          and after_state->'pix'->>'txid' = 'pay_123abc'`,
      [ctx.entry.id],
    );
    return rows[0].total;
  };
  assert.equal(await countAudit(), 1);

  // Duplicada (PAYMENT_CONFIRMED, mesmo txid): already_paid, sem
  // re-baixar nem duplicar audit.
  const duplicate = await webhook(
    { ...paidPayload, event: 'PAYMENT_CONFIRMED' },
    WEBHOOK_TOKEN,
  );
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.json));
  assert.equal(duplicate.json.processed[0].result, 'already_paid');
  assert.equal((await entryState()).status, 'paid');
  assert.equal(Number((await entryState()).paid_amount_cents), 45000);
  assert.equal(await countAudit(), 1);
});
