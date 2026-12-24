'use client';

/**
 * F10+F11: painel do cliente logado. Consome /portal/me/* (sessão separada,
 * lib/portal-api.ts): abrir chamado/OS com fotos, linha do tempo da OS,
 * histórico por equipamento, orçamentos (aceite + assinatura), financeiro
 * com Pagar com Pix (modal QR + copia e cola) e recibo PDF.
 * Sem token -> /portal/login.
 */
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SignaturePad,
  SIGNATURE_HEIGHT,
  SIGNATURE_WIDTH,
} from '../../components/signature-pad';
import { ApiError, errorMessage, qs } from '../../lib/api';
import {
  ATTACHMENT_KIND_LABELS,
  formatAddress,
  formatBRL,
  formatDate,
  formatDateTime,
  formatDocument,
  STATUS_LABELS,
} from '../../lib/format';
import {
  getPortalAccessToken,
  portalFetch,
  portalFetchBlob,
  portalLogout,
} from '../../lib/portal-api';
import type {
  DownloadUrlResponse,
  PortalAsset,
  PortalAssetHistory,
  PortalCreatedServiceOrder,
  PortalDashboard,
  PortalFinancialEntry,
  PortalPixCharge,
  PortalServiceOrder,
  PortalServiceOrderDetail,
  ServiceLocation,
} from '../../lib/types';
import {
  btnCls,
  btnSecondaryCls,
  Empty,
  ErrorBox,
  Field,
  inputCls,
  Loading,
  NoticeBox,
  Section,
} from '../../lib/ui';

interface PanelData {
  dashboard: PortalDashboard;
  assets: PortalAsset[];
  locations: ServiceLocation[];
  orders: PortalServiceOrder[];
  invoices: PortalFinancialEntry[];
}

const FINANCIAL_STATUS_LABELS: Record<PortalFinancialEntry['status'], string> = {
  pending: 'Em aberto',
  partial: 'Parcialmente paga',
  paid: 'Paga',
  canceled: 'Cancelada',
};

function checklistItems(checklist: unknown): Array<{ label: string; done: boolean }> {
  if (!Array.isArray(checklist)) return [];
  return checklist.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const label =
      typeof record.label === 'string'
        ? record.label
        : typeof record.item === 'string'
          ? record.item
          : typeof record.description === 'string'
            ? record.description
            : null;
    if (!label) return [];
    return [{ label, done: record.done === true || record.checked === true || record.ok === true }];
  });
}

type PortalTab = 'painel' | 'historico' | 'financeiro';

/** Linha do tempo a partir dos carimbos que a OS expoe ao cliente. */
function timelineEvents(
  order: PortalServiceOrder,
): Array<{ label: string; at: string | null; current?: boolean }> {
  const events: Array<{ label: string; at: string | null; current?: boolean }> = [
    {
      label: order.source === 'portal' ? 'Chamado aberto pelo portal' : 'OS aberta',
      at: order.opened_at,
    },
  ];
  if (order.approved_at) {
    events.push({ label: 'Orçamento aprovado', at: order.approved_at });
  }
  if (order.completed_at) events.push({ label: 'Serviço concluído', at: order.completed_at });
  if (order.delivered_at) events.push({ label: 'Equipamento entregue', at: order.delivered_at });
  if (order.cancelled_at) events.push({ label: 'OS cancelada', at: order.cancelled_at });
  if (!order.delivered_at && !order.cancelled_at) {
    events.push({ label: `Status atual: ${STATUS_LABELS[order.status]}`, at: null, current: true });
  }
  if (order.warranty_until) {
    events.push({ label: 'Garantia do serviço até', at: order.warranty_until });
  }
  return events;
}

/**
 * Foto do chamado: reduz p/ JPEG <= ~170 KB e manda inline (dataBase64),
 * sem depender de S3. Arquivo ja pequeno vai como esta.
 */
