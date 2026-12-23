/** Tipos espelhando a API (snake_case) + modelo local offline-first (F7). */

export type Role = 'admin' | 'manager' | 'attendant' | 'technician' | 'customer';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface JwtClaims {
  sub: string;
  tenant_id: string;
  branch_id: string | null;
  roles: Role[];
  iat?: number;
  exp?: number;
}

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

/** Espelho de STATUS_TRANSITIONS da API (F4); o servidor continua a autoridade. */
export const STATUS_TRANSITIONS: Record<ServiceOrderStatus, readonly ServiceOrderStatus[]> = {
  aberta: ['em_triagem', 'aguardando_aprovacao', 'em_andamento', 'cancelada'],
  em_triagem: ['aberta', 'aguardando_aprovacao', 'em_andamento', 'aguardando_peca', 'cancelada'],
  aguardando_aprovacao: ['em_triagem', 'aprovada', 'cancelada'],
  aprovada: ['em_andamento', 'aguardando_peca', 'cancelada'],
  em_andamento: ['aguardando_peca', 'aguardando_aprovacao', 'concluida', 'cancelada'],
  aguardando_peca: ['em_andamento', 'cancelada'],
  concluida: ['entregue', 'em_andamento'],
  entregue: [],
  cancelada: ['aberta'],
};

export type AttachmentKind = 'before' | 'after' | 'signature' | 'document';

export interface ChecklistEntry {
  label: string;
  done: boolean;
  notes: string;
  extra: Record<string, unknown>;
}

export const DEFAULT_CHECKLIST: ChecklistEntry[] = [
  'Inspeção visual do equipamento',
  'Teste de funcionamento',
  'Limpeza / manutenção preventiva',
  'Teste final com o cliente',
].map((label) => ({ label, done: false, notes: '', extra: {} }));

/** Mesmo formato JSONB do web (F6): [{label, done, notes?}]. */
export function parseChecklist(value: unknown): ChecklistEntry[] {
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

export function serializeChecklist(entries: ChecklistEntry[]): unknown {
  return entries
    .filter((entry) => entry.label.trim())
    .map((entry) => ({
      ...entry.extra,
      label: entry.label.trim(),
      done: entry.done,
      ...(entry.notes.trim() ? { notes: entry.notes.trim() } : {}),
    }));
}

export interface Asset {
  id: string;
  tenant_id?: string;
  customer_id: string;
  service_location_id: string | null;
  category: string | null;
  brand: string | null;
  model: string | null;
  description: string | null;
  serial_number: string;
  qr_token: string | null;
  status: string;
  purchased_at: string | null;
  warranty_until: string | null;
  notes: string | null;
  created_at?: string;
  updated_at?: string;
  /** Só no cache local: veio do endpoint público mascarado. */
  masked?: boolean;
}

export interface Customer {
  id: string;
  name: string;
  trade_name?: string | null;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
  whatsapp?: string | null;
  contact_name?: string | null;
  street?: string | null;
  street_number?: string | null;
  complement?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state?: string | null;
  zip_code?: string | null;
  [key: string]: unknown;
}

export interface ServiceLocation {
  id: string;
  customer_id: string;
  label: string | null;
  street: string | null;
  street_number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  maps_url: string | null;
  is_primary: boolean;
  notes: string | null;
  [key: string]: unknown;
}

export interface WarrantyAlert {
  active: true;
  parent_service_order_id: string;
  parent_code: number;
  parent_status: ServiceOrderStatus;
  completed_at: string | null;
  warranty_until: string | null;
}

export interface ServiceOrder {
  /** Id local: uuid do servidor, ou uuid local enquanto a criação não sincroniza. */
  id: string;
  server_id: string | null;
  code: number | null;
  customer_id: string;
  service_location_id: string | null;
  asset_id: string | null;
  technician_id: string | null;
  parent_service_order_id: string | null;
  status: ServiceOrderStatus;
  priority: string;
  reported_issue: string | null;
  found_issue: string | null;
  technical_report: string | null;
  checklist: unknown;
  warranty_days: number;
  warranty_until: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  total_cents: number | null;
  customer_name: string | null;
  asset_serial_number: string | null;
  asset_brand: string | null;
  asset_model: string | null;
  technician_name: string | null;
  opened_at: string | null;
  completed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** 1 = há edição local ainda não confirmada pelo servidor. */
  dirty: boolean;
  warranty_alert?: WarrantyAlert | null;
}

export type OutboxStatus = 'pending' | 'syncing' | 'synced' | 'conflict';
export type OutboxType =
  | 'service_order_create'
  | 'service_order_update'
  | 'service_order_status'
  | 'attachment_upload';

export const OUTBOX_LABELS: Record<OutboxType, string> = {
  service_order_create: 'Criar OS',
  service_order_update: 'Editar OS (checklist/parecer)',
  service_order_status: 'Mudar status da OS',
  attachment_upload: 'Enviar foto/assinatura',
};

export interface OutboxMutation {
  client_mutation_id: string;
  seq: number;
  type: OutboxType;
  entity_id: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  result: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface LocalAttachment {
  id: string;
  service_order_id: string;
  kind: AttachmentKind;
  local_uri: string;
  file_name: string;
  content_type: string;
  size_bytes: number | null;
  status: 'pending' | 'uploading' | 'uploaded' | 'conflict';
  server_attachment_id: string | null;
  upload_url: string | null;
  upload_expires_at: string | null;
  client_mutation_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface BySerialResponse {
  asset: Asset;
  customer: Customer;
  warranty_alert: WarrantyAlert | null;
  service_orders: Array<Record<string, unknown>>;
}

export interface PublicAssetResponse {
  asset: {
    category: string | null;
    brand: string | null;
    model: string | null;
    status: string;
    serial_number_masked: string;
  };
  customer: { name_masked: string };
  tenant: { name: string };
}

export function newId(): string {
  // UUID v4 sem dependência (Math.random basta p/ id local/client_mutation_id).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const rand = Math.floor(Math.random() * 16);
    const value = ch === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR');
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('pt-BR');
}

export function isWarrantyActive(until: string | null | undefined): boolean {
  return !!until && new Date(until).getTime() >= Date.now();
}
