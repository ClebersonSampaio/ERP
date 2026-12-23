import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PoolClient } from 'pg';
import { from, mergeMap, Observable } from 'rxjs';
import type { AuthUser } from '../auth/auth.types';
import { DatabaseService } from '../db/database.service';

export const AUDIT_KEY = 'audit';

export interface AuditMeta {
  entity: string;
  /** Tabela (allowlist) para reler before/after pelo id; sem ela, after = resposta. */
  table?: string;
}

/** Marca uma mutation para gravar before_state/after_state em audit_logs. */
export const Audit = (entity: string, table?: string) =>
  SetMetadata(AUDIT_KEY, { entity, table } satisfies AuditMeta);

const AUDITABLE_TABLES = new Set([
  'branches',
  'users',
  'user_roles',
  'tenants',
  'customers',
  'service_locations',
  'assets',
  'catalog_items',
  'stock_movements',
  'service_orders',
  'service_order_items',
  'service_order_attachments',
  'cash_registers',
  'cash_movements',
  'sales',
  'sale_items',
  'sale_payments',
  'financial_entries',
]);
const ACTION_BY_METHOD: Record<string, string> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};

const sanitize = (state: unknown): unknown => {
  if (!state || typeof state !== 'object') return state ?? null;
  const rest = { ...(state as Record<string, unknown>) };
  delete rest.password_hash;
  return rest;
};

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DatabaseService,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.getAllAndOverride<AuditMeta>(AUDIT_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const req = ctx.switchToHttp().getRequest<{
      method: string;
      params: Record<string, string>;
      user?: AuthUser;
      branchId?: string | null;
    }>();
    const action = ACTION_BY_METHOD[req.method];
    if (!meta || !action || !req.user) return next.handle();

    const user = req.user;
    const branchId = req.branchId ?? user.branchId;
    const entityId = req.params.locationId ?? req.params.id ?? null;
    const readState = async (client: PoolClient, id: string | null): Promise<unknown> => {
      if (!id || !meta.table || !AUDITABLE_TABLES.has(meta.table)) return null;
      const { rows } = await client.query(`select * from ${meta.table} where id = $1`, [id]);
      return sanitize(rows[0] ?? null);
    };

    return from(
      this.db.withTenant({ tenantId: user.tenantId, branchId, userId: user.userId }, (client) =>
        readState(client, entityId),
      ),
    ).pipe(
      mergeMap((beforeState) =>
        next.handle().pipe(
          mergeMap(async (result: unknown) => {
            const resultId =
              entityId ??
              (result && typeof result === 'object' && 'id' in result
                ? String((result as { id: unknown }).id)
                : null);
            await this.db.withTenant(
              { tenantId: user.tenantId, branchId, userId: user.userId },
              async (client) => {
                const afterState =
                  action === 'delete'
                    ? null
                    : ((await readState(client, resultId)) ?? sanitize(result));
                await client.query(
                  `insert into audit_logs
                     (tenant_id, branch_id, actor_user_id, entity, entity_id, action, before_state, after_state)
                   values ($1, $2, $3, $4, $5, $6, $7, $8)`,
                  [
                    user.tenantId,
                    branchId,
                    user.userId,
                    meta.entity,
                    resultId,
                    action,
                    beforeState ? JSON.stringify(beforeState) : null,
                    afterState ? JSON.stringify(afterState) : null,
                  ],
                );
              },
            );
            return result;
          }),
        ),
      ),
    );
  }
}