async function photoToInline(
  file: File,
): Promise<{ fileName: string; contentType: string; dataBase64: string }> {
  const readAsBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(new Error('Não foi possível ler a foto.'));
      reader.readAsDataURL(blob);
    });
  if (file.size <= 170_000 && ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    return { fileName: file.name, contentType: file.type, dataBase64: await readAsBase64(file) };
  }
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Não foi possível processar a foto.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.82 - attempt * 0.15),
    );
    if (blob && blob.size <= 170_000) {
      return {
        fileName: file.name.replace(/\.[^.]+$/, '') + '.jpg',
        contentType: 'image/jpeg',
        dataBase64: await readAsBase64(blob),
      };
    }
    scale *= 0.7;
  }
  throw new Error(`Foto ${file.name} grande demais; tente uma imagem menor.`);
}

export default function PortalDashboardPage() {
  const router = useRouter();
  const [data, setData] = useState<PanelData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [notLinked, setNotLinked] = useState(false);
  const [detail, setDetail] = useState<PortalServiceOrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [attachmentUrls, setAttachmentUrls] = useState<Record<string, string>>({});
  const [approvedByName, setApprovedByName] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  const [approving, setApproving] = useState(false);
  const strokesRef = useRef<number[][][]>([]);
  // F11: abas, abertura de chamado, historico, Pix e recibo.
  const [tab, setTab] = useState<PortalTab>('painel');
  const [showCreate, setShowCreate] = useState(false);
  const [createAssetId, setCreateAssetId] = useState('');
  const [createLocationId, setCreateLocationId] = useState('');
  const [createPriority, setCreatePriority] = useState<'baixa' | 'normal' | 'alta'>('normal');
  const [createIssue, setCreateIssue] = useState('');
  const [createPhotos, setCreatePhotos] = useState<File[]>([]);
  const [creating, setCreating] = useState(false);
  const [historyAssetId, setHistoryAssetId] = useState('');
  const [history, setHistory] = useState<PortalAssetHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [pix, setPix] = useState<{ invoice: PortalFinancialEntry; charge: PortalPixCharge } | null>(null);
  const [pixLoadingId, setPixLoadingId] = useState<string | null>(null);
  const [pixCopied, setPixCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const [dashboard, assets, locations, orders, invoices] = await Promise.all([
        portalFetch<PortalDashboard>('/portal/me/dashboard'),
        portalFetch<PortalAsset[]>('/portal/me/assets'),
        portalFetch<ServiceLocation[]>('/portal/me/locations'),
        portalFetch<PortalServiceOrder[]>(`/portal/me/service-orders${qs({ limit: 100 })}`),
        portalFetch<PortalFinancialEntry[]>(
          `/portal/me/financial-entries${qs({ limit: 100 })}`,
        ),
      ]);
      setData({ dashboard, assets, locations, orders, invoices });
      setApprovedByName((current) => current || dashboard.customer.contact_name || dashboard.customer.name);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'customer_not_linked') {
        setNotLinked(true);
      } else if (!(err instanceof ApiError && err.status === 401)) {
        setError(errorMessage(err));
      }
    }
  }, []);

  useEffect(() => {
    if (!getPortalAccessToken()) {
      router.replace('/portal/login?next=/portal/dashboard');
      return;
    }
    void load();
  }, [load, router]);

  async function openDetail(order: PortalServiceOrder) {
    setError(null);
    setNotice(null);
    setDetailLoading(true);
    setAccepted(false);
    setHasSignature(false);
    strokesRef.current = [];
    try {
      const loaded = await portalFetch<PortalServiceOrderDetail>(
        `/portal/me/service-orders/${order.id}`,
      );
      setDetail(loaded);
      // Fotos/assinatura: URL temporaria por anexo ja confirmado.
      const urls: Record<string, string> = {};
      await Promise.all(
        loaded.attachments.map(async (attachment) => {
          try {
            const result = await portalFetch<DownloadUrlResponse>(
              `/portal/me/service-orders/${order.id}/attachments/${attachment.id}/download-url`,
            );
            urls[attachment.id] = result.download_url;
          } catch {
            // Anexo sem URL (ex.: S3 nao configurado) nao quebra o detalhe.
          }
        }),
      );
      setAttachmentUrls(urls);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }

  async function approveQuote() {
    if (!detail) return;
    setError(null);
    setNotice(null);
    if (!accepted) {
      setError('Confirme o aceite para aprovar o orçamento.');
      return;
    }
    setApproving(true);
    try {
      await portalFetch(`/portal/me/service-orders/${detail.id}/approve`, {
        method: 'POST',
        body: {
          accepted: true,
          approvedByName: approvedByName.trim() || undefined,
          ...(hasSignature
            ? {
                signature: {
                  width: SIGNATURE_WIDTH,
                  height: SIGNATURE_HEIGHT,
                  strokes: strokesRef.current,
                },
              }
            : {}),
        },
      });
      setNotice(`Orçamento da OS #${detail.code} aprovado. Obrigado!`);
      setDetail(null);
      await load();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'already_approved'
          ? 'Este orçamento já foi aprovado.'
          : errorMessage(err),
      );
    } finally {
      setApproving(false);
    }
  }

  async function submitCreate() {
    if (!data) return;
    setError(null);
    setNotice(null);
    const assetId = createAssetId || data.assets[0]?.id;
    if (!assetId) {
      setError('Nenhum equipamento cadastrado para abrir chamado.');
      return;
    }
    if (!createIssue.trim()) {
      setError('Descreva o defeito/problema do chamado.');
      return;
    }
    if (createPhotos.length > 6) {
      setError('Envie no máximo 6 fotos.');
      return;
    }
    setCreating(true);
    try {
      const photos = await Promise.all(createPhotos.map(photoToInline));
      const created = await portalFetch<PortalCreatedServiceOrder>(
        '/portal/me/service-orders',
        {
          method: 'POST',
          body: {
            assetId,
            ...(createLocationId ? { serviceLocationId: createLocationId } : {}),
            reportedIssue: createIssue.trim(),
            priority: createPriority,
            photos,
          },
        },
      );
      setShowCreate(false);
      setCreateIssue('');
      setCreatePhotos([]);
      setNotice(
        `Chamado aberto: OS #${created.code}. Acompanhe o andamento abaixo.` +
          (created.warranty_alert
            ? ` Equipamento em garantia da OS #${created.warranty_alert.parent_code}.`
            : ''),
      );
      await load();
      await openDetail(created);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  }

  async function openHistory(assetId: string) {
    setTab('historico');
    setHistoryAssetId(assetId);
    setError(null);
    setHistoryLoading(true);
    try {
      setHistory(
        await portalFetch<PortalAssetHistory>(`/portal/me/assets/${assetId}/history`),
      );
    } catch (err) {
      setHistory(null);
      setError(errorMessage(err));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function payWithPix(invoice: PortalFinancialEntry) {
    setError(null);
    setNotice(null);
    setPixCopied(false);
    setPixLoadingId(invoice.id);
    try {
      const charge = await portalFetch<PortalPixCharge>(
        `/portal/me/financial-entries/${invoice.id}/pix`,
        { method: 'POST' },
      );
      setPix({ invoice, charge });
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'pix_not_configured'
          ? 'Pagamento via Pix ainda não está configurado. Fale com a assistência.'
          : errorMessage(err),
      );
    } finally {
      setPixLoadingId(null);
    }
  }

  async function copyPixCode() {
    if (!pix) return;
    try {
      await navigator.clipboard.writeText(pix.charge.copy_paste);
      setPixCopied(true);
    } catch {
      setError('Não foi possível copiar; selecione o código e copie manualmente.');
    }
  }

  async function downloadReceipt(entryId: string) {
    setError(null);
    try {
      const { blob, fileName } = await portalFetchBlob(`/portal/me/receipts/${entryId}`);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleLogout() {
    await portalLogout();
    router.replace('/portal/login');
  }

  if (notLinked) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <Section title="Área do Cliente">
          <p className="text-sm text-zinc-700">
            Sua conta ainda não está vinculada a um cliente. Peça à assistência para
            vincular seu cadastro e tente novamente.
          </p>
          <button type="button" className={`${btnSecondaryCls} mt-4`} onClick={() => void handleLogout()}>
            Sair
          </button>
        </Section>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <ErrorBox message={error} />
        {!error && <Loading text="Carregando sua área…" />}
      </main>
    );
  }

  const { dashboard, assets, locations, orders, invoices } = data;
  const pendingQuotes = orders.filter((order) => order.status === 'aguardando_aprovacao');
  const openInvoices = invoices.filter(
    (invoice) => invoice.status === 'pending' || invoice.status === 'partial',
  );

  return (
    <main className="mx-auto max-w-5xl space-y-4 px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Área do Cliente</h1>
          <p className="text-sm text-zinc-500">
            {dashboard.customer.name} ·{' '}
            {formatDocument(dashboard.customer.document, dashboard.customer.document_type)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={btnCls}
            onClick={() => {
              setTab('painel');
              setShowCreate((current) => !current);
            }}
          >
            Abrir Chamado / OS
          </button>
          <button type="button" className={btnSecondaryCls} onClick={() => void handleLogout()}>
            Sair
          </button>
        </div>
      </header>

      <ErrorBox message={error} />
      <NoticeBox message={notice} />
      <nav className="flex flex-wrap gap-2" aria-label="Área do cliente">
        {(
          [
            ['painel', 'Painel'],
            ['historico', 'Histórico por equipamento'],
            ['financeiro', 'Financeiro'],
          ] as Array<[PortalTab, string]>
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={tab === value ? btnCls : btnSecondaryCls}
            onClick={() => {
              setTab(value);
              if (value === 'historico' && !history && assets[0]) {
                void openHistory(historyAssetId || assets[0].id);
              }
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {showCreate && (
        <Section
          title="Abrir Chamado / OS"
          actions={
            <button type="button" className={btnSecondaryCls} onClick={() => setShowCreate(false)}>
              Fechar
            </button>
          }
        >
          <div className="space-y-3 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Equipamento">
                <select
                  className={inputCls}
                  value={createAssetId || assets[0]?.id || ''}
                  onChange={(e) => setCreateAssetId(e.target.value)}
                >
                  {assets.map((asset) => (
                    <option key={asset.id} value={asset.id}>
                      {[asset.brand, asset.model].filter(Boolean).join(' ') || asset.category || 'Equipamento'}
                      {' · '}série {asset.serial_number}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Local de atendimento">
                <select
                  className={inputCls}
                  value={createLocationId}
                  onChange={(e) => setCreateLocationId(e.target.value)}
                >
                  <option value="">Local do equipamento</option>
                  {locations.map((location) => (
                    <option key={location.id} value={location.id}>
                      {location.label || formatAddress(location)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Prioridade">
                <select
                  className={inputCls}
                  value={createPriority}
                  onChange={(e) => setCreatePriority(e.target.value as 'baixa' | 'normal' | 'alta')}
                >
                  <option value="baixa">Baixa</option>
                  <option value="normal">Normal</option>
                  <option value="alta">Alta</option>
                </select>
              </Field>
              <Field label="Fotos (até 6, opcional)">
                <input
                  className={inputCls}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  onChange={(e) => setCreatePhotos([...(e.target.files ?? [])].slice(0, 6))}
                />
              </Field>
            </div>
            <Field label="Descreva o defeito/problema">
              <textarea
                className={inputCls}
                rows={4}
                value={createIssue}
                onChange={(e) => setCreateIssue(e.target.value)}
                placeholder="Ex.: ar-condicionado não gela e faz barulho"
              />
            </Field>
            <button
              type="button"
              className={btnCls}
              disabled={creating || assets.length === 0}
              onClick={() => void submitCreate()}
            >
              {creating ? 'Abrindo chamado…' : 'Abrir Chamado / OS'}
            </button>
            {assets.length === 0 && (
              <p className="text-zinc-500">
                Nenhum equipamento cadastrado; peça à assistência para cadastrar.
              </p>
            )}
          </div>
        </Section>
      )}


      <div className="grid gap-3 sm:grid-cols-4">
        {[
          ['Equipamentos', String(dashboard.counts.assets)],
          ['Ordens de serviço', String(dashboard.counts.service_orders)],
          ['Orçamentos p/ aprovar', String(dashboard.counts.pending_quotes)],
          [
            'Faturas em aberto',
            `${dashboard.counts.open_invoices} · ${formatBRL(dashboard.counts.open_amount_cents)}`,
          ],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-zinc-200 bg-white p-4 shadow-sm">
            <p className="text-xs font-medium text-zinc-500">{label}</p>
            <p className="mt-1 text-lg font-semibold text-zinc-900">{value}</p>
          </div>
        ))}
      </div>

      {pendingQuotes.length > 0 && (
        <Section title="Orçamentos aguardando aprovação">
          <ul className="divide-y divide-zinc-100">
            {pendingQuotes.map((order) => (
              <li key={order.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="text-sm">
                  <p className="font-medium">
                    OS #{order.code} · {formatBRL(order.total_cents)}
                  </p>
                  <p className="text-zinc-500">
                    {order.asset_brand ?? ''} {order.asset_model ?? ''} · aberta em{' '}
                    {formatDate(order.opened_at)}
                  </p>
                </div>
                <button
                  type="button"
                  className={btnCls}
                  disabled={detailLoading}
                  onClick={() => void openDetail(order)}
                >
                  Ver e aprovar
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {detail && (
        <Section
          title={`OS #${detail.code} — ${STATUS_LABELS[detail.status]}`}
          actions={
            <button type="button" className={btnSecondaryCls} onClick={() => setDetail(null)}>
              Fechar
            </button>
          }
        >
          <div className="space-y-4 text-sm">
            <div className="grid gap-2 sm:grid-cols-2">
              <p>
                <span className="text-zinc-500">Equipamento: </span>
                {[detail.asset_brand, detail.asset_model].filter(Boolean).join(' ') || '—'}
                {detail.asset_serial_number ? ` · série ${detail.asset_serial_number}` : ''}
              </p>
              <p>
                <span className="text-zinc-500">Aberta em: </span>
                {formatDateTime(detail.opened_at)}
              </p>
              {detail.reported_issue && (
                <p>
                  <span className="text-zinc-500">Defeito relatado: </span>
                  {detail.reported_issue}
                </p>
              )}
              {detail.found_issue && (
                <p>
                  <span className="text-zinc-500">Defeito encontrado: </span>
                  {detail.found_issue}
                </p>
              )}
              {detail.technical_report && (
                <p className="sm:col-span-2">
                  <span className="text-zinc-500">Laudo técnico: </span>
                  {detail.technical_report}
                </p>
              )}
              {detail.warranty_until && (
                <p>
                  <span className="text-zinc-500">Garantia até: </span>
                  {formatDate(detail.warranty_until)}
                </p>
              )}
              {detail.approved_at && (
                <p>
                  <span className="text-zinc-500">Aprovada por: </span>
                  {detail.approved_by_name} em {formatDateTime(detail.approved_at)}
                </p>
              )}
            </div>

            <div>
              <h3 className="mb-2 font-medium">Acompanhamento</h3>
              <ol className="space-y-2 border-l-2 border-zinc-200 pl-4">
                {timelineEvents(detail).map((event, index) => (
                  <li key={index} className="relative">
                    <span
                      className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full ${
                        event.current ? 'bg-amber-500' : 'bg-emerald-600'
                      }`}
                    />
                    <p className={event.current ? 'font-medium' : ''}>{event.label}</p>
                    {event.at && (
                      <p className="text-xs text-zinc-500">{formatDateTime(event.at)}</p>
                    )}
                  </li>
                ))}
              </ol>
              {(detail.status === 'concluida' || detail.status === 'entregue') && (
                <button
                  type="button"
                  className={`${btnSecondaryCls} mt-3`}
                  onClick={() => void downloadReceipt(detail.id)}
                >
                  Baixar recibo PDF
                </button>
              )}
            </div>

            {checklistItems(detail.checklist).length > 0 && (
              <div>
                <h3 className="mb-1 font-medium">Checklist</h3>
                <ul className="space-y-1">
                  {checklistItems(detail.checklist).map((item, index) => (
                    <li key={index}>
                      {item.done ? '☑' : '☐'} {item.label}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div>
              <h3 className="mb-1 font-medium">Itens</h3>
              {detail.items.length === 0 ? (
                <Empty text="Nenhum item nesta OS." />
              ) : (
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-zinc-200 text-xs text-zinc-500">
                      <th className="py-1 pr-2">Descrição</th>
                      <th className="py-1 pr-2">Tipo</th>
                      <th className="py-1 pr-2">Qtd.</th>
                      <th className="py-1 pr-2">Unitário</th>
                      <th className="py-1">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.items.map((item) => (
                      <tr key={item.id} className="border-b border-zinc-100">
                        <td className="py-1 pr-2">{item.description}</td>
                        <td className="py-1 pr-2">
                          {item.type === 'product' ? 'Peça' : 'Mão de obra'}
                        </td>
                        <td className="py-1 pr-2">{item.quantity}</td>
                        <td className="py-1 pr-2">{formatBRL(item.unit_price_cents)}</td>
                        <td className="py-1">{formatBRL(item.line_total_cents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="mt-2 text-right">
                Peças {formatBRL(detail.parts_total_cents)} · Mão de obra{' '}
                {formatBRL(detail.services_total_cents)} ·{' '}
                <strong>Total {formatBRL(detail.total_cents)}</strong>
              </p>
            </div>

            {detail.attachments.length > 0 && (
              <div>
                <h3 className="mb-2 font-medium">Fotos e anexos</h3>
                <div className="grid gap-3 sm:grid-cols-3">
                  {detail.attachments.map((attachment) => {
                    const url = attachmentUrls[attachment.id];
                    const isImage = attachment.content_type.startsWith('image/');
                    return (
                      <figure key={attachment.id} className="rounded-md border border-zinc-200 p-2">
                        {url && isImage ? (
                          // URL temporaria (S3/data URL): img simples, sem otimizador.
                          <img
                            src={url}
                            alt={ATTACHMENT_KIND_LABELS[attachment.kind]}
                            className="h-36 w-full rounded object-cover"
                          />
                        ) : (
                          <div className="flex h-36 items-center justify-center text-zinc-400">
                            {ATTACHMENT_KIND_LABELS[attachment.kind]}
                          </div>
                        )}
                        <figcaption className="mt-1 text-xs text-zinc-500">
                          {ATTACHMENT_KIND_LABELS[attachment.kind]} · {attachment.file_name}
                          {url && !isImage && (
                            <>
                              {' · '}
                              <a className="underline" href={url} target="_blank" rel="noreferrer">
                                abrir
                              </a>
                            </>
                          )}
                        </figcaption>
                      </figure>
                    );
                  })}
                </div>
              </div>
            )}

            {detail.status === 'aguardando_aprovacao' && (
              <div className="space-y-3 rounded-md border border-amber-300 bg-amber-50 p-4">
                <h3 className="font-medium">Aprovar orçamento de {formatBRL(detail.total_cents)}</h3>
                <Field label="Nome de quem aprova">
                  <input
                    className={inputCls}
                    value={approvedByName}
                    onChange={(e) => setApprovedByName(e.target.value)}
                  />
                </Field>
                <div>
                  <p className="mb-1 text-xs font-medium text-zinc-600">
                    Assinatura (opcional)
                  </p>
                  <SignaturePad strokesRef={strokesRef} onChange={setHasSignature} />
                </div>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                  />
                  <span>Li o orçamento e autorizo a execução do serviço pelo valor total acima.</span>
                </label>
                <button
                  type="button"
                  className={btnCls}
                  disabled={approving}
                  onClick={() => void approveQuote()}
                >
                  {approving ? 'Aprovando…' : 'Aprovar orçamento'}
                </button>
              </div>
            )}
          </div>
        </Section>
      )}

      {tab === 'painel' && (
        <>
      <Section title="Equipamentos">
        {assets.length === 0 ? (
          <Empty text="Nenhum equipamento cadastrado." />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {assets.map((asset) => (
              <li key={asset.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div>
                  <p className="font-medium">
                    {[asset.brand, asset.model].filter(Boolean).join(' ') || asset.category || 'Equipamento'}
                    {' · '}série {asset.serial_number}
                  </p>
                  <p className="text-zinc-500">
                    {asset.location_label ? `${asset.location_label} · ` : ''}
                    {asset.warranty_until
                      ? `garantia até ${formatDate(asset.warranty_until)}`
                      : 'sem garantia informada'}
                  </p>
                </div>
                <button
                  type="button"
                  className={btnSecondaryCls}
                  onClick={() => void openHistory(asset.id)}
                >
                  Histórico
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Locais de atendimento">
        {locations.length === 0 ? (
          <Empty text="Nenhum local cadastrado." />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {locations.map((location) => (
              <li key={location.id} className="py-3">
                <p className="font-medium">
                  {location.label || 'Local'}
                  {location.is_primary ? ' · principal' : ''}
                </p>
                <p className="text-zinc-500">{formatAddress(location)}</p>
                {location.maps_url && (
                  <a
                    className="text-zinc-700 underline"
                    href={location.maps_url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Abrir rota
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Ordens de serviço">
        {orders.length === 0 ? (
          <Empty text="Nenhuma ordem de serviço." />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {orders.map((order) => (
              <li key={order.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div>
                  <p className="font-medium">
                    OS #{order.code} · {STATUS_LABELS[order.status]} ·{' '}
                    {formatBRL(order.total_cents)}
                    {order.source === 'portal' && (
                      <span className="ml-2 rounded-full bg-zinc-100 px-2 py-0.5 text-xs font-medium text-zinc-600">
                        aberto pelo portal
                      </span>
                    )}
                  </p>
                  <p className="text-zinc-500">
                    {[order.asset_brand, order.asset_model].filter(Boolean).join(' ')}
                    {order.asset_serial_number ? ` · série ${order.asset_serial_number}` : ''}
                    {' · '}aberta em {formatDate(order.opened_at)}
                    {order.warranty_until
                      ? ` · garantia até ${formatDate(order.warranty_until)}`
                      : ''}
                  </p>
                </div>
                <button
                  type="button"
                  className={btnSecondaryCls}
                  disabled={detailLoading}
                  onClick={() => void openDetail(order)}
                >
                  Detalhes
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>

        </>
      )}

      {tab === 'historico' && (
        <Section title="Histórico por equipamento">
          <div className="space-y-4 text-sm">
            <Field label="Equipamento">
              <select
                className={inputCls}
                value={historyAssetId || assets[0]?.id || ''}
                onChange={(e) => void openHistory(e.target.value)}
              >
                {assets.map((asset) => (
                  <option key={asset.id} value={asset.id}>
                    {[asset.brand, asset.model].filter(Boolean).join(' ') || asset.category || 'Equipamento'}
                    {' · '}série {asset.serial_number}
                  </option>
                ))}
              </select>
            </Field>
            {historyLoading && <Loading text="Carregando histórico…" />}
            {!historyLoading && assets.length === 0 && (
              <Empty text="Nenhum equipamento cadastrado." />
            )}
            {!historyLoading && history && (
              <>
                <div className="grid gap-2 sm:grid-cols-2">
                  <p>
                    <span className="text-zinc-500">Garantia do equipamento: </span>
                    {history.asset_warranty_until
                      ? formatDate(history.asset_warranty_until)
                      : 'sem garantia informada'}
                  </p>
                  <p>
                    <span className="text-zinc-500">Garantia de serviço ativa: </span>
                    {history.active_service_warranty
                      ? `OS #${history.active_service_warranty.service_order_code} até ${formatDate(history.active_service_warranty.warranty_until)}`
                      : 'nenhuma'}
                  </p>
                </div>
                {history.maintenances.length === 0 ? (
                  <Empty text="Nenhuma manutenção registrada para este equipamento." />
                ) : (
                  <ul className="divide-y divide-zinc-100">
                    {history.maintenances.map((order) => (
                      <li key={order.id} className="space-y-1 py-3">
                        <p className="font-medium">
                          OS #{order.code} · {STATUS_LABELS[order.status]} ·{' '}
                          {formatBRL(order.total_cents)}
                          {order.source === 'portal' ? ' · aberto pelo portal' : ''}
                        </p>
                        <p className="text-zinc-500">
                          aberta em {formatDate(order.opened_at)}
                          {order.completed_at
                            ? ` · concluída em ${formatDate(order.completed_at)}`
                            : ''}
                          {order.warranty_until
                            ? ` · garantia até ${formatDate(order.warranty_until)}`
                            : ''}
                          {order.attachments_count
                            ? ` · ${order.attachments_count} foto(s)/anexo(s)`
                            : ''}
                        </p>
                        {order.reported_issue && (
                          <p>
                            <span className="text-zinc-500">Defeito relatado: </span>
                            {order.reported_issue}
                          </p>
                        )}
                        {order.found_issue && (
                          <p>
                            <span className="text-zinc-500">Defeito encontrado: </span>
                            {order.found_issue}
                          </p>
                        )}
                        {order.technical_report && (
                          <p>
                            <span className="text-zinc-500">Parecer técnico: </span>
                            {order.technical_report}
                          </p>
                        )}
                        {order.items.length > 0 && (
                          <p className="text-zinc-600">
                            {order.items
                              .map(
                                (item) =>
                                  `${item.description} (${formatBRL(item.line_total_cents)})`,
                              )
                              .join(' · ')}
                          </p>
                        )}
                        {(order.status === 'concluida' || order.status === 'entregue') && (
                          <button
                            type="button"
                            className={btnSecondaryCls}
                            onClick={() => void downloadReceipt(order.id)}
                          >
                            Baixar recibo PDF
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        </Section>
      )}

      {tab === 'financeiro' && (
      <Section title="Faturas">
        {invoices.length === 0 ? (
          <Empty text="Nenhuma fatura." />
        ) : (
          <>
            {openInvoices.length > 0 && (
              <p className="mb-2 text-sm text-zinc-600">
                Em aberto: {formatBRL(dashboard.counts.open_amount_cents)} em{' '}
                {openInvoices.length} fatura(s).
              </p>
            )}
            <ul className="divide-y divide-zinc-100 text-sm">
              {invoices.map((invoice) => (
                <li key={invoice.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div>
                    <p className="font-medium">
                      {invoice.description}
                      {invoice.service_order_code ? ` · OS #${invoice.service_order_code}` : ''}
                    </p>
                    <p className="text-zinc-500">
                      {FINANCIAL_STATUS_LABELS[invoice.status]}
                      {invoice.due_date ? ` · vencimento ${formatDate(invoice.due_date)}` : ''}
                      {invoice.paid_at ? ` · paga em ${formatDate(invoice.paid_at)}` : ''}
                    </p>
                  </div>
                  <div className="space-y-2 text-right">
                    <p className="font-medium">{formatBRL(invoice.amount_cents)}</p>
                    {invoice.open_amount_cents > 0 && (
                      <p className="text-zinc-500">
                        aberto {formatBRL(invoice.open_amount_cents)}
                      </p>
                    )}
                    {(invoice.status === 'pending' || invoice.status === 'partial') && (
                      <button
                        type="button"
                        className={btnCls}
                        disabled={pixLoadingId === invoice.id}
                        onClick={() => void payWithPix(invoice)}
                      >
                        {pixLoadingId === invoice.id ? 'Gerando Pix…' : 'Pagar com Pix'}
                      </button>
                    )}
                    {invoice.status === 'paid' && (
                      <button
                        type="button"
                        className={btnSecondaryCls}
                        onClick={() => void downloadReceipt(invoice.id)}
                      >
                        Recibo PDF
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>
      )}

      {pix && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
          role="dialog"
          aria-modal="true"
          aria-label="Pagar com Pix"
        >
          <div className="w-full max-w-sm space-y-3 rounded-lg bg-white p-5 text-sm shadow-xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">Pagar com Pix</h2>
                <p className="text-zinc-500">{pix.invoice.description}</p>
              </div>
              <button type="button" className={btnSecondaryCls} onClick={() => setPix(null)}>
                Fechar
              </button>
            </div>
            <p className="text-lg font-semibold">{formatBRL(pix.charge.amount_cents)}</p>
            {pix.charge.qr_code_base64 && (
              // QR gerado pela API (base64), sem otimizador de imagem.
              <img
                src={`data:image/png;base64,${pix.charge.qr_code_base64}`}
                alt="QR Code Pix"
                className="mx-auto h-56 w-56"
              />
            )}
            <Field label="Pix Copia e Cola">
              <textarea className={inputCls} rows={3} readOnly value={pix.charge.copy_paste} />
            </Field>
            <button type="button" className={`${btnCls} w-full`} onClick={() => void copyPixCode()}>
              {pixCopied ? 'Código copiado' : 'Copiar código Pix'}
            </button>
            <p className="text-xs text-zinc-500">
              {pix.charge.expires_at
                ? `Válido até ${formatDateTime(pix.charge.expires_at)}. `
                : ''}
              Após o pagamento, a baixa é automática; atualize a página em alguns instantes.
            </p>
            <button
              type="button"
              className={`${btnSecondaryCls} w-full`}
              onClick={() => {
                setPix(null);
                void load();
              }}
            >
              Já paguei, atualizar
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
