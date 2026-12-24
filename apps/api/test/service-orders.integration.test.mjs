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
const { calculateTotals, canTransition } = require(
  '../dist/service-orders/service-orders.domain.js',
);

// Porta distinta da F1 (55432), F2 (55433) e F3 (55434): testes em paralelo.
const PORT = 55435;
let embedded;
let dataDir;
let admin;
let seed;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f4-pg-'));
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
          service_order_attachments, tenant_settings to erp_app`,
  );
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
  seed = {
    a: await mkTenant('tenant-a', 'a@example.com'),
    b: await mkTenant('tenant-b', 'b@example.com'),
  };
  seed.technicianId = await mkUser(seed.a.tenantId, 'tech@example.com', 'technician');
  await mkUser(seed.a.tenantId, 'attendant@example.com', 'attendant');

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
  // S3 fake: presign e so assinatura SigV4 local, sem rede.
  process.env.S3_BUCKET = 'erp-test-bucket';
  process.env.S3_REGION = 'sa-east-1';
  process.env.S3_ACCESS_KEY_ID = 'test-access-key';
  process.env.S3_SECRET_ACCESS_KEY = 'test-secret-key';
});

after(async () => {
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('F4: dominio puro (transicoes e totais/comissao)', () => {
  assert.equal(canTransition('aberta', 'em_triagem'), true);
  assert.equal(canTransition('aberta', 'concluida'), false);
  assert.equal(canTransition('entregue', 'aberta'), false);
  assert.equal(canTransition('cancelada', 'aberta'), true);
  const totals = calculateTotals(
    [
      { type: 'product', quantity: 2, unitPriceCents: 10000 },
      { type: 'service', quantity: 1.5, unitPriceCents: 20000, discountCents: 1 },
    ],
    1000,
  );
  assert.deepEqual(totals, {
    partsTotalCents: 20000,
    servicesTotalCents: 29999,
    totalCents: 49999,
    commissionCents: 3000, // 10% so sobre servicos, arredondado
  });
});

test('F4: OS por serie, aceite, Kanban, garantia e anexos S3', async () => {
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

    const customer = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'Maria Silva', document: '529.982.247-25' },
    });
    assert.equal(customer.status, 201);
    const otherCustomer = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'Joao Souza', document: '111.444.777-35' },
    });
    assert.equal(otherCustomer.status, 201);
    const location = await call('POST', `/customers/${customer.json.id}/locations`, {
      token: tokenA,
      body: { label: 'Casa', street: 'Rua A', city: 'Sao Paulo', state: 'SP' },
    });
    assert.equal(location.status, 201);
    const asset = await call('POST', '/assets', {
      token: tokenA,
      body: {
        customerId: customer.json.id,
        serviceLocationId: location.json.id,
        serialNumber: 'sn-001',
        brand: 'LG',
        model: 'Dual Inverter',
      },
    });
    assert.equal(asset.status, 201);
    const otherAsset = await call('POST', '/assets', {
      token: tokenA,
      body: { customerId: otherCustomer.json.id, serialNumber: 'SN-002' },
    });
    assert.equal(otherAsset.status, 201);

    const part = await call('POST', '/catalog-items', {
      token: tokenA,
      body: {
        type: 'product', sku: 'PEC-1', name: 'Placa', costCents: 6000, salePriceCents: 10000,
      },
    });
    assert.equal(part.status, 201);
    const service = await call('POST', '/catalog-items', {
      token: tokenA,
      body: {
        type: 'service', sku: 'SRV-1', name: 'Mao de obra', salePriceCents: 20000,
      },
    });
    assert.equal(service.status, 201);

    // Busca reversa por serie autopreenche equipamento + cliente.
    const lookup = await call('GET', '/service-orders/by-serial/sn-001', { token: tokenA });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.json.asset.id, asset.json.id);
    assert.equal(lookup.json.customer.id, customer.json.id);
    assert.equal(lookup.json.warranty_alert, null);

    // Equipamento de outro cliente nao entra na OS; serie de outro tambem nao.
    const wrongAsset = await call('POST', '/service-orders', {
      token: tokenA,
      body: { customerId: customer.json.id, assetId: otherAsset.json.id },
    });
    assert.equal(wrongAsset.status, 400);
    const wrongSerial = await call('POST', '/service-orders', {
      token: tokenA,
      body: { customerId: otherCustomer.json.id, serialNumber: 'SN-001' },
    });
    assert.equal(wrongSerial.status, 409);
    assert.equal(wrongSerial.json.code, 'serial_number_belongs_to_another_customer');

    // Comissao so admin/manager define.
    const attendantCommission = await call('POST', '/service-orders', {
      token: tokenAttendant,
      body: { serialNumber: 'SN-001', commissionRateBps: 1000 },
    });
    assert.equal(attendantCommission.status, 403);

    // Abertura por serie: cliente/equipamento/local autopreenchidos,
    // code sequencial, totais e comissao calculados no backend.
    const order = await call('POST', '/service-orders', {
      token: tokenA,
      body: {
        serialNumber: ' sn-001 ',
        technicianId: seed.technicianId,
        reportedIssue: 'Nao gela',
        checklist: [{ label: 'Filtro limpo', checked: true }],
        commissionRateBps: 1000,
        items: [
          { catalogItemId: part.json.id, quantity: 2 },
          { catalogItemId: service.json.id, quantity: 1.5 },
        ],
      },
    });
    assert.equal(order.status, 201);
    assert.equal(order.json.code, 1);
    assert.equal(order.json.customer_id, customer.json.id);
    assert.equal(order.json.asset_id, asset.json.id);
    assert.equal(order.json.service_location_id, location.json.id);
    assert.equal(order.json.asset_serial_number, 'SN-001');
    assert.equal(order.json.parts_total_cents, 20000);
    assert.equal(order.json.services_total_cents, 30000);
    assert.equal(order.json.total_cents, 50000);
    assert.equal(order.json.commission_cents, 3000);
    assert.equal(order.json.warranty_alert, null);
    assert.equal(order.json.items.length, 2);
    const orderId = order.json.id;

    // Maquina de estados: salto invalido e aprovacao sem aceite sao 409.
    const jump = await call('PATCH', `/service-orders/${orderId}/status`, {
      token: tokenA,
      body: { status: 'concluida', technicalReport: 'ok' },
    });
    assert.equal(jump.status, 409);
    assert.equal(jump.json.code, 'invalid_status_transition');
    assert.ok(jump.json.allowed.includes('em_triagem'));

    for (const status of ['em_triagem', 'aguardando_aprovacao']) {
      const moved = await call('PATCH', `/service-orders/${orderId}/status`, {
        token: tokenA,
        body: { status },
      });
      assert.equal(moved.status, 200);
      assert.equal(moved.json.status, status);
    }
    const directApprove = await call('PATCH', `/service-orders/${orderId}/status`, {
      token: tokenA,
      body: { status: 'aprovada' },
    });
    assert.equal(directApprove.status, 409);
    assert.equal(directApprove.json.code, 'approval_required');

    const approved = await call('POST', `/service-orders/${orderId}/approve`, {
      token: tokenAttendant,
      body: { approvedByName: 'Maria Silva', approvalChannel: 'presencial' },
    });
    assert.equal(approved.status, 201);
    assert.equal(approved.json.status, 'aprovada');
    assert.equal(approved.json.approved_by_name, 'Maria Silva');
    assert.equal(approved.json.approval_channel, 'presencial');
    assert.equal(approved.json.approved_ip, '127.0.0.1');
    assert.ok(approved.json.approved_at);
    const approveAgain = await call('POST', `/service-orders/${orderId}/approve`, {
      token: tokenA,
      body: { approvedByName: 'Maria Silva', approvalChannel: 'portal' },
    });
    assert.equal(approveAgain.status, 409);
    assert.equal(approveAgain.json.code, 'already_approved');

    // Itens avulsos recalculam totais/comissao na hora.
    const extra = await call('POST', `/service-orders/${orderId}/items`, {
      token: tokenA,
      body: {
        type: 'service', description: 'Visita extra', quantity: 1,
        unitPriceCents: 10001, discountCents: 1,
      },
    });
    assert.equal(extra.status, 201);
    assert.equal(extra.json.line_total_cents, 10000);
    assert.equal(extra.json.order_totals.services_total_cents, 40000);
    assert.equal(extra.json.order_totals.commission_cents, 4000);
    assert.equal(extra.json.order_totals.total_cents, 60000);
    const removed = await call('DELETE', `/service-orders/${orderId}/items/${extra.json.id}`, {
      token: tokenA,
    });
    assert.equal(removed.status, 204);

    for (const status of ['em_andamento', 'aguardando_peca', 'em_andamento']) {
      const moved = await call('PATCH', `/service-orders/${orderId}/status`, {
        token: tokenA,
        body: { status },
      });
      assert.equal(moved.status, 200);
    }
    const noReport = await call('PATCH', `/service-orders/${orderId}/status`, {
      token: tokenA,
      body: { status: 'concluida' },
    });
    assert.equal(noReport.status, 400);
    const completed = await call('PATCH', `/service-orders/${orderId}/status`, {
      token: tokenA,
      body: {
        status: 'concluida',
        foundIssue: 'Placa queimada',
        technicalReport: 'Placa trocada e testada',
        warrantyDays: 90,
      },
    });
    assert.equal(completed.status, 200);
    assert.ok(completed.json.completed_at);
    assert.ok(new Date(completed.json.warranty_until) > new Date());
    assert.equal(completed.json.total_cents, 50000);

    // Kanban com filtros por status, tecnico, cliente e serie.
    const kanban = await call(
      'GET',
      `/service-orders/kanban?status=concluida&technicianId=${seed.technicianId}`
        + `&customerId=${customer.json.id}&serialNumber=SN-001`,
      { token: tokenA },
    );
    assert.equal(kanban.status, 200);
    assert.equal(kanban.json.columns.length, 1);
    assert.equal(kanban.json.columns[0].count, 1);
    assert.equal(kanban.json.columns[0].orders[0].id, orderId);

    // Garantia ativa: alerta na busca e vinculo automatico da OS de retorno.
    const warrantyLookup = await call('GET', '/service-orders/by-serial/SN-001', {
      token: tokenA,
    });
    assert.equal(warrantyLookup.json.warranty_alert.active, true);
    assert.equal(warrantyLookup.json.warranty_alert.parent_service_order_id, orderId);
    const returnOrder = await call('POST', '/service-orders', {
      token: tokenAttendant,
      body: { serialNumber: 'SN-001', reportedIssue: 'Voltou a nao gelar' },
    });
    assert.equal(returnOrder.status, 201);
    assert.equal(returnOrder.json.code, 2);
    assert.equal(returnOrder.json.parent_service_order_id, orderId);
    assert.equal(returnOrder.json.warranty_alert.parent_code, 1);

    // Anexos: presign PUT -> confirm -> presign GET (sem trafegar binario).
    const presign = await call(
      'POST',
      `/service-orders/${orderId}/attachments/presign-upload`,
      {
        token: tokenA,
        body: {
          kind: 'before', fileName: 'antes.jpg', contentType: 'image/jpeg', sizeBytes: 1234,
        },
      },
    );
    assert.equal(presign.status, 201);
    assert.equal(presign.json.attachment.status, 'pending');
    assert.match(presign.json.upload_url, /erp-test-bucket\.s3\.sa-east-1\.amazonaws\.com/);
    assert.match(presign.json.upload_url, /X-Amz-Signature=[0-9a-f]{64}/);
    const attachmentId = presign.json.attachment.id;
    const earlyDownload = await call(
      'GET',
      `/service-orders/${orderId}/attachments/${attachmentId}/download-url`,
      { token: tokenA },
    );
    assert.equal(earlyDownload.status, 409);
    const confirmed = await call(
      'POST',
      `/service-orders/${orderId}/attachments/${attachmentId}/confirm`,
      { token: tokenA },
    );
    assert.equal(confirmed.status, 201);
    assert.equal(confirmed.json.status, 'uploaded');
    const download = await call(
      'GET',
      `/service-orders/${orderId}/attachments/${attachmentId}/download-url`,
      { token: tokenA },
    );
    assert.equal(download.status, 200);
    assert.match(download.json.download_url, /X-Amz-Signature=[0-9a-f]{64}/);
    const badSignature = await call(
      'POST',
      `/service-orders/${orderId}/attachments/presign-upload`,
      {
        token: tokenA,
        body: { kind: 'signature', fileName: 'assinatura.pdf', contentType: 'application/pdf' },
      },
    );
    assert.equal(badSignature.status, 400);

    // Audit das transicoes de status (before/after) em audit_logs.
    const { rows: audits } = await admin.query(
      `select action, before_state, after_state from audit_logs
       where entity = 'service_order' and entity_id = $1 order by created_at`,
      [orderId],
    );
    assert.ok(audits.length >= 5);
    assert.ok(
      audits.some(
        (row) => row.before_state?.status === 'aguardando_aprovacao'
          && row.after_state?.status === 'aprovada',
      ),
    );

    // DELETE cancela (historico fica); cancelar de novo e conflito.
    const cancelled = await call('DELETE', `/service-orders/${returnOrder.json.id}`, {
      token: tokenA,
    });
    assert.equal(cancelled.status, 204);
    const afterCancel = await call('GET', `/service-orders/${returnOrder.json.id}`, {
      token: tokenA,
    });
    assert.equal(afterCancel.json.status, 'cancelada');
    const cancelAgain = await call('DELETE', `/service-orders/${returnOrder.json.id}`, {
      token: tokenA,
    });
    assert.equal(cancelAgain.status, 409);

    // Isolamento entre tenants (RLS).
    const tokenB = await login(seed.b);
    const foreign = await call('GET', `/service-orders/${orderId}`, { token: tokenB });
    assert.equal(foreign.status, 404);
    const foreignKanban = await call('GET', '/service-orders/kanban', { token: tokenB });
    assert.ok(foreignKanban.json.columns.every((column) => column.count === 0));
  } finally {
    await app.close();
  }
});
