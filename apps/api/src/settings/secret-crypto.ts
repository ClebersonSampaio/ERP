import { ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * F12: segredos de integracao (ASAAS_API_KEY, ASAAS_WEBHOOK_TOKEN)
 * cifrados em repouso com AES-256-GCM. A chave vem de
 * APP_ENCRYPTION_KEY (.env, fora do banco): 32 bytes em hex (64
 * caracteres) ou base64/base64url (ex.: `openssl rand -base64 32`).
 * Formato gravado: v1.<iv>.<authTag>.<ciphertext> (base64url).
 *
 * Sem chave valida, gravar/ler segredo falha de forma clara (503) --
 * nunca ha fallback para texto em claro nem chave derivada fraca.
 * A mascara de leitura usa o last4 gravado ao lado do ciphertext,
 * entao GET /settings nao precisa (nem deve) decifrar.
 */

const FORMAT_VERSION = 'v1';
const IV_BYTES = 12; // recomendado p/ GCM
const KEY_BYTES = 32; // AES-256

function encryptionNotConfigured(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    message:
      'APP_ENCRYPTION_KEY nao configurada ou invalida: defina 32 bytes em hex (64 caracteres) ou base64 (openssl rand -base64 32) para gravar/ler segredos de integracao',
    code: 'encryption_not_configured',
  });
}

function decryptFailed(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    message:
      'nao foi possivel decifrar o segredo de integracao (APP_ENCRYPTION_KEY diferente da usada ao gravar?)',
    code: 'secret_decrypt_failed',
  });
}

/** Chave AES-256 de APP_ENCRYPTION_KEY, ou 503 claro. Nunca loga a chave. */
export function encryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.APP_ENCRYPTION_KEY?.trim();
  if (!raw) throw encryptionNotConfigured();
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  if (/^[A-Za-z0-9+/=_-]+$/.test(raw)) {
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
  }
  throw encryptionNotConfigured();
}

export function encryptSecret(
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = encryptionKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    FORMAT_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function decryptSecret(
  encrypted: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = encryptionKey(env);
  const parts = encrypted.split('.');
  if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) throw decryptFailed();
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== 16 || !ciphertext.length) {
      throw decryptFailed();
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    if (error instanceof ServiceUnavailableException) throw error;
    throw decryptFailed();
  }
}

/** Ultimos 4 caracteres p/ mascara (gravado ao lado do ciphertext). */
export function secretLast4(plaintext: string): string {
  return plaintext.length > 4 ? plaintext.slice(-4) : '';
}

/** Mascara de leitura: nunca devolve o segredo completo. */
export function maskSecret(last4: string | null | undefined): string | null {
  if (last4 === null || last4 === undefined) return null;
  return last4 ? `••••${last4}` : '••••';
}
