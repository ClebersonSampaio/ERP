import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuditInterceptor } from './audit/audit.interceptor';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { JwtAuthGuard, RolesGuard, TenantBranchGuard } from './auth/guards';
import { BranchesController } from './branches/branches.controller';
import { DatabaseService } from './db/database.service';
import { HealthController } from './health/health.controller';

@Module({
  controllers: [HealthController, AuthController, BranchesController],
  providers: [
    DatabaseService,
    AuthService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: TenantBranchGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
})
export class AppModule {}
