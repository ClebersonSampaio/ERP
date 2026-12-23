import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser, Role } from './auth.types';
import { IS_PUBLIC_KEY, ROLES_KEY } from './decorators';
import { verifyAccessToken } from './jwt';

interface AuthedRequest {
  headers: Record<string, string | string[] | undefined>;
  user?: AuthUser;
  branchId?: string | null;
}

const header = (req: AuthedRequest, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()])) {
      return true;
    }
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = header(req, 'authorization')?.replace(/^Bearer\s+/i, '');
    const user = token ? verifyAccessToken(token) : null;
    if (!user) throw new UnauthorizedException('invalid or expired access token');
    req.user = user;
    req.branchId = user.branchId;
    return true;
  }
}

/**
 * Tenant/filial vem do token, nunca do cliente: header divergente e rejeitado.
 * Papel global (branchId null) pode escopar via x-branch-id.
 */
@Injectable()
export class TenantBranchGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()])) {
      return true;
    }
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.user) throw new UnauthorizedException();
    const tenantHeader = header(req, 'x-tenant-id');
    if (tenantHeader && tenantHeader !== req.user.tenantId) {
      throw new ForbiddenException('tenant mismatch');
    }
    const branchHeader = header(req, 'x-branch-id');
    if (branchHeader) {
      if (req.user.branchId && branchHeader !== req.user.branchId) {
        throw new ForbiddenException('branch mismatch');
      }
      req.branchId = branchHeader;
    }
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required?.length) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.user?.roles.some((role) => required.includes(role))) {
      throw new ForbiddenException('insufficient role');
    }
    return true;
  }
}
