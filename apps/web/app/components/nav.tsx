'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { ensureRolesCookie, fetchMe, getAccessToken, getRoles, logout } from '../lib/api';
import type { Role } from '../lib/types';

/** Menu filtrado por RBAC (mesma matriz da API): PDV sem technician, /users e /settings so admin. */
const LINKS: Array<{ href: string; label: string; roles: Role[] }> = [
  { href: '/kanban', label: 'Kanban', roles: ['admin', 'manager', 'attendant', 'technician'] },
  { href: '/service-orders/new', label: 'Nova OS', roles: ['admin', 'manager', 'attendant', 'technician'] },
  { href: '/pdv', label: 'PDV', roles: ['admin', 'manager', 'attendant'] },
  { href: '/users', label: 'Usuários', roles: ['admin'] },
  { href: '/settings', label: 'Configurações', roles: ['admin'] },
];

export default function Nav({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [roles, setRoles] = useState<Role[]>([]);
  const [loggedIn, setLoggedIn] = useState(false);
  const [userLabel, setUserLabel] = useState<string | null>(null);

  useEffect(() => {
    if (pathname === '/offline') return; // fallback sem internet: zero API
    const hasToken = Boolean(getAccessToken());
    setLoggedIn(hasToken);
    setRoles(getRoles());
    if (hasToken) {
      ensureRolesCookie();
      // Nome/papeis frescos do /auth/me (refresh automatico se expirado).
      fetchMe()
        .then((me) => {
          setRoles(me.roles);
          setUserLabel(`${me.name} (${me.roles.join(', ')})`);
        })
        .catch(() => undefined);
    } else {
      setUserLabel(null);
    }
  }, [pathname]);

  if (pathname === '/login' || pathname === '/offline' || pathname.startsWith('/portal/'))
    return <>{children}</>;

  async function handleLogout() {
    await logout();
    router.replace('/login');
  }

  return (
    <>
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-4 px-4 py-3">
          <Link href="/kanban" className="font-semibold text-zinc-900">
            ERP OS + PDV
          </Link>
          <nav className="flex gap-1">
            {LINKS.filter((link) => link.roles.some((role) => roles.includes(role))).map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${
                  pathname === link.href
                    ? 'bg-zinc-900 text-white'
                    : 'text-zinc-700 hover:bg-zinc-100'
                }`}
              >
                {link.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            {(userLabel || roles.length > 0) && (
              <span className="text-xs text-zinc-500">{userLabel ?? roles.join(', ')}</span>
            )}
            {loggedIn && (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-100"
              >
                Sair
              </button>
            )}
          </div>
        </div>
      </header>
      {children}
    </>
  );
}
