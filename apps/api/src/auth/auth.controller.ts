import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { AuthService } from './auth.service';
import type { AuthUser, TokenPair } from './auth.types';
import { CurrentUser, Public } from './decorators';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(
    @Body() body: { tenantSlug: string; email: string; password: string; branchId?: string },
  ): Promise<TokenPair> {
    return this.auth.login(body);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() body: { refreshToken: string }): Promise<TokenPair> {
    return this.auth.refresh(body.refreshToken);
  }

  /** Autenticado (qualquer papel): usuario + papel + permissoes. */
  @Get('me')
  me(@CurrentUser() user: AuthUser): Promise<Record<string, unknown>> {
    return this.auth.me(user);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Body() body: { refreshToken: string }): Promise<void> {
    await this.auth.logout(body.refreshToken);
  }
}
