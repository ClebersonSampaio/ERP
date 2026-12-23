/** Regras puras da OS (F4): maquina de estados e calculo de totais/comissao. */

export const SERVICE_ORDER_STATUSES = [
  'aberta',
  'em_triagem',
  'aguardando_aprovacao',
  'aprovada',
  'em_andamento',
  'aguardando_peca',
  'concluida',
  'entregue',
  'cancelada',
] as const;
export type ServiceOrderStatus = (typeof SERVICE_ORDER_STATUSES)[number];

export const SERVICE_ORDER_PRIORITIES = ['baixa', 'normal', 'alta', 'urgente'] as const;
export type ServiceOrderPriority = (typeof SERVICE_ORDER_PRIORITIES)[number];

export const APPROVAL_CHANNELS = ['portal', 'presencial'] as const;
export type ApprovalChannel = (typeof APPROVAL_CHANNELS)[number];

export const ATTACHMENT_KINDS = ['before', 'after', 'signature', 'document'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * Transicoes do Kanban. 'aprovada' so entra via POST /:id/approve (aceite
 * registrado) ou se a OS ja tiver aceite anterior; 'entregue' e terminal
 * (retorno em garantia abre OS nova vinculada, nao reabre a entregue).
 */
export const STATUS_TRANSITIONS: Record<ServiceOrderStatus, readonly ServiceOrderStatus[]> = {
  aberta: ['em_triagem', 'aguardando_aprovacao', 'em_andamento', 'cancelada'],
  em_triagem: [
    'aberta',
    'aguardando_aprovacao',
    'em_andamento',
    'aguardando_peca',
    'cancelada',
  ],
  aguardando_aprovacao: ['em_triagem', 'aprovada', 'cancelada'],
  aprovada: ['em_andamento', 'aguardando_peca', 'cancelada'],
  em_andamento: ['aguardando_peca', 'aguardando_aprovacao', 'concluida', 'cancelada'],
  aguardando_peca: ['em_andamento', 'cancelada'],
  concluida: ['entregue', 'em_andamento'],
  entregue: [],
  cancelada: ['aberta'],
};

export function canTransition(
  from: ServiceOrderStatus,
  to: ServiceOrderStatus,
): boolean {
  return from === to || STATUS_TRANSITIONS[from].includes(to);
}

export interface TotalsItem {
  type: 'product' | 'service';
  quantity: number;
  unitPriceCents: number;
  discountCents?: number;
}

export interface ServiceOrderTotals {
  partsTotalCents: number;
  servicesTotalCents: number;
  totalCents: number;
  commissionCents: number;
}

/** Total da linha em centavos: round(quantidade * preco) - desconto (>= 0). */
export function lineTotalCents(item: TotalsItem): number {
  return Math.max(
    0,
    Math.round(item.quantity * item.unitPriceCents) - (item.discountCents ?? 0),
  );
}

/**
 * Totais da OS calculados no backend: pecas (product) e mao de obra
 * (service) separados; comissao em bps incide so sobre services_total.
 */
export function calculateTotals(
  items: readonly TotalsItem[],
  commissionRateBps: number,
): ServiceOrderTotals {
  let partsTotalCents = 0;
  let servicesTotalCents = 0;
  for (const item of items) {
    if (item.type === 'product') partsTotalCents += lineTotalCents(item);
    else servicesTotalCents += lineTotalCents(item);
  }
  return {
    partsTotalCents,
    servicesTotalCents,
    totalCents: partsTotalCents + servicesTotalCents,
    commissionCents: Math.round((servicesTotalCents * commissionRateBps) / 10000),
  };
}
