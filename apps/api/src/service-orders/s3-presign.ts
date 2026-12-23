import { createHash, createHmac } from 'node:crypto';

/**
 * URLs pre-assinadas S3 (SigV4) sem SDK: so crypto da stdlib, compativel
 * com AWS S3 e com endpoint S3-compativel (MinIO etc. via S3_ENDPOINT,
 * path-style). Config por env: S3_BUCKET, S3_REGION (default us-east-1),
 * S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT (opcional),
 * S3_PRESIGN_EXPIRES_SECONDS (default 900, max 3600).
 */
export interface S3Config {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string | null;
  expiresSeconds: number;
}

export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  const expires = Number(env.S3_PRESIGN_EXPIRES_SECONDS ?? 900);
  return {
    bucket,
    region: env.S3_REGION?.trim() || 'us-east-1',
    accessKeyId,
    secretAccessKey,
    endpoint: env.S3_ENDPOINT?.trim().replace(/\/+$/, '') || null,
    expiresSeconds:
      Number.isInteger(expires) && expires > 0 ? Math.min(expires, 3600) : 900,
  };
}

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac('sha256', key).update(value, 'utf8').digest();

/** RFC 3986: encodeURIComponent nao escapa !'()* — o SigV4 exige. */
const uriEncode = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const encodeKey = (key: string): string => key.split('/').map(uriEncode).join('/');

/**
 * Gera URL pre-assinada GET/PUT para a chave. No PUT, content-type entra
 * na assinatura: o cliente precisa enviar o mesmo header no upload.
 */
export function presignS3Url(
  config: S3Config,
  method: 'GET' | 'PUT',
  key: string,
  contentType?: string,
  now: Date = new Date(),
): { url: string; expiresAt: string } {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;

  // AWS: virtual-hosted-style; endpoint customizado: path-style.
  const base = config.endpoint
    ? `${config.endpoint}/${config.bucket}`
    : `https://${config.bucket}.s3.${config.region}.amazonaws.com`;
  const host = new URL(base).host;
  const canonicalUri = config.endpoint
    ? `/${config.bucket}/${encodeKey(key)}`
    : `/${encodeKey(key)}`;

  const headers: Record<string, string> = { host };
  if (method === 'PUT' && contentType) headers['content-type'] = contentType;
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers[name]}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');

  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(config.expiresSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${uriEncode(name)}=${uriEncode(query[name])}`)
    .join('&');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    url: `${base}/${encodeKey(key)}?${canonicalQuery}&X-Amz-Signature=${signature}`,
    expiresAt: new Date(now.getTime() + config.expiresSeconds * 1000).toISOString(),
  };
}
