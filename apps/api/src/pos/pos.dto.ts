import { BadRequestException } from '@nestjs/common';
import {
  assertUuid,
  optDate,
  optEnum,
  optInt,
  optString,
  type JsonBody,
} from '../common/validation';
import { parseItems, type ServiceOrderItemDto } from '../service-orders/service-orders.dto';

/** DTOs da F5 (validacao propria, sem class-validator — mesmo estilo F2-F4). */

export const PAYMENT_METHODS = [
  'cash',
  'pix',
  'card_credit',
  'card_debit',
  'bank_transfer',
  'boleto',
  'other',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** A vista: gera receivable ja baixado. boleto = a prazo (pendente). */
export const SETTLED_METHODS: readonly PaymentMethod[] = [
  'cash',
  'pix',
  'card_credit',
  'card_debit',
  'bank_transfer',
  'other',
];

export interface SalePaymentDto {
  method: PaymentMethod;
  amountCents: number;
  installments: number;
  dueDate: string | null;
}

export interface CreateSaleDto {
  cashRegisterId: string | null;
  branchId: string | null;
  customerId: string | null;
  serviceOrderId: string | null;
  items: ServiceOrderItemDto[];
  payments: SalePaymentDto[];
  discountCents: number;
  /** Vencimento do saldo a prazo (total - pagamentos); default +30 dias. */
  receivableDueDate: string | null;
  notes: string | null;
}

export interface UpdateSaleDto {
  fields: Record<string, unknown>;
  discountCents?: number;
}

export interface OpenCashRegisterDto {
  branchId: string | null;
  openingAmountCents: number;
  notes: string | null;
}

export interface CashMovementDto {
  amountCents: number;
  notes: string | null;
}

export interface CloseCashRegisterDto {
  countedAmountCents: number;
  notes: string | null;
}

export interface UpdateCashRegisterDto {
  notes?: string | null;
  openingAmountCents?: number;
  countedAmountCents?: number;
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

function reqCents(body: JsonBody, field: string, min: number): number {
  const value = nonNull(optInt(body, field, min), field);
  if (value === undefined) throw new BadRequestException(`${field} is required`);
  return value;
}

export function parseOpenCashRegister(body: JsonBody): OpenCashRegisterDto {
  return {
    branchId: optUuid(body, 'branchId') ?? null,
    openingAmountCents: nonNull(optInt(body, 'openingAmountCents', 0), 'openingAmountCents') ?? 0,
    notes: optString(body, 'notes', 1000) ?? null,
  };
}

export function parseCashMovement(body: JsonBody): CashMovementDto {
  return {
    amountCents: reqCents(body, 'amountCents', 1),
    notes: optString(body, 'notes', 1000) ?? null,
  };
}

export function parseCloseCashRegister(body: JsonBody): CloseCashRegisterDto {
  return {
    countedAmountCents: reqCents(body, 'countedAmountCents', 0),
    notes: optString(body, 'notes', 1000) ?? null,
  };
}

/** PATCH auditado do caixa: so campos que nao quebram o livro-razao. */
export function parseUpdateCashRegister(body: JsonBody): UpdateCashRegisterDto {
  const dto: UpdateCashRegisterDto = {};
  const notes = optString(body, 'notes', 1000);
  if (notes !== undefined) dto.notes = notes;
  const opening = nonNull(optInt(body, 'openingAmountCents', 0), 'openingAmountCents');
  if (opening !== undefined) dto.openingAmountCents = opening;
  const counted = nonNull(optInt(body, 'countedAmountCents', 0), 'countedAmountCents');
  if (counted !== undefined) dto.countedAmountCents = counted;
  if (!Object.keys(dto).length) throw new BadRequestException('no fields to update');
  return dto;
}

function parsePayment(raw: unknown): SalePaymentDto {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('each payment must be a JSON object');
  }
  const body = raw as JsonBody;
  const method = optEnum(body, 'method', PAYMENT_METHODS);
  if (!method) {
    throw new BadRequestException(`payment method must be one of: ${PAYMENT_METHODS.join(', ')}`);
  }
  return {
    method,
    amountCents: reqCents(body, 'amountCents', 1),
    installments: nonNull(optInt(body, 'installments', 1, 48), 'installments') ?? 1,
    dueDate: optDate(body, 'dueDate') ?? null,
  };
}

export function parseCreateSale(body: JsonBody): CreateSaleDto {
  const serviceOrderId = optUuid(body, 'serviceOrderId') ?? null;
  const items = parseItems(body) ?? [];
  if (serviceOrderId && items.length) {
    throw new BadRequestException('items must be omitted when importing serviceOrderId');
  }
  if (!serviceOrderId && !items.length) {
    throw new BadRequestException('items or serviceOrderId is required');
  }
  let payments: SalePaymentDto[] = [];
  if ('payments' in body) {
    if (!Array.isArray(body.payments)) {
      throw new BadRequestException('payments must be an array');
    }
    if (body.payments.length > 20) {
      throw new BadRequestException('payments must have at most 20 entries');
    }
    payments = body.payments.map(parsePayment);
  }
  return {
    cashRegisterId: optUuid(body, 'cashRegisterId') ?? null,
    branchId: optUuid(body, 'branchId') ?? null,
    customerId: optUuid(body, 'customerId') ?? null,
    serviceOrderId,
    items,
    payments,
    discountCents: nonNull(optInt(body, 'discountCents', 0), 'discountCents') ?? 0,
    receivableDueDate: optDate(body, 'receivableDueDate') ?? null,
    notes: optString(body, 'notes', 1000) ?? null,
  };
}

/**
 * PATCH auditado da venda: customer/notes livres; discountCents recalcula o
 * total e ajusta o receivable pendente na mesma transacao (controller).
 * Itens/pagamentos nao sao editaveis (estoque/caixa ja movimentados).
 */
export function parseUpdateSale(body: JsonBody): UpdateSaleDto {
  const fields: Record<string, unknown> = {};
  const customerId = optUuid(body, 'customerId');
  if (customerId !== undefined) fields.customer_id = customerId;
  const notes = optString(body, 'notes', 1000);
  if (notes !== undefined) fields.notes = notes;
  const discountCents = nonNull(optInt(body, 'discountCents', 0), 'discountCents');
  if (!Object.keys(fields).length && discountCents === undefined) {
    throw new BadRequestException('no fields to update');
  }
  return { fields, discountCents };
}
