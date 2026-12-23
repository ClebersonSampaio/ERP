import * as SQLite from 'expo-sqlite';
import {
  newId,
  parseChecklist,
  serializeChecklist,
  type Asset,
  type ChecklistEntry,
  type Customer,
  type LocalAttachment,
  type OutboxMutation,
  type OutboxStatus,
  type OutboxType,
  type ServiceLocation,
  type ServiceOrder,
  type ServiceOrderStatus,
} from './types';

/**
 * Banco local offline-first (F7): cache de assets/service_orders/checklists
 * (+ customers/service_locations p/ rota e nomes), outbox_mutations e
 * local_attachments. Migrations versionadas via PRAGMA user_version,
 * idempotentes (CREATE ... IF NOT EXISTS).
 */

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY, qr_token TEXT, serial_number TEXT, customer_id TEXT,
    service_location_id TEXT, payload_json TEXT NOT NULL, cached_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS assets_qr_token_idx ON assets(qr_token) WHERE qr_token IS NOT NULL;
  CREATE INDEX IF NOT EXISTS assets_serial_idx ON assets(serial_number);
  CREATE INDEX IF NOT EXISTS assets_customer_idx ON assets(customer_id);
  CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY, name TEXT, payload_json TEXT NOT NULL, cached_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS service_locations (
    id TEXT PRIMARY KEY, customer_id TEXT, maps_url TEXT,
    payload_json TEXT NOT NULL, cached_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS service_locations_customer_idx ON service_locations(customer_id);
  CREATE TABLE IF NOT EXISTS service_orders (
    id TEXT PRIMARY KEY, server_id TEXT UNIQUE, code INTEGER, customer_id TEXT,
    asset_id TEXT, service_location_id TEXT, technician_id TEXT,
    status TEXT NOT NULL, checklist_json TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0,
    updated_local_at TEXT NOT NULL, cached_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS service_orders_asset_idx ON service_orders(asset_id);
  CREATE INDEX IF NOT EXISTS service_orders_customer_idx ON service_orders(customer_id);
  CREATE INDEX IF NOT EXISTS service_orders_status_idx ON service_orders(status);
  CREATE TABLE IF NOT EXISTS checklists (
    service_order_id TEXT PRIMARY KEY, items_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outbox_mutations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    client_mutation_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','syncing','synced','conflict')),
    attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT,
    result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outbox_status_seq_idx ON outbox_mutations(status, seq);
  CREATE INDEX IF NOT EXISTS outbox_entity_idx ON outbox_mutations(entity_id);
  CREATE TABLE IF NOT EXISTS local_attachments (
    id TEXT PRIMARY KEY, service_order_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('before','after','signature','document')),
    local_uri TEXT NOT NULL, file_name TEXT NOT NULL, content_type TEXT NOT NULL,
    size_bytes INTEGER,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','uploading','uploaded','conflict')),
    server_attachment_id TEXT, upload_url TEXT, upload_expires_at TEXT,
    client_mutation_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS local_attachments_order_idx ON local_attachments(service_order_id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `,
];

async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let version = row?.user_version ?? 0;
  while (version < MIGRATIONS.length) {
    const sql = MIGRATIONS[version];
    const next = version + 1;
    await db.withTransactionAsync(async () => {
      await db.execAsync(sql);
      await db.execAsync(`PRAGMA user_version = ${next}`);
    });
    version = next;
  }
  // Crash/fechamento no meio de um sync: volta p/ pending (payload intacto).
  const ts = new Date().toISOString();
  await db.runAsync(
    `UPDATE outbox_mutations SET status='pending', updated_at=? WHERE status='syncing'`,
    [ts],
  );
  await db.runAsync(
    `UPDATE local_attachments SET status='pending', updated_at=? WHERE status='uploading'`,
    [ts],
  );
}

export function openDatabase(): Promise<SQLite.SQLiteDatabase> {
  dbPromise ??= (async () => {
    const db = await SQLite.openDatabaseAsync('erp.db');
    await migrate(db);
    return db;
  })();
  return dbPromise;
}

const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value ?? null);
function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- meta
export async function getMeta(key: string): Promise<string | null> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ value: string | null }>(
    'SELECT value FROM meta WHERE key = ?',
    [key],
  );
  return row?.value ?? null;
}

export async function setMeta(key: string, value: string | null): Promise<void> {
  const db = await openDatabase();
  if (value === null) {
    await db.runAsync('DELETE FROM meta WHERE key = ?', [key]);
  } else {
    await db.runAsync(
      'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, value],
    );
  }
}

// ---------------------------------------------------------------- cache assets/customers/locations
export async function cacheAsset(asset: Asset): Promise<void> {
  const db = await openDatabase();
  await db.runAsync(
    `INSERT INTO assets(id, qr_token, serial_number, customer_id, service_location_id, payload_json, cached_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET qr_token=excluded.qr_token, serial_number=excluded.serial_number,
       customer_id=excluded.customer_id, service_location_id=excluded.service_location_id,
       payload_json=excluded.payload_json, cached_at=excluded.cached_at`,
    [asset.id, asset.qr_token, asset.serial_number, asset.customer_id,
      asset.service_location_id, json(asset), now()],
  );
}

export async function getAssetByQrToken(qrToken: string): Promise<Asset | null> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ payload_json: string }>(
    'SELECT payload_json FROM assets WHERE qr_token = ?',
    [qrToken.trim()],
  );
  return row ? parseJson<Asset | null>(row.payload_json, null) : null;
}

export async function getAssetById(id: string): Promise<Asset | null> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ payload_json: string }>(
    'SELECT payload_json FROM assets WHERE id = ?',
    [id],
  );
  return row ? parseJson<Asset | null>(row.payload_json, null) : null;
}

export async function listCachedAssets(): Promise<Asset[]> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<{ payload_json: string }>(
    'SELECT payload_json FROM assets ORDER BY cached_at DESC LIMIT 200',
  );
  return rows
    .map((r) => parseJson<Asset | null>(r.payload_json, null))
    .filter((a): a is Asset => !!a);
}

export async function cacheCustomer(customer: Customer): Promise<void> {
  const db = await openDatabase();
  await db.runAsync(
    `INSERT INTO customers(id, name, payload_json, cached_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, payload_json=excluded.payload_json,
       cached_at=excluded.cached_at`,
    [customer.id, customer.name, json(customer), now()],
  );
}

export async function getCustomer(id: string): Promise<Customer | null> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ payload_json: string }>(
    'SELECT payload_json FROM customers WHERE id = ?',
    [id],
  );
  return row ? parseJson<Customer | null>(row.payload_json, null) : null;
}

export async function cacheLocation(location: ServiceLocation): Promise<void> {
  const db = await openDatabase();
  await db.runAsync(
    `INSERT INTO service_locations(id, customer_id, maps_url, payload_json, cached_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET customer_id=excluded.customer_id, maps_url=excluded.maps_url,
       payload_json=excluded.payload_json, cached_at=excluded.cached_at`,
    [location.id, location.customer_id, location.maps_url, json(location), now()],
  );
}

export async function getLocation(id: string | null): Promise<ServiceLocation | null> {
  if (!id) return null;
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ payload_json: string }>(
    'SELECT payload_json FROM service_locations WHERE id = ?',
    [id],
  );
  return row ? parseJson<ServiceLocation | null>(row.payload_json, null) : null;
}

export async function listLocationsForCustomer(customerId: string): Promise<ServiceLocation[]> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<{ payload_json: string }>(
    'SELECT payload_json FROM service_locations WHERE customer_id = ?',
    [customerId],
  );
  return rows
    .map((r) => parseJson<ServiceLocation | null>(r.payload_json, null))
    .filter((l): l is ServiceLocation => !!l);
}

// ---------------------------------------------------------------- service_orders + checklists
interface OrderRow {
  id: string;
  server_id: string | null;
  checklist_json: string;
  payload_json: string;
  dirty: number;
}

function rowToOrder(row: OrderRow): ServiceOrder {
  const order = parseJson<Record<string, unknown>>(row.payload_json, {}) as unknown as ServiceOrder;
  return {
    ...order,
    id: row.id,
    server_id: row.server_id,
    checklist: parseJson(row.checklist_json, order.checklist ?? []),
    dirty: row.dirty === 1,
  };
}

/** Normaliza uma linha da API (snake_case) p/ o cache local. */
export function orderFromApi(raw: Record<string, unknown>): ServiceOrder {
  const str = (key: string): string | null =>
    typeof raw[key] === 'string' ? (raw[key] as string) : null;
  const num = (key: string): number | null =>
    raw[key] === null || raw[key] === undefined ? null : Number(raw[key]);
  return {
    id: String(raw.id),
    server_id: String(raw.id),
    code: num('code'),
    customer_id: String(raw.customer_id ?? ''),
    service_location_id: str('service_location_id'),
    asset_id: str('asset_id'),
    technician_id: str('technician_id'),
    parent_service_order_id: str('parent_service_order_id'),
    status: (str('status') ?? 'aberta') as ServiceOrderStatus,
    priority: str('priority') ?? 'normal',
    reported_issue: str('reported_issue'),
    found_issue: str('found_issue'),
    technical_report: str('technical_report'),
    checklist: raw.checklist ?? [],
    warranty_days: num('warranty_days') ?? 90,
    warranty_until: str('warranty_until'),
    approved_by_name: str('approved_by_name'),
    approved_at: str('approved_at'),
    total_cents: num('total_cents'),
    customer_name: str('customer_name'),
    asset_serial_number: str('asset_serial_number'),
    asset_brand: str('asset_brand'),
    asset_model: str('asset_model'),
    technician_name: str('technician_name'),
    opened_at: str('opened_at'),
    completed_at: str('completed_at'),
    created_at: str('created_at'),
    updated_at: str('updated_at'),
    dirty: false,
    warranty_alert: (raw.warranty_alert as ServiceOrder['warranty_alert']) ?? null,
  };
}

async function upsertOrderTx(
  db: SQLite.SQLiteDatabase,
  order: ServiceOrder,
  dirty: boolean,
): Promise<void> {
  const checklistJson = json(serializeChecklist(parseChecklist(order.checklist)));
  await db.runAsync(
    `INSERT INTO service_orders(id, server_id, code, customer_id, asset_id,
       service_location_id, technician_id, status, checklist_json, payload_json,
       dirty, updated_local_at, cached_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET server_id=excluded.server_id, code=excluded.code,
       customer_id=excluded.customer_id, asset_id=excluded.asset_id,
       service_location_id=excluded.service_location_id, technician_id=excluded.technician_id,
       status=excluded.status, checklist_json=excluded.checklist_json,
       payload_json=excluded.payload_json, dirty=excluded.dirty,
       updated_local_at=excluded.updated_local_at, cached_at=excluded.cached_at`,
    [order.id, order.server_id, order.code, order.customer_id, order.asset_id,
      order.service_location_id, order.technician_id, order.status, checklistJson,
      json({ ...order, dirty }), dirty ? 1 : 0, now(), now()],
  );
  await db.runAsync(
    `INSERT INTO checklists(service_order_id, items_json, updated_at) VALUES(?, ?, ?)
     ON CONFLICT(service_order_id) DO UPDATE SET items_json=excluded.items_json,
       updated_at=excluded.updated_at`,
    [order.id, checklistJson, now()],
  );
}

/** OS do servidor; não sobrescreve edição local suja (dirty) — quem resolve é o outbox. */
export async function cacheServerOrder(raw: Record<string, unknown>): Promise<ServiceOrder> {
  const db = await openDatabase();
  const incoming = orderFromApi(raw);
  const existing = await getOrderByRef(incoming.id);
  if (existing?.dirty) return existing;
  // OS criada offline já ligada ao servidor: atualiza a linha local, não duplica.
  const local = existing ?? (await getOrderByRef(incoming.server_id as string));
  const toSave = local ? { ...incoming, id: local.id } : incoming;
  await db.withTransactionAsync(async () => {
    await upsertOrderTx(db, toSave, false);
  });
  return toSave;
}

export async function getOrderByRef(ref: string): Promise<ServiceOrder | null> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<OrderRow>(
    'SELECT id, server_id, checklist_json, payload_json, dirty FROM service_orders WHERE id = ? OR server_id = ?',
    [ref, ref],
  );
  return row ? rowToOrder(row) : null;
}

export async function listOrders(): Promise<ServiceOrder[]> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<OrderRow>(
    `SELECT id, server_id, checklist_json, payload_json, dirty FROM service_orders
     ORDER BY dirty DESC, updated_local_at DESC LIMIT 200`,
  );
  return rows.map(rowToOrder);
}

export async function listOrdersForAsset(assetId: string): Promise<ServiceOrder[]> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<OrderRow>(
    `SELECT id, server_id, checklist_json, payload_json, dirty FROM service_orders
     WHERE asset_id = ? ORDER BY updated_local_at DESC LIMIT 50`,
    [assetId],
  );
  return rows.map(rowToOrder);
}

export async function getChecklist(orderId: string): Promise<ChecklistEntry[]> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ items_json: string }>(
    'SELECT items_json FROM checklists WHERE service_order_id = ?',
    [orderId],
  );
  return row ? parseChecklist(parseJson(row.items_json, [])) : [];
}

// ---------------------------------------------------------------- outbox
interface OutboxRow {
  seq: number;
  client_mutation_id: string;
  type: OutboxType;
  entity_id: string;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

const rowToMutation = (row: OutboxRow): OutboxMutation => ({
  client_mutation_id: row.client_mutation_id,
  seq: row.seq,
  type: row.type,
  entity_id: row.entity_id,
  payload: parseJson(row.payload_json, {}),
  status: row.status,
  attempts: row.attempts,
  next_retry_at: row.next_retry_at,
  last_error: row.last_error,
  result: parseJson(row.result_json, null),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

async function enqueueTx(
  db: SQLite.SQLiteDatabase,
  type: OutboxType,
  entityId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const clientMutationId = newId();
  await db.runAsync(
    `INSERT INTO outbox_mutations(client_mutation_id, type, entity_id, payload_json,
       status, attempts, created_at, updated_at)
     VALUES(?, ?, ?, ?, 'pending', 0, ?, ?)`,
    [clientMutationId, type, entityId, json(payload), now(), now()],
  );
  return clientMutationId;
}

export async function listOutbox(): Promise<OutboxMutation[]> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<OutboxRow>(
    'SELECT * FROM outbox_mutations ORDER BY seq ASC LIMIT 500',
  );
  return rows.map(rowToMutation);
}

export async function outboxCounts(): Promise<Record<OutboxStatus, number>> {
  const db = await openDatabase();
  const rows = await db.getAllAsync<{ status: OutboxStatus; total: number }>(
    'SELECT status, COUNT(*) AS total FROM outbox_mutations GROUP BY status',
  );
  const counts: Record<OutboxStatus, number> = { pending: 0, syncing: 0, synced: 0, conflict: 0 };
  for (const row of rows) counts[row.status] = Number(row.total);
  return counts;
}

export async function updateMutation(
  clientMutationId: string,
  patch: Partial<{
    status: OutboxStatus;
    attempts: number;
    next_retry_at: string | null;
    last_error: string | null;
    result: Record<string, unknown> | null;
  }>,
): Promise<void> {
  const db = await openDatabase();
  const sets: string[] = ['updated_at = ?'];
  const params: Array<string | number | null> = [now()];
  if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
  if (patch.attempts !== undefined) { sets.push('attempts = ?'); params.push(patch.attempts); }
  if (patch.next_retry_at !== undefined) {
    sets.push('next_retry_at = ?'); params.push(patch.next_retry_at);
  }
  if (patch.last_error !== undefined) { sets.push('last_error = ?'); params.push(patch.last_error); }
  if (patch.result !== undefined) {
    sets.push('result_json = ?'); params.push(patch.result ? json(patch.result) : null);
  }
  params.push(clientMutationId);
  await db.runAsync(
    `UPDATE outbox_mutations SET ${sets.join(', ')} WHERE client_mutation_id = ?`,
    params,
  );
}

/** Reenviar (manual): volta p/ pending zerando tentativas/backoff. */
export async function requeueMutation(clientMutationId: string): Promise<void> {
  await updateMutation(clientMutationId, {
    status: 'pending', attempts: 0, next_retry_at: null, last_error: null,
  });
  const db = await openDatabase();
  await db.runAsync(
    `UPDATE local_attachments SET status='pending', updated_at=?
     WHERE client_mutation_id = ? AND status = 'conflict'`,
    [now(), clientMutationId],
  );
}

// ---------------------------------------------------------------- mutations locais (cache + outbox, mesma transação)
export interface NewOrderInput {
  customerId: string;
  customerName: string | null;
  assetId: string | null;
  assetSerial: string | null;
  serviceLocationId: string | null;
  technicianId: string | null;
  priority: string;
  reportedIssue: string | null;
  checklist: ChecklistEntry[];
}

export async function createLocalOrder(input: NewOrderInput): Promise<ServiceOrder> {
  const db = await openDatabase();
  const localId = newId();
  const order: ServiceOrder = {
    id: localId, server_id: null, code: null, customer_id: input.customerId,
    service_location_id: input.serviceLocationId, asset_id: input.assetId,
    technician_id: input.technicianId, parent_service_order_id: null,
    status: 'aberta', priority: input.priority, reported_issue: input.reportedIssue,
    found_issue: null, technical_report: null,
    checklist: serializeChecklist(input.checklist), warranty_days: 90,
    warranty_until: null, approved_by_name: null, approved_at: null, total_cents: null,
    customer_name: input.customerName, asset_serial_number: input.assetSerial,
    asset_brand: null, asset_model: null, technician_name: null,
    opened_at: now(), completed_at: null, created_at: now(), updated_at: now(),
    dirty: true, warranty_alert: null,
  };
  await db.withTransactionAsync(async () => {
    await upsertOrderTx(db, order, true);
    await enqueueTx(db, 'service_order_create', localId, {
      localId,
      body: {
        customerId: input.customerId, assetId: input.assetId,
        serviceLocationId: input.serviceLocationId, technicianId: input.technicianId,
        priority: input.priority, reportedIssue: input.reportedIssue,
        checklist: serializeChecklist(input.checklist), warrantyDays: 90,
      },
    });
  });
  return order;
}

export interface OrderEditInput {
  reportedIssue: string | null;
  foundIssue: string | null;
  technicalReport: string | null;
  checklist: ChecklistEntry[];
  serviceLocationId: string | null;
}

function applyEdit(order: ServiceOrder, input: OrderEditInput): ServiceOrder {
  return {
    ...order,
    reported_issue: input.reportedIssue,
    found_issue: input.foundIssue,
    technical_report: input.technicalReport,
    checklist: serializeChecklist(input.checklist),
    service_location_id: input.serviceLocationId,
    updated_at: now(),
    dirty: true,
  };
}

/** Edição offline: grava cache+checklist e enfileira PATCH na mesma transação. */
export async function saveLocalOrderEdit(
  order: ServiceOrder,
  input: OrderEditInput,
): Promise<ServiceOrder> {
  const db = await openDatabase();
  const updated = applyEdit(order, input);
  await db.withTransactionAsync(async () => {
    await upsertOrderTx(db, updated, true);
    await enqueueTx(db, 'service_order_update', order.id, {
      orderRef: order.id,
      body: {
        reportedIssue: input.reportedIssue, foundIssue: input.foundIssue,
        technicalReport: input.technicalReport,
        checklist: serializeChecklist(input.checklist),
        serviceLocationId: input.serviceLocationId,
      },
    });
  });
  return updated;
}

export async function saveLocalOrderStatus(
  order: ServiceOrder,
  status: ServiceOrderStatus,
  input: OrderEditInput,
): Promise<ServiceOrder> {
  const db = await openDatabase();
  const updated = { ...applyEdit(order, input), status };
  const editChanged =
    order.reported_issue !== input.reportedIssue ||
    order.found_issue !== input.foundIssue ||
    order.technical_report !== input.technicalReport ||
    order.service_location_id !== input.serviceLocationId ||
    JSON.stringify(serializeChecklist(parseChecklist(order.checklist))) !==
      JSON.stringify(serializeChecklist(input.checklist));
  await db.withTransactionAsync(async () => {
    await upsertOrderTx(db, updated, true);
    // Se a edição (checklist/parecer/local) mudou junto, ela sobe antes do status.
    // Sem mudança, não enfileira PATCH (ex.: reabrir cancelada falharia no assertOpen).
    if (editChanged) await enqueueTx(db, 'service_order_update', order.id, {
      orderRef: order.id,
      body: {
        reportedIssue: input.reportedIssue, foundIssue: input.foundIssue,
        technicalReport: input.technicalReport,
        checklist: serializeChecklist(input.checklist),
        serviceLocationId: input.serviceLocationId,
      },
    });
    await enqueueTx(db, 'service_order_status', order.id, {
      orderRef: order.id,
      body: {
        status, foundIssue: input.foundIssue, technicalReport: input.technicalReport,
        checklist: serializeChecklist(input.checklist),
      },
    });
  });
  return updated;
}

/** Após POST /service-orders: liga id local ao do servidor sem perder anexos/outbox. */
export async function linkLocalOrderToServer(
  localId: string,
  rawServerOrder: Record<string, unknown>,
): Promise<void> {
  const db = await openDatabase();
  const server = orderFromApi(rawServerOrder);
  const local = await getOrderByRef(localId);
  const pending = await db.getFirstAsync<{ total: number }>(
    `SELECT COUNT(*) AS total FROM outbox_mutations
     WHERE entity_id = ? AND status IN ('pending','syncing','conflict')
       AND type <> 'service_order_create'`,
    [localId],
  );
  const stillDirty = (pending?.total ?? 0) > 0;
  const merged: ServiceOrder = {
    ...server,
    id: localId,
    server_id: server.id,
    ...(stillDirty && local
      ? {
          status: local.status, reported_issue: local.reported_issue,
          found_issue: local.found_issue, technical_report: local.technical_report,
          checklist: local.checklist, service_location_id: local.service_location_id,
        }
      : {}),
    dirty: stillDirty,
  };
  await db.withTransactionAsync(async () => {
    await upsertOrderTx(db, merged, stillDirty);
  });
}

/** dirty só limpa quando não resta mutation pendente/syncing/conflito da OS. */
export async function refreshOrderDirty(orderRef: string): Promise<void> {
  const db = await openDatabase();
  const row = await db.getFirstAsync<{ total: number }>(
    `SELECT COUNT(*) AS total FROM outbox_mutations
     WHERE entity_id = ? AND status IN ('pending','syncing','conflict')`,
    [orderRef],
  );
  await db.runAsync('UPDATE service_orders SET dirty = ? WHERE id = ?', [
    (row?.total ?? 0) > 0 ? 1 : 0,
    orderRef,
  ]);
}

// ---------------------------------------------------------------- local_attachments
export async function addLocalAttachment(input: {
  serviceOrderId: string;
  kind: LocalAttachment['kind'];
  localUri: string;
  fileName: string;
  contentType: string;
  sizeBytes: number | null;
}): Promise<LocalAttachment> {
  const db = await openDatabase();
  const id = newId();
  await db.withTransactionAsync(async () => {
    const clientMutationId = await enqueueTx(db, 'attachment_upload', input.serviceOrderId, {
      orderRef: input.serviceOrderId, localAttachmentId: id,
      kind: input.kind, fileName: input.fileName,
    });
    await db.runAsync(
      `INSERT INTO local_attachments(id, service_order_id, kind, local_uri, file_name,
         content_type, size_bytes, status, client_mutation_id, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [id, input.serviceOrderId, input.kind, input.localUri, input.fileName,
        input.contentType, input.sizeBytes, clientMutationId, now(), now()],
    );
    await db.runAsync('UPDATE service_orders SET dirty = 1 WHERE id = ?', [input.serviceOrderId]);
  });
  const created = await getLocalAttachment(id);
  if (!created) throw new Error('falha ao registrar anexo local');
  return created;
}

export async function getLocalAttachment(id: string): Promise<LocalAttachment | null> {
  const db = await openDatabase();
  return db.getFirstAsync<LocalAttachment>('SELECT * FROM local_attachments WHERE id = ?', [id]);
}

export async function listLocalAttachments(orderId: string): Promise<LocalAttachment[]> {
  const db = await openDatabase();
  return db.getAllAsync<LocalAttachment>(
    'SELECT * FROM local_attachments WHERE service_order_id = ? ORDER BY created_at ASC',
    [orderId],
  );
}

export async function updateLocalAttachment(
  id: string,
  patch: Partial<{
    status: LocalAttachment['status'];
    server_attachment_id: string | null;
    upload_url: string | null;
    upload_expires_at: string | null;
  }>,
): Promise<void> {
  const db = await openDatabase();
  const sets: string[] = ['updated_at = ?'];
  const params: Array<string | null> = [now()];
  const keys = ['status', 'server_attachment_id', 'upload_url', 'upload_expires_at'] as const;
  for (const key of keys) {
    if (patch[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(patch[key] ?? null);
    }
  }
  params.push(id);
  await db.runAsync(`UPDATE local_attachments SET ${sets.join(', ')} WHERE id = ?`, params);
}

/** Mantém só os N enviados mais recentes no histórico local. */
export async function pruneSyncedMutations(keep = 200): Promise<void> {
  const db = await openDatabase();
  await db.runAsync(
    `DELETE FROM outbox_mutations WHERE status = 'synced' AND seq NOT IN
       (SELECT seq FROM outbox_mutations WHERE status = 'synced' ORDER BY seq DESC LIMIT ?)`,
    [keep],
  );
}
