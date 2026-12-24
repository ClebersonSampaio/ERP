import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * F12: /settings exclusivo admin, RLS entre tenants, segredos Asaas
 * cifrados em repouso (AES-256-GCM) e mascarados na leitura, audit
 * sem segredo, adapter/test-asaas com credencial do tenant antes do
 * .env + fallback .env, webhook com token do tenant (fallback .env)
 * e defaults de OS (garantia/comissao/checklist). Asaas = stub local.
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { hashPassword } = require('../dist/auth/password.js');

const PORT = 55443;
const TENANT_KEY = ['tenant', 'asaas', 'key', '1234'].join('-');
const TENANT_WEBHOOK = ['tenant', 'webhook', 'token', '9876'].join('-');
const ENV_KEY = ['env', 'asaas', 'key', '5555'].join('-');
const ENV_WEBHOOK = ['env', 'webhook', 'token', '6666'].join('-');
const ENCRYPTION_KEY = randomBytes(32).toString('base64');
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64');

let embedded;
let dataDir;
let admin;
let app;
let base;
let asaasServer;
let ctx;
let paymentSeq = 0;
const asaasCalls = [];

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

const login = async (tenantSlug, email) => {
  const res = await call('POST', '/auth/login', {
    body: { tenantSlug, email, password: 'secret123' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.accessToken;
};

before(async () => {
  asaasServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : null;
      asaasCalls.push({
        method: req.method,
        path: url.pathname,
        accessToken: req.headers.access_token,
        body,
      });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && url.pathname === '/v3/myAccount') {
        if (req.headers.access_token === TENANT_KEY) {
          return send(200, { id: 'acc_tenant', name: 'Conta Tenant', email: 't@example.com' });
        }
        if (req.headers.access_token === ENV_KEY) {
          return send(200, { id: 'acc_env', name: 'Conta Env', email: 'e@example.com' });
        }
        return send(401, { errors: [{ description: 'invalid access token' }] });
      }
      if (req.method === 'GET' && url.pathname === '/v3/customers') {
        return send(200, { data: [{ id: 'cus_f12' }] });
      }
      if (req.method === 'GET' && url.pathname === '/v3/payments') {
        return send(200, { data: [] });
      }
      if (req.method === 'POST' && url.pathname === '/v3/payments') {
        paymentSeq += 1;
        return send(200, { id: `pay_f12_${paymentSeq}`, status: 'PENDING' });
      }
      if (req.method === 'GET' && /^\/v3\/payments\/pay_f12_\d+\/pixQrCode$/.test(url.pathname)) {
        return send(200, { encodedImage: PNG_BASE64, payload: '000201-f12-copy-paste' });
      }
      return send(404, { errors: [{ description: 'not found' }] });
    });
  });
  await new Promise((resolve) => asaasServer.listen(0, '127.0.0.1', resolve));
  const asaasBase = `http://127.0.0.1:${asaasServer.address().port}/v3`;

  dataDir = mkdtempSync(join(tmpdir(), 'erp-settings-pg-'));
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

  const mkTenant = async (slug, name) => {
    const { rows: [tenant] } = await admin.query(
      'insert into tenants (slug, name) values ($1, $2) returning id',
      [slug, name],
    );
    return tenant.id;
  };
  const tenantA = await mkTenant('tenant-a', 'Assistencia A');
  const tenantB = await mkTenant('tenant-b', 'Assistencia B');
  const mkUser = async (tenantId, email, role, customerId = null) => {
    const { rows: [user] } = await admin.query(
      `insert into users (tenant_id, email, password_hash, name, customer_id)
       values ($1, $2, $3, $4, $5) returning id`,
      [tenantId, email, hashPassword('secret123'), email, customerId],
    );
    await admin.query(
      'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, $3)',
      [tenantId, user.id, role],
    );
    return user.id;
  };
  await mkUser(tenantA, 'admin@a.example.com', 'admin');
  await mkUser(tenantA, 'manager@a.example.com', 'manager');
  await mkUser(tenantB, 'admin@b.example.com', 'admin');
  const { rows: [customer] } = await admin.query(
    `insert into customers (tenant_id, name, document_type, document, email, mobile)
     values ($1, 'Maria Silva', 'cpf', '52998224725', 'maria@example.com', '11999998888')
     returning id`,
    [tenantA],
  );
  await mkUser(tenantA, 'maria@example.com', 'customer', customer.id);
  const mkEntry = async (description, amountCents) => {
    const { rows: [entry] } = await admin.query(
      `insert into financial_entries
         (tenant_id, customer_id, type, origin, description, amount_cents, due_date)
       values ($1, $2, 'receivable', 'manual', $3, $4, '2027-01-10') returning id`,
      [tenantA, customer.id, description, amountCents],
    );
    return entry.id;
  };

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'settings-test-jwt-secret';
  process.env.APP_ENCRYPTION_KEY = ENCRYPTION_KEY;
  process.env.PIX_PROVIDER = 'asaas';
  process.env.ASAAS_BASE_URL = asaasBase;
  process.env.ASAAS_API_KEY = ENV_KEY;
  process.env.ASAAS_WEBHOOK_TOKEN = ENV_WEBHOOK;
  delete process.env.PIX_WEBHOOK_SECRET;
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;

  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false, rawBody: true });
  app.useBodyParser('json', { limit: '2mb' });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  ctx = {
    tenantA,
    tenantB,
    customerId: customer.id,
    asaasBase,
    adminA: await login('tenant-a', 'admin@a.example.com'),
    managerA: await login('tenant-a', 'manager@a.example.com'),
    adminB: await login('tenant-b', 'admin@b.example.com'),
    entryTenant: await mkEntry('Fatura tenant', 30000),
    entryEnv: await mkEntry('Fatura fallback env', 20000),
  };
  const portalLogin = await call('POST', '/portal/auth/login', {
    body: { tenantSlug: 'tenant-a', email: 'maria@example.com', password: 'secret123' },
  });
  assert.equal(portalLogin.status, 200, JSON.stringify(portalLogin.json));
  ctx.customerToken = portalLogin.json.accessToken;
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  asaasServer?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('settings: exclusivo admin e defaults sem linha gravada', async () => {
  assert.equal((await call('GET', '/settings')).status, 401);
  assert.equal((await call('GET', '/settings', { token: ctx.managerA })).status, 403);
  assert.equal(
    (await call('PATCH', '/settings', { token: ctx.managerA, body: { companyName: 'X' } })).status,
    403,
  );
  assert.equal(
    (await call('POST', '/settings/test-asaas', { token: ctx.managerA, body: {} })).status,
    403,
  );
  assert.equal(
    (await call('GET', '/settings', { token: ctx.customerToken })).status,
    403,
  );

  const defaults = await call('GET', '/settings', { token: ctx.adminB });
  assert.equal(defaults.status, 200, JSON.stringify(defaults.json));
  assert.equal(defaults.json.company_name, 'Assistencia B');
  assert.equal(defaults.json.default_warranty_days, 90);
  assert.equal(defaults.json.default_commission_bps, 0);
  assert.deepEqual(defaults.json.default_checklist, []);
  assert.equal(defaults.json.integrations.asaas.api_key_configured, false);
  assert.equal(defaults.json.integrations.asaas.api_key_masked, null);
  assert.equal(defaults.json.integrations.asaas.env_api_key_configured, true);
  assert.equal(defaults.json.integrations.asaas.effective_source, 'env');
  assert.equal(defaults.json.integrations.asaas.webhook_path, '/webhooks/pix');
});

