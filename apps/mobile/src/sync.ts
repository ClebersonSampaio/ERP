import { apiFetch, ApiError, errorMessage, hasSession, NetworkError } from './api';
import {
  cacheAsset,
  cacheCustomer,
  cacheLocation,
  cacheServerOrder,
  getAssetByQrToken,
  getLocalAttachment,
  getOrderByRef,
  linkLocalOrderToServer,
  listOutbox,
  pruneSyncedMutations,
  refreshOrderDirty,
  setMeta,
  updateLocalAttachment,
  updateMutation,
} from './db';
import type {
  Asset,
  BySerialResponse,
  Customer,
  OutboxMutation,
  PublicAssetResponse,
  ServiceLocation,
} from './types';

/**
 * Outbox (F7): processa em ordem (seq), syncing -> synced; 409/4xx de
 * validação -> conflict (payload preservado, reenvio manual em /sync);
 * rede/5xx/429 -> pending com retry exponencial + jitter (teto 15min).
 * Disparado ao voltar a conectividade, manualmente e por timer de retries.
 *
 * Limitações reais da API: POST /service-orders não tem Idempotency-Key —
 * se a resposta se perder após o servidor gravar, o retry pode duplicar a
 * OS. Anexos reusam o presign ainda válido (PUT/confirm idempotentes);
 * presign expirado gera novo anexo pending no servidor (órfão pending).
 */

export interface SyncSummary {
  synced: number;
  conflicts: number;
  pending: number;
  authRequired: boolean;
  message: string;
}

const BASE_DELAY_MS = 5_000;
const MAX_DELAY_MS = 15 * 60_000;

export function backoffMs(attempts: number): number {
  const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(exponential * (0.8 + Math.random() * 0.4)); // jitter ±20%
}

type Classification = 'retry' | 'conflict' | 'auth';

function classify(error: unknown): Classification {
  if (error instanceof NetworkError) return 'retry';
  if (error instanceof ApiError) {
    if (error.status === 401) return 'auth';
    if (error.status === 408 || error.status === 429 || error.status >= 500) return 'retry';
    return 'conflict'; // 400/403/404/409/422: precisa de ação humana
  }
  return 'retry';
}

let running: Promise<SyncSummary> | null = null;
const listeners = new Set<() => void>();

export function onSyncChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

async function resolveServerOrderId(orderRef: string): Promise<string | null> {
  const order = await getOrderByRef(orderRef);
  return order?.server_id ?? null;
}

interface PresignResponse {
  attachment: { id: string };
  upload_url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expires_at: string;
}

async function uploadAttachment(mutation: OutboxMutation): Promise<Record<string, unknown>> {
  const localAttachmentId = String(mutation.payload.localAttachmentId ?? '');
  const attachment = await getLocalAttachment(localAttachmentId);
  if (!attachment) throw new ApiError(404, 'anexo local não encontrado');
  if (attachment.status === 'uploaded') {
    return { attachment_id: attachment.server_attachment_id, already_uploaded: true };
  }
  const serverOrderId = await resolveServerOrderId(attachment.service_order_id);
  if (!serverOrderId) throw new Error('blocked: OS ainda não sincronizada');

  await updateLocalAttachment(attachment.id, { status: 'uploading' });
  try {
    let serverAttachmentId = attachment.server_attachment_id;
    let uploadUrl = attachment.upload_url;
    let headers: Record<string, string> = { 'content-type': attachment.content_type };
    const presignValid =
      !!serverAttachmentId &&
      !!uploadUrl &&
      !!attachment.upload_expires_at &&
      new Date(attachment.upload_expires_at).getTime() > Date.now() + 30_000;
    if (!presignValid) {
      const presigned = await apiFetch<PresignResponse>(
        `/service-orders/${serverOrderId}/attachments/presign-upload`,
        {
          method: 'POST',
          body: {
            kind: attachment.kind,
            fileName: attachment.file_name,
            contentType: attachment.content_type,
            sizeBytes: attachment.size_bytes,
          },
        },
      );
      serverAttachmentId = presigned.attachment.id;
      uploadUrl = presigned.upload_url;
      headers = presigned.headers;
      await updateLocalAttachment(attachment.id, {
        server_attachment_id: serverAttachmentId,
        upload_url: uploadUrl,
        upload_expires_at: presigned.expires_at,
      });
    }

    let blob: Blob;
    try {
      const fileResponse = await fetch(attachment.local_uri);
      blob = await fileResponse.blob();
    } catch {
      throw new ApiError(400, `arquivo local ilegível: ${attachment.file_name}`);
    }
    let put: Response;
    try {
      put = await fetch(uploadUrl as string, { method: 'PUT', headers, body: blob });
    } catch (error) {
      throw new NetworkError(
        error instanceof Error ? `Falha no upload (${error.message})` : 'Falha no upload',
      );
    }
    if (!put.ok) {
      // URL expirada/assinatura: descarta o presign p/ o retry emitir outro.
      if (put.status === 400 || put.status === 403) {
        await updateLocalAttachment(attachment.id, {
          server_attachment_id: null,
          upload_url: null,
          upload_expires_at: null,
        });
      }
      throw new ApiError(put.status >= 500 ? put.status : 502, `Upload recusado (${put.status})`);
    }

    const confirmed = await apiFetch<Record<string, unknown>>(
      `/service-orders/${serverOrderId}/attachments/${serverAttachmentId}/confirm`,
      { method: 'POST', body: {} },
    );
    await updateLocalAttachment(attachment.id, { status: 'uploaded' });
    return { attachment_id: serverAttachmentId, status: confirmed.status ?? 'uploaded' };
  } catch (error) {
    await updateLocalAttachment(attachment.id, {
      status: classify(error) === 'conflict' ? 'conflict' : 'pending',
    });
    throw error;
  }
}

