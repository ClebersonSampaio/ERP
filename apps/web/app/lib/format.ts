import type { AttachmentKind, PaymentMethod, ServiceOrderPriority, ServiceOrderStatus } from './types';

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

export function formatBRL(cents: number | null | undefined): string {
  return brl.format((cents ?? 0) / 100);
}

/** "1.234,56" | "1234.56" | "1234" -> centavos (null se inválido). */
export function parseMoneyToCents(raw: string): number | null {
  const cleaned = raw.replace(/[R$\s]/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',')
    ? cleaned.replace(/\./g, '').replace(',', '.')
    : cleaned;
  const value = Number(normalized);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
}

export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/** bps -> percentual legível: 1000 -> "10%"; 1250 -> "12,5%". */
export function formatBps(bps: number | null | undefined): string {
  const pct = (bps ?? 0) / 100;
  return `${pct.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('pt-BR');
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('pt-BR');
}

export function formatDocument(document: string, type: 'cpf' | 'cnpj'): string {
  if (type === 'cpf' && document.length === 11) {
    return document.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  }
  if (type === 'cnpj' && document.length === 14) {
    return document.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  }
  return document;
}

export interface AddressLike {
  street: string | null;
  street_number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  country?: string | null;
}

export function formatAddress(address: AddressLike): string {
  const parts = [
    [address.street, address.street_number].filter(Boolean).join(', '),
    address.complement,
    address.neighborhood,
    [address.city, address.state].filter(Boolean).join('/'),
    address.zip_code ? `CEP ${address.zip_code.replace(/(\d{5})(\d{3})/, '$1-$2')}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Endereço não informado';
}

export const STATUS_LABELS: Record<ServiceOrderStatus, string> = {
  aberta: 'Aberta',
  em_triagem: 'Em triagem',
  aguardando_aprovacao: 'Aguardando aprovação',
  aprovada: 'Aprovada',
  em_andamento: 'Em andamento',
  aguardando_peca: 'Aguardando peça',
  concluida: 'Concluída',
  entregue: 'Entregue',
  cancelada: 'Cancelada',
};

export const PRIORITY_LABELS: Record<ServiceOrderPriority, string> = {
  baixa: 'Baixa',
  normal: 'Normal',
  alta: 'Alta',
  urgente: 'Urgente',
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'Dinheiro',
  pix: 'Pix',
  card_credit: 'Cartão de crédito',
  card_debit: 'Cartão de débito',
  bank_transfer: 'Transferência',
  boleto: 'Boleto (a prazo)',
  other: 'Outro',
};

export const ATTACHMENT_KIND_LABELS: Record<AttachmentKind, string> = {
  before: 'Foto antes',
  after: 'Foto depois',
  signature: 'Assinatura',
  document: 'Documento',
};

export const CASH_MOVEMENT_LABELS: Record<string, string> = {
  abertura: 'Abertura',
  suprimento: 'Suprimento',
  sangria: 'Sangria',
  venda_dinheiro: 'Venda em dinheiro',
  recebimento: 'Recebimento',
  pagamento: 'Pagamento',
  ajuste: 'Ajuste auditado',
};
