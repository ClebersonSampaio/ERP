import { BadRequestException } from '@nestjs/common';
import {
  assertUuid,
  optDate,
  optEnum,
  optInt,
  optString,
  reqString,
  type JsonBody,
} from '../common/validation';

/** DTOs do financeiro (F5), validacao propria no estilo F2-F4. */

export const FINANCIAL_TYPES = ['receivable', 'payable'] as const;
export type FinancialType = (typeof FINANCIAL_TYPES)[number];
export const FINANCIAL_ORIGINS = ['sale', 'service_order', 'manual'] as const;
export type FinancialOrigin = (typeof FINANCIAL_ORIGINS)[number];
export const FINANCIAL_STATUSES = ['pending', 'partial', 'paid', 'canceled'] as const;
export type FinancialStatus = (typeof FINANCIAL_STATUSES)[number];

export interface CreateFinancialEntryDto {
  type: FinancialType;
  origin: FinancialOrigin;
  saleId: string | null;
  serviceOrderId: string | null;
  customerId: string | null;
  branchId: string | null;
  description: string;
  category: string | null;
  amountCents: number;
  dueDate: string | null;
  notes: string | null;
}

export interface UpdateFinancialEntryDto {
  fields: Record<string, unknown>;
  amountCents?: number;
  status?: 'pending' | 'canceled';
}

export interface PayFinancialEntryDto {
  amountCents: number;
  /** Se informado, a baixa entra/sai em especie nesse caixa aberto. */
  cashRegisterId: string | null;
  notes: string | null;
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

export function parseCreateFinancialEntry(body: JsonBody): CreateFinancialEntryDto {
  const type = optEnum(body, 'type', FINANCIAL_TYPES);
  if (!type) {
    throw new BadRequestException(`type must be one of: ${FINANCIAL_TYPES.join(', ')}`);
  }
  const origin = optEnum(body, 'origin', FINANCIAL_ORIGINS) ?? 'manual';
  const saleId = optUuid(body, 'saleId') ?? null;
  const serviceOrderId = optUuid(body, 'serviceOrderId') ?? null;
  if (origin === 'sale' && !saleId) {
    throw new BadRequestException('saleId is required when origin is sale');
  }
  if (origin === 'service_order' && !serviceOrderId) {
    throw new BadRequestException('serviceOrderId is required when origin is service_order');
  }
  const amountCents = nonNull(optInt(body, 'amountCents', 1), 'amountCents');
  if (amountCents === undefined) throw new BadRequestException('amountCents is required');
  return {
    type,
    origin,
    saleId,
    serviceOrderId,
    customerId: optUuid(body, 'customerId') ?? null,
    branchId: optUuid(body, 'branchId') ?? null,
    description: reqString(body, 'description'),
    category: optString(body, 'category', 80) ?? null,
    amountCents,
    dueDate: optDate(body, 'dueDate') ?? null,
    notes: optString(body, 'notes', 1000) ?? null,
  };
}

export function parseUpdateFinancialEntry(body: JsonBody): UpdateFinancialEntryDto {
  const fields: Record<string, unknown> = {};
  const description = optString(body, 'description');
  if (description !== undefined) {
    if (!description) throw new BadRequestException('description must not be empty');
    fields.description = description;
  }
  const category = optString(body, 'category', 80);
  if (category !== undefined) fields.category = category;
  const notes = optString(body, 'notes', 1000);
  if (notes !== undefined) fields.notes = notes;
  const dueDate = optDate(body, 'dueDate');
  if (dueDate !== undefined) fields.due_date = dueDate;
  const customerId = optUuid(body, 'customerId');
  if (customerId !== undefined) fields.customer_id = customerId;
  const amountCents = nonNull(optInt(body, 'amountCents', 1), 'amountCents');
  const status = optEnum(body, 'status', ['pending', 'canceled'] as const);
  if (!Object.keys(fields).length && amountCents === undefined && status === undefined) {
    throw new BadRequestException('no fields to update');
  }
  return { fields, amountCents, status };
}

export function parsePayFinancialEntry(body: JsonBody): PayFinancialEntryDto {
  const amountCents = nonNull(optInt(body, 'amountCents', 1), 'amountCents');
  if (amountCents === undefined) throw new BadRequestException('amountCents is required');
  return {
    amountCents,
    cashRegisterId: optUuid(body, 'cashRegisterId') ?? null,
    notes: optString(body, 'notes', 1000) ?? null,
  };
}
