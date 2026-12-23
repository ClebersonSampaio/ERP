'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { ensureRolesCookie, getAccessToken, getRoles, homeForRoles } from './api';
import type { Role } from './types';
import { centsToInput, parseMoneyToCents } from './format';

export const inputCls =
  'w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-zinc-500 disabled:bg-zinc-100 disabled:text-zinc-500';
export const labelCls = 'mb-1 block text-xs font-medium text-zinc-600';
export const btnCls =
  'rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50';
export const btnSecondaryCls =
  'rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50';
export const btnDangerCls =
  'rounded-md border border-red-300 bg-white px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Guard client (complementa o middleware): sem token -> /login; com
 * papel fora de `roles` -> rota inicial do papel. Retorna true quando
 * pode renderizar. A API continua sendo a autoridade (RBAC).
 */
export function useRequireAuth(roles?: Role[]): boolean {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const rolesKey = roles?.join(',') ?? '';
  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/login');
      return;
    }
    ensureRolesCookie();
    const mine = getRoles();
    const allowed = rolesKey ? rolesKey.split(',') : null;
    if (allowed && !mine.some((role) => allowed.includes(role))) {
      router.replace(homeForRoles(mine));
      return;
    }
    setReady(true);
  }, [router, rolesKey]);
  return ready;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      {children}
    </label>
  );
}

export function Section({ title, children, actions }: {
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-zinc-900">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function ErrorBox({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
      {message}
    </div>
  );
}

export function NoticeBox({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
      {message}
    </div>
  );
}

export function Loading({ text = 'Carregando…' }: { text?: string }) {
  return <p className="py-8 text-center text-sm text-zinc-500">{text}</p>;
}

export function Empty({ text }: { text: string }) {
  return <p className="py-6 text-center text-sm text-zinc-500">{text}</p>;
}

/** Input monetário em reais; valor controlado em centavos. */
export function MoneyInput({ cents, onChange, disabled, placeholder }: {
  cents: number;
  onChange: (cents: number) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const [text, setText] = useState(() => centsToInput(cents));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(centsToInput(cents));
  }, [cents, focused]);
  return (
    <input
      className={inputCls}
      inputMode="decimal"
      value={text}
      disabled={disabled}
      placeholder={placeholder ?? '0,00'}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        const parsed = parseMoneyToCents(text);
        if (parsed === null) setText(centsToInput(cents));
        else onChange(Math.max(0, parsed));
      }}
      onChange={(event) => {
        setText(event.target.value);
        const parsed = parseMoneyToCents(event.target.value);
        if (parsed !== null) onChange(Math.max(0, parsed));
      }}
    />
  );
}
