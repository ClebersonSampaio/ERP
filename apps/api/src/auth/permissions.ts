import type { Role } from './auth.types';

/**
 * Matriz papel -> permissoes, espelhando os @Roles(...) reais dos
 * controllers (F1-F8) + /users (F9, so admin). GET /auth/me expoe isto
 * para web/mobile montarem menu/botoes; a autoridade continua sendo o
 * RolesGuard da API. Ao mudar um @Roles, atualize aqui.
 */
export const ALL_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician', 'customer'];
/** Papeis internos (customer usa o portal logado /portal/me/* e o QR publico). */
export const STAFF_ROLES: Role[] = ['admin', 'manager', 'attendant', 'technician'];

const MANAGER_PERMISSIONS = [
  'branches:read',
  'branches:write',
  'customers:read',
  'customers:write',
  'customers:delete',
  'assets:read',
  'assets:write',
  'assets:delete',
  'catalog:read',
  'catalog:write',
  'stock:read',
  'stock:move',
  'stock:adjust',
  'stock:reverse',
  'service_orders:read',
  'service_orders:write',
  'service_orders:delete',
  'service_orders:approve',
  'service_orders:commission',
  'pos:read',
  'pos:write',
  'pos:edit',
  'financial:read',
  'financial:write',
  'financial:edit',
];

export const ROLE_PERMISSIONS: Record<Role, string[]> = {
  admin: ['users:manage', 'settings:manage', ...MANAGER_PERMISSIONS],
  manager: MANAGER_PERMISSIONS,
  attendant: [
    'branches:read',
    'customers:read',
    'customers:write',
    'assets:read',
    'assets:write',
    'catalog:read',
    'stock:read',
    'stock:move',
    'stock:reverse',
    'service_orders:read',
    'service_orders:write',
    'service_orders:approve',
    'pos:read',
    'pos:write',
    'financial:read',
    'financial:write',
  ],
  technician: [
    'branches:read',
    'customers:read',
    'assets:read',
    'catalog:read',
    'stock:read',
    'stock:move',
    'service_orders:read',
    'service_orders:write',
  ],
  customer: [
    'portal:read',
    'portal:approve',
    'portal:financial:read',
    'portal:service_orders:create',
    'portal:history:read',
    'portal:receipts:read',
    'portal:pix:pay',
  ],
};

export function permissionsForRoles(roles: Role[]): string[] {
  return [...new Set(roles.flatMap((role) => ROLE_PERMISSIONS[role] ?? []))].sort();
}