async function applyMutation(mutation: OutboxMutation): Promise<Record<string, unknown>> {
  const body = (mutation.payload.body ?? {}) as Record<string, unknown>;
  switch (mutation.type) {
    case 'service_order_create': {
      const created = await apiFetch<Record<string, unknown>>('/service-orders', {
        method: 'POST',
        body,
      });
      await linkLocalOrderToServer(mutation.entity_id, created);
      return { server_id: created.id, code: created.code ?? null };
    }
    case 'service_order_update': {
      const serverId = await resolveServerOrderId(mutation.entity_id);
      if (!serverId) throw new Error('blocked: OS ainda não sincronizada');
      const updated = await apiFetch<Record<string, unknown>>(`/service-orders/${serverId}`, {
        method: 'PATCH',
        body,
      });
      await cacheServerOrder(updated);
      return { server_id: serverId };
    }
    case 'service_order_status': {
      const serverId = await resolveServerOrderId(mutation.entity_id);
      if (!serverId) throw new Error('blocked: OS ainda não sincronizada');
      const updated = await apiFetch<Record<string, unknown>>(
        `/service-orders/${serverId}/status`,
        { method: 'PATCH', body },
      );
      await cacheServerOrder(updated);
      return { server_id: serverId, status: updated.status ?? body.status };
    }
    case 'attachment_upload':
      return uploadAttachment(mutation);
    default:
      throw new ApiError(400, `tipo de mutation desconhecido: ${mutation.type}`);
  }
}

