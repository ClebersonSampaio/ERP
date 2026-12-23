import type { Asset, WarrantyAlert } from './types';

/** Navegação interna simples (sem expo-router): rotas nomeadas /scan, /sync, /order… */
export type Route =
  | { name: '/login' }
  | { name: '/' }
  | { name: '/scan' }
  | { name: '/sync' }
  | { name: '/asset'; asset: Asset; warrantyAlert: WarrantyAlert | null }
  | { name: '/order'; orderRef: string }
  | { name: '/order-new'; asset: Asset };

export interface Nav {
  go: (route: Route) => void;
  back: () => void;
  online: boolean;
  pendingCount: number;
  conflictCount: number;
  refreshBadges: () => void;
}
