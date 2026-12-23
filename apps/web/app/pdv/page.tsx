'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiFetch, errorMessage, getClaims, isManagerOrAdmin, qs } from '../lib/api';
import {
  CASH_MOVEMENT_LABELS,
  formatBRL,
  formatDate,
  formatDateTime,
  PAYMENT_METHOD_LABELS,
  STATUS_LABELS,
} from '../lib/format';
import {
  PAYMENT_METHODS,
  SERVICE_ORDER_STATUSES,
  type Branch,
  type CashRegister,
  type CatalogItem,
  type CatalogItemType,
  type Customer,
  type ItemPayload,
  type PaymentMethod,
  type Sale,
  type SaleDetail,
  type ServiceOrder,
  type ServiceOrderDetail,
  type ServiceOrderStatus,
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

interface CartItem {
  key: string;
  catalogItemId: string | null;
  type: CatalogItemType;
  description: string;
  sku: string | null;
  quantity: number;
  unitPriceCents: number;
  discountCents: number;
}

interface PaymentDraft {
  key: string;
  method: PaymentMethod;
  amountCents: number;
  installments: number;
  dueDate: string;
}

const lineTotal = (item: CartItem): number =>
  Math.max(0, Math.round(item.quantity * item.unitPriceCents) - item.discountCents);

export default function PdvPage() {
  const ready = useRequireAuth(['admin', 'manager', 'attendant']);
  const manager = isManagerOrAdmin();
  const claims = getClaims();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [register, setRegister] = useState<CashRegister | null>(null);
  const [closedRegister, setClosedRegister] = useState<CashRegister | null>(null);

  const [openBranchId, setOpenBranchId] = useState('');
  const [openingCents, setOpeningCents] = useState(0);
  const [openNotes, setOpenNotes] = useState('');
  const [movementCents, setMovementCents] = useState(0);
  const [movementNotes, setMovementNotes] = useState('');
  const [countedCents, setCountedCents] = useState(0);
  const [closeNotes, setCloseNotes] = useState('');

  // Edição auditada do caixa (manager/admin)
  const [editRegisterNotes, setEditRegisterNotes] = useState('');
  const [editOpeningCents, setEditOpeningCents] = useState(0);
  const [editCountedCents, setEditCountedCents] = useState(0);

  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogType, setCatalogType] = useState('');
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [discountCents, setDiscountCents] = useState(0);
  const [saleNotes, setSaleNotes] = useState('');
  const [receivableDueDate, setReceivableDueDate] = useState('');
  const [payments, setPayments] = useState<PaymentDraft[]>([
    { key: 'initial', method: 'cash', amountCents: 0, installments: 1, dueDate: '' },
  ]);
  const [cashReceivedCents, setCashReceivedCents] = useState(0);
  const [selling, setSelling] = useState(false);
  const [lastSale, setLastSale] = useState<SaleDetail | null>(null);
  const idempotencyRef = useRef<{ key: string; fingerprint: string } | null>(null);

  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatus, setOrderStatus] = useState('');
  const [orders, setOrders] = useState<ServiceOrder[]>([]);
  const [importedOrder, setImportedOrder] = useState<ServiceOrderDetail | null>(null);

  const [recentSales, setRecentSales] = useState<Sale[]>([]);
  const [editSale, setEditSale] = useState<SaleDetail | null>(null);
  const [editSaleCustomerId, setEditSaleCustomerId] = useState('');
  const [editSaleNotes, setEditSaleNotes] = useState('');
  const [editSaleDiscountCents, setEditSaleDiscountCents] = useState(0);

  const syncRegisterEdit = useCallback((target: CashRegister | null) => {
    if (!target) return;
    setEditRegisterNotes(target.notes ?? '');
    setEditOpeningCents(target.opening_amount_cents);
    setEditCountedCents(target.counted_amount_cents ?? 0);
  }, []);

  const loadRegister = useCallback(async () => {
    try {
      const current = await apiFetch<CashRegister>('/cash-registers/current');
      setRegister(current);
      syncRegisterEdit(current);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'cash_register_not_open') {
        setRegister(null);
      } else {
        throw err;
      }
    }
  }, [syncRegisterEdit]);

  const loadCatalog = useCallback(async (search: string, type: string) => {
    setCatalog(
      await apiFetch<CatalogItem[]>(
        `/catalog-items${qs({ limit: 100, search: search.trim() || undefined, type: type || undefined })}`,
      ),
    );
  }, []);

  const loadOrders = useCallback(async (search: string, status: string) => {
    setOrders(
      await apiFetch<ServiceOrder[]>(
        `/service-orders${qs({
          limit: 50,
          search: search.trim() || undefined,
          status: status || undefined,
        })}`,
      ),
    );
  }, []);

  const loadRecentSales = useCallback(async () => {
    setRecentSales(await apiFetch<Sale[]>('/sales?limit=20'));
  }, []);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [branchData, customerData] = await Promise.all([
          apiFetch<Branch[]>('/branches'),
          apiFetch<Customer[]>('/customers?limit=100'),
        ]);
        if (cancelled) return;
        setBranches(branchData);
        setCustomers(customerData);
        await Promise.all([loadRegister(), loadCatalog('', ''), loadOrders('', ''), loadRecentSales()]);
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, loadRegister, loadCatalog, loadOrders, loadRecentSales]);

  async function run(action: () => Promise<void>) {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleOpenRegister() {
    await run(async () => {
      const created = await apiFetch<CashRegister>('/cash-registers', {
        method: 'POST',
        body: {
          branchId: openBranchId || null,
          openingAmountCents: openingCents,
          notes: openNotes.trim() || null,
        },
      });
      setRegister(created);
      setClosedRegister(null);
      syncRegisterEdit(created);
      setNotice('Caixa aberto.');
    });
  }

  async function handleMovement(kind: 'supply' | 'withdrawal') {
    if (!register) return;
    await run(async () => {
      const updated = await apiFetch<CashRegister>(`/cash-registers/${register.id}/${kind}`, {
        method: 'POST',
        body: { amountCents: movementCents, notes: movementNotes.trim() || null },
      });
      setRegister(updated);
      syncRegisterEdit(updated);
      setMovementCents(0);
      setMovementNotes('');
      setNotice(kind === 'supply' ? 'Suprimento registrado.' : 'Sangria registrada.');
    });
  }

  async function handleCloseRegister() {
    if (!register) return;
    await run(async () => {
      const closed = await apiFetch<CashRegister>(`/cash-registers/${register.id}/close`, {
        method: 'POST',
        body: { countedAmountCents: countedCents, notes: closeNotes.trim() || null },
      });
      setRegister(null);
      setClosedRegister(closed);
      syncRegisterEdit(closed);
      setNotice('Caixa fechado.');
    });
  }

  async function handleEditRegister() {
    const target = register ?? closedRegister;
    if (!target) return;
    await run(async () => {
      const updated = await apiFetch<CashRegister>(`/cash-registers/${target.id}`, {
        method: 'PATCH',
        body: {
          notes: editRegisterNotes.trim() || null,
          openingAmountCents: editOpeningCents,
          ...(target.status === 'closed' ? { countedAmountCents: editCountedCents } : {}),
        },
      });
      if (updated.status === 'open') setRegister(updated);
      else setClosedRegister(updated);
      syncRegisterEdit(updated);
      setNotice('Caixa editado (alteração auditada).');
    });
  }

  function addCatalogItem(catalogItem: CatalogItem) {
    setImportedOrder(null);
    setCart((previous) => {
      const existing = previous.find((item) => item.catalogItemId === catalogItem.id);
      if (existing) {
        return previous.map((item) =>
          item.key === existing.key ? { ...item, quantity: item.quantity + 1 } : item,
        );
      }
      return [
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
      ];
    });
  }

  function addLooseItem(type: CatalogItemType) {
    setImportedOrder(null);
    setCart((previous) => [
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

  async function handleImportOrder(order: ServiceOrder) {
    await run(async () => {
      const detail = await apiFetch<ServiceOrderDetail>(`/service-orders/${order.id}`);
      if (detail.items.length === 0) {
        throw new Error(`OS #${detail.code} não tem itens para importar.`);
      }
      setImportedOrder(detail);
      setCart([]);
      setCustomerId(detail.customer_id);
      setCustomers((previous) =>
        previous.some((entry) => entry.id === detail.customer_id)
          ? previous
          : [
              ...previous,
              {
                id: detail.customer_id,
                name: detail.customer_name,
              } as Customer,
            ],
      );
      setNotice(`OS #${detail.code} importada (${formatBRL(detail.total_cents)}).`);
    });
  }

  const subtotalCents = importedOrder
    ? importedOrder.total_cents
    : cart.reduce((sum, item) => sum + lineTotal(item), 0);
  const totalCents = Math.max(0, subtotalCents - discountCents);
  const paidCents = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
  const remainingCents = totalCents - paidCents;
  const cashPaidCents = payments
    .filter((payment) => payment.method === 'cash')
    .reduce((sum, payment) => sum + payment.amountCents, 0);
  const changeCents = cashReceivedCents > 0 ? cashReceivedCents - cashPaidCents : 0;

  async function handleSale() {
    setError(null);
    setNotice(null);
    if (!register) {
      setError('Abra o caixa antes de vender.');
      return;
    }
    if (!importedOrder && cart.length === 0) {
      setError('Carrinho vazio: adicione itens ou importe uma OS.');
      return;
    }
    if (!importedOrder && cart.some((item) => !item.description.trim() || item.quantity <= 0)) {
      setError('Itens do carrinho precisam de descrição e quantidade maior que zero.');
      return;
    }
    if (discountCents > subtotalCents) {
      setError('Desconto maior que o subtotal.');
      return;
    }
    if (paidCents > totalCents) {
      setError(
        `Pagamentos (${formatBRL(paidCents)}) excedem o total (${formatBRL(totalCents)}). ` +
          'Ajuste os meios de pagamento; troco é calculado pelo valor recebido em dinheiro.',
      );
      return;
    }
    const activePayments = payments.filter((payment) => payment.amountCents > 0);
    const body: Record<string, unknown> = {
      cashRegisterId: register.id,
      customerId: customerId || null,
      discountCents,
      notes: saleNotes.trim() || null,
      receivableDueDate: receivableDueDate || null,
      payments: activePayments.map((payment) => ({
        method: payment.method,
        amountCents: payment.amountCents,
        installments: payment.method === 'card_credit' ? payment.installments : 1,
        dueDate: payment.method === 'boleto' && payment.dueDate ? payment.dueDate : null,
      })),
      ...(importedOrder
        ? { serviceOrderId: importedOrder.id }
        : {
            items: cart.map(
              (item): ItemPayload => ({
                catalogItemId: item.catalogItemId,
                type: item.type,
                description: item.description.trim(),
                quantity: item.quantity,
                unitPriceCents: item.unitPriceCents,
                discountCents: item.discountCents,
              }),
            ),
          }),
    };
    // Mesma chave em retry do mesmo carrinho; nova se o payload mudou.
    const fingerprint = JSON.stringify(body);
    if (!idempotencyRef.current || idempotencyRef.current.fingerprint !== fingerprint) {
      idempotencyRef.current = { key: crypto.randomUUID(), fingerprint };
    }
    setSelling(true);
    try {
      const sale = await apiFetch<SaleDetail>('/sales', {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': idempotencyRef.current.key },
      });
      setLastSale(sale);
      idempotencyRef.current = null;
      setCart([]);
      setImportedOrder(null);
      setDiscountCents(0);
      setSaleNotes('');
      setReceivableDueDate('');
      setCashReceivedCents(0);
      setPayments([
        { key: crypto.randomUUID(), method: 'cash', amountCents: 0, installments: 1, dueDate: '' },
      ]);
      setNotice(`Venda #${sale.code} concluída: ${formatBRL(sale.total_cents)}.`);
      await Promise.all([loadRegister(), loadRecentSales(), loadOrders(orderSearch, orderStatus)]);
    } catch (err) {
      // Mantém a Idempotency-Key: retry do mesmo carrinho não duplica a venda.
      setError(errorMessage(err));
    } finally {
      setSelling(false);
    }
  }

  async function selectSaleForEdit(saleId: string) {
    if (!saleId) {
      setEditSale(null);
      return;
    }
    await run(async () => {
      const detail = await apiFetch<SaleDetail>(`/sales/${saleId}`);
      setEditSale(detail);
      setEditSaleCustomerId(detail.customer_id ?? '');
      setEditSaleNotes(detail.notes ?? '');
      setEditSaleDiscountCents(detail.discount_cents);
    });
  }

  async function handleEditSale() {
    if (!editSale) return;
    await run(async () => {
      const updated = await apiFetch<SaleDetail>(`/sales/${editSale.id}`, {
        method: 'PATCH',
        body: {
          customerId: editSaleCustomerId || null,
          notes: editSaleNotes.trim() || null,
          discountCents: editSaleDiscountCents,
        },
      });
      setEditSale(updated);
      setNotice(`Venda #${updated.code} editada (alteração auditada).`);
      await Promise.all([loadRecentSales(), loadRegister()]);
    });
  }

  if (!ready || loading) {
    return <main className="mx-auto max-w-7xl px-4 py-10"><Loading /></main>;
  }

  const editableRegister = register ?? closedRegister;

  return (
    <main className="mx-auto max-w-7xl space-y-4 px-4 py-6">
      <h1 className="text-xl font-semibold">PDV</h1>
      <ErrorBox message={error} />
      <NoticeBox message={notice} />

      <Section title="Caixa">
        {!register && !closedRegister && (
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Filial">
              <select className={inputCls} value={openBranchId} onChange={(e) => setOpenBranchId(e.target.value)}>
                <option value="">{claims?.branch_id ? 'Filial do login' : 'Sem filial / padrão'}</option>
                {branches.map((branch) => (
                  <option key={branch.id} value={branch.id}>{branch.name} ({branch.code})</option>
                ))}
              </select>
            </Field>
            <Field label="Valor de abertura (R$)">
              <MoneyInput cents={openingCents} onChange={setOpeningCents} />
            </Field>
            <Field label="Observações">
              <input className={inputCls} value={openNotes} onChange={(e) => setOpenNotes(e.target.value)} />
            </Field>
            <button type="button" className={btnCls} onClick={() => void handleOpenRegister()}>
              Abrir caixa
            </button>
          </div>
        )}

        {register && (
          <div className="space-y-4">
            <p className="text-sm text-zinc-800">
              Caixa aberto em {formatDateTime(register.opened_at)} · abertura{' '}
              {formatBRL(register.opening_amount_cents)} ·{' '}
              <strong>saldo em espécie {formatBRL(register.balance_cents ?? 0)}</strong>
              {register.notes ? ` · ${register.notes}` : ''}
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Suprimento / sangria (R$)">
                <MoneyInput cents={movementCents} onChange={setMovementCents} />
              </Field>
              <Field label="Motivo">
                <input className={inputCls} value={movementNotes} onChange={(e) => setMovementNotes(e.target.value)} />
              </Field>
              <button type="button" className={btnSecondaryCls} disabled={movementCents <= 0} onClick={() => void handleMovement('supply')}>
                Suprimento
              </button>
              <button type="button" className={btnSecondaryCls} disabled={movementCents <= 0} onClick={() => void handleMovement('withdrawal')}>
                Sangria
              </button>
            </div>
            <div className="flex flex-wrap items-end gap-3 border-t border-zinc-100 pt-4">
              <Field label="Valor contado no fechamento (R$)">
                <MoneyInput cents={countedCents} onChange={setCountedCents} />
              </Field>
              <Field label="Observações do fechamento">
                <input className={inputCls} value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} />
              </Field>
              <button type="button" className={btnDangerCls} onClick={() => void handleCloseRegister()}>
                Fechar caixa
              </button>
            </div>
          </div>
        )}

        {closedRegister && !register && (
          <div className="space-y-2 text-sm text-zinc-800">
            <p className="font-medium">Caixa fechado em {formatDateTime(closedRegister.closed_at)}</p>
            <p>
              Esperado: {formatBRL(closedRegister.expected_amount_cents)} · Contado:{' '}
              {formatBRL(closedRegister.counted_amount_cents)} · Diferença:{' '}
              <strong className={(closedRegister.difference_cents ?? 0) < 0 ? 'text-red-700' : 'text-emerald-700'}>
                {formatBRL(closedRegister.difference_cents)}
              </strong>
            </p>
            <button
              type="button"
              className={btnSecondaryCls}
              onClick={() => setClosedRegister(null)}
            >
              Abrir novo caixa
            </button>
          </div>
        )}

        {editableRegister?.movements && editableRegister.movements.length > 0 && (
          <ul className="mt-4 max-h-48 divide-y divide-zinc-100 overflow-y-auto text-sm">
            {editableRegister.movements.map((movement) => (
              <li key={movement.id} className="flex justify-between gap-2 py-1.5">
                <span>
                  {CASH_MOVEMENT_LABELS[movement.type] ?? movement.type}
                  {movement.notes ? ` · ${movement.notes}` : ''}{' '}
                  <span className="text-zinc-500">{formatDateTime(movement.created_at)}</span>
                </span>
                <span className={movement.amount_cents < 0 ? 'text-red-700' : 'text-emerald-700'}>
                  {formatBRL(movement.amount_cents)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {manager && editableRegister && (
          <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-900">
              Edição auditada do caixa (manager/admin) — registrada em auditoria com antes/depois.
            </p>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <Field label="Observações">
                <input className={inputCls} value={editRegisterNotes} onChange={(e) => setEditRegisterNotes(e.target.value)} />
              </Field>
              <Field label="Abertura corrigida (R$)">
                <MoneyInput cents={editOpeningCents} onChange={setEditOpeningCents} />
              </Field>
              {editableRegister.status === 'closed' && (
                <Field label="Contado corrigido (R$)">
                  <MoneyInput cents={editCountedCents} onChange={setEditCountedCents} />
                </Field>
              )}
              <button type="button" className={btnSecondaryCls} onClick={() => void handleEditRegister()}>
                Salvar edição auditada
              </button>
            </div>
          </div>
        )}
      </Section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title="Importar OS">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-40 flex-1">
              <Field label="Buscar OS (código, cliente, serial)">
                <input
                  className={inputCls}
                  value={orderSearch}
                  onChange={(e) => setOrderSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void loadOrders(orderSearch, orderStatus).catch((err: unknown) => setError(errorMessage(err)));
                  }}
                />
              </Field>
            </div>
            <Field label="Status">
              <select className={inputCls} value={orderStatus} onChange={(e) => setOrderStatus(e.target.value)}>
                <option value="">Todos</option>
                {SERVICE_ORDER_STATUSES.map((status: ServiceOrderStatus) => (
                  <option key={status} value={status}>{STATUS_LABELS[status]}</option>
                ))}
              </select>
            </Field>
            <button
              type="button"
              className={btnSecondaryCls}
              onClick={() => void loadOrders(orderSearch, orderStatus).catch((err: unknown) => setError(errorMessage(err)))}
            >
              Buscar
            </button>
          </div>
          {orders.length === 0 ? (
            <Empty text="Nenhuma OS encontrada" />
          ) : (
            <ul className="mt-3 max-h-64 divide-y divide-zinc-100 overflow-y-auto text-sm">
              {orders.map((order) => (
                <li key={order.id} className="flex items-center justify-between gap-2 py-2">
                  <span>
                    <span className="font-medium">OS #{order.code}</span> · {order.customer_name} ·{' '}
                    {STATUS_LABELS[order.status]}
                    {order.asset_serial_number ? ` · S/N ${order.asset_serial_number}` : ''} ·{' '}
                    {formatBRL(order.total_cents)}
                  </span>
                  <button
                    type="button"
                    className={btnSecondaryCls}
                    disabled={order.status === 'cancelada'}
                    onClick={() => void handleImportOrder(order)}
                  >
                    Importar
                  </button>
                </li>
              ))}
            </ul>
          )}
          {importedOrder && (
            <div className="mt-3 rounded-md bg-blue-50 p-3 text-sm text-blue-900">
              <p className="font-medium">
                OS #{importedOrder.code} importada — {importedOrder.customer_name} ·{' '}
                {STATUS_LABELS[importedOrder.status]}
              </p>
              <ul className="mt-1">
                {importedOrder.items.map((item) => (
                  <li key={item.id}>
                    {item.quantity} × {item.description} ({item.type === 'product' ? 'peça' : 'serviço'}) —{' '}
                    {formatBRL(item.line_total_cents)}
                  </li>
                ))}
              </ul>
              <p className="mt-1">
                Peças {formatBRL(importedOrder.parts_total_cents)} · Serviços{' '}
                {formatBRL(importedOrder.services_total_cents)} · Total{' '}
                {formatBRL(importedOrder.total_cents)}
              </p>
              <button
                type="button"
                className="mt-2 text-sm underline"
                onClick={() => setImportedOrder(null)}
              >
                Remover importação
              </button>
            </div>
          )}
        </Section>

        <Section title="Catálogo">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-40 flex-1">
              <Field label="Buscar produto/serviço">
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
                <option value="">Todos</option>
                <option value="product">Produtos</option>
                <option value="service">Serviços</option>
              </select>
            </Field>
            <button
              type="button"
              className={btnSecondaryCls}
              onClick={() => void loadCatalog(catalogSearch, catalogType).catch((err: unknown) => setError(errorMessage(err)))}
            >
              Buscar
            </button>
          </div>
          <div className="mt-2 flex gap-2">
            <button type="button" className={btnSecondaryCls} onClick={() => addLooseItem('product')}>
              + Produto avulso
            </button>
            <button type="button" className={btnSecondaryCls} onClick={() => addLooseItem('service')}>
              + Serviço avulso
            </button>
          </div>
          {catalog.length === 0 ? (
            <Empty text="Nenhum item no catálogo" />
          ) : (
            <ul className="mt-3 max-h-64 divide-y divide-zinc-100 overflow-y-auto text-sm">
              {catalog.map((catalogItem) => (
                <li key={catalogItem.id} className="flex items-center justify-between gap-2 py-2">
                  <span>
                    <span className="font-medium">{catalogItem.name}</span>{' '}
                    <span className="text-zinc-500">
                      {catalogItem.sku} · {catalogItem.type === 'product' ? 'produto' : 'serviço'}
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
        </Section>
      </div>

      <Section title="Carrinho e pagamento">
        {importedOrder ? (
          <p className="text-sm text-zinc-700">
            Venda importada da OS #{importedOrder.code}; itens são os da OS (não editáveis aqui).
          </p>
        ) : cart.length === 0 ? (
          <Empty text="Carrinho vazio" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="text-left text-xs text-zinc-500">
                  <th className="py-1 pr-2">Item</th>
                  <th className="py-1 pr-2">Qtd.</th>
                  <th className="py-1 pr-2">Preço unit. (R$)</th>
                  <th className="py-1 pr-2">Desconto (R$)</th>
                  <th className="py-1 pr-2 text-right">Linha</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {cart.map((item) => (
                  <tr key={item.key} className="border-t border-zinc-100 align-top">
                    <td className="py-2 pr-2">
                      <input
                        className={inputCls}
                        value={item.description}
                        onChange={(e) =>
                          setCart((p) => p.map((c) => (c.key === item.key ? { ...c, description: e.target.value } : c)))
                        }
                      />
                      <span className="text-xs text-zinc-500">
                        {item.type === 'product' ? 'Produto' : 'Serviço'}
                        {item.sku ? ` · ${item.sku}` : ' · avulso'}
                      </span>
                    </td>
                    <td className="w-24 py-2 pr-2">
                      <input
                        className={inputCls}
                        type="number"
                        min={0}
                        step={0.001}
                        value={item.quantity}
                        onChange={(e) =>
                          setCart((p) => p.map((c) => (c.key === item.key ? { ...c, quantity: Number(e.target.value) || 0 } : c)))
                        }
                      />
                    </td>
                    <td className="w-32 py-2 pr-2">
                      <MoneyInput
                        cents={item.unitPriceCents}
                        onChange={(cents) => setCart((p) => p.map((c) => (c.key === item.key ? { ...c, unitPriceCents: cents } : c)))}
                      />
                    </td>
                    <td className="w-32 py-2 pr-2">
                      <MoneyInput
                        cents={item.discountCents}
                        onChange={(cents) => setCart((p) => p.map((c) => (c.key === item.key ? { ...c, discountCents: cents } : c)))}
                      />
                    </td>
                    <td className="py-2 pr-2 text-right font-medium">{formatBRL(lineTotal(item))}</td>
                    <td className="py-2">
                      <button
                        type="button"
                        className={btnDangerCls}
                        onClick={() => setCart((p) => p.filter((c) => c.key !== item.key))}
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

        <div className="mt-4 grid gap-3 md:grid-cols-4">
          <div className="flex gap-2">
            <div className="flex-1">
              <Field label="Buscar cliente">
                <input
                  className={inputCls}
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void apiFetch<Customer[]>(
                        `/customers${qs({ limit: 100, search: customerSearch.trim() || undefined })}`,
                      ).then(setCustomers).catch((err: unknown) => setError(errorMessage(err)));
                    }
                  }}
                />
              </Field>
            </div>
          </div>
          <Field label="Cliente (opcional)">
            <select className={inputCls} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Consumidor final</option>
              {customers.map((customer) => (
                <option key={customer.id} value={customer.id}>{customer.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Desconto da venda (R$)">
            <MoneyInput cents={discountCents} onChange={setDiscountCents} />
          </Field>
          <Field label="Vencimento do saldo a prazo">
            <input
              className={inputCls}
              type="date"
              value={receivableDueDate}
              onChange={(e) => setReceivableDueDate(e.target.value)}
            />
          </Field>
          <Field label="Observações da venda">
            <input className={inputCls} value={saleNotes} onChange={(e) => setSaleNotes(e.target.value)} />
          </Field>
        </div>

        <h3 className="mt-5 text-sm font-semibold">Meios de pagamento</h3>
        <ul className="mt-2 space-y-2">
          {payments.map((payment) => (
            <li key={payment.key} className="flex flex-wrap items-end gap-2">
              <Field label="Método">
                <select
                  className={inputCls}
                  value={payment.method}
                  onChange={(e) =>
                    setPayments((p) => p.map((c) => (c.key === payment.key ? { ...c, method: e.target.value as PaymentMethod } : c)))
                  }
                >
                  {PAYMENT_METHODS.map((method) => (
                    <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>
                  ))}
                </select>
              </Field>
              <Field label="Valor (R$)">
                <MoneyInput
                  cents={payment.amountCents}
                  onChange={(cents) => setPayments((p) => p.map((c) => (c.key === payment.key ? { ...c, amountCents: cents } : c)))}
                />
              </Field>
              {payment.method === 'card_credit' && (
                <Field label="Parcelas">
                  <input
                    className={`${inputCls} w-24`}
                    type="number"
                    min={1}
                    max={48}
                    value={payment.installments}
                    onChange={(e) =>
                      setPayments((p) => p.map((c) => (c.key === payment.key ? { ...c, installments: Number(e.target.value) || 1 } : c)))
                    }
                  />
                </Field>
              )}
              {payment.method === 'boleto' && (
                <Field label="Vencimento do boleto">
                  <input
                    className={inputCls}
                    type="date"
                    value={payment.dueDate}
                    onChange={(e) =>
                      setPayments((p) => p.map((c) => (c.key === payment.key ? { ...c, dueDate: e.target.value } : c)))
                    }
                  />
                </Field>
              )}
              <button
                type="button"
                className={btnSecondaryCls}
                disabled={remainingCents <= 0}
                onClick={() =>
                  setPayments((p) =>
                    p.map((c) => (c.key === payment.key ? { ...c, amountCents: c.amountCents + remainingCents } : c)),
                  )
                }
              >
                Preencher restante
              </button>
              <button
                type="button"
                className={btnDangerCls}
                disabled={payments.length === 1}
                onClick={() => setPayments((p) => p.filter((c) => c.key !== payment.key))}
              >
                Remover
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className={`${btnSecondaryCls} mt-2`}
          onClick={() =>
            setPayments((p) => [
              ...p,
              { key: crypto.randomUUID(), method: 'pix', amountCents: 0, installments: 1, dueDate: '' },
            ])
          }
        >
          + Outro meio de pagamento
        </button>

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <div className="rounded-md bg-zinc-50 p-3 text-sm">
            <p>Subtotal: {formatBRL(subtotalCents)} · Desconto: {formatBRL(discountCents)}</p>
            <p className="text-base font-semibold">Total: {formatBRL(totalCents)}</p>
            <p>
              Pagamentos: {formatBRL(paidCents)} ·{' '}
              {remainingCents > 0
                ? `saldo a prazo: ${formatBRL(remainingCents)}`
                : remainingCents < 0
                  ? `excede o total em ${formatBRL(-remainingCents)}`
                  : 'quitado'}
            </p>
            <p className="text-xs text-zinc-500">
              Boleto e saldo não pago viram receivable pendente; demais métodos são à vista e
              dinheiro entra no caixa.
            </p>
          </div>
          <div className="rounded-md bg-zinc-50 p-3 text-sm">
            <Field label="Valor recebido em dinheiro (R$, p/ troco)">
              <MoneyInput cents={cashReceivedCents} onChange={setCashReceivedCents} />
            </Field>
            <p className="mt-2">
              Pagamento em dinheiro: {formatBRL(cashPaidCents)}
              {cashReceivedCents > 0 && (
                <>
                  {' '}· Troco: <strong>{formatBRL(Math.max(0, changeCents))}</strong>
                  {changeCents < 0 ? ` (faltam ${formatBRL(-changeCents)})` : ''}
                </>
              )}
            </p>
          </div>
        </div>

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            className={btnCls}
            disabled={selling || !register || totalCents <= 0 || paidCents > totalCents}
            onClick={() => void handleSale()}
          >
            {selling ? 'Registrando…' : register ? 'Finalizar venda' : 'Abra o caixa para vender'}
          </button>
        </div>

        {lastSale && (
          <div className="mt-4 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
            <p className="font-semibold">
              Venda #{lastSale.code} — {formatBRL(lastSale.total_cents)}
              {lastSale.service_order_id ? ' (importada de OS)' : ''}
            </p>
            <ul>
              {lastSale.items.map((item) => (
                <li key={item.id}>
                  {item.quantity} × {item.description} — {formatBRL(item.line_total_cents)}
                </li>
              ))}
            </ul>
            <p>
              Pagamentos:{' '}
              {lastSale.payments.length
                ? lastSale.payments
                    .map((payment) => `${PAYMENT_METHOD_LABELS[payment.method]} ${formatBRL(payment.amount_cents)}`)
                    .join(' · ')
                : 'nenhum (tudo a prazo)'}
            </p>
            {lastSale.financial_entries.map((entry) => (
              <p key={entry.id}>
                {entry.description}: {formatBRL(entry.amount_cents)} · {entry.status}
                {entry.due_date ? ` · vence ${formatDate(entry.due_date)}` : ''}
              </p>
            ))}
          </div>
        )}
      </Section>

      <Section title="Vendas recentes">
        {recentSales.length === 0 ? (
          <Empty text="Nenhuma venda registrada" />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {recentSales.map((sale) => (
              <li key={sale.id} className="flex items-center justify-between gap-2 py-2">
                <span>
                  <span className="font-medium">Venda #{sale.code}</span> · {sale.status} ·{' '}
                  {formatDateTime(sale.created_at)}
                  {sale.service_order_id ? ' · OS importada' : ''}
                </span>
                <span className="flex items-center gap-2">
                  {formatBRL(sale.total_cents)}
                  {manager && (
                    <button type="button" className={btnSecondaryCls} onClick={() => void selectSaleForEdit(sale.id)}>
                      Editar (auditado)
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}

        {manager && editSale && (
          <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-900">
              Edição auditada da venda #{editSale.code} (manager/admin) — registrada em auditoria
              com antes/depois. Itens e pagamentos não são editáveis.
            </p>
            <p className="mt-1 text-sm">
              Subtotal {formatBRL(editSale.subtotal_cents)} · Total atual{' '}
              {formatBRL(editSale.total_cents)} · Pagamentos:{' '}
              {editSale.payments
                .map((payment) => `${PAYMENT_METHOD_LABELS[payment.method]} ${formatBRL(payment.amount_cents)}`)
                .join(' · ') || 'nenhum'}
            </p>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <Field label="Cliente">
                <select
                  className={inputCls}
                  value={editSaleCustomerId}
                  onChange={(e) => setEditSaleCustomerId(e.target.value)}
                >
                  <option value="">Consumidor final</option>
                  {customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>{customer.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="Desconto corrigido (R$)">
                <MoneyInput cents={editSaleDiscountCents} onChange={setEditSaleDiscountCents} />
              </Field>
              <Field label="Observações">
                <input className={inputCls} value={editSaleNotes} onChange={(e) => setEditSaleNotes(e.target.value)} />
              </Field>
              <button type="button" className={btnSecondaryCls} onClick={() => void handleEditSale()}>
                Salvar edição auditada
              </button>
              <button type="button" className={btnSecondaryCls} onClick={() => setEditSale(null)}>
                Fechar
              </button>
            </div>
          </div>
        )}
        {!manager && (
          <p className="mt-2 text-xs text-zinc-500">
            Edição auditada de vendas e caixa é restrita a manager/admin.
          </p>
        )}
      </Section>
    </main>
  );
}
