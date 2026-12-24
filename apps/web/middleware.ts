import { NextResponse, type NextRequest } from 'next/server';

/**
 * F9: guard de rotas internas. Os tokens vivem no localStorage; o
 * middleware le o cookie-espelho `erp.roles` (so papeis, ver lib/api.ts)
 * para redirecionar antes de renderizar. E protecao de UI/navegacao --
 * a autorizacao de verdade e o RBAC da API. Portal do cliente (/portal/*:
 * QR publico F8 + login/dashboard F10 com guard client proprio) e /login
 * continuam fora do middleware; /api e proxy p/ a API.
 */
const STAFF = ['admin', 'manager', 'attendant', 'technician'];
const POS_ROLES = ['admin', 'manager', 'attendant'];

function rolesOf(request: NextRequest): string[] {
  const raw = request.cookies.get('erp.roles')?.value ?? '';
  return raw.split(',').filter(Boolean);
}

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  const roles = rolesOf(request);
  const isStaff = roles.some((role) => STAFF.includes(role));

  if (pathname === '/login') {
    // Ja logado (papel interno): vai p/ a area do papel.
    if (isStaff) return NextResponse.redirect(new URL('/kanban', request.url));
    return NextResponse.next();
  }
  if (!isStaff) {
    const login = new URL('/login', request.url);
    if (pathname !== '/') login.searchParams.set('next', pathname);
    return NextResponse.redirect(login);
  }
  if (
    (pathname.startsWith('/users') || pathname.startsWith('/settings')) &&
    !roles.includes('admin')
  ) {
    return NextResponse.redirect(new URL('/kanban', request.url));
  }
  if (pathname.startsWith('/pdv') && !roles.some((role) => POS_ROLES.includes(role))) {
    return NextResponse.redirect(new URL('/kanban', request.url));
  }
  return NextResponse.next();
}

export const config = {
  // Fora do guard: /api (proxy), /portal, assets do Next e os arquivos
  // publicos do PWA (/offline, manifest, service worker e icones).
  matcher: [
    '/((?!api|portal|offline|manifest\\.webmanifest|sw\\.js|icons/|_next/static|_next/image|favicon.ico).*)',
  ],
};