test('settings: PATCH cifra segredos, mascara na leitura e audita sem segredo', async () => {
  const patched = await call('PATCH', '/settings', {
    token: ctx.adminA,
    body: {
      companyName: 'Assistencia A Prime',
      legalName: 'A Prime LTDA',
      document: '12.345.678/0001-90',
      email: 'contato@aprime.example.com',
      phone: '11999998888',
      address: 'Rua Um, 100 - Sao Paulo/SP',
      receiptFooter: 'Obrigado pela preferencia!',
      defaultWarrantyDays: 180,
      defaultCommissionBps: 500,
      defaultChecklist: ['Tela', 'Bateria'],
      integrations: {
        asaas: {
          enabled: true,
          environment: 'sandbox',
          baseUrl: ctx.asaasBase,
          apiKey: TENANT_KEY,
          webhookToken: TENANT_WEBHOOK,
        },
      },
      operational: {
        serviceOrders: { defaultPriority: 'alta', requireSignature: true },
        pos: { defaultPaymentMethod: 'pix', maxDiscountBps: 500 },
        security: { passwordMinLength: 10, auditRetentionDays: 730 },
      },
    },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.company_name, 'Assistencia A Prime');
  assert.equal(patched.json.document, '12345678000190');
  assert.equal(patched.json.default_warranty_days, 180);
  assert.deepEqual(
    patched.json.default_checklist.map((item) => item.label),
    ['Tela', 'Bateria'],
  );
  assert.equal(patched.json.integrations.asaas.api_key_masked, '••••1234');
  assert.equal(patched.json.integrations.asaas.webhook_token_masked, '••••9876');
  assert.equal(patched.json.integrations.asaas.effective_source, 'tenant');
  assert.equal(patched.json.operational.pos.max_discount_bps, 500);
  assert.equal(patched.json.operational.security.password_min_length, 10);
  assert.ok(!patched.text.includes(TENANT_KEY));
  assert.ok(!patched.text.includes(TENANT_WEBHOOK));

  const got = await call('GET', '/settings', { token: ctx.adminA });
  assert.equal(got.status, 200);
  assert.equal(got.json.integrations.asaas.api_key_masked, '••••1234');
  assert.ok(!got.text.includes(TENANT_KEY));
  assert.ok(!got.text.includes(TENANT_WEBHOOK));

  // Em repouso: so ciphertext v1 (AES-256-GCM), nunca o segredo.
  const { rows: [row] } = await admin.query(
    'select integration_settings from tenant_settings where tenant_id = $1',
    [ctx.tenantA],
  );
  const stored = JSON.stringify(row.integration_settings);
  assert.ok(!stored.includes(TENANT_KEY));
  assert.ok(!stored.includes(TENANT_WEBHOOK));
  assert.match(row.integration_settings.asaas.api_key_encrypted, /^v1\./);
  assert.match(row.integration_settings.asaas.webhook_token_encrypted, /^v1\./);
  assert.equal(row.integration_settings.asaas.api_key_last4, '1234');

  // Audit: before/after mascarados, sem segredo nem ciphertext.
  const { rows: audits } = await admin.query(
    `select action, before_state, after_state from audit_logs
      where entity = 'tenant_settings' and tenant_id = $1 order by created_at`,
    [ctx.tenantA],
  );
  assert.equal(audits.length, 1);
  const auditText = JSON.stringify(audits);
  assert.ok(!auditText.includes(TENANT_KEY));
  assert.ok(!auditText.includes(TENANT_WEBHOOK));
  assert.ok(!auditText.includes(row.integration_settings.asaas.api_key_encrypted));
  assert.equal(
    audits[0].after_state.integrations.asaas.api_key_masked,
    '••••1234',
  );

  // Valor mascarado nao e aceito como segredo novo.
  const masked = await call('PATCH', '/settings', {
    token: ctx.adminA,
    body: { integrations: { asaas: { apiKey: '••••1234' } } },
  });
  assert.equal(masked.status, 400, JSON.stringify(masked.json));
});

test('settings: isolamento RLS entre tenants', async () => {
  const patchedB = await call('PATCH', '/settings', {
    token: ctx.adminB,
    body: { companyName: 'Assistencia B Prime', defaultWarrantyDays: 30 },
  });
  assert.equal(patchedB.status, 200, JSON.stringify(patchedB.json));

  const gotA = await call('GET', '/settings', { token: ctx.adminA });
  assert.equal(gotA.json.company_name, 'Assistencia A Prime');
  assert.equal(gotA.json.default_warranty_days, 180);
  const gotB = await call('GET', '/settings', { token: ctx.adminB });
  assert.equal(gotB.json.company_name, 'Assistencia B Prime');
  assert.equal(gotB.json.integrations.asaas.api_key_configured, false);

  // Direto no banco como erp_app: RLS expoe so a linha do contexto.
  const appPool = new pg.Pool({
    connectionString: `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`,
  });
  try {
    const client = await appPool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.tenant_id', $1, true)", [ctx.tenantA]);
      const { rows } = await client.query('select tenant_id, company_name from tenant_settings');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].tenant_id, ctx.tenantA);
      await client.query('rollback');
      await client.query('begin');
      await client.query("select set_config('app.tenant_id', '', true)");
      await client.query("select set_config('app.pix_txid', '', true)");
      const { rows: none } = await client.query('select tenant_id from tenant_settings');
      assert.equal(none.length, 0);
      await client.query('rollback');
    } finally {
      client.release();
    }
  } finally {
    await appPool.end();
  }
});

