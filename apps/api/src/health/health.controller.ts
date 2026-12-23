import { Controller, Get } from '@nestjs/common';
import type { HealthStatus } from '@erp/shared';
import { Public } from '../auth/decorators';

@Public()
@Controller('health')
export class HealthController {
  @Get()
  check(): HealthStatus {
    return { status: 'ok', service: 'api', timestamp: new Date().toISOString() };
  }
}
