import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuditInterceptor } from './audit/audit.interceptor';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { JwtAuthGuard, RolesGuard, TenantBranchGuard } from './auth/guards';
import { AssetsController } from './assets/assets.controller';
import { BranchesController } from './branches/branches.controller';
import { CatalogItemsController, StockMovementsController } from './catalog/catalog.controller';
import { CustomerPortalController } from './customer-portal/customer-portal.controller';
import { CustomersController } from './customers/customers.controller';
import { DatabaseService } from './db/database.service';
import { FinancialEntriesController } from './financial/financial.controller';
import { HealthController } from './health/health.controller';
import { CashRegistersController, SalesController } from './pos/pos.controller';
import { PixWebhookController } from './pix/pix-webhook.controller';
import { PublicAssetsController } from './public-portal/public-portal.controller';
import { SettingsController } from './settings/settings.controller';
import { ServiceOrdersController } from './service-orders/service-orders.controller';
import { UsersController } from './users/users.controller';

@Module({
  controllers: [
    HealthController,
    AuthController,
    BranchesController,
    CustomersController,
    AssetsController,
    PublicAssetsController,
    CatalogItemsController,
    StockMovementsController,
    ServiceOrdersController,
    CashRegistersController,
    SalesController,
    FinancialEntriesController,
    UsersController,
    CustomerPortalController,
    PixWebhookController,
    SettingsController,
  ],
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
