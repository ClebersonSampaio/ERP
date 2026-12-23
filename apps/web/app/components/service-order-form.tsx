'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, errorMessage, getClaims, isManagerOrAdmin, qs } from '../lib/api';
import {
  ATTACHMENT_KIND_LABELS,
  formatAddress,
  formatBps,
  formatBRL,
  formatDate,
  formatDateTime,
  formatDocument,
  PRIORITY_LABELS,
  STATUS_LABELS,
} from '../lib/format';
import {
  SERVICE_ORDER_PRIORITIES,
  SERVICE_ORDER_STATUSES,
  type ApprovalChannel,
  type Asset,
  type AttachmentKind,
  type Branch,
  type BySerialResponse,
  type CatalogItem,
  type CatalogItemType,
  type Customer,
  type DownloadUrlResponse,
  type ItemPayload,
  type PresignUploadResponse,
  type ServiceLocation,
  type ServiceOrder,
  type ServiceOrderAttachment,
  type ServiceOrderDetail,
  type ServiceOrderPriority,
  type ServiceOrderStatus,
  type WarrantyAlert,
} from '../lib/types';
import {
  btnCls,
  btnDangerCls,
  btnSecondaryCls,
  Empty,
  ErrorBox,
  Field,
  inputCls,
  Loading,
  MoneyInput,
  NoticeBox,
  Section,
  useRequireAuth,
} from '../lib/ui';

interface DraftItem {
  key: string;
  catalogItemId: string | null;
  type: CatalogItemType;
  description: string;
  sku: string | null;
  quantity: number;
  unitPriceCents: number;
  unitCostCents?: number;
  discountCents: number;
}

interface ChecklistEntry {
  label: string;
  done: boolean;
  notes: string;
  extra: Record<string, unknown>;
}

function parseChecklist(value: unknown): ChecklistEntry[] {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (typeof entry === 'string') return { label: entry, done: false, notes: '', extra: {} };
      if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        const { label, item, done, checked, notes, ...extra } = record;
        return {
          label: typeof label === 'string' ? label : typeof item === 'string' ? item : '',
          done: done === true || checked === true,
          notes: typeof notes === 'string' ? notes : '',
          extra,
        };
      }
      return { label: String(entry), done: false, notes: '', extra: {} };
    });
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(([label, entry]) => ({
      label,
      done: entry === true,
      notes: typeof entry === 'string' ? entry : '',
      extra: {},
    }));
  }
  return [];
}

function serializeChecklist(entries: ChecklistEntry[]): unknown {
  return entries
    .filter((entry) => entry.label.trim())
    .map((entry) => ({
      ...entry.extra,
      label: entry.label.trim(),
      done: entry.done,
      ...(entry.notes.trim() ? { notes: entry.notes.trim() } : {}),
    }));
}

const linePreview = (item: DraftItem): number =>
  Math.max(0, Math.round(item.quantity * item.unitPriceCents) - item.discountCents);