test('settings: test-asaas usa credencial do tenant; erro claro sem vazar segredo', async () => {
  const ok = await call('POST', '/settings/test-asaas', { token: ctx.adminA, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.source, 'tenant');
  assert.equal(ok.json.account.name, 'Conta Tenant');
  const myAccount = asaasCalls.filter((c) => c.path === '/v3/myAccount');
  assert.equal(myAccount.at(-1).accessToken, TENANT_KEY);

  const wrong = await call('POST', '/settings/test-asaas', {
    token: ctx.adminA,
    body: { apiKey: 'chave-errada-0000', baseUrl: ctx.asaasBase },
  });
  assert.equal(wrong.status, 502, JSON.stringify(wrong.json));
  assert.equal(wrong.json.code, 'asaas_connection_failed');
  assert.ok(!wrong.text.includes('chave-errada-0000'));

  const ssrf = await call('POST', '/settings/test-asaas', {
    token: ctx.adminA,
    body: { apiKey: 'qualquer', baseUrl: 'https://169.254.169.254/latest' },
  });
  assert.equal(ssrf.status, 400, JSON.stringify(ssrf.json));
});

test('settings: adapter e webhook usam credenciais do tenant antes do .env', async () => {
  const charge = await call(
    'POST',
    `/portal/me/financial-entries/${ctx.entryTenant}/pix`,
    { token: ctx.customerToken },
  );
  assert.equal(charge.status, 200, JSON.stringify(charge.json));
  assert.equal(charge.json.provider, 'asaas');
  const paymentPost = asaasCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v3/payments',
  ).at(-1);
  assert.equal(paymentPost.accessToken, TENANT_KEY);

  const webhook = (token) =>
    call('POST', '/webhooks/pix', {
      body: {
        event: 'PAYMENT_RECEIVED',
        payment: { id: charge.json.txid, value: 300, status: 'RECEIVED' },
      },
      headers: { 'asaas-access-token': token },
    });
  // Token do .env nao vale quando o tenant tem o proprio.
  assert.equal((await webhook(ENV_WEBHOOK)).status, 401);
  const paid = await webhook(TENANT_WEBHOOK);
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.processed[0].result, 'paid');
});

