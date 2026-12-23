'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, clearTokens, errorMessage, fetchMe, getAccessToken, getRoles, homeForRoles, login } from '../lib/api';
import { btnCls, ErrorBox, Field, inputCls } from '../lib/ui';

export default function LoginPage() {
  const router = useRouter();
  const [tenantSlug, setTenantSlug] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [branchId, setBranchId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const nextPath = (): string => {
    const next = new URLSearchParams(window.location.search).get('next');
    // So caminho interno (sem //host) para nao virar open redirect.
    return next && next.startsWith('/') && !next.startsWith('//') && next !== '/login'
      ? next
      : homeForRoles(getRoles());
  };

  useEffect(() => {
    if (getAccessToken() && getRoles().some((role) => role !== 'customer')) {
      router.replace(nextPath());
    }
  }, [router]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login({
        tenantSlug: tenantSlug.trim(),
        email: email.trim(),
        password,
        ...(branchId.trim() ? { branchId: branchId.trim() } : {}),
      });
      const me = await fetchMe();
      if (!me.roles.some((role) => role !== 'customer')) {
        clearTokens();
        setError('Este usuário é cliente e não tem acesso à área interna. Use a Área do Cliente em /portal/login.');
        return;
      }
      router.replace(nextPath());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Tenant, e-mail ou senha inválidos (ou usuário inativo). Confira e tente de novo.'
          : errorMessage(err),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="w-full max-w-sm space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm"
      >
        <h1 className="text-xl font-semibold">ERP OS + PDV</h1>
        <ErrorBox message={error} />
        <Field label="Tenant (slug)">
          <input
            className={inputCls}
            value={tenantSlug}
            onChange={(e) => setTenantSlug(e.target.value)}
            required
            autoComplete="organization"
          />
        </Field>
        <Field label="E-mail">
          <input
            className={inputCls}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoComplete="username"
          />
        </Field>
        <Field label="Senha">
          <input
            className={inputCls}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="current-password"
          />
        </Field>
        <Field label="Filial (branchId, opcional)">
          <input
            className={inputCls}
            value={branchId}
            onChange={(e) => setBranchId(e.target.value)}
            placeholder="UUID da filial"
          />
        </Field>
        <button type="submit" className={`${btnCls} w-full`} disabled={submitting}>
          {submitting ? 'Entrando…' : 'Entrar'}
        </button>
      </form>
    </main>
  );
}
