'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { getAccessToken, getRoles, logout } from '../lib/api';
import type { Role } from '../lib/types';

const LINKS = [
  { href: '/kanban', label: 'Kanban' },
  { href: '/service-orders/new', label: 'Nova OS' },
  { href: '/pdv', label: 'PDV' },
];

export default function Nav({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [roles, setRoles] = useState<Role[]>([]);
  const [loggedIn, setLoggedIn] = useState(false);

  useEffect(() => {
    setLoggedIn(Boolean(getAccessToken()));
    setRoles(getRoles());
  }, [pathname]);

  if (pathname === '/login' || pathname.startsWith('/portal/')) return <>{children}</>;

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
            {LINKS.map((link) => (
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
            {roles.length > 0 && (
              <span className="text-xs text-zinc-500">{roles.join(', ')}</span>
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
