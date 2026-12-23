import { BadRequestException, Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { Audit } from '../audit/audit.interceptor';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { DatabaseService } from '../db/database.service';

interface BranchRow {
  id: string;
  tenant_id: string;
  name: string;
  code: string;
  created_at: Date;
  updated_at: Date;
}

/** Primeira mutation auditada da F1; listagem ja nasce isolada por RLS. */
@Controller('branches')
export class BranchesController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles('admin', 'manager', 'attendant', 'technician')
  list(@CurrentUser() user: AuthUser): Promise<BranchRow[]> {
    return this.db.withTenant({ tenantId: user.tenantId, branchId: user.branchId, userId: user.userId }, async (client) => {
      const { rows } = await client.query<BranchRow>('select * from branches order by name');
      return rows;
    });
  }

  @Post()
  @Roles('admin', 'manager')
  @Audit('branch', 'branches')
  create(
    @CurrentUser() user: AuthUser,
    @Body() body: { name?: string; code?: string },
  ): Promise<BranchRow> {
    const name = body.name?.trim();
    const code = body.code?.trim();
    if (!name || !code) {
      throw new BadRequestException('name and code are required');
    }
    return this.db.withTenant({ tenantId: user.tenantId, branchId: user.branchId, userId: user.userId }, async (client) => {
      const { rows } = await client.query<BranchRow>(
        'insert into branches (tenant_id, name, code) values ($1, $2, $3) returning *',
        [user.tenantId, name, code],
      );
      return rows[0];
    });
  }

  @Patch(':id')
  @Roles('admin', 'manager')
  @Audit('branch', 'branches')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { name?: string; code?: string },
  ): Promise<BranchRow> {
    return this.db.withTenant({ tenantId: user.tenantId, branchId: user.branchId, userId: user.userId }, async (client) => {
      const { rows } = await client.query<BranchRow>(
        `update branches set name = coalesce($2, name), code = coalesce($3, code), updated_at = now()
         where id = $1 returning *`,
        [id, body.name?.trim() || null, body.code?.trim() || null],
      );
      if (!rows[0]) throw new BadRequestException('branch not found');
      return rows[0];
    });
  }
}
