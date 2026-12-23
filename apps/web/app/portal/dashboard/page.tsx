'use client';

/**
 * F10: painel do cliente logado. Consome /portal/me/* (sessao separada,
 * lib/portal-api.ts): equipamentos, locais, OS/historico com detalhe
 * (itens, laudo, checklist, fotos antes/depois via download-url),
 * orcamentos aguardando aprovacao (aceite + assinatura opcional) e
 * faturas (titulos a receber). Sem token -> /portal/login.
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
  portalLogout,
} from '../../lib/portal-api';
import type {
  DownloadUrlResponse,
  PortalAsset,
  PortalDashboard,
  PortalFinancialEntry,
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
        <button type="button" className={btnSecondaryCls} onClick={() => void handleLogout()}>
          Sair
        </button>
      </header>

      <ErrorBox message={error} />
      <NoticeBox message={notice} />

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

      <Section title="Equipamentos">
        {assets.length === 0 ? (
          <Empty text="Nenhum equipamento cadastrado." />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {assets.map((asset) => (
              <li key={asset.id} className="py-3">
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
                  <div className="text-right">
                    <p className="font-medium">{formatBRL(invoice.amount_cents)}</p>
                    {invoice.open_amount_cents > 0 && (
                      <p className="text-zinc-500">
                        aberto {formatBRL(invoice.open_amount_cents)}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>
    </main>
  );
}
