/** Tipos espelhando as respostas da API (linhas do Postgres em snake_case). */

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

export interface Branch {
  id: string;
  tenant_id: string;
  name: string;
  code: string;
  created_at: string;
  updated_at: string;
}

export interface Customer {
  id: string;
  tenant_id: string;
  name: string;
  trade_name: string | null;
  document_type: 'cpf' | 'cnpj';
  document: string;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  whatsapp: string | null;
  contact_name: string | null;
  zip_code: string | null;
  street: string | null;
  street_number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  country: string;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ServiceLocation {
  id: string;
  tenant_id: string;
  customer_id: string;
  label: string | null;
  zip_code: string | null;
  street: string | null;
  street_number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  country: string;
  latitude: string | number | null;
  longitude: string | number | null;
  maps_url: string | null;
  is_primary: boolean;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export type AssetStatus = 'active' | 'in_service' | 'inactive' | 'retired';

export interface Asset {
  id: string;
  tenant_id: string;
  customer_id: string;
  service_location_id: string | null;
  category: string | null;
  brand: string | null;
  model: string | null;
  description: string | null;
  serial_number: string;
  qr_token: string;
  status: AssetStatus;
  purchased_at: string | null;
  warranty_until: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export type CatalogItemType = 'product' | 'service';

export interface CatalogItem {
  id: string;
  tenant_id: string;
  type: CatalogItemType;
  sku: string;
  name: string;
  unit: string;
  cost_cents: number;
  sale_price_cents: number;
  min_stock: number;
  is_active: boolean;
  stock_quantity: number;
  reserved_quantity: number;
  available_quantity: number;
  created_at: string;
  updated_at: string;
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

export const SERVICE_ORDER_PRIORITIES = ['baixa', 'normal', 'alta', 'urgente'] as const;
export type ServiceOrderPriority = (typeof SERVICE_ORDER_PRIORITIES)[number];

export type ApprovalChannel = 'portal' | 'portal_login' | 'presencial';
export type AttachmentKind = 'before' | 'after' | 'signature' | 'document';

export interface WarrantyAlert {
  active: true;
  parent_service_order_id: string;
  parent_code: number;
  parent_status: ServiceOrderStatus;
  completed_at: string | null;
  warranty_until: string | null;
}

export interface ServiceOrder {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  code: number;
  customer_id: string;
  service_location_id: string | null;
  asset_id: string | null;
  technician_id: string | null;
  parent_service_order_id: string | null;
  status: ServiceOrderStatus;
  /** F11: 'portal' = aberta pelo cliente logado; demais = 'internal'. */
  source: 'internal' | 'portal';
  priority: ServiceOrderPriority;
  reported_issue: string | null;
  found_issue: string | null;
  technical_report: string | null;
  checklist: unknown;
  opened_at: string;
  completed_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  warranty_days: number;
  warranty_until: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  approved_ip: string | null;
  approval_channel: ApprovalChannel | null;
  parts_total_cents: number;
  services_total_cents: number;
  total_cents: number;
  commission_rate_bps: number;
  commission_cents: number;
  created_at: string;
  updated_at: string;
  customer_name: string;
  asset_serial_number: string | null;
  asset_brand: string | null;
  asset_model: string | null;
  technician_name: string | null;
}

export interface ServiceOrderItem {
  id: string;
  tenant_id: string;
  service_order_id: string;
  catalog_item_id: string | null;
  type: CatalogItemType;
  description: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  unit_cost_cents: number;
  discount_cents: number;
  line_total_cents: number;
  created_at: string;
  updated_at: string;
}

export interface ServiceOrderAttachment {
  id: string;
  tenant_id: string;
  service_order_id: string;
  kind: AttachmentKind;
  storage_key: string;
  file_name: string;
  content_type: string;
  size_bytes: number | null;
  status: 'pending' | 'uploaded';
  uploaded_by: string | null;
  uploaded_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ServiceOrderDetail extends ServiceOrder {
  items: ServiceOrderItem[];
  attachments: ServiceOrderAttachment[];
  warranty_alert: WarrantyAlert | null;
}

export interface KanbanResponse {
  columns: Array<{ status: ServiceOrderStatus; count: number; orders: ServiceOrder[] }>;
}

export interface BySerialResponse {
  asset: Asset;
  customer: Customer;
  warranty_alert: WarrantyAlert | null;
  service_orders: ServiceOrder[];
}

export interface PresignUploadResponse {
  attachment: ServiceOrderAttachment;
  upload_url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expires_at: string;
}

export interface DownloadUrlResponse {
  attachment: ServiceOrderAttachment;
  download_url: string;
  expires_at: string;
}

/** Item enviado no payload de OS/venda (DTO camelCase da API). */
export interface ItemPayload {
  catalogItemId: string | null;
  type?: CatalogItemType;
  description?: string;
  quantity: number;
  unitPriceCents?: number;
  unitCostCents?: number;
  discountCents: number;
}

export const PAYMENT_METHODS = [
  'cash',
  'pix',
  'card_credit',
  'card_debit',
  'bank_transfer',
  'boleto',
  'other',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export interface CashMovement {
  id: string;
  tenant_id: string;
  cash_register_id: string;
  actor_user_id: string | null;
  type: 'abertura' | 'suprimento' | 'sangria' | 'venda_dinheiro' | 'recebimento' | 'pagamento' | 'ajuste';
  amount_cents: number;
  reference_type: string | null;
  reference_id: string | null;
  notes: string | null;
  created_at: string;
}

export interface CashRegister {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  status: 'open' | 'closed';
  opening_amount_cents: number;
  expected_amount_cents: number | null;
  counted_amount_cents: number | null;
  difference_cents: number | null;
  opened_at: string;
  closed_at: string | null;
  notes: string | null;
  opened_by: string | null;
  closed_by: string | null;
  created_at: string;
  updated_at: string;
  balance_cents?: number;
  movements?: CashMovement[];
}

export interface SaleItem {
  id: string;
  tenant_id: string;
  sale_id: string;
  catalog_item_id: string | null;
  service_order_item_id: string | null;
  type: CatalogItemType;
  description: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  unit_cost_cents: number;
  discount_cents: number;
  line_total_cents: number;
  created_at: string;
  updated_at: string;
}

export interface SalePayment {
  id: string;
  tenant_id: string;
  sale_id: string;
  method: PaymentMethod;
  amount_cents: number;
  installments: number;
  due_date: string | null;
  created_at: string;
}

export interface FinancialEntry {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  customer_id: string | null;
  sale_id: string | null;
  service_order_id: string | null;
  type: 'receivable' | 'payable';
  origin: 'sale' | 'service_order' | 'manual';
  status: 'pending' | 'partial' | 'paid' | 'canceled';
  description: string;
  category: string | null;
  amount_cents: number;
  paid_amount_cents: number;
  due_date: string | null;
  paid_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface Sale {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  cash_register_id: string;
  customer_id: string | null;
  service_order_id: string | null;
  code: number;
  status: 'completed' | 'canceled';
  parts_total_cents: number;
  services_total_cents: number;
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  notes: string | null;
  seller_id: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

export interface SaleDetail extends Sale {
  items: SaleItem[];
  payments: SalePayment[];
  financial_entries: FinancialEntry[];
}

/** Portal publico do cliente (F8): GET /public/assets/:qrToken mascarado. */
export interface PublicPortalQuoteItem {
  type: CatalogItemType;
  description: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_cents: number;
  line_total_cents: number;
}

export interface PublicPortal {
  asset: {
    category: string | null;
    brand: string | null;
    model: string | null;
    status: AssetStatus;
    serial_number_masked: string;
    purchased_at: string | null;
    warranty_until: string | null;
  };
  customer: { name_masked: string };
  tenant: { name: string };
  warranty: {
    active: boolean;
    until: string | null;
    source: 'service_order' | 'asset' | null;
    service_order_code: number | null;
  };
  service_orders: Array<{
    code: number;
    status: ServiceOrderStatus;
    opened_at: string;
    completed_at: string | null;
    warranty_until: string | null;
    total_cents: number;
  }>;
  open_quote: {
    code: number;
    status: ServiceOrderStatus;
    opened_at: string;
    reported_issue: string | null;
    found_issue: string | null;
    items: PublicPortalQuoteItem[];
    parts_total_cents: number;
    services_total_cents: number;
    total_cents: number;
  } | null;
  approved_quote: {
    code: number;
    status: ServiceOrderStatus;
    approved_by_name_masked: string;
    approved_at: string;
    approval_channel: ApprovalChannel;
    total_cents: number;
  } | null;
}

export interface PublicApproveResponse {
  status: ServiceOrderStatus;
  service_order_code: number;
  approved_by_name: string;
  approved_at: string;
  approval_channel: ApprovalChannel;
  total_cents: number;
}

/** F9: usuario do tenant (GET /users, sem password_hash). */
export interface User {
  id: string;
  tenant_id: string;
  email: string;
  name: string;
  is_active: boolean;
  /** F10: vinculo com customers (so papel customer); null = sem acesso ao portal logado. */
  customer_id: string | null;
  customer_name?: string | null;
  created_at: string;
  updated_at: string;
  roles: Role[];
  role_assignments: Array<{ role: Role; branch_id: string | null }>;
}

/** F9: GET /auth/me (usuario + papel + permissoes). */
export interface Me extends User {
  branch_id: string | null;
  tenant: { id: string; slug: string; name: string };
  permissions: string[];
}

/** F10: portal logado do cliente (/portal/me/*). */
export interface PortalMe {
  user: { id: string; name: string; email: string };
  customer: Customer;
  roles: Role[];
}

export interface PortalDashboard {
  customer: Customer;
  counts: {
    assets: number;
    locations: number;
    service_orders: number;
    pending_quotes: number;
    open_invoices: number;
    open_amount_cents: number;
  };
}

export interface PortalAsset extends Omit<Asset, 'qr_token' | 'notes' | 'tenant_id'> {
  location_label: string | null;
}

export interface PortalServiceOrder
  extends Omit<
    ServiceOrder,
    | 'tenant_id' | 'branch_id' | 'technician_id' | 'technician_name'
    | 'customer_name' | 'commission_rate_bps' | 'commission_cents' | 'approved_ip'
  > {
  asset_category?: string | null;
  location_label?: string | null;
  location_maps_url?: string | null;
}

export interface PortalServiceOrderDetail extends PortalServiceOrder {
  items: Array<Omit<ServiceOrderItem, 'unit_cost_cents' | 'catalog_item_id'>>;
  attachments: Array<Omit<ServiceOrderAttachment, 'storage_key' | 'uploaded_by'>>;
}

export interface PortalFinancialEntry extends FinancialEntry {
  open_amount_cents: number;
  service_order_code: number | null;
}

export interface PortalApproveResponse {
  status: ServiceOrderStatus;
  service_order_code: number;
  approved_by_name: string;
  approved_at: string;
  approval_channel: ApprovalChannel;
  total_cents: number;
}

/** F11: histórico por equipamento (GET /portal/me/assets/:id/history). */
export interface PortalAssetHistory {
  asset: PortalAsset;
  asset_warranty_until: string | null;
  active_service_warranty: {
    service_order_id: string;
    service_order_code: number;
    warranty_until: string;
  } | null;
  maintenances: Array<
    PortalServiceOrder & {
      attachments_count: number;
      items: Array<Omit<ServiceOrderItem, 'unit_cost_cents' | 'catalog_item_id'>>;
    }
  >;
}

/** F11: cobrança Pix (POST /portal/me/financial-entries/:id/pix). */
export interface PortalPixCharge {
  id: string;
  financial_entry_id: string;
  txid: string;
  status: 'pending' | 'paid' | 'expired' | 'canceled';
  amount_cents: number;
  copy_paste: string;
  qr_code_base64: string | null;
  provider: string;
  expires_at: string | null;
  paid_at: string | null;
  created_at: string;
}

/** F11: OS aberta pelo portal, com instruções de upload de fotos (presign). */
export interface PortalCreatedServiceOrder extends PortalServiceOrderDetail {
  photo_uploads: Array<{
    attachment_id: string;
    upload_url: string;
    method: string;
    headers: Record<string, string>;
    expires_at: string;
  }>;
  warranty_alert: {
    active: true;
    parent_service_order_id: string;
    parent_code: number;
    warranty_until: string;
  } | null;
}

/** F12: GET/PATCH /settings (admin; segredos so mascarados). */
export interface TenantSettings {
  tenant_id: string;
  company_name: string | null;
  legal_name: string | null;
  document: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  logo_url: string | null;
  receipt_footer: string | null;
  default_warranty_days: number;
  default_commission_bps: number;
  default_checklist: Array<{ label: string; done: boolean }>;
  integrations: {
    asaas: {
      enabled: boolean | null;
      environment: 'sandbox' | 'production';
      base_url: string | null;
      effective_base_url: string;
      api_key_configured: boolean;
      api_key_masked: string | null;
      webhook_token_configured: boolean;
      webhook_token_masked: string | null;
      env_api_key_configured: boolean;
      env_webhook_token_configured: boolean;
      effective_source: 'tenant' | 'env' | null;
      webhook_path: string;
    };
  };
  operational: {
    service_orders: {
      default_priority: string;
      require_signature: boolean;
      allow_portal_opening: boolean;
    };
    pos: {
      default_payment_method: string;
      allow_discount: boolean;
      max_discount_bps: number;
      require_cash_register: boolean;
    };
    security: {
      password_min_length: number;
      audit_retention_days: number;
    };
  };
  created_at: string | null;
  updated_at: string | null;
}

/** F12: POST /settings/test-asaas. */
export interface AsaasConnectionTest {
  ok: boolean;
  environment: string;
  base_url: string;
  source: string;
  account: { id: string | null; name: string | null; email: string | null };
}
