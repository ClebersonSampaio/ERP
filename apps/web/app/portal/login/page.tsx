'use client';

/**
 * F10: login da area do cliente. Senha ou magic link (pedido generico +
 * consumo via ?magicToken=... vindo do e-mail/WhatsApp). Sessao separada
 * da interna (lib/portal-api.ts); ?next= so aceita caminho /portal/*.
 * O acesso rapido sem login continua em /portal/a/[qrToken] (F8).
 */
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, errorMessage } from '../../lib/api';
import {
  consumeMagicLink,
  getPortalAccessToken,
  portalLogin,
  requestMagicLink,
} from '../../lib/portal-api';
import { btnCls, btnSecondaryCls, ErrorBox, Field, inputCls, NoticeBox } from '../../lib/ui';

function nextPath(): string {
  const next = new URLSearchParams(window.location.search).get('next');
  return next && next.startsWith('/portal/') && !next.startsWith('//')
    && next !== '/portal/login'
    ? next
    : '/portal/dashboard';
}

export default function PortalLoginPage() {
  const router = useRouter();
  const [tenantSlug, setTenantSlug] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [magicSubmitting, setMagicSubmitting] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const magicToken = params.get('magicToken');
    if (magicToken) {
      // Consome e limpa o token da URL (historico) antes de navegar.
      window.history.replaceState(null, '', '/portal/login');
      consumeMagicLink(magicToken)
        .then(() => router.replace(nextPath()))
        .catch(() =>
          setError('Link de acesso inválido ou expirado. Peça um novo ou entre com senha.'),
        );
      return;
    }
    if (getPortalAccessToken()) router.replace(nextPath());
  }, [router]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await portalLogin({
        tenantSlug: tenantSlug.trim(),
        email: email.trim(),
        password,
      });
      router.replace(nextPath());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Empresa, e-mail ou senha inválidos (ou conta inativa). Confira e tente de novo.'
          : err instanceof ApiError && err.code === 'not_customer'
            ? 'Esta conta não é de cliente. Use a área interna da assistência.'
            : err instanceof ApiError && err.status === 429
              ? 'Muitas tentativas. Aguarde um minuto e tente de novo.'
              : errorMessage(err),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMagicLink() {
    setError(null);
    setNotice(null);
    if (!tenantSlug.trim() || !email.trim()) {
      setError('Informe a empresa (slug) e o e-mail para receber o link de acesso.');
      return;
    }
    setMagicSubmitting(true);
    try {
      const result = await requestMagicLink({
        tenantSlug: tenantSlug.trim(),
        email: email.trim(),
      });
      setNotice(result.message);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? 'Muitas tentativas. Aguarde um minuto e tente de novo.'
          : errorMessage(err),
      );
    } finally {
      setMagicSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="w-full max-w-sm space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm"
      >
        <div>
          <h1 className="text-xl font-semibold">Área do Cliente</h1>
          <p className="text-sm text-zinc-500">
            Acompanhe equipamentos, ordens de serviço, orçamentos e faturas.
          </p>
        </div>
        <ErrorBox message={error} />
        <NoticeBox message={notice} />
        <Field label="Empresa (slug)">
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
            autoComplete="current-password"
          />
        </Field>
        <button type="submit" className={`${btnCls} w-full`} disabled={submitting}>
          {submitting ? 'Entrando…' : 'Entrar'}
        </button>
        <button
          type="button"
          className={`${btnSecondaryCls} w-full`}
          disabled={magicSubmitting}
          onClick={() => void handleMagicLink()}
        >
          {magicSubmitting ? 'Enviando…' : 'Receber link de acesso por e-mail'}
        </button>
        <p className="text-center text-xs text-zinc-500">
          Sem login? Use o QR code do equipamento para ver o status e aprovar orçamentos.
        </p>
      </form>
    </main>
  );
}
