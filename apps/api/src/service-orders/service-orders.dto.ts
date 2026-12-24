import { BadRequestException } from '@nestjs/common';
import {
  assertUuid,
  normalizeSerial,
  optEnum,
  optInt,
  optNumber,
  optString,
  reqString,
  type JsonBody,
} from '../common/validation';
import {
  APPROVAL_CHANNELS,
  ATTACHMENT_KINDS,
  SERVICE_ORDER_PRIORITIES,
  SERVICE_ORDER_STATUSES,
  type ApprovalChannel,
  type AttachmentKind,
  type ServiceOrderPriority,
  type ServiceOrderStatus,
} from './service-orders.domain';

/** DTOs da F4 (validacao propria, sem class-validator — mesmo estilo F2/F3). */

export interface ServiceOrderItemDto {
  catalogItemId: string | null;
  type?: 'product' | 'service';
  description?: string;
  quantity: number;
  unitPriceCents?: number;
  unitCostCents?: number;
  discountCents: number;
}

export interface CreateServiceOrderDto {
  customerId: string | null;
  /** Busca reversa: abre a OS autopreenchendo equipamento e cliente. */
  serialNumber: string | null;
  assetId: string | null;
  serviceLocationId: string | null;
  technicianId: string | null;
  branchId: string | null;
  parentServiceOrderId: string | null;
  priority: ServiceOrderPriority | undefined;
  reportedIssue: string | null;
  foundIssue: string | null;
  technicalReport: string | null;
  /** Ausentes = defaults do tenant (F12 tenant_settings) na abertura. */
  checklist: unknown;
  warrantyDays: number | undefined;
  commissionRateBps: number | undefined;
  items: ServiceOrderItemDto[];
}

export interface UpdateServiceOrderDto {
  fields: Record<string, unknown>;
  /** Presente = substitui todos os itens (totais recalculados). */
  items?: ServiceOrderItemDto[];
}

export interface UpdateStatusDto {
  status: ServiceOrderStatus;
  foundIssue?: string | null;
  technicalReport?: string | null;
  checklist?: unknown;
  warrantyDays?: number;
}

export interface ApproveServiceOrderDto {
  approvedByName: string;
  approvalChannel: ApprovalChannel;
}

export interface PresignUploadDto {
  kind: AttachmentKind;
  fileName: string;
  contentType: string;
  sizeBytes: number | null;
}

function optUuid(body: JsonBody, field: string): string | null | undefined {
  const value = optString(body, field, 36);
  if (value === undefined) return undefined;
  return value === null ? null : assertUuid(value, field);
}

function nonNull<T>(value: T | null | undefined, field: string): T | undefined {
  if (value === null) throw new BadRequestException(`${field} must not be null`);
  return value;
}

/** Checklist livre (array de itens ou objeto), limitado p/ nao virar deposito. */
export function parseChecklist(body: JsonBody): unknown {
  if (!('checklist' in body)) return undefined;
  const value = body.checklist;
  if (value === null) return [];
  if (typeof value !== 'object') {
    throw new BadRequestException('checklist must be an array or object');
  }
  if (JSON.stringify(value).length > 20000) {
    throw new BadRequestException('checklist is too large');
  }
  return value;
}

export function parseItem(raw: unknown): ServiceOrderItemDto {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('each item must be a JSON object');
  }
  const body = raw as JsonBody;
  const quantity = optNumber(body, 'quantity', 0, 1e9);
  if (quantity === undefined || quantity === null || quantity <= 0) {
    throw new BadRequestException('item quantity is required and must be > 0');
  }
  if (Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-6) {
    throw new BadRequestException('item quantity must have at most 3 decimal places');
  }
  const catalogItemId = optUuid(body, 'catalogItemId') ?? null;
  const type = optEnum(body, 'type', ['product', 'service'] as const);
  const description = optString(body, 'description', 255) ?? undefined;
  if (!catalogItemId && !type) {
    throw new BadRequestException('item requires catalogItemId or type (product | service)');
  }
  if (!catalogItemId && !description) {
    throw new BadRequestException('item without catalogItemId requires description');
  }
  return {
    catalogItemId,
    type,
    description,
    quantity: Math.round(quantity * 1000) / 1000,
    unitPriceCents: nonNull(optInt(body, 'unitPriceCents', 0), 'unitPriceCents'),
    unitCostCents: nonNull(optInt(body, 'unitCostCents', 0), 'unitCostCents'),
    discountCents: nonNull(optInt(body, 'discountCents', 0), 'discountCents') ?? 0,
  };
}

export function parseItems(body: JsonBody): ServiceOrderItemDto[] | undefined {
  if (!('items' in body)) return undefined;
  if (!Array.isArray(body.items)) throw new BadRequestException('items must be an array');
  if (body.items.length > 200) throw new BadRequestException('items must have at most 200 entries');
  return body.items.map(parseItem);
}

