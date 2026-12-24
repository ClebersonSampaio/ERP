import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * F8: testes E2E dos fluxos criticos, de ponta a ponta via HTTP contra a
 * API real (Nest) com Postgres 16 embutido -- mesmo padrao das fatias
 * anteriores. Os 5 cenarios compartilham o estado em sequencia (node:test
 * roda os testes do arquivo em ordem), como um dia de operacao:
 *   a) serial duplicado bloqueado no mesmo tenant;
 *   b) OS com busca reversa por serial + garantia/retorno vinculado;
 *   c) mover card no Kanban (a chamada do drag-and-drop do web);
 *   d) venda PDV com Idempotency-Key (replay e conflito);
 *   e) aprovacao via QR no portal publico + anti-enumeracao + rate limit.
 * O Kanban e coberto via API (PATCH de status + GET /kanban): o repo nao
 * tem infra de teste de UI e nao vale adicionar Playwright so p/ isso.
 */

const require = createRequire(import.meta.url);
const { runMigrations } = require('../dist/db/migrate.js');
const { hashPassword } = require('../dist/auth/password.js');

// Porta distinta das F1-F5 (55432-55436): testes em paralelo.
const PORT = 55437;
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
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f8-pg-'));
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
          sales, sale_items, sale_payments, financial_entries, tenant_settings to erp_app`,
  );
  await admin.query(
    'grant select, insert on audit_logs, stock_movements, cash_movements to erp_app',
  );

  const { rows: [tenant] } = await admin.query(
    "insert into tenants (slug, name) values ('tenant-a', 'Assistencia A') returning id",
  );
  const mkUser = async (email, role) => {
    const { rows: [user] } = await admin.query(
      'insert into users (tenant_id, email, password_hash, name) values ($1, $2, $3, $4) returning id',
      [tenant.id, email, hashPassword('secret123'), email],
    );
    await admin.query(
      'insert into user_roles (tenant_id, user_id, branch_id, role) values ($1, $2, null, $3)',
      [tenant.id, user.id, role],
    );
    return user.id;
  };
  await mkUser('a@example.com', 'admin');
  await mkUser('attendant@example.com', 'attendant');

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
  // Sem S3 e sem proxy confiavel: assinatura do portal e inline e o IP
  // gravado tem que ser o do socket, nao o de um X-Forwarded-For forjado.
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;
  delete process.env.PUBLIC_QR_RATE_LIMIT_MAX;
  delete process.env.PUBLIC_QR_TOKEN_RATE_LIMIT_MAX;
  delete process.env.PUBLIC_QR_APPROVE_RATE_LIMIT_MAX;
  delete process.env.PUBLIC_QR_RATE_LIMIT_WINDOW_MS;

  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const login = async (email) => {
    const res = await call('POST', '/auth/login', {
      body: { tenantSlug: 'tenant-a', email, password: 'secret123' },
    });
    assert.equal(res.status, 200);
    return res.json.accessToken;
  };
  ctx = {
    tenantId: tenant.id,
    token: await login('a@example.com'),
    attendant: await login('attendant@example.com'),
  };

  const customer = await call('POST', '/customers', {
    token: ctx.token,
    body: { name: 'Maria Silva', document: '529.982.247-25' },
  });
  assert.equal(customer.status, 201);
  ctx.customer = customer.json;
  const otherCustomer = await call('POST', '/customers', {
    token: ctx.token,
    body: { name: 'Joao Souza', document: '111.444.777-35' },
  });
  assert.equal(otherCustomer.status, 201);
  ctx.otherCustomer = otherCustomer.json;
  const location = await call('POST', `/customers/${ctx.customer.id}/locations`, {
    token: ctx.token,
    body: { label: 'Casa', street: 'Rua A', city: 'Sao Paulo', state: 'SP' },
  });
  assert.equal(location.status, 201);
  ctx.location = location.json;
  const asset = await call('POST', '/assets', {
    token: ctx.token,
    body: {
      customerId: ctx.customer.id,
      serviceLocationId: ctx.location.id,
      serialNumber: 'e2e-001',
      category: 'Ar-condicionado',
      brand: 'LG',
      model: 'Dual Inverter',
    },
  });
  assert.equal(asset.status, 201);
  ctx.asset = asset.json;

  const part = await call('POST', '/catalog-items', {
    token: ctx.token,
    body: { type: 'product', sku: 'PEC-1', name: 'Placa', costCents: 6000, salePriceCents: 10000 },
  });
  assert.equal(part.status, 201);
  ctx.part = part.json;
  const service = await call('POST', '/catalog-items', {
    token: ctx.token,
    body: { type: 'service', sku: 'SRV-1', name: 'Mao de obra', salePriceCents: 20000 },
  });
  assert.equal(service.status, 201);
  ctx.service = service.json;
  const entrada = await call('POST', '/stock-movements', {
    token: ctx.token,
    body: { catalogItemId: ctx.part.id, type: 'entrada', quantity: 10 },
  });
  assert.equal(entrada.status, 201);
});

after(async () => {
  await app?.close();
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('E2E a) serial duplicado bloqueado no mesmo tenant (409)', async () => {
  const duplicate = await call('POST', '/assets', {
    token: ctx.token,
    body: { customerId: ctx.otherCustomer.id, serialNumber: ' E2E-001 ' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.code, 'serial_number_already_registered');
  assert.equal(duplicate.json.asset_id, ctx.asset.id);
  assert.equal(duplicate.json.customer_id, ctx.customer.id);
  const { rows } = await admin.query(
    'select count(*)::int as n from assets where tenant_id = $1',
    [ctx.tenantId],
  );
  assert.equal(rows[0].n, 1);
});

test('E2E b) OS com busca reversa por serial + garantia e retorno vinculado', async () => {
  // Busca reversa autopreenche equipamento + cliente.
  const lookup = await call('GET', '/service-orders/by-serial/e2e-001', { token: ctx.token });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.asset.id, ctx.asset.id);
  assert.equal(lookup.json.customer.id, ctx.customer.id);
  assert.equal(lookup.json.warranty_alert, null);

  // Abertura so pela serie: cliente/equipamento/local vem do cadastro.
  const order = await call('POST', '/service-orders', {
    token: ctx.token,
    body: {
      serialNumber: 'E2E-001',
      reportedIssue: 'Nao gela',
      items: [
        { catalogItemId: ctx.part.id, quantity: 1 },
        { catalogItemId: ctx.service.id, quantity: 1 },
      ],
    },
  });
  assert.equal(order.status, 201, JSON.stringify(order.json));
  assert.equal(order.json.customer_id, ctx.customer.id);
  assert.equal(order.json.asset_id, ctx.asset.id);
  assert.equal(order.json.service_location_id, ctx.location.id);
  assert.equal(order.json.total_cents, 30000);
  ctx.order1 = order.json;

  for (const status of ['em_triagem', 'aguardando_aprovacao']) {
    const moved = await call('PATCH', `/service-orders/${ctx.order1.id}/status`, {
      token: ctx.token,
      body: { status },
    });
    assert.equal(moved.status, 200);
  }
  const approved = await call('POST', `/service-orders/${ctx.order1.id}/approve`, {
    token: ctx.attendant,
    body: { approvedByName: 'Maria Silva', approvalChannel: 'presencial' },
  });
  assert.equal(approved.status, 201);
  for (const body of [
    { status: 'em_andamento' },
    { status: 'concluida', technicalReport: 'Placa trocada e testada', warrantyDays: 90 },
  ]) {
    const moved = await call('PATCH', `/service-orders/${ctx.order1.id}/status`, {
      token: ctx.token,
      body,
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
  }

  // Garantia ativa: alerta na busca reversa e vinculo automatico do retorno.
  const warrantyLookup = await call('GET', '/service-orders/by-serial/E2E-001', {
    token: ctx.token,
  });
  assert.equal(warrantyLookup.json.warranty_alert.active, true);
  assert.equal(warrantyLookup.json.warranty_alert.parent_service_order_id, ctx.order1.id);
  const returnOrder = await call('POST', '/service-orders', {
    token: ctx.attendant,
    body: {
      serialNumber: 'E2E-001',
      reportedIssue: 'Voltou a nao gelar',
      items: [{ catalogItemId: ctx.service.id, quantity: 1 }],
    },
  });
  assert.equal(returnOrder.status, 201);
  assert.equal(returnOrder.json.parent_service_order_id, ctx.order1.id);
  assert.equal(returnOrder.json.warranty_alert.parent_code, ctx.order1.code);
  assert.equal(returnOrder.json.customer_id, ctx.customer.id);
  ctx.order2 = returnOrder.json;
});

test('E2E c) mover card no Kanban reflete na coluna certa; transicao invalida 409', async () => {
  const columnOf = async (status) => {
    const kanban = await call('GET', '/service-orders/kanban', { token: ctx.token });
    assert.equal(kanban.status, 200);
    return kanban.json.columns.find((column) => column.status === status);
  };
  // Card nasce em 'aberta'.
  assert.ok((await columnOf('aberta')).orders.some((order) => order.id === ctx.order2.id));

  // A chamada que o drag-and-drop do web faz ao soltar o card.
  const moved = await call('PATCH', `/service-orders/${ctx.order2.id}/status`, {
    token: ctx.token,
    body: { status: 'em_triagem' },
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.status, 'em_triagem');
  assert.ok((await columnOf('em_triagem')).orders.some((order) => order.id === ctx.order2.id));
  assert.ok(!(await columnOf('aberta')).orders.some((order) => order.id === ctx.order2.id));

  // Salto invalido nao move o card.
  const jump = await call('PATCH', `/service-orders/${ctx.order2.id}/status`, {
    token: ctx.token,
    body: { status: 'entregue' },
  });
  assert.equal(jump.status, 409);
  assert.equal(jump.json.code, 'invalid_status_transition');
  assert.ok((await columnOf('em_triagem')).orders.some((order) => order.id === ctx.order2.id));

  // Orcamento pronto p/ o cliente aprovar no portal (cenario e).
  const quote = await call('PATCH', `/service-orders/${ctx.order2.id}/status`, {
    token: ctx.token,
    body: { status: 'aguardando_aprovacao' },
  });
  assert.equal(quote.status, 200);
  assert.ok(
    (await columnOf('aguardando_aprovacao')).orders.some((order) => order.id === ctx.order2.id),
  );
});

test('E2E d) venda PDV com Idempotency-Key: replay nao duplica, payload diferente 409', async () => {
  const register = await call('POST', '/cash-registers', {
    token: ctx.attendant,
    body: { openingAmountCents: 10000 },
  });
  assert.equal(register.status, 201);
  const saleBody = {
    customerId: ctx.customer.id,
    items: [
      { catalogItemId: ctx.part.id, quantity: 2 },
      { catalogItemId: ctx.service.id, quantity: 1 },
    ],
    payments: [{ method: 'pix', amountCents: 40000 }],
  };
  const sale = await call('POST', '/sales', {
    token: ctx.attendant,
    body: saleBody,
    headers: { 'idempotency-key': 'e2e-sale-1' },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  assert.equal(sale.json.total_cents, 40000);
  assert.equal(sale.json.idempotent_replay, false);
  const stockAfterSale = await call('GET', `/catalog-items/${ctx.part.id}`, { token: ctx.token });
  assert.equal(stockAfterSale.json.stock_quantity, 8);

  const replay = await call('POST', '/sales', {
    token: ctx.attendant,
    body: saleBody,
    headers: { 'idempotency-key': 'e2e-sale-1' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.json.id, sale.json.id);
  assert.equal(replay.json.idempotent_replay, true);
  const stockAfterReplay = await call('GET', `/catalog-items/${ctx.part.id}`, {
    token: ctx.token,
  });
  assert.equal(stockAfterReplay.json.stock_quantity, 8);
  const sales = await call('GET', '/sales', { token: ctx.token });
  assert.equal(sales.json.length, 1);

  const conflict = await call('POST', '/sales', {
    token: ctx.attendant,
    body: { ...saleBody, discountCents: 100 },
    headers: { 'idempotency-key': 'e2e-sale-1' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'idempotency_conflict');
});

test('E2E e) aprovacao via QR: portal mascarado, aceite gravado, 404 uniforme e 429', async () => {
  const qrToken = ctx.asset.qr_token;
  const signature = {
    width: 600,
    height: 220,
    strokes: [[[40, 160], [120, 60], [200, 150], [300, 80], [420, 140]]],
  };

  // GET publico mascarado: equipamento, garantia ativa, historico e
  // orcamento aberto -- sem documento, serie completa ou ids internos.
  const portal = await call('GET', `/public/assets/${qrToken}`);
  assert.equal(portal.status, 200, JSON.stringify(portal.json));
  assert.equal(portal.json.asset.brand, 'LG');
  assert.equal(portal.json.asset.serial_number_masked, '***-001');
  assert.equal(portal.json.customer.name_masked, 'Maria S***');
  assert.equal(portal.json.warranty.active, true);
  assert.equal(portal.json.warranty.source, 'service_order');
  assert.equal(portal.json.warranty.service_order_code, ctx.order1.code);
  assert.ok(portal.json.service_orders.some((order) => order.code === ctx.order1.code));
  assert.equal(portal.json.open_quote.code, ctx.order2.code);
  assert.equal(portal.json.open_quote.total_cents, 20000);
  assert.equal(portal.json.open_quote.items.length, 1);
  assert.equal(portal.json.open_quote.items[0].description, 'Mao de obra');
  assert.equal(portal.json.approved_quote, null);
  const serialized = JSON.stringify(portal.json);
  assert.ok(!serialized.includes('52998224725'));
  assert.ok(!serialized.includes('E2E-001'));
  assert.ok(!serialized.includes(ctx.asset.id));
  assert.ok(!serialized.includes(ctx.customer.id));

  // Sem aceite explicito / sem assinatura nao aprova.
  const noAccept = await call('POST', `/public/assets/${qrToken}/approve`, {
    body: { approvedByName: 'Maria Silva', signature },
  });
  assert.equal(noAccept.status, 400);
  const noSignature = await call('POST', `/public/assets/${qrToken}/approve`, {
    body: { approvedByName: 'Maria Silva', accepted: true },
  });
  assert.equal(noSignature.status, 400);

  // Aprovacao com assinatura; X-Forwarded-For forjado e ignorado sem
  // TRUST_PROXY (o IP gravado e o do socket).
  const approved = await call('POST', `/public/assets/${qrToken}/approve`, {
    body: { approvedByName: 'Maria Silva', accepted: true, signature },
    headers: { 'x-forwarded-for': '203.0.113.99' },
  });
  assert.equal(approved.status, 201, JSON.stringify(approved.json));
  assert.equal(approved.json.status, 'aprovada');
  assert.equal(approved.json.service_order_code, ctx.order2.code);
  assert.equal(approved.json.approval_channel, 'portal');
  assert.ok(approved.json.approved_at);

  const detail = await call('GET', `/service-orders/${ctx.order2.id}`, { token: ctx.token });
  assert.equal(detail.json.status, 'aprovada');
  assert.equal(detail.json.approved_by_name, 'Maria Silva');
  assert.equal(detail.json.approval_channel, 'portal');
  assert.equal(detail.json.approved_ip, '127.0.0.1');
  assert.ok(detail.json.approved_at);
  const signatureAttachment = detail.json.attachments.find(
    (attachment) => attachment.kind === 'signature',
  );
  assert.ok(signatureAttachment, 'assinatura gravada como anexo kind=signature');
  assert.equal(signatureAttachment.status, 'uploaded');
  assert.equal(signatureAttachment.content_type, 'image/svg+xml');
  assert.ok(!('inline_data' in signatureAttachment));
  const download = await call(
    'GET',
    `/service-orders/${ctx.order2.id}/attachments/${signatureAttachment.id}/download-url`,
    { token: ctx.token },
  );
  assert.equal(download.status, 200);
  assert.match(download.json.download_url, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(download.json.download_url.split(',')[1], 'base64').toString('utf8');
  assert.match(svg, /<svg /);
  assert.match(svg, /<polyline /);

  // Auditoria do aceite publico (actor null, canal portal).
  const { rows: audits } = await admin.query(
    `select actor_user_id, before_state, after_state from audit_logs
     where entity = 'service_order' and entity_id = $1
       and after_state->>'approval_channel' = 'portal'`,
    [ctx.order2.id],
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_user_id, null);
  assert.equal(audits[0].before_state.status, 'aguardando_aprovacao');
  assert.equal(audits[0].after_state.status, 'aprovada');

  // Portal pos-aprovacao: sem orcamento aberto, com o aprovado resumido.
  const afterApproval = await call('GET', `/public/assets/${qrToken}`);
  assert.equal(afterApproval.status, 200);
  assert.equal(afterApproval.json.open_quote, null);
  assert.equal(afterApproval.json.approved_quote.code, ctx.order2.code);
  assert.equal(afterApproval.json.approved_quote.approved_by_name_masked, 'Maria S***');

  // Aprovar de novo = 409 sem alterar o aceite original.
  const approveAgain = await call('POST', `/public/assets/${qrToken}/approve`, {
    body: { approvedByName: 'Outra Pessoa', accepted: true, signature },
  });
  assert.equal(approveAgain.status, 409);
  assert.equal(approveAgain.json.code, 'already_approved');
  const detailAfter = await call('GET', `/service-orders/${ctx.order2.id}`, { token: ctx.token });
  assert.equal(detailAfter.json.approved_by_name, 'Maria Silva');
  assert.equal(detailAfter.json.approved_at, detail.json.approved_at);

  // Equipamento sem orcamento aberto: portal vazio e approve = 409
  // no_open_quote, sem gravar aceite.
  const bareAsset = await call('POST', '/assets', {
    token: ctx.token,
    body: { customerId: ctx.otherCustomer.id, serialNumber: 'E2E-002' },
  });
  assert.equal(bareAsset.status, 201);
  const barePortal = await call('GET', `/public/assets/${bareAsset.json.qr_token}`);
  assert.equal(barePortal.status, 200);
  assert.equal(barePortal.json.open_quote, null);
  assert.equal(barePortal.json.approved_quote, null);
  assert.equal(barePortal.json.warranty.active, false);
  assert.deepEqual(barePortal.json.service_orders, []);
  const noQuote = await call('POST', `/public/assets/${bareAsset.json.qr_token}/approve`, {
    body: { approvedByName: 'Joao Souza', accepted: true, signature },
  });
  assert.equal(noQuote.status, 409);
  assert.equal(noQuote.json.code, 'no_open_quote');

  // Anti-enumeracao: token inexistente, malformado e approve invalido
  // devolvem exatamente o mesmo 404.
  const unknown = await call('GET', '/public/assets/token-que-nao-existe-123456');
  const malformed = await call('GET', '/public/assets/x');
  const unknownApprove = await call('POST', '/public/assets/token-que-nao-existe-123456/approve', {
    body: { approvedByName: 'Maria Silva', accepted: true, signature },
  });
  for (const res of [unknown, malformed, unknownApprove]) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, unknown.json);
  }
  assert.equal(unknown.json.code, 'asset_not_found');

  // Rate limit: apertando o limite por IP via env, o excesso vira 429
  // com Retry-After (o balde ja tem os GETs legitimos desta janela).
  process.env.PUBLIC_QR_RATE_LIMIT_MAX = '1';
  try {
    let limited = null;
    for (let attempt = 0; attempt < 3 && !limited; attempt += 1) {
      const res = await call('GET', `/public/assets/${qrToken}`);
      if (res.status === 429) limited = res;
    }
    assert.ok(limited, 'excesso de requisicoes deveria responder 429');
    assert.equal(limited.json.code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.ok(limited.json.retry_after_seconds >= 1);
  } finally {
    delete process.env.PUBLIC_QR_RATE_LIMIT_MAX;
  }
});
