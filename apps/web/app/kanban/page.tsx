'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { apiFetch, errorMessage, qs } from '../lib/api';
import {
  formatBRL,
  formatDate,
  formatDateTime,
  PRIORITY_LABELS,
  STATUS_LABELS,
} from '../lib/format';
import {
  SERVICE_ORDER_STATUSES,
  type Customer,
  type KanbanResponse,
  type ServiceOrder,
  type ServiceOrderDetail,
  type ServiceOrderStatus,
} from '../lib/types';
import {
  btnCls,
  btnSecondaryCls,
  Empty,
  ErrorBox,
  Field,
  inputCls,
  Loading,
  useRequireAuth,
} from '../lib/ui';

interface Column {
  status: ServiceOrderStatus;
  count: number;
  orders: ServiceOrder[];
}

const PRIORITY_CLS: Record<ServiceOrder['priority'], string> = {
  baixa: 'bg-zinc-100 text-zinc-600',
  normal: 'bg-blue-50 text-blue-700',
  alta: 'bg-amber-50 text-amber-700',
  urgente: 'bg-red-50 text-red-700',
};

export default function KanbanPage() {
  const ready = useRequireAuth(['admin', 'manager', 'attendant', 'technician']);
  const router = useRouter();
  const [columns, setColumns] = useState<Column[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [technicianFilter, setTechnicianFilter] = useState('');
  const [customerFilter, setCustomerFilter] = useState('');
  const [serialFilter, setSerialFilter] = useState('');
  const [customers, setCustomers] = useState<Customer[]>([]);
  // Sem endpoint de usuários: técnicos derivados dos cards já vistos.
  const [technicians, setTechnicians] = useState<Map<string, string>>(new Map());
  const [dragOver, setDragOver] = useState<ServiceOrderStatus | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const dragRef = useRef<{ id: string; from: ServiceOrderStatus } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<KanbanResponse>(
        `/service-orders/kanban${qs({
          limit: 100,
          status: statusFilter || undefined,
          technicianId: technicianFilter || undefined,
          customerId: customerFilter || undefined,
          serialNumber: serialFilter.trim() || undefined,
        })}`,
      );
      setColumns(data.columns);
      setTechnicians((previous) => {
        const next = new Map(previous);
        for (const column of data.columns) {
          for (const order of column.orders) {
            if (order.technician_id) {
              next.set(order.technician_id, order.technician_name ?? order.technician_id);
            }
          }
        }
        return next;
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, technicianFilter, customerFilter, serialFilter]);

  useEffect(() => {
    if (!ready) return;
    apiFetch<Customer[]>('/customers?limit=100')
      .then(setCustomers)
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [ready]);

  // Serial com debounce; demais filtros recarregam na hora.
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => void load(), serialFilter ? 400 : 0);
    return () => clearTimeout(timer);
  }, [ready, load, serialFilter]);

  async function handleDrop(event: DragEvent, to: ServiceOrderStatus) {
    event.preventDefault();
    setDragOver(null);
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || drag.from === to) return;
    const snapshot = columns;
    setColumns((previous) => {
      const moving = previous
        .flatMap((column) => column.orders)
        .find((order) => order.id === drag.id);
      if (!moving) return previous;
      return previous.map((column) => {
        if (column.status === drag.from) {
          return {
            ...column,
            count: Math.max(0, column.count - 1),
            orders: column.orders.filter((order) => order.id !== drag.id),
          };
        }
        if (column.status === to) {
          return {
            ...column,
            count: column.count + 1,
            orders: [{ ...moving, status: to }, ...column.orders],
          };
        }
        return column;
      });
    });
    setMovingId(drag.id);
    setError(null);
    try {
      await apiFetch<ServiceOrderDetail>(`/service-orders/${drag.id}/status`, {
        method: 'PATCH',
        body: { status: to },
      });
    } catch (err) {
      setColumns(snapshot); // rollback do update otimista
      setError(errorMessage(err));
    } finally {
      setMovingId(null);
    }
  }

  if (!ready) return <main className="px-4 py-10"><Loading /></main>;

  const visibleStatuses = statusFilter
    ? SERVICE_ORDER_STATUSES.filter((status) => status === statusFilter)
    : SERVICE_ORDER_STATUSES;

  return (
    <main className="mx-auto max-w-[1600px] space-y-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Kanban de OS</h1>
        <Link href="/service-orders/new" className={btnCls}>Nova OS</Link>
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-lg border border-zinc-200 bg-white p-4 shadow-sm md:grid-cols-5">
        <Field label="Status">
          <select className={inputCls} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">Todos</option>
            {SERVICE_ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>{STATUS_LABELS[status]}</option>
            ))}
          </select>
        </Field>
        <Field label="Técnico">
          <select className={inputCls} value={technicianFilter} onChange={(e) => setTechnicianFilter(e.target.value)}>
            <option value="">Todos</option>
            {[...technicians.entries()].map(([id, name]) => (
              <option key={id} value={id}>{name}</option>
            ))}
          </select>
        </Field>
        <Field label="Cliente">
          <select className={inputCls} value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)}>
            <option value="">Todos</option>
            {customers.map((customer) => (
              <option key={customer.id} value={customer.id}>{customer.name}</option>
            ))}
          </select>
        </Field>
        <Field label="Serial number">
          <input
            className={inputCls}
            value={serialFilter}
            onChange={(e) => setSerialFilter(e.target.value)}
            placeholder="Busca exata por série"
          />
        </Field>
        <div className="flex items-end">
          <button
            type="button"
            className={btnSecondaryCls}
            onClick={() => {
              setStatusFilter('');
              setTechnicianFilter('');
              setCustomerFilter('');
              setSerialFilter('');
            }}
          >
            Limpar filtros
          </button>
        </div>
      </div>

      <ErrorBox message={error} />
      {loading ? (
        <Loading text="Carregando ordens de serviço…" />
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-4">
          {visibleStatuses.map((status) => {
            const column = columns.find((entry) => entry.status === status);
            const orders = column?.orders ?? [];
            return (
              <section
                key={status}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragOver(status);
                }}
                onDragLeave={() => setDragOver((current) => (current === status ? null : current))}
                onDrop={(event) => void handleDrop(event, status)}
                className={`flex w-72 shrink-0 flex-col rounded-lg border p-2 ${
                  dragOver === status ? 'border-zinc-500 bg-zinc-100' : 'border-zinc-200 bg-zinc-100/60'
                }`}
              >
                <h2 className="px-1 py-2 text-sm font-semibold text-zinc-800">
                  {STATUS_LABELS[status]}{' '}
                  <span className="font-normal text-zinc-500">({column?.count ?? 0})</span>
                </h2>
                <div className="flex min-h-24 flex-col gap-2">
                  {orders.length === 0 && <Empty text="Nenhuma OS" />}
                  {orders.map((order) => (
                    <article
                      key={order.id}
                      draggable={movingId !== order.id}
                      onDragStart={() => {
                        dragRef.current = { id: order.id, from: order.status };
                      }}
                      onDragEnd={() => {
                        dragRef.current = null;
                        setDragOver(null);
                      }}
                      onClick={() => router.push(`/service-orders/${order.id}`)}
                      className={`cursor-pointer rounded-md border border-zinc-200 bg-white p-3 shadow-sm hover:border-zinc-400 ${
                        movingId === order.id ? 'opacity-50' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">OS #{order.code}</span>
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${PRIORITY_CLS[order.priority]}`}>
                          {PRIORITY_LABELS[order.priority]}
                        </span>
                      </div>
                      <p className="mt-1 text-sm font-medium text-zinc-800">{order.customer_name}</p>
                      {(order.asset_brand || order.asset_model || order.asset_serial_number) && (
                        <p className="text-xs text-zinc-600">
                          {[order.asset_brand, order.asset_model].filter(Boolean).join(' ')}
                          {order.asset_serial_number ? ` · S/N ${order.asset_serial_number}` : ''}
                        </p>
                      )}
                      <p className="text-xs text-zinc-600">
                        Técnico: {order.technician_name ?? 'não atribuído'}
                      </p>
                      <p className="text-xs text-zinc-500">Aberta em {formatDateTime(order.opened_at)}</p>
                      {order.warranty_until && new Date(order.warranty_until) >= new Date() && (
                        <p className="mt-1 rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                          Garantia até {formatDate(order.warranty_until)}
                        </p>
                      )}
                      {order.parent_service_order_id && (
                        <p className="mt-1 rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                          Retorno em garantia
                        </p>
                      )}
                      <p className="mt-2 text-right text-sm font-semibold">{formatBRL(order.total_cents)}</p>
                    </article>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <p className="text-xs text-zinc-500">
        Arraste um card para mudar o status. Transições inválidas (ex.: aprovar sem aceite,
        concluir sem laudo) são recusadas pela API e o card volta à coluna original.
      </p>
    </main>
  );
}