test('settings: fallback .env apos limpar segredos do tenant', async () => {
  const cleared = await call('PATCH', '/settings', {
    token: ctx.adminA,
    body: {
      integrations: { asaas: { clearApiKey: true, clearWebhookToken: true } },
    },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  assert.equal(cleared.json.integrations.asaas.api_key_configured, false);
  assert.equal(cleared.json.integrations.asaas.effective_source, 'env');

  const ok = await call('POST', '/settings/test-asaas', { token: ctx.adminA, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.source, 'env');
  assert.equal(ok.json.account.name, 'Conta Env');

  const charge = await call(
    'POST',
    `/portal/me/financial-entries/${ctx.entryEnv}/pix`,
    { token: ctx.customerToken },
  );
  assert.equal(charge.status, 200, JSON.stringify(charge.json));
  const paymentPost = asaasCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v3/payments',
  ).at(-1);
  assert.equal(paymentPost.accessToken, ENV_KEY);

  const paid = await call('POST', '/webhooks/pix', {
    body: {
      event: 'PAYMENT_RECEIVED',
      payment: { id: charge.json.txid, value: 200, status: 'RECEIVED' },
    },
    headers: { 'asaas-access-token': ENV_WEBHOOK },
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.processed[0].result, 'paid');
});

test('settings: sem APP_ENCRYPTION_KEY valida, gravar/ler segredo falha claro', async () => {
  const saved = await call('PATCH', '/settings', {
    token: ctx.adminA,
    body: { integrations: { asaas: { apiKey: TENANT_KEY } } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));

  delete process.env.APP_ENCRYPTION_KEY;
  try {
    const rotate = await call('PATCH', '/settings', {
      token: ctx.adminA,
      body: { integrations: { asaas: { apiKey: 'outra-chave-9999' } } },
    });
    assert.equal(rotate.status, 503, JSON.stringify(rotate.json));
    assert.equal(rotate.json.code, 'encryption_not_configured');

    const testConn = await call('POST', '/settings/test-asaas', {
      token: ctx.adminA,
      body: {},
    });
    assert.equal(testConn.status, 503, JSON.stringify(testConn.json));
    assert.equal(testConn.json.code, 'encryption_not_configured');

    // Leitura mascarada nao decifra: continua disponivel.
    const got = await call('GET', '/settings', { token: ctx.adminA });
    assert.equal(got.status, 200);
    assert.equal(got.json.integrations.asaas.api_key_masked, '••••1234');
  } finally {
    process.env.APP_ENCRYPTION_KEY = ENCRYPTION_KEY;
  }
});

test('settings: defaults de garantia/comissao/checklist/prioridade na abertura de OS', async () => {
  const order = await call('POST', '/service-orders', {
    token: ctx.adminA,
    body: { customerId: ctx.customerId, reportedIssue: 'Nao liga' },
  });
  assert.equal(order.status, 201, JSON.stringify(order.json));
  assert.equal(order.json.warranty_days, 180);
  assert.equal(order.json.commission_rate_bps, 500);
  assert.equal(order.json.priority, 'alta');
  assert.deepEqual(
    order.json.checklist.map((item) => item.label),
    ['Tela', 'Bateria'],
  );
});