const isBlocked = (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith('blocked:');

/**
 * Processa a fila. `force` ignora next_retry_at (voltar a internet/manual).
 * Uma mutation em conflito/bloqueada não trava as de outras OS; mutations
 * posteriores da mesma OS aguardam a anterior (ordem preservada por OS).
 */
export function syncOutbox(options: { force?: boolean } = {}): Promise<SyncSummary> {
  running ??= (async (): Promise<SyncSummary> => {
    const summary: SyncSummary = {
      synced: 0, conflicts: 0, pending: 0, authRequired: false, message: '',
    };
    try {
      if (!hasSession()) {
        summary.authRequired = true;
        summary.message = 'Faça login para sincronizar.';
        return summary;
      }
      const queue = (await listOutbox()).filter(
        (m) => m.status === 'pending' || m.status === 'syncing',
      );
      const blockedEntities = new Set<string>();
      for (const mutation of queue) {
        if (blockedEntities.has(mutation.entity_id)) {
          summary.pending += 1;
          continue;
        }
        const due =
          options.force ||
          !mutation.next_retry_at ||
          new Date(mutation.next_retry_at).getTime() <= Date.now();
        if (!due) {
          summary.pending += 1;
          blockedEntities.add(mutation.entity_id);
          continue;
        }
        await updateMutation(mutation.client_mutation_id, { status: 'syncing' });
        notify();
        try {
          const result = await applyMutation(mutation);
          await updateMutation(mutation.client_mutation_id, {
            status: 'synced',
            attempts: mutation.attempts + 1,
            next_retry_at: null,
            last_error: null,
            result,
          });
          summary.synced += 1;
        } catch (error) {
          if (isBlocked(error)) {
            await updateMutation(mutation.client_mutation_id, {
              status: 'pending',
              last_error: 'Aguardando a criação da OS sincronizar.',
            });
            summary.pending += 1;
            blockedEntities.add(mutation.entity_id);
            continue;
          }
          const kind = classify(error);
          const attempts = mutation.attempts + 1;
          if (kind === 'auth') {
            await updateMutation(mutation.client_mutation_id, {
              status: 'pending',
              last_error: 'Sessão expirada — faça login novamente.',
            });
            summary.authRequired = true;
            summary.pending += 1;
            break;
          }
          if (kind === 'conflict') {
            await updateMutation(mutation.client_mutation_id, {
              status: 'conflict',
              attempts,
              next_retry_at: null,
              last_error: errorMessage(error),
            });
            summary.conflicts += 1;
          } else {
            await updateMutation(mutation.client_mutation_id, {
              status: 'pending',
              attempts,
              next_retry_at: new Date(Date.now() + backoffMs(attempts)).toISOString(),
              last_error: errorMessage(error),
            });
            summary.pending += 1;
          }
          blockedEntities.add(mutation.entity_id);
        } finally {
          await refreshOrderDirty(mutation.entity_id);
          notify();
        }
      }
      await pruneSyncedMutations().catch(() => undefined);
      await setMeta('erp.lastSyncAt', new Date().toISOString());
      summary.message =
        summary.synced || summary.conflicts
          ? `${summary.synced} enviado(s), ${summary.conflicts} conflito(s), ${summary.pending} pendente(s).`
          : summary.pending
            ? `${summary.pending} pendente(s) aguardando rede/retry.`
            : 'Tudo sincronizado.';
      return summary;
    } finally {
      running = null;
      notify();
    }
  })();
  return running;
}

// ---------------------------------------------------------------- pull (cache)
export async function pullCache(): Promise<void> {
  const [orders, assets, customers] = await Promise.all([
    apiFetch<Array<Record<string, unknown>>>('/service-orders?limit=100'),
    apiFetch<Asset[]>('/assets?limit=100'),
    apiFetch<Customer[]>('/customers?limit=100'),
  ]);
  for (const asset of assets) await cacheAsset(asset);
  for (const customer of customers) await cacheCustomer(customer);
  for (const order of orders) await cacheServerOrder(order);
  await setMeta('erp.lastPullAt', new Date().toISOString());
  notify();
}

export async function pullLocations(customerId: string): Promise<ServiceLocation[]> {
  const locations = await apiFetch<ServiceLocation[]>(`/customers/${customerId}/locations`);
  for (const location of locations) await cacheLocation(location);
  return locations;
}

/** Histórico/garantia por série (autenticado): atualiza cache e devolve o pacote. */
export async function pullBySerial(serial: string): Promise<BySerialResponse> {
  const data = await apiFetch<BySerialResponse>(
    `/service-orders/by-serial/${encodeURIComponent(serial)}`,
  );
  await cacheAsset(data.asset);
  await cacheCustomer(data.customer);
  for (const order of data.service_orders) await cacheServerOrder(order);
  notify();
  return data;
}

export interface QrLookup {
  asset: Asset | null;
  source: 'cache' | 'api' | 'public' | 'none';
  publicInfo: PublicAssetResponse | null;
  warrantyAlert: BySerialResponse['warranty_alert'];
  error: string | null;
}

/**
 * QR: cache local primeiro; online tenta o autenticado (por série, quando o
 * cache já conhece o serial) e, sem cache/sessão, o endpoint público
 * mascarado GET /public/assets/:qrToken (não expõe ids — só confirma o
 * equipamento; abrir OS exige o asset no cache/sessão).
 */
export async function lookupByQrToken(qrToken: string): Promise<QrLookup> {
  const token = qrToken.trim();
  const cached = await getAssetByQrToken(token);
  if (cached && hasSession()) {
    try {
      const data = await pullBySerial(cached.serial_number);
      const fresh = (await getAssetByQrToken(token)) ?? data.asset;
      return { asset: fresh, source: 'api', publicInfo: null, warrantyAlert: data.warranty_alert, error: null };
    } catch (error) {
      if (error instanceof NetworkError) {
        return { asset: cached, source: 'cache', publicInfo: null, warrantyAlert: null, error: null };
      }
      return { asset: cached, source: 'cache', publicInfo: null, warrantyAlert: null, error: errorMessage(error) };
    }
  }
  if (cached) {
    return { asset: cached, source: 'cache', publicInfo: null, warrantyAlert: null, error: null };
  }
  try {
    const publicInfo = await apiFetch<PublicAssetResponse>(
      `/public/assets/${encodeURIComponent(token)}`,
      { auth: false },
    );
    return { asset: null, source: 'public', publicInfo, warrantyAlert: null, error: null };
  } catch (error) {
    return {
      asset: null,
      source: 'none',
      publicInfo: null,
      warrantyAlert: null,
      error:
        error instanceof NetworkError
          ? 'Equipamento não está no cache local e não há conexão.'
          : 'QR não encontrado (token inválido ou de outro tenant).',
    };
  }
}
