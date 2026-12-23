import { BadRequestException } from '@nestjs/common';

/** Validacao de DTOs sem dependencia externa (mesmo estilo da F1). */

export type JsonBody = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function asBody(value: unknown): JsonBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('body must be a JSON object');
  }
  return value as JsonBody;
}

export function assertUuid(value: string, field = 'id'): string {
  if (!UUID_RE.test(value)) throw new BadRequestException(`${field} must be a uuid`);
  return value;
}

/** Campo obrigatorio: string nao vazia apos trim. */
export function reqString(body: JsonBody, field: string, maxLength = 255): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestException(`${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new BadRequestException(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

/**
 * Campo opcional: ausente -> undefined (PATCH nao mexe), null/'' -> null (limpa).
 */
export function optString(
  body: JsonBody,
  field: string,
  maxLength = 255,
): string | null | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw new BadRequestException(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function optBool(body: JsonBody, field: string): boolean | undefined {
  if (!(field in body)) return undefined;
  if (typeof body[field] !== 'boolean') {
    throw new BadRequestException(`${field} must be a boolean`);
  }
  return body[field];
}

export function optNumber(
  body: JsonBody,
  field: string,
  min: number,
  max: number,
): number | null | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new BadRequestException(`${field} must be a number between ${min} and ${max}`);
  }
  return value;
}

/** Inteiro opcional (centavos, contagens); ausente -> undefined, null -> null. */
export function optInt(
  body: JsonBody,
  field: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | null | undefined {
  const value = optNumber(body, field, min, max);
  if (value === undefined || value === null) return value;
  if (!Number.isInteger(value)) {
    throw new BadRequestException(`${field} must be an integer`);
  }
  return value;
}

export function optEnum<T extends string>(
  body: JsonBody,
  field: string,
  allowed: readonly T[],
): T | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new BadRequestException(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

/** Data YYYY-MM-DD valida; ausente -> undefined, null -> null. */
export function optDate(body: JsonBody, field: string): string | null | undefined {
  const value = optString(body, field, 10);
  if (value === undefined || value === null) return value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new BadRequestException(`${field} must be a date (YYYY-MM-DD)`);
  }
  return value;
}

export function optEmail(body: JsonBody, field = 'email'): string | null | undefined {
  const value = optString(body, field);
  if (value && !EMAIL_RE.test(value)) throw new BadRequestException(`${field} is invalid`);
  return value;
}

export function optPhone(body: JsonBody, field: string): string | null | undefined {
  const value = optString(body, field, 30);
  if (value && value.replace(/\D/g, '').length < 8) {
    throw new BadRequestException(`${field} is invalid`);
  }
  return value;
}

/** Endereco completo compartilhado por customers e service_locations. */
export interface AddressDto {
  zip_code?: string | null;
  street?: string | null;
  street_number?: string | null;
  complement?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
}

export function parseAddress(body: JsonBody): AddressDto {
  const address: AddressDto = {};
  const zip = optString(body, 'zipCode', 12);
  if (zip !== undefined) {
    const digits = zip?.replace(/\D/g, '') ?? null;
    if (digits !== null && digits.length !== 8) {
      throw new BadRequestException('zipCode must have 8 digits');
    }
    address.zip_code = digits;
  }
  const fields: Array<[string, keyof AddressDto, number]> = [
    ['street', 'street', 255],
    ['streetNumber', 'street_number', 30],
    ['complement', 'complement', 120],
    ['neighborhood', 'neighborhood', 120],
    ['city', 'city', 120],
  ];
  for (const [input, column, max] of fields) {
    const value = optString(body, input, max);
    if (value !== undefined) address[column] = value;
  }
  const state = optString(body, 'state', 2);
  if (state !== undefined) {
    if (state !== null && !/^[A-Za-z]{2}$/.test(state)) {
      throw new BadRequestException('state must be a 2-letter UF');
    }
    address.state = state?.toUpperCase() ?? null;
  }
  const country = optString(body, 'country', 2);
  if (country !== undefined) {
    if (!country || !/^[A-Za-z]{2}$/.test(country)) {
      throw new BadRequestException('country must be a 2-letter code');
    }
    address.country = country.toUpperCase();
  }
  return address;
}

function validCpf(digits: string): boolean {
  if (/^(\d)\1{10}$/.test(digits)) return false;
  const check = (length: number): boolean => {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(digits[i]) * (length + 1 - i);
    const rest = (sum * 10) % 11;
    return (rest === 10 ? 0 : rest) === Number(digits[length]);
  };
  return check(9) && check(10);
}

function validCnpj(digits: string): boolean {
  if (/^(\d)\1{13}$/.test(digits)) return false;
  const check = (length: number): boolean => {
    let sum = 0;
    let weight = length - 7;
    for (let i = 0; i < length; i += 1) {
      sum += Number(digits[i]) * weight;
      weight = weight === 2 ? 9 : weight - 1;
    }
    const rest = sum % 11;
    return (rest < 2 ? 0 : 11 - rest) === Number(digits[length]);
  };
  return check(12) && check(13);
}

/** CPF/CNPJ: normaliza para digitos e valida os digitos verificadores. */
export function parseDocument(raw: string): { document: string; documentType: 'cpf' | 'cnpj' } {
  const document = raw.replace(/\D/g, '');
  if (document.length === 11 && validCpf(document)) return { document, documentType: 'cpf' };
  if (document.length === 14 && validCnpj(document)) return { document, documentType: 'cnpj' };
  throw new BadRequestException('document must be a valid CPF or CNPJ');
}

/** Serie normalizada: TRIM + UPPER (a constraint do banco impoe o mesmo). */
export function normalizeSerial(raw: string): string {
  const serial = raw.trim().toUpperCase();
  if (!serial || serial.length > 120) {
    throw new BadRequestException('serialNumber is required (max 120 characters)');
  }
  return serial;
}

export function parsePagination(query: Record<string, string | undefined>): {
  limit: number;
  offset: number;
} {
  const limit = Number(query.limit ?? 50);
  const offset = Number(query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BadRequestException('limit must be an integer between 1 and 100');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new BadRequestException('offset must be a non-negative integer');
  }
  return { limit, offset };
}

/** Monta UPDATE parametrizado a partir de colunas allowlistadas pelo chamador. */
export function buildUpdate(
  table: string,
  id: string,
  fields: Record<string, unknown>,
  extraWhere = '',
  extraParams: unknown[] = [],
): { sql: string; params: unknown[] } {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (!entries.length) throw new BadRequestException('no fields to update');
  const params: unknown[] = [id, ...extraParams];
  const sets = entries.map(([column, value]) => {
    params.push(value);
    return `${column} = $${params.length}`;
  });
  return {
    sql: `update ${table} set ${sets.join(', ')}, updated_at = now()
          where id = $1 ${extraWhere} returning *`,
    params,
  };
}

interface PgError {
  code?: string;
  constraint?: string;
}

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const pgError = error as PgError;
  return pgError?.code === '23505' && pgError?.constraint === constraint;
}
