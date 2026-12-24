import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';

export interface TenantContext {
  tenantId: string;
  branchId?: string | null;
  userId?: string | null;
  /** F10: cliente do portal logado (policies restritivas da migration 0007). */
  customerId?: string | null;
}

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly pool: Pool;

  constructor() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
    // Cliente ocioso derrubado pelo banco nao pode derrubar o processo.
    this.pool.on('error', (error) => console.error('pg pool error', error));
  }

  async query<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool.query<T>(sql, params as never[]);
    return result.rows;
  }

  /** Roda fn numa transacao com app.tenant_id/branch_id/user_id locais (base do RLS). */
  async withTenant<T>(ctx: TenantContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('app.tenant_id', $1, true),
                set_config('app.branch_id', $2, true),
                set_config('app.user_id', $3, true),
                set_config('app.customer_id', $4, true),
                set_config('app.pix_txid', '', true)`,
        [ctx.tenantId, ctx.branchId ?? '', ctx.userId ?? '', ctx.customerId ?? ''],
      );
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Consulta publica por QR: transacao sem tenant, so com app.qr_token.
   * As policies da F2 expoem apenas o asset daquele token e seu cliente.
   */
  async withPublicQrToken<T>(
    qrToken: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('app.tenant_id', '', true),
                set_config('app.branch_id', '', true),
                set_config('app.user_id', '', true),
                set_config('app.customer_id', '', true),
                set_config('app.pix_txid', '', true),
                set_config('app.qr_token', $1, true)`,
        [qrToken],
      );
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Webhook Pix (F11): transacao sem sessao/tenant, so com app.pix_txid.
   * So pode ser chamado DEPOIS de validar a assinatura do gateway; as
   * policies da migration 0008 expoem apenas a cobranca daquele txid,
   * o titulo dela e o insert de auditoria no tenant dela.
   */
  async withPixTxid<T>(txid: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('app.tenant_id', '', true),
                set_config('app.branch_id', '', true),
                set_config('app.user_id', '', true),
                set_config('app.customer_id', '', true),
                set_config('app.qr_token', '', true),
                set_config('app.pix_txid', $1, true)`,
        [txid],
      );
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