export default function ServiceOrderForm({ orderId }: { orderId?: string }) {
  const ready = useRequireAuth(['admin', 'manager', 'attendant', 'technician']);
  const router = useRouter();
  const manager = isManagerOrAdmin();
  const claims = getClaims();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [order, setOrder] = useState<ServiceOrderDetail | null>(null);

  const [branches, setBranches] = useState<Branch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [locations, setLocations] = useState<ServiceLocation[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [technicians, setTechnicians] = useState<Map<string, string>>(new Map());

  const [serial, setSerial] = useState('');
  const [warrantyAlert, setWarrantyAlert] = useState<WarrantyAlert | null>(null);
  const [serialHistory, setSerialHistory] = useState<ServiceOrder[]>([]);

  const [customerId, setCustomerId] = useState('');
  const [assetId, setAssetId] = useState('');
  const [serviceLocationId, setServiceLocationId] = useState('');
  const [technicianId, setTechnicianId] = useState('');
  const [branchId, setBranchId] = useState('');
  const [priority, setPriority] = useState<ServiceOrderPriority>('normal');
  const [reportedIssue, setReportedIssue] = useState('');
  const [foundIssue, setFoundIssue] = useState('');
  const [technicalReport, setTechnicalReport] = useState('');
  const [warrantyDays, setWarrantyDays] = useState(90);
  const [commissionRateBps, setCommissionRateBps] = useState(0);
  const [checklist, setChecklist] = useState<ChecklistEntry[]>([]);
  const [items, setItems] = useState<DraftItem[]>([]);

  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogType, setCatalogType] = useState('');
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);

  const [targetStatus, setTargetStatus] = useState<ServiceOrderStatus>('em_triagem');
  const [approvedByName, setApprovedByName] = useState('');
  const [approvalChannel, setApprovalChannel] = useState<ApprovalChannel>('presencial');
  const [attachmentKind, setAttachmentKind] = useState<AttachmentKind>('before');
  const [uploading, setUploading] = useState(false);

  const customerLoadRef = useRef(0);

  const loadCustomerData = useCallback(
    async (id: string, keep?: { assetId?: string; serviceLocationId?: string }) => {
      const ticket = ++customerLoadRef.current;
      const [customerData, locationData, assetData] = await Promise.all([
        apiFetch<Customer>(`/customers/${id}`),
        apiFetch<ServiceLocation[]>(`/customers/${id}/locations`),
        apiFetch<Asset[]>(`/assets${qs({ customerId: id, limit: 100 })}`),
      ]);
      if (ticket !== customerLoadRef.current) return;
      setCustomer(customerData);
      setCustomers((previous) =>
        previous.some((entry) => entry.id === customerData.id)
          ? previous.map((entry) => (entry.id === customerData.id ? customerData : entry))
          : [customerData, ...previous],
      );
      setLocations(locationData);
      setAssets(assetData);
      setAssetId(keep?.assetId ?? '');
      setServiceLocationId(
        keep?.serviceLocationId ??
          locationData.find((location) => location.is_primary)?.id ??
          '',
      );
    },
    [],
  );

  const syncFromOrder = useCallback((detail: ServiceOrderDetail) => {
    setOrder(detail);
    setCustomerId(detail.customer_id);
    setAssetId(detail.asset_id ?? '');
    setServiceLocationId(detail.service_location_id ?? '');
    setTechnicianId(detail.technician_id ?? '');
    setBranchId(detail.branch_id ?? '');
    setPriority(detail.priority);
    setReportedIssue(detail.reported_issue ?? '');
    setFoundIssue(detail.found_issue ?? '');
    setTechnicalReport(detail.technical_report ?? '');
    setWarrantyDays(detail.warranty_days);
    setCommissionRateBps(detail.commission_rate_bps);
    setChecklist(parseChecklist(detail.checklist));
    setWarrantyAlert(detail.warranty_alert);
    setItems(
      detail.items.map((item) => ({
        key: item.id,
        catalogItemId: item.catalog_item_id,
        type: item.type,
        description: item.description,
        sku: item.sku,
        quantity: item.quantity,
        unitPriceCents: item.unit_price_cents,
        unitCostCents: item.unit_cost_cents,
        discountCents: item.discount_cents,
      })),
    );
    if (detail.technician_id) {
      setTechnicians((previous) => {
        const next = new Map(previous);
        next.set(detail.technician_id as string, detail.technician_name ?? (detail.technician_id as string));
        return next;
      });
    }
  }, []);

  const loadCatalog = useCallback(async (search: string, type: string) => {
    const data = await apiFetch<CatalogItem[]>(
      `/catalog-items${qs({ limit: 100, search: search.trim() || undefined, type: type || undefined })}`,
    );
    setCatalog(data);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [branchData, customerData, recentOrders] = await Promise.all([
          apiFetch<Branch[]>('/branches'),
          apiFetch<Customer[]>('/customers?limit=100'),
          apiFetch<ServiceOrder[]>('/service-orders?limit=100'),
        ]);
        if (cancelled) return;
        setBranches(branchData);
        setCustomers(customerData);
        const derived = new Map<string, string>();
        for (const entry of recentOrders) {
          if (entry.technician_id) {
            derived.set(entry.technician_id, entry.technician_name ?? entry.technician_id);
          }
        }
        setTechnicians(derived);
        await loadCatalog('', '');
        if (orderId) {
          const detail = await apiFetch<ServiceOrderDetail>(`/service-orders/${orderId}`);
          if (cancelled) return;
          syncFromOrder(detail);
          await loadCustomerData(detail.customer_id, {
            assetId: detail.asset_id ?? '',
            serviceLocationId: detail.service_location_id ?? '',
          });
        }
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, orderId, loadCatalog, loadCustomerData, syncFromOrder]);

  async function handleCustomerChange(id: string) {
    setCustomerId(id);
    setWarrantyAlert(order?.warranty_alert ?? null);
    setSerialHistory([]);
    if (!id) {
      setCustomer(null);
      setLocations([]);
      setAssets([]);
      setAssetId('');
      setServiceLocationId('');
      return;
    }
    // Trocar cliente limpa equipamento/local incompatíveis.
    setAssetId('');
    setServiceLocationId('');
    try {
      await loadCustomerData(id);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function searchCustomers() {
    try {
      setCustomers(
        await apiFetch<Customer[]>(
          `/customers${qs({ limit: 100, search: customerSearch.trim() || undefined })}`,
        ),
      );
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function searchSerial() {
    const value = serial.trim();
    if (!value) return;
    setError(null);
    try {
      const result = await apiFetch<BySerialResponse>(
        `/service-orders/by-serial/${encodeURIComponent(value)}`,
      );
      setCustomerId(result.customer.id);
      setWarrantyAlert(result.warranty_alert);
      setSerialHistory(result.service_orders);
      setNotice(
        `Equipamento ${result.asset.serial_number} vinculado a ${result.customer.name}.`,
      );
      await loadCustomerData(result.customer.id, {
        assetId: result.asset.id,
        serviceLocationId: result.asset.service_location_id ?? '',
      });
      // Sem local no asset, loadCustomerData seleciona o local principal do cliente.
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  function addCatalogItem(catalogItem: CatalogItem) {
    setItems((previous) => [
      ...previous,
      {
        key: crypto.randomUUID(),
        catalogItemId: catalogItem.id,
        type: catalogItem.type,
        description: catalogItem.name,
        sku: catalogItem.sku,
        quantity: 1,
        unitPriceCents: catalogItem.sale_price_cents,
        discountCents: 0,
      },
    ]);
  }

  function addLooseItem(type: CatalogItemType) {
    setItems((previous) => [
      ...previous,
      {
        key: crypto.randomUUID(),
        catalogItemId: null,
        type,
        description: '',
        sku: null,
        quantity: 1,
        unitPriceCents: 0,
        discountCents: 0,
      },
    ]);
  }

  function updateItem(key: string, patch: Partial<DraftItem>) {
    setItems((previous) =>
      previous.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  }

  async function handleSave() {
    setError(null);
    setNotice(null);
    if (!customerId) {
      setError('Selecione o cliente (ou busque pelo serial number).');
      return;
    }
    if (items.some((item) => !item.description.trim() || item.quantity <= 0)) {
      setError('Itens precisam de descrição e quantidade maior que zero.');
      return;
    }
    const itemPayload: ItemPayload[] = items.map((item) => ({
      catalogItemId: item.catalogItemId,
      type: item.type,
      description: item.description.trim(),
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      ...(item.unitCostCents !== undefined ? { unitCostCents: item.unitCostCents } : {}),
      discountCents: item.discountCents,
    }));
    const body: Record<string, unknown> = {
      customerId,
      assetId: assetId || null,
      serviceLocationId: serviceLocationId || null,
      technicianId: technicianId.trim() || null,
      branchId: branchId || null,
      priority,
      reportedIssue: reportedIssue.trim() || null,
      foundIssue: foundIssue.trim() || null,
      technicalReport: technicalReport.trim() || null,
      checklist: serializeChecklist(checklist),
      warrantyDays,
      items: itemPayload,
      // PATCH com commissionRateBps exige manager/admin na API; sem o papel, omite.
      ...(manager ? { commissionRateBps } : {}),
    };
    setSaving(true);
    try {
      if (orderId) {
        const detail = await apiFetch<ServiceOrderDetail>(`/service-orders/${orderId}`, {
          method: 'PATCH',
          body,
        });
        syncFromOrder(detail);
        setNotice(`OS #${detail.code} salva. Totais recalculados pelo backend.`);
      } else {
        const detail = await apiFetch<ServiceOrderDetail>('/service-orders', {
          method: 'POST',
          body,
        });
        // Anexos só existem após criar: segue para a tela de edição.
        router.replace(`/service-orders/${detail.id}`);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleStatusChange() {
    if (!orderId) return;
    setError(null);
    setNotice(null);
    try {
      const detail = await apiFetch<ServiceOrderDetail>(`/service-orders/${orderId}/status`, {
        method: 'PATCH',
        body: {
          status: targetStatus,
          foundIssue: foundIssue.trim() || null,
          technicalReport: technicalReport.trim() || null,
          checklist: serializeChecklist(checklist),
          warrantyDays,
        },
      });
      syncFromOrder(detail);
      setNotice(`Status atualizado para ${STATUS_LABELS[detail.status]}.`);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleApprove() {
    if (!orderId) return;
    setError(null);
    try {
      const detail = await apiFetch<ServiceOrderDetail>(`/service-orders/${orderId}/approve`, {
        method: 'POST',
        body: { approvedByName: approvedByName.trim(), approvalChannel },
      });
      syncFromOrder(detail);
      setNotice('Aceite registrado; OS aprovada.');
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleCancelOrder() {
    if (!orderId || !window.confirm('Cancelar esta OS? O histórico é preservado.')) return;
    try {
      await apiFetch<void>(`/service-orders/${orderId}`, { method: 'DELETE' });
      router.replace('/kanban');
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function reloadAttachments() {
    if (!orderId) return;
    const attachments = await apiFetch<ServiceOrderAttachment[]>(
      `/service-orders/${orderId}/attachments`,
    );
    setOrder((previous) => (previous ? { ...previous, attachments } : previous));
  }

  async function handleUpload(file: File) {
    if (!orderId) return;
    setUploading(true);
    setError(null);
    try {
      const presigned = await apiFetch<PresignUploadResponse>(
        `/service-orders/${orderId}/attachments/presign-upload`,
        {
          method: 'POST',
          body: {
            kind: attachmentKind,
            fileName: file.name,
            contentType: file.type || 'application/octet-stream',
            sizeBytes: file.size,
          },
        },
      );
      const put = await fetch(presigned.upload_url, {
        method: 'PUT',
        headers: presigned.headers,
        body: file,
      });
      if (!put.ok) throw new Error(`Upload falhou (HTTP ${put.status})`);
      await apiFetch<ServiceOrderAttachment>(
        `/service-orders/${orderId}/attachments/${presigned.attachment.id}/confirm`,
        { method: 'POST' },
      );
      await reloadAttachments();
      setNotice(`Anexo ${file.name} enviado.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setUploading(false);
    }
  }

  async function handleDownload(attachment: ServiceOrderAttachment) {
    if (!orderId) return;
    try {
      const result = await apiFetch<DownloadUrlResponse>(
        `/service-orders/${orderId}/attachments/${attachment.id}/download-url`,
      );
      if (result.download_url.startsWith('data:')) {
        // Anexo inline (assinatura do portal): navegador bloqueia abrir
        // data URL direto, entao abre via blob URL.
        const [meta, base64] = result.download_url.split(',');
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        const blobUrl = URL.createObjectURL(
          new Blob([bytes], { type: meta.split(':')[1]?.split(';')[0] }),
        );
        window.open(blobUrl, '_blank', 'noopener,noreferrer');
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      } else {
        window.open(result.download_url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleDeleteAttachment(attachment: ServiceOrderAttachment) {
    if (!orderId || !window.confirm(`Excluir anexo ${attachment.file_name}?`)) return;
    try {
      await apiFetch<void>(`/service-orders/${orderId}/attachments/${attachment.id}`, {
        method: 'DELETE',
      });
      await reloadAttachments();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  if (!ready || loading) {
    return <main className="mx-auto max-w-6xl px-4 py-10"><Loading /></main>;
  }

  const previewParts = items.filter((i) => i.type === 'product').reduce((s, i) => s + linePreview(i), 0);
  const previewServices = items.filter((i) => i.type === 'service').reduce((s, i) => s + linePreview(i), 0);
  const selectedAsset = assets.find((asset) => asset.id === assetId) ?? null;
  const closed = order?.status === 'entregue' || order?.status === 'cancelada';

  return (
    <main className="mx-auto max-w-6xl space-y-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">
          {order ? `OS #${order.code} — ${STATUS_LABELS[order.status]}` : 'Nova ordem de serviço'}
        </h1>
        <div className="flex gap-2">
          <Link href="/kanban" className={btnSecondaryCls}>Voltar ao Kanban</Link>
          <button type="button" className={btnCls} disabled={saving || closed} onClick={() => void handleSave()}>
            {saving ? 'Salvando…' : orderId ? 'Salvar OS' : 'Criar OS'}
          </button>
        </div>
      </div>

      <ErrorBox message={error} />
      <NoticeBox message={notice} />
      {warrantyAlert && (
        <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <strong>Garantia ativa:</strong> este equipamento tem a OS #{warrantyAlert.parent_code} (
          {STATUS_LABELS[warrantyAlert.parent_status]}) concluída em{' '}
          {formatDateTime(warrantyAlert.completed_at)}, com garantia até{' '}
          {formatDate(warrantyAlert.warranty_until)}. Uma nova OS será vinculada à original.
        </div>
      )}
      {order?.parent_service_order_id && (
        <p className="text-sm text-zinc-600">
          OS de retorno vinculada à OS original{' '}
          <Link className="underline" href={`/service-orders/${order.parent_service_order_id}`}>
            (abrir)
          </Link>
          .
        </p>
      )}
      {order?.approved_at && (
        <p className="text-sm text-zinc-600">
          Aprovada por {order.approved_by_name} em {formatDateTime(order.approved_at)} via{' '}
          {order.approval_channel}.
        </p>
      )}

      <Section title="Busca reversa por serial number">
        <div className="flex flex-wrap gap-2">
          <input
            className={`${inputCls} max-w-xs`}
            value={serial}
            onChange={(e) => setSerial(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void searchSerial();
            }}
            placeholder="Serial number do equipamento"
          />
          <button type="button" className={btnSecondaryCls} onClick={() => void searchSerial()}>
            Buscar e autopreencher
          </button>
        </div>
        {serialHistory.length > 0 && (
          <ul className="mt-3 space-y-1 text-sm text-zinc-700">
            {serialHistory.map((entry) => (
              <li key={entry.id}>
                <Link className="underline" href={`/service-orders/${entry.id}`}>
                  OS #{entry.code}
                </Link>{' '}
                — {STATUS_LABELS[entry.status]} · aberta em {formatDateTime(entry.opened_at)} ·{' '}
                {formatBRL(entry.total_cents)}
                {entry.warranty_until ? ` · garantia até ${formatDate(entry.warranty_until)}` : ''}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Cliente, local e equipamento">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="flex gap-2">
            <div className="flex-1">
              <Field label="Buscar cliente (nome, documento, e-mail)">
                <input
                  className={inputCls}
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void searchCustomers();
                  }}
                />
              </Field>
            </div>
            <div className="flex items-end">
              <button type="button" className={btnSecondaryCls} onClick={() => void searchCustomers()}>
                Buscar
              </button>
            </div>
          </div>
          <Field label="Cliente">
            <select
              className={inputCls}
              value={customerId}
              onChange={(e) => void handleCustomerChange(e.target.value)}
            >
              <option value="">Selecione o cliente</option>
              {customers.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                  {entry.trade_name ? ` (${entry.trade_name})` : ''}
                </option>
              ))}
            </select>
          </Field>
        </div>

        {customer ? (
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div className="rounded-md bg-zinc-50 p-3 text-sm text-zinc-800">
              <p className="font-semibold">{customer.name}</p>
              {customer.trade_name && <p>Nome fantasia: {customer.trade_name}</p>}
              <p>
                {customer.document_type.toUpperCase()}:{' '}
                {formatDocument(customer.document, customer.document_type)}
              </p>
              {customer.contact_name && <p>Contato: {customer.contact_name}</p>}
              {customer.email && <p>E-mail: {customer.email}</p>}
              {customer.phone && <p>Telefone: {customer.phone}</p>}
              {customer.mobile && <p>Celular: {customer.mobile}</p>}
              {customer.whatsapp && <p>WhatsApp: {customer.whatsapp}</p>}
              <p>Endereço: {formatAddress(customer)}</p>
              {customer.notes && <p>Observações: {customer.notes}</p>}
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-zinc-600">
                Locais de atendimento
              </span>
              {locations.length === 0 ? (
                <Empty text="Cliente sem locais cadastrados" />
              ) : (
                <ul className="space-y-2">
                  {locations.map((location) => (
                    <li
                      key={location.id}
                      className={`rounded-md border p-3 text-sm ${
                        serviceLocationId === location.id
                          ? 'border-zinc-900 bg-zinc-50'
                          : 'border-zinc-200'
                      }`}
                    >
                      <label className="flex cursor-pointer items-start gap-2">
                        <input
                          type="radio"
                          name="service-location"
                          className="mt-1"
                          checked={serviceLocationId === location.id}
                          onChange={() => setServiceLocationId(location.id)}
                        />
                        <span>
                          <span className="font-medium">
                            {location.label ?? 'Local sem rótulo'}
                            {location.is_primary ? ' (principal)' : ''}
                          </span>
                          <br />
                          {formatAddress(location)}
                          {location.notes ? <><br />{location.notes}</> : null}
                          {location.maps_url && (
                            <>
                              <br />
                              <a
                                href={location.maps_url}
                                target="_blank"
                                rel="noreferrer"
                                className="font-medium text-blue-700 underline"
                              >
                                Abrir no mapa (maps_url)
                              </a>
                            </>
                          )}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              {serviceLocationId && (
                <button
                  type="button"
                  className="mt-2 text-sm text-zinc-600 underline"
                  onClick={() => setServiceLocationId('')}
                >
                  Sem local específico
                </button>
              )}
            </div>
          </div>
        ) : (
          <Empty text="Selecione um cliente para ver dados, endereço e locais" />
        )}

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <Field label="Equipamento (somente do cliente selecionado)">
            <select
              className={inputCls}
              value={assetId}
              disabled={!customerId}
              onChange={(e) => setAssetId(e.target.value)}
            >
              <option value="">Sem equipamento</option>
              {assets.map((asset) => (
                <option key={asset.id} value={asset.id}>
                  {[asset.brand, asset.model].filter(Boolean).join(' ') || asset.category || 'Equipamento'}
                  {` · S/N ${asset.serial_number} · ${asset.status}`}
                </option>
              ))}
            </select>
          </Field>
          {selectedAsset && (
            <div className="rounded-md bg-zinc-50 p-3 text-sm text-zinc-800">
              <p>
                <strong>{[selectedAsset.brand, selectedAsset.model].filter(Boolean).join(' ')}</strong>
                {selectedAsset.category ? ` · ${selectedAsset.category}` : ''}
              </p>
              <p>Serial: {selectedAsset.serial_number} · Status: {selectedAsset.status}</p>
              {selectedAsset.description && <p>{selectedAsset.description}</p>}
              {selectedAsset.warranty_until && (
                <p>Garantia do equipamento até {formatDate(selectedAsset.warranty_until)}</p>
              )}
            </div>
          )}
        </div>
      </Section>

      <Section title="Dados da OS">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="Filial">
            <select className={inputCls} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">
                {claims?.branch_id ? 'Filial do login' : 'Sem filial / padrão'}
              </option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name} ({branch.code})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Técnico">
            <select
              className={inputCls}
              value={technicianId}
              onChange={(e) => setTechnicianId(e.target.value)}
            >
              <option value="">Não atribuído</option>
              {technicianId && !technicians.has(technicianId) && (
                <option value={technicianId}>{technicianId}</option>
              )}
              {[...technicians.entries()].map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </Field>
          <Field label="Técnico (UUID manual, se não listado)">
            <input
              className={inputCls}
              value={technicianId}
              onChange={(e) => setTechnicianId(e.target.value)}
              placeholder="UUID do usuário técnico"
            />
          </Field>
          <Field label="Prioridade">
            <select
              className={inputCls}
              value={priority}
              onChange={(e) => setPriority(e.target.value as ServiceOrderPriority)}
            >
              {SERVICE_ORDER_PRIORITIES.map((entry) => (
                <option key={entry} value={entry}>{PRIORITY_LABELS[entry]}</option>
              ))}
            </select>
          </Field>
          <Field label="Garantia (dias)">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={3650}
              value={warrantyDays}
              onChange={(e) => setWarrantyDays(Number(e.target.value) || 0)}
            />
          </Field>
          <Field label={`Comissão sobre serviços (${formatBps(commissionRateBps)} = ${commissionRateBps} bps)`}>
            <input
              className={inputCls}
              type="number"
              min={0}
              max={100}
              step={0.01}
              disabled={!manager}
              value={commissionRateBps / 100}
              onChange={(e) =>
                setCommissionRateBps(
                  Math.min(10000, Math.max(0, Math.round((Number(e.target.value) || 0) * 100))),
                )
              }
            />
          </Field>
        </div>
        {!manager && (
          <p className="mt-2 text-xs text-zinc-500">
            Comissão só pode ser alterada por manager/admin (regra da API).
          </p>
        )}
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <Field label="Problema relatado">
            <textarea className={inputCls} rows={4} value={reportedIssue} onChange={(e) => setReportedIssue(e.target.value)} />
          </Field>
          <Field label="Problema encontrado">
            <textarea className={inputCls} rows={4} value={foundIssue} onChange={(e) => setFoundIssue(e.target.value)} />
          </Field>
          <Field label="Laudo técnico (obrigatório p/ concluir)">
            <textarea className={inputCls} rows={4} value={technicalReport} onChange={(e) => setTechnicalReport(e.target.value)} />
          </Field>
        </div>
      </Section>

      <Section
        title="Checklist"
        actions={
          <button
            type="button"
            className={btnSecondaryCls}
            onClick={() => setChecklist((p) => [...p, { label: '', done: false, notes: '', extra: {} }])}
          >
            Adicionar item
          </button>
        }
      >
        {checklist.length === 0 ? (
          <Empty text="Checklist vazio" />
        ) : (
          <ul className="space-y-2">
            {checklist.map((entry, index) => (
              <li key={index} className="flex flex-wrap items-center gap-2">
                <input
                  type="checkbox"
                  checked={entry.done}
                  onChange={(e) =>
                    setChecklist((p) => p.map((c, i) => (i === index ? { ...c, done: e.target.checked } : c)))
                  }
                />
                <input
                  className={`${inputCls} max-w-xs flex-1`}
                  value={entry.label}
                  placeholder="Item do checklist"
                  onChange={(e) =>
                    setChecklist((p) => p.map((c, i) => (i === index ? { ...c, label: e.target.value } : c)))
                  }
                />
                <input
                  className={`${inputCls} max-w-xs flex-1`}
                  value={entry.notes}
                  placeholder="Observação"
                  onChange={(e) =>
                    setChecklist((p) => p.map((c, i) => (i === index ? { ...c, notes: e.target.value } : c)))
                  }
                />
                <button
                  type="button"
                  className={btnDangerCls}
                  onClick={() => setChecklist((p) => p.filter((_, i) => i !== index))}
                >
                  Remover
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Peças e serviços">
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-48 flex-1">
            <Field label="Buscar no catálogo">
              <input
                className={inputCls}
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void loadCatalog(catalogSearch, catalogType).catch((err: unknown) => setError(errorMessage(err)));
                }}
                placeholder="Nome ou SKU"
              />
            </Field>
          </div>
          <Field label="Tipo">
            <select className={inputCls} value={catalogType} onChange={(e) => setCatalogType(e.target.value)}>
              <option value="">Peças e serviços</option>
              <option value="product">Peças (product)</option>
              <option value="service">Serviços (service)</option>
            </select>
          </Field>
          <button
            type="button"
            className={btnSecondaryCls}
            onClick={() => void loadCatalog(catalogSearch, catalogType).catch((err: unknown) => setError(errorMessage(err)))}
          >
            Buscar
          </button>
          <button type="button" className={btnSecondaryCls} onClick={() => addLooseItem('product')}>
            + Peça avulsa
          </button>
          <button type="button" className={btnSecondaryCls} onClick={() => addLooseItem('service')}>
            + Serviço avulso
          </button>
        </div>
        {catalog.length > 0 && (
          <ul className="mt-3 max-h-56 divide-y divide-zinc-100 overflow-y-auto rounded-md border border-zinc-200">
            {catalog.map((catalogItem) => (
              <li key={catalogItem.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                <span>
                  <span className="font-medium">{catalogItem.name}</span>{' '}
                  <span className="text-zinc-500">
                    {catalogItem.sku} · {catalogItem.type === 'product' ? 'peça' : 'serviço'}
                    {catalogItem.type === 'product'
                      ? ` · disponível ${catalogItem.available_quantity} ${catalogItem.unit}`
                      : ''}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  {formatBRL(catalogItem.sale_price_cents)}
                  <button type="button" className={btnSecondaryCls} onClick={() => addCatalogItem(catalogItem)}>
                    Adicionar
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}

        {items.length === 0 ? (
          <Empty text="Nenhum item. Adicione peças/serviços do catálogo ou avulsos." />
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="text-left text-xs text-zinc-500">
                  <th className="py-1 pr-2">Tipo</th>
                  <th className="py-1 pr-2">Descrição</th>
                  <th className="py-1 pr-2">Qtd.</th>
                  <th className="py-1 pr-2">Preço unit. (R$)</th>
                  <th className="py-1 pr-2">Desconto (R$)</th>
                  <th className="py-1 pr-2 text-right">Linha (prévia)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.key} className="border-t border-zinc-100 align-top">
                    <td className="py-2 pr-2">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${item.type === 'product' ? 'bg-blue-50 text-blue-700' : 'bg-violet-50 text-violet-700'}`}>
                        {item.type === 'product' ? 'Peça' : 'Serviço'}
                      </span>
                      {item.sku && <div className="mt-1 text-xs text-zinc-500">{item.sku}</div>}
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className={inputCls}
                        value={item.description}
                        onChange={(e) => updateItem(item.key, { description: e.target.value })}
                      />
                    </td>
                    <td className="w-24 py-2 pr-2">
                      <input
                        className={inputCls}
                        type="number"
                        min={0}
                        step={0.001}
                        value={item.quantity}
                        onChange={(e) => updateItem(item.key, { quantity: Number(e.target.value) || 0 })}
                      />
                    </td>
                    <td className="w-32 py-2 pr-2">
                      <MoneyInput cents={item.unitPriceCents} onChange={(cents) => updateItem(item.key, { unitPriceCents: cents })} />
                    </td>
                    <td className="w-32 py-2 pr-2">
                      <MoneyInput cents={item.discountCents} onChange={(cents) => updateItem(item.key, { discountCents: cents })} />
                    </td>
                    <td className="py-2 pr-2 text-right font-medium">{formatBRL(linePreview(item))}</td>
                    <td className="py-2">
                      <button
                        type="button"
                        className={btnDangerCls}
                        onClick={() => setItems((p) => p.filter((entry) => entry.key !== item.key))}
                      >
                        Remover
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <div className="rounded-md bg-zinc-50 p-3 text-sm">
            <p className="font-medium">Prévia local (não é a fonte da verdade)</p>
            <p>Peças: {formatBRL(previewParts)} · Serviços: {formatBRL(previewServices)}</p>
            <p>Total prévio: {formatBRL(previewParts + previewServices)}</p>
          </div>
          <div className="rounded-md bg-emerald-50 p-3 text-sm">
            <p className="font-medium">Totais do backend {order ? `(OS #${order.code})` : '(após salvar)'}</p>
            {order ? (
              <>
                <p>Peças: {formatBRL(order.parts_total_cents)} · Serviços: {formatBRL(order.services_total_cents)}</p>
                <p className="font-semibold">Total: {formatBRL(order.total_cents)}</p>
                <p>
                  Comissão: {formatBRL(order.commission_cents)} ({formatBps(order.commission_rate_bps)} sobre serviços)
                </p>
              </>
            ) : (
              <p>Salve a OS para ver os totais calculados pelo backend.</p>
            )}
          </div>
        </div>
      </Section>

      {order && orderId && (
        <Section title="Status e aceite">
          <div className="flex flex-wrap items-end gap-2">
            <Field label={`Mover de ${STATUS_LABELS[order.status]} para`}>
              <select
                className={inputCls}
                value={targetStatus}
                onChange={(e) => setTargetStatus(e.target.value as ServiceOrderStatus)}
              >
                {SERVICE_ORDER_STATUSES.filter((status) => status !== order.status).map((status) => (
                  <option key={status} value={status}>{STATUS_LABELS[status]}</option>
                ))}
              </select>
            </Field>
            <button type="button" className={btnSecondaryCls} onClick={() => void handleStatusChange()}>
              Aplicar status
            </button>
            {manager && !closed && (
              <button type="button" className={btnDangerCls} onClick={() => void handleCancelOrder()}>
                Cancelar OS
              </button>
            )}
          </div>
          <p className="mt-2 text-xs text-zinc-500">
            “Aprovada” só via aceite abaixo; “concluída” exige laudo técnico. Erros 409 da máquina
            de estados são exibidos acima.
          </p>
          {order.status === 'aguardando_aprovacao' && !order.approved_at && (
            <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-zinc-100 pt-4">
              <Field label="Aprovado por (nome)">
                <input className={inputCls} value={approvedByName} onChange={(e) => setApprovedByName(e.target.value)} />
              </Field>
              <Field label="Canal de aprovação">
                <select
                  className={inputCls}
                  value={approvalChannel}
                  onChange={(e) => setApprovalChannel(e.target.value as ApprovalChannel)}
                >
                  <option value="presencial">Presencial</option>
                  <option value="portal">Portal</option>
                </select>
              </Field>
              <button
                type="button"
                className={btnCls}
                disabled={!approvedByName.trim()}
                onClick={() => void handleApprove()}
              >
                Registrar aceite e aprovar
              </button>
            </div>
          )}
        </Section>
      )}

      <Section title="Fotos antes/depois, assinatura e documentos">
        {!orderId ? (
          <Empty text="Crie a OS primeiro; os anexos são habilitados na tela de edição." />
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Tipo de anexo">
                <select
                  className={inputCls}
                  value={attachmentKind}
                  onChange={(e) => setAttachmentKind(e.target.value as AttachmentKind)}
                >
                  {(Object.keys(ATTACHMENT_KIND_LABELS) as AttachmentKind[]).map((kind) => (
                    <option key={kind} value={kind}>{ATTACHMENT_KIND_LABELS[kind]}</option>
                  ))}
                </select>
              </Field>
              <Field label={attachmentKind === 'document' ? 'Arquivo' : 'Imagem (foto/assinatura)'}>
                <input
                  className={inputCls}
                  type="file"
                  accept={attachmentKind === 'document' ? undefined : 'image/*'}
                  disabled={uploading}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleUpload(file);
                    e.target.value = '';
                  }}
                />
              </Field>
              {uploading && <span className="text-sm text-zinc-500">Enviando…</span>}
            </div>
            {!order || order.attachments.length === 0 ? (
              <Empty text="Nenhum anexo" />
            ) : (
              <ul className="mt-3 divide-y divide-zinc-100">
                {order.attachments.map((attachment) => (
                  <li key={attachment.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span>
                      <span className="font-medium">{ATTACHMENT_KIND_LABELS[attachment.kind]}</span>{' '}
                      {attachment.file_name}{' '}
                      <span className="text-zinc-500">
                        · {attachment.status === 'uploaded' ? 'enviado' : 'pendente de confirmação'}
                        {attachment.size_bytes !== null
                          ? ` · ${(attachment.size_bytes / 1024).toFixed(1)} KB`
                          : ''}
                        {attachment.uploaded_at ? ` · ${formatDateTime(attachment.uploaded_at)}` : ''}
                      </span>
                    </span>
                    <span className="flex gap-2">
                      <button
                        type="button"
                        className={btnSecondaryCls}
                        disabled={attachment.status !== 'uploaded'}
                        onClick={() => void handleDownload(attachment)}
                      >
                        Baixar / abrir
                      </button>
                      {manager && (
                        <button
                          type="button"
                          className={btnDangerCls}
                          onClick={() => void handleDeleteAttachment(attachment)}
                        >
                          Excluir
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {!manager && (
              <p className="mt-2 text-xs text-zinc-500">
                Exclusão de anexos é restrita a manager/admin (regra da API).
              </p>
            )}
          </>
        )}
      </Section>

      <div className="flex justify-end gap-2 pb-6">
        <Link href="/kanban" className={btnSecondaryCls}>Voltar ao Kanban</Link>
        <button type="button" className={btnCls} disabled={saving || closed} onClick={() => void handleSave()}>
          {saving ? 'Salvando…' : orderId ? 'Salvar OS' : 'Criar OS'}
        </button>
      </div>
    </main>
  );
}
