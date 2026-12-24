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
const { calculateClosing, splitPayments, requestHash } = require(
  '../dist/pos/pos.domain.js',
);

// Porta distinta da F1-F4 (55432-55435): testes em paralelo.
const PORT = 55436;
let embedded;
let dataDir;
let admin;
let seed;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'erp-f5-pg-'));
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
  await mkUser(seed.a.tenantId, 'manager@example.com', 'manager');
  await mkUser(seed.a.tenantId, 'attendant@example.com', 'attendant');

  process.env.DATABASE_URL = `postgres://erp_app:erp_app@localhost:${PORT}/erp_test`;
  process.env.JWT_SECRET = 'test-secret';
});

after(async () => {
  await admin?.end();
  await embedded?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('F5: dominio puro (fechamento, pagamentos, hash)', () => {
  assert.deepEqual(calculateClosing([10000, 15000, 5000, -3000, -2000], 24500), {
    expectedAmountCents: 25000,
    differenceCents: -500,
  });
  const split = splitPayments(40000, [
    { method: 'cash', amountCents: 15000 },
    { method: 'pix', amountCents: 10000 },
    { method: 'boleto', amountCents: 5000 },
  ]);
  assert.deepEqual(split, {
    paidCents: 30000,
    settledCents: 25000,
    cashCents: 15000,
    pendingCents: 15000,
  });
  assert.equal(requestHash({ b: 1, a: [2] }), requestHash({ a: [2], b: 1 }));
  assert.notEqual(requestHash({ a: 1 }), requestHash({ a: 2 }));
});

test('F5: caixa, venda idempotente, financeiro e edicao auditada', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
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
    const tokenB = await login(seed.b);
    const tokenManager = await login(seed.a, 'manager@example.com');
    const tokenAttendant = await login(seed.a, 'attendant@example.com');

    const customer = await call('POST', '/customers', {
      token: tokenA,
      body: { name: 'Maria Silva', document: '529.982.247-25' },
    });
    assert.equal(customer.status, 201);
    const part = await call('POST', '/catalog-items', {
      token: tokenA,
      body: { type: 'product', sku: 'PEC-1', name: 'Placa', costCents: 6000, salePriceCents: 10000 },
    });
    assert.equal(part.status, 201);
    const service = await call('POST', '/catalog-items', {
      token: tokenA,
      body: { type: 'service', sku: 'SRV-1', name: 'Mao de obra', salePriceCents: 20000 },
    });
    assert.equal(service.status, 201);
    const entrada = await call('POST', '/stock-movements', {
      token: tokenA,
      body: { catalogItemId: part.json.id, type: 'entrada', quantity: 10 },
    });
    assert.equal(entrada.status, 201);

    const saleBody = {
      customerId: customer.json.id,
      items: [
        { catalogItemId: part.json.id, quantity: 2 },
        { catalogItemId: service.json.id, quantity: 1 },
      ],
      payments: [
        { method: 'cash', amountCents: 15000 },
        { method: 'pix', amountCents: 10000 },
        { method: 'boleto', amountCents: 5000 },
      ],
    };

    // Sem Idempotency-Key = 400; sem caixa aberto = 409.
    const noKey = await call('POST', '/sales', { token: tokenAttendant, body: saleBody });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.json.code, 'idempotency_key_required');
    const noRegister = await call('POST', '/sales', {
      token: tokenAttendant,
      body: saleBody,
      headers: { 'idempotency-key': 'sale-1' },
    });
    assert.equal(noRegister.status, 409);
    assert.equal(noRegister.json.code, 'cash_register_not_open');

    // Abertura + segundo caixa aberto na mesma filial = 409.
    const register = await call('POST', '/cash-registers', {
      token: tokenAttendant,
      body: { openingAmountCents: 10000 },
    });
    assert.equal(register.status, 201);
    assert.equal(register.json.balance_cents, 10000);
    const duplicateRegister = await call('POST', '/cash-registers', {
      token: tokenAttendant,
      body: { openingAmountCents: 0 },
    });
    assert.equal(duplicateRegister.status, 409);
    assert.equal(duplicateRegister.json.code, 'cash_register_already_open');

    // Venda: total 40000, a vista 25000 baixado, a prazo 15000 pendente.
    const sale = await call('POST', '/sales', {
      token: tokenAttendant,
      body: saleBody,
      headers: { 'idempotency-key': 'sale-1' },
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    assert.equal(sale.json.total_cents, 40000);
    assert.equal(sale.json.parts_total_cents, 20000);
    assert.equal(sale.json.services_total_cents, 20000);
    assert.equal(sale.json.cash_register_id, register.json.id);
    assert.equal(sale.json.idempotent_replay, false);
    assert.equal(sale.json.financial_entries.length, 3);
    const pending = sale.json.financial_entries.find((entry) => entry.status === 'pending');
    assert.equal(pending.amount_cents, 15000);
    assert.equal(pending.origin, 'sale');

    const stockAfterSale = await call('GET', `/catalog-items/${part.json.id}`, { token: tokenA });
    assert.equal(stockAfterSale.json.stock_quantity, 8);
    const registerAfterSale = await call('GET', `/cash-registers/${register.json.id}`, {
      token: tokenA,
    });
    assert.equal(registerAfterSale.json.balance_cents, 25000); // abertura + dinheiro

    // Replay: mesma venda, sem duplicar estoque/caixa/financeiro.
    const replay = await call('POST', '/sales', {
      token: tokenAttendant,
      body: saleBody,
      headers: { 'idempotency-key': 'sale-1' },
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.json.id, sale.json.id);
    assert.equal(replay.json.idempotent_replay, true);
    const stockAfterReplay = await call('GET', `/catalog-items/${part.json.id}`, { token: tokenA });
    assert.equal(stockAfterReplay.json.stock_quantity, 8);
    const entriesAfterReplay = await call(
      'GET',
      `/financial-entries?saleId=${sale.json.id}`,
      { token: tokenA },
    );
    assert.equal(entriesAfterReplay.json.length, 3);

    // Mesma chave, payload diferente = 409.
    const conflict = await call('POST', '/sales', {
      token: tokenAttendant,
      body: { ...saleBody, discountCents: 100 },
      headers: { 'idempotency-key': 'sale-1' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'idempotency_conflict');

    // Estoque insuficiente: 409 e rollback total (sem venda/caixa novos).
    const salesBefore = await call('GET', '/sales', { token: tokenA });
    const insufficient = await call('POST', '/sales', {
      token: tokenAttendant,
      body: {
        items: [{ catalogItemId: part.json.id, quantity: 999 }],
        payments: [{ method: 'cash', amountCents: 1000 }],
      },
      headers: { 'idempotency-key': 'sale-insufficient' },
    });
    assert.equal(insufficient.status, 409);
    assert.equal(insufficient.json.code, 'insufficient_stock');
    const salesAfter = await call('GET', '/sales', { token: tokenA });
    assert.equal(salesAfter.json.length, salesBefore.json.length);
    const registerAfterFail = await call('GET', `/cash-registers/${register.json.id}`, {
      token: tokenA,
    });
    assert.equal(registerAfterFail.json.balance_cents, 25000);

    // PATCH venda: attendant 403; manager edita desconto e ajusta a prazo.
    const attendantPatch = await call('PATCH', `/sales/${sale.json.id}`, {
      token: tokenAttendant,
      body: { discountCents: 5000 },
    });
    assert.equal(attendantPatch.status, 403);
    const patchedSale = await call('PATCH', `/sales/${sale.json.id}`, {
      token: tokenManager,
      body: { discountCents: 5000, notes: 'desconto autorizado' },
    });
    assert.equal(patchedSale.status, 200, JSON.stringify(patchedSale.json));
    assert.equal(patchedSale.json.total_cents, 35000);
    const pendingAfterPatch = patchedSale.json.financial_entries.find(
      (entry) => entry.category === 'venda_a_prazo',
    );
    assert.equal(pendingAfterPatch.amount_cents, 10000);
    assert.equal(pendingAfterPatch.status, 'pending');

    // Financeiro: baixa parcial -> partial, overpay 409, restante -> paid.
    const partialPay = await call('POST', `/financial-entries/${pending.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 4000 },
    });
    assert.equal(partialPay.status, 201);
    assert.equal(partialPay.json.status, 'partial');
    assert.equal(partialPay.json.balance_cents, 6000);
    const overpay = await call('POST', `/financial-entries/${pending.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 6001 },
    });
    assert.equal(overpay.status, 409);
    assert.equal(overpay.json.code, 'overpayment');
    const finalPay = await call('POST', `/financial-entries/${pending.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 6000 },
    });
    assert.equal(finalPay.json.status, 'paid');
    const payPaid = await call('POST', `/financial-entries/${pending.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 1 },
    });
    assert.equal(payPaid.status, 409);

    // Manual payable baixado em especie sai do caixa; canceled nao baixa.
    const payable = await call('POST', '/financial-entries', {
      token: tokenManager,
      body: { type: 'payable', description: 'Fornecedor', amountCents: 2000 },
    });
    assert.equal(payable.status, 201);
    assert.equal(payable.json.origin, 'manual');
    const payablePaid = await call('POST', `/financial-entries/${payable.json.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 2000, cashRegisterId: register.json.id },
    });
    assert.equal(payablePaid.json.status, 'paid');
    const canceled = await call('POST', '/financial-entries', {
      token: tokenManager,
      body: { type: 'receivable', description: 'Cancelada', amountCents: 1000 },
    });
    const cancelRes = await call('DELETE', `/financial-entries/${canceled.json.id}`, {
      token: tokenManager,
    });
    assert.equal(cancelRes.status, 204);
    const payCanceled = await call('POST', `/financial-entries/${canceled.json.id}/pay`, {
      token: tokenAttendant,
      body: { amountCents: 1000 },
    });
    assert.equal(payCanceled.status, 409);
    assert.equal(payCanceled.json.code, 'financial_entry_canceled');

    // Suprimento/sangria e fechamento: 10000+15000-2000+5000-3000 = 25000.
    const supply = await call('POST', `/cash-registers/${register.json.id}/supply`, {
      token: tokenAttendant,
      body: { amountCents: 5000 },
    });
    assert.equal(supply.json.balance_cents, 28000);
    const excessWithdrawal = await call(
      'POST',
      `/cash-registers/${register.json.id}/withdrawal`,
      { token: tokenAttendant, body: { amountCents: 999999 } },
    );
    assert.equal(excessWithdrawal.status, 409);
    assert.equal(excessWithdrawal.json.code, 'insufficient_cash');
    const withdrawal = await call('POST', `/cash-registers/${register.json.id}/withdrawal`, {
      token: tokenAttendant,
      body: { amountCents: 3000 },
    });
    assert.equal(withdrawal.json.balance_cents, 25000);

    const closed = await call('POST', `/cash-registers/${register.json.id}/close`, {
      token: tokenAttendant,
      body: { countedAmountCents: 24500 },
    });
    assert.equal(closed.status, 201, JSON.stringify(closed.json));
    assert.equal(closed.json.status, 'closed');
    assert.equal(closed.json.expected_amount_cents, 25000);
    assert.equal(closed.json.difference_cents, -500);

    // Caixa fechado nao aceita movimento nem venda.
    const supplyClosed = await call('POST', `/cash-registers/${register.json.id}/supply`, {
      token: tokenAttendant,
      body: { amountCents: 100 },
    });
    assert.equal(supplyClosed.status, 409);
    const saleClosed = await call('POST', '/sales', {
      token: tokenAttendant,
      body: {
        cashRegisterId: register.json.id,
        items: [{ catalogItemId: service.json.id, quantity: 1 }],
        payments: [{ method: 'pix', amountCents: 20000 }],
      },
      headers: { 'idempotency-key': 'sale-closed' },
    });
    assert.equal(saleClosed.status, 409);
    assert.equal(saleClosed.json.code, 'cash_register_closed');

    // PATCH caixa: attendant 403; manager corrige contado/abertura auditado.
    const attendantRegisterPatch = await call('PATCH', `/cash-registers/${register.json.id}`, {
      token: tokenAttendant,
      body: { countedAmountCents: 25000 },
    });
    assert.equal(attendantRegisterPatch.status, 403);
    const patchedRegister = await call('PATCH', `/cash-registers/${register.json.id}`, {
      token: tokenManager,
      body: { countedAmountCents: 25000, openingAmountCents: 11000 },
    });
    assert.equal(patchedRegister.status, 200, JSON.stringify(patchedRegister.json));
    assert.equal(patchedRegister.json.expected_amount_cents, 26000); // ajuste +1000
    assert.equal(patchedRegister.json.difference_cents, -1000);
    assert.ok(
      patchedRegister.json.movements.some(
        (movement) => movement.type === 'ajuste' && movement.amount_cents === 1000,
      ),
    );

    // Auditoria: PATCH de venda e caixa com before/after.
    const { rows: auditRows } = await admin.query(
      `select entity, before_state, after_state from audit_logs
       where tenant_id = $1 and action = 'update'
         and entity in ('sale', 'cash_register')
       order by created_at`,
      [seed.a.tenantId],
    );
    const saleAudit = auditRows.find((row) => row.entity === 'sale');
    assert.ok(saleAudit.before_state && saleAudit.after_state);
    assert.equal(Number(saleAudit.before_state.discount_cents), 0);
    assert.equal(Number(saleAudit.after_state.discount_cents), 5000);
    const registerAudit = auditRows.filter((row) => row.entity === 'cash_register').at(-1);
    assert.equal(Number(registerAudit.before_state.counted_amount_cents), 24500);
    assert.equal(Number(registerAudit.after_state.counted_amount_cents), 25000);

    // Importacao de OS: copia pecas/servicos/total e baixa estoque 1x.
    const register2 = await call('POST', '/cash-registers', {
      token: tokenAttendant,
      body: { openingAmountCents: 0 },
    });
    assert.equal(register2.status, 201);
    const order = await call('POST', '/service-orders', {
      token: tokenA,
      body: {
        customerId: customer.json.id,
        items: [
          { catalogItemId: part.json.id, quantity: 1 },
          { catalogItemId: service.json.id, quantity: 1 },
        ],
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    const osSale = await call('POST', '/sales', {
      token: tokenAttendant,
      body: {
        serviceOrderId: order.json.id,
        payments: [{ method: 'pix', amountCents: 30000 }],
      },
      headers: { 'idempotency-key': 'sale-os-1' },
    });
    assert.equal(osSale.status, 201, JSON.stringify(osSale.json));
    assert.equal(osSale.json.total_cents, 30000);
    assert.equal(osSale.json.parts_total_cents, 10000);
    assert.equal(osSale.json.services_total_cents, 20000);
    assert.equal(osSale.json.customer_id, customer.json.id);
    assert.equal(osSale.json.items.length, 2);
    const stockAfterOs = await call('GET', `/catalog-items/${part.json.id}`, { token: tokenA });
    assert.equal(stockAfterOs.json.stock_quantity, 7);
    const osAgain = await call('POST', '/sales', {
      token: tokenAttendant,
      body: {
        serviceOrderId: order.json.id,
        payments: [{ method: 'pix', amountCents: 30000 }],
      },
      headers: { 'idempotency-key': 'sale-os-2' },
    });
    assert.equal(osAgain.status, 409);
    assert.equal(osAgain.json.code, 'service_order_already_sold');

    // OS com baixa_os previa: importar nao baixa o estoque de novo.
    const order2 = await call('POST', '/service-orders', {
      token: tokenA,
      body: {
        customerId: customer.json.id,
        items: [{ catalogItemId: part.json.id, quantity: 1 }],
      },
    });
    assert.equal(order2.status, 201);
    const baixa = await call('POST', '/stock-movements', {
      token: tokenA,
      body: {
        catalogItemId: part.json.id,
        type: 'baixa_os',
        quantity: 1,
        referenceType: 'service_order',
        referenceId: order2.json.id,
      },
    });
    assert.equal(baixa.status, 201);
    const osSale2 = await call('POST', '/sales', {
      token: tokenAttendant,
      body: {
        serviceOrderId: order2.json.id,
        payments: [{ method: 'cash', amountCents: 10000 }],
      },
      headers: { 'idempotency-key': 'sale-os-3' },
    });
    assert.equal(osSale2.status, 201, JSON.stringify(osSale2.json));
    const stockFinal = await call('GET', `/catalog-items/${part.json.id}`, { token: tokenA });
    assert.equal(stockFinal.json.stock_quantity, 6); // so a baixa_os

    // RLS: tenant B nao enxerga caixa/venda/financeiro do A.
    const foreignSale = await call('GET', `/sales/${sale.json.id}`, { token: tokenB });
    assert.equal(foreignSale.status, 404);
    const foreignRegister = await call('GET', `/cash-registers/${register.json.id}`, {
      token: tokenB,
    });
    assert.equal(foreignRegister.status, 404);
    const foreignEntries = await call('GET', '/financial-entries', { token: tokenB });
    assert.equal(foreignEntries.json.length, 0);
  } finally {
    await app.close();
  }
});
