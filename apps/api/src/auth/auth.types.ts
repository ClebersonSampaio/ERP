import type { Role } from '@erp/shared';

export type { Role };

export interface AuthUser {
  userId: string;
  tenantId: string;
  /** Filial ativa do token; null = escopo do tenant inteiro (papel global). */
  branchId: string | null;
  roles: Role[];
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}