export function parseCreateServiceOrder(body: JsonBody): CreateServiceOrderDto {
  const customerId = optUuid(body, 'customerId') ?? null;
  const serialRaw = optString(body, 'serialNumber', 140) ?? null;
  if (!customerId && !serialRaw) {
    throw new BadRequestException('customerId or serialNumber is required');
  }
  return {
    customerId,
    serialNumber: serialRaw ? normalizeSerial(serialRaw) : null,
    assetId: optUuid(body, 'assetId') ?? null,
    serviceLocationId: optUuid(body, 'serviceLocationId') ?? null,
    technicianId: optUuid(body, 'technicianId') ?? null,
    branchId: optUuid(body, 'branchId') ?? null,
    parentServiceOrderId: optUuid(body, 'parentServiceOrderId') ?? null,
    priority: optEnum(body, 'priority', SERVICE_ORDER_PRIORITIES),
    reportedIssue: optString(body, 'reportedIssue', 5000) ?? null,
    foundIssue: optString(body, 'foundIssue', 5000) ?? null,
    technicalReport: optString(body, 'technicalReport', 10000) ?? null,
    checklist: parseChecklist(body),
    warrantyDays: nonNull(optInt(body, 'warrantyDays', 0, 3650), 'warrantyDays'),
    commissionRateBps: nonNull(
      optInt(body, 'commissionRateBps', 0, 10000),
      'commissionRateBps',
    ),
    items: parseItems(body) ?? [],
  };
}

export function parseUpdateServiceOrder(body: JsonBody): UpdateServiceOrderDto {
  const fields: Record<string, unknown> = {};
  const uuidFields: Array<[string, string]> = [
    ['customerId', 'customer_id'],
    ['assetId', 'asset_id'],
    ['serviceLocationId', 'service_location_id'],
    ['technicianId', 'technician_id'],
    ['branchId', 'branch_id'],
    ['parentServiceOrderId', 'parent_service_order_id'],
  ];
  for (const [input, column] of uuidFields) {
    const value = optUuid(body, input);
    if (value !== undefined) fields[column] = value;
  }
  if (fields.customer_id === null) {
    throw new BadRequestException('customerId must not be null');
  }
  const priority = optEnum(body, 'priority', SERVICE_ORDER_PRIORITIES);
  if (priority !== undefined) fields.priority = priority;
  const textFields: Array<[string, string, number]> = [
    ['reportedIssue', 'reported_issue', 5000],
    ['foundIssue', 'found_issue', 5000],
    ['technicalReport', 'technical_report', 10000],
  ];
  for (const [input, column, max] of textFields) {
    const value = optString(body, input, max);
    if (value !== undefined) fields[column] = value;
  }
  const checklist = parseChecklist(body);
  if (checklist !== undefined) fields.checklist = JSON.stringify(checklist);
  const warrantyDays = nonNull(optInt(body, 'warrantyDays', 0, 3650), 'warrantyDays');
  if (warrantyDays !== undefined) fields.warranty_days = warrantyDays;
  const commissionRateBps = nonNull(
    optInt(body, 'commissionRateBps', 0, 10000),
    'commissionRateBps',
  );
  if (commissionRateBps !== undefined) fields.commission_rate_bps = commissionRateBps;
  return { fields, items: parseItems(body) };
}

export function parseUpdateStatus(body: JsonBody): UpdateStatusDto {
  const status = optEnum(body, 'status', SERVICE_ORDER_STATUSES);
  if (!status) {
    throw new BadRequestException(`status must be one of: ${SERVICE_ORDER_STATUSES.join(', ')}`);
  }
  return {
    status,
    foundIssue: optString(body, 'foundIssue', 5000),
    technicalReport: optString(body, 'technicalReport', 10000),
    checklist: parseChecklist(body),
    warrantyDays: nonNull(optInt(body, 'warrantyDays', 0, 3650), 'warrantyDays'),
  };
}

export function parseApprove(body: JsonBody): ApproveServiceOrderDto {
  const approvalChannel = optEnum(body, 'approvalChannel', APPROVAL_CHANNELS);
  if (!approvalChannel) {
    throw new BadRequestException(
      `approvalChannel must be one of: ${APPROVAL_CHANNELS.join(', ')}`,
    );
  }
  return {
    approvedByName: reqString(body, 'approvedByName'),
    approvalChannel,
  };
}

const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

export function parsePresignUpload(body: JsonBody): PresignUploadDto {
  const kind = optEnum(body, 'kind', ATTACHMENT_KINDS);
  if (!kind) {
    throw new BadRequestException(`kind must be one of: ${ATTACHMENT_KINDS.join(', ')}`);
  }
  const contentType = reqString(body, 'contentType', 120);
  if (!CONTENT_TYPE_RE.test(contentType)) {
    throw new BadRequestException('contentType must be a MIME type');
  }
  if ((kind === 'before' || kind === 'after' || kind === 'signature')
      && !contentType.startsWith('image/')) {
    throw new BadRequestException(`${kind} attachments must be images`);
  }
  return {
    kind,
    fileName: reqString(body, 'fileName', 255),
    contentType,
    sizeBytes: nonNull(optInt(body, 'sizeBytes', 0, 100 * 1024 * 1024), 'sizeBytes') ?? null,
  };
}
