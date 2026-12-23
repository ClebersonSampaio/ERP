import { createHash } from 'node:crypto';
import { SETTLED_METHODS, type SalePaymentDto } from './pos.dto';

/** Regras puras do PDV (F5): fechamento, rateio de pagamentos, idempotencia. */

export interface CashClosing {
  expectedAmountCents: number;
  differenceCents: number;
}

/** expected = soma dos movimentos com sinal; difference = contado - esperado. */
export function calculateClosing(
  movementAmountsCents: readonly number[],
  countedAmountCents: number,
): CashClosing {
  const expectedAmountCents = movementAmountsCents.reduce((sum, value) => sum + value, 0);
  return {
    expectedAmountCents,
    differenceCents: countedAmountCents - expectedAmountCents,
  };
}

export interface PaymentSplit {
  /** Soma dos pagamentos (<= total, validado no controller). */
  paidCents: number;
  /** A vista (receivable baixado); cash tambem entra no caixa. */
  settledCents: number;
  cashCents: number;
  /** Boleto + saldo nao pago: receivable pendente. */
  pendingCents: number;
}

export function splitPayments(
  totalCents: number,
  payments: readonly SalePaymentDto[],
): PaymentSplit {
  let paidCents = 0;
  let settledCents = 0;
  let cashCents = 0;
  for (const payment of payments) {
    paidCents += payment.amountCents;
    if (SETTLED_METHODS.includes(payment.method)) settledCents += payment.amountCents;
    if (payment.method === 'cash') cashCents += payment.amountCents;
  }
  return {
    paidCents,
    settledCents,
    cashCents,
    pendingCents: totalCents - settledCents,
  };
}

/** JSON canonico (chaves ordenadas) p/ hash estavel do payload idempotente. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`;
}

export function requestHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}
