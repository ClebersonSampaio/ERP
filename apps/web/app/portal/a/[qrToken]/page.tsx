'use client';

/**
 * Area do cliente (F8): portal publico pelo QR do equipamento, sem login.
 * Consome GET /public/assets/:qrToken (mascarado) via proxy /api e aprova
 * o orcamento aberto com nome + aceite + assinatura desenhada (tracos do
 * canvas; o servidor gera o SVG gravado como anexo da OS).
 */

import { use, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiFetch } from '../../../lib/api';
import { formatBRL, formatDate, formatDateTime, STATUS_LABELS } from '../../../lib/format';
import type { PublicApproveResponse, PublicPortal } from '../../../lib/types';
import { btnCls, btnSecondaryCls, ErrorBox, Field, inputCls, labelCls, Loading, NoticeBox, Section } from '../../../lib/ui';

const SIGNATURE_WIDTH = 600;
const SIGNATURE_HEIGHT = 220;

type LoadState =
  | { kind: 'loading' }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterSeconds: number | null }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: PublicPortal };

function SignaturePad({ strokesRef, onChange }: {
  strokesRef: { current: number[][][] };
  onChange: (hasSignature: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, SIGNATURE_WIDTH, SIGNATURE_HEIGHT);
    ctx.strokeStyle = '#18181b';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of strokesRef.current) {
      ctx.beginPath();
      stroke.forEach(([x, y], index) => {
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
  }, [strokesRef]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  function pointFromEvent(event: React.PointerEvent<HTMLCanvasElement>): number[] {
    const rect = event.currentTarget.getBoundingClientRect();
    return [
      Math.round(((event.clientX - rect.left) / rect.width) * SIGNATURE_WIDTH * 10) / 10,
      Math.round(((event.clientY - rect.top) / rect.height) * SIGNATURE_HEIGHT * 10) / 10,
    ];
  }

  return (
    <div>
      <canvas
        ref={canvasRef}
        width={SIGNATURE_WIDTH}
        height={SIGNATURE_HEIGHT}
        aria-label="Assinatura"
        className="h-44 w-full touch-none rounded-md border border-dashed border-zinc-400 bg-white"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          drawingRef.current = true;
          strokesRef.current = [...strokesRef.current, [pointFromEvent(event)]];
          redraw();
          onChange(true);
        }}
        onPointerMove={(event) => {
          if (!drawingRef.current) return;
          const point = pointFromEvent(event);
          const strokes = strokesRef.current;
          const current = strokes[strokes.length - 1];
          const last = current[current.length - 1];
          // Afina os pontos p/ o payload ficar leve (limite no servidor).
          if (Math.hypot(point[0] - last[0], point[1] - last[1]) < 2) return;
          current.push(point);
          redraw();
        }}
        onPointerUp={() => {
          drawingRef.current = false;
        }}
        onPointerCancel={() => {
          drawingRef.current = false;
        }}
      />
      <button
        type="button"
        className={`${btnSecondaryCls} mt-2`}
        onClick={() => {
          strokesRef.current = [];
          redraw();
          onChange(false);
        }}
      >
        Limpar assinatura
      </button>
    </div>
  );
}

export default function PortalPage({ params }: { params: Promise<{ qrToken: string }> }) {
  const { qrToken } = use(params);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [approvedByName, setApprovedByName] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [success, setSuccess] = useState<PublicApproveResponse | null>(null);
  const strokesRef = useRef<number[][][]>([]);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<PublicPortal>(
        `/public/assets/${encodeURIComponent(qrToken)}`,
        { auth: false },
      );
      setState({ kind: 'ready', data });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setState({ kind: 'not_found' });
      } else if (error instanceof ApiError && error.status === 429) {
        setState({ kind: 'rate_limited', retryAfterSeconds: error.retryAfterSeconds });
      } else {
        setState({
          kind: 'error',
          message: 'Não foi possível carregar as informações do equipamento. Tente novamente.',
        });
      }
    }
  }, [qrToken]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleApprove() {
    setFormError(null);
    setSubmitting(true);
    try {
      const result = await apiFetch<PublicApproveResponse>(
        `/public/assets/${encodeURIComponent(qrToken)}/approve`,
        {
          method: 'POST',
          auth: false,
          body: {
            approvedByName: approvedByName.trim(),
            accepted,
            signature: {
              width: SIGNATURE_WIDTH,
              height: SIGNATURE_HEIGHT,
              strokes: strokesRef.current,
            },
          },
        },
      );
      setSuccess(result);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setFormError(
          error.code === 'already_approved'
            ? 'Este orçamento já foi aprovado.'
            : 'Não há orçamento aberto para aprovação neste equipamento.',
        );
        await load();
      } else if (error instanceof ApiError && error.status === 429) {
        setFormError(
          `Muitas tentativas. Aguarde ${error.retryAfterSeconds ?? 'alguns'} segundos e tente de novo.`,
        );
      } else if (error instanceof ApiError && error.status === 404) {
        setState({ kind: 'not_found' });
      } else {
        setFormError('Não foi possível registrar a aprovação. Tente novamente.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (state.kind === 'loading') {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-10">
        <Loading text="Carregando informações do equipamento…" />
      </main>
    );
  }
  if (state.kind === 'not_found') {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-10">
        <Section title="Equipamento não encontrado">
          <p className="text-sm text-zinc-600">
            Este link/QR não corresponde a um equipamento. Confira o código e tente
            novamente, ou fale com a assistência.
          </p>
        </Section>
      </main>
    );
  }
  if (state.kind === 'rate_limited') {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-10">
        <Section title="Muitas consultas">
          <p className="text-sm text-zinc-600">
            Você fez muitas consultas em pouco tempo. Aguarde
            {state.retryAfterSeconds ? ` ${state.retryAfterSeconds} segundos` : ' um pouco'}
            {' '}e recarregue a página.
          </p>
        </Section>
      </main>
    );
  }
  if (state.kind === 'error') {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-10">
        <ErrorBox message={state.message} />
      </main>
    );
  }

  const { data } = state;
  const equipment = [data.asset.category, data.asset.brand, data.asset.model]
    .filter(Boolean)
    .join(' · ') || 'Equipamento';
  const quote = data.open_quote;
  const canApprove = Boolean(approvedByName.trim()) && accepted && hasSignature && !submitting;

  return (
    <main className="mx-auto w-full max-w-2xl space-y-4 px-4 py-8">
      <header>
        <p className="text-sm text-zinc-500">{data.tenant.name}</p>
        <h1 className="text-2xl font-semibold text-zinc-900">Área do cliente</h1>
        <p className="text-sm text-zinc-600">Cliente: {data.customer.name_masked}</p>
      </header>

      <NoticeBox
        message={success
          ? `Orçamento da OS #${success.service_order_code} aprovado por `
            + `${success.approved_by_name} em ${formatDateTime(success.approved_at)}. Obrigado!`
          : null}
      />

      <Section title="Equipamento">
        <dl className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <dt className="text-zinc-500">Equipamento</dt>
            <dd className="font-medium text-zinc-900">{equipment}</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Número de série</dt>
            <dd className="font-medium text-zinc-900">{data.asset.serial_number_masked}</dd>
          </div>
          {data.asset.purchased_at && (
            <div>
              <dt className="text-zinc-500">Compra</dt>
              <dd className="font-medium text-zinc-900">{formatDate(data.asset.purchased_at)}</dd>
            </div>
          )}
          <div>
            <dt className="text-zinc-500">Garantia</dt>
            <dd className="font-medium text-zinc-900">
              {data.warranty.active
                ? `Ativa até ${formatDate(data.warranty.until)}`
                  + (data.warranty.service_order_code
                    ? ` (OS #${data.warranty.service_order_code})`
                    : '')
                : 'Sem garantia ativa'}
            </dd>
          </div>
        </dl>
      </Section>

      {quote ? (
        <Section title={`Orçamento aberto — OS #${quote.code}`}>
          {quote.reported_issue && (
            <p className="mb-1 text-sm text-zinc-700">
              <span className="font-medium">Problema relatado:</span> {quote.reported_issue}
            </p>
          )}
          {quote.found_issue && (
            <p className="mb-3 text-sm text-zinc-700">
              <span className="font-medium">Diagnóstico:</span> {quote.found_issue}
            </p>
          )}
          <ul className="divide-y divide-zinc-100 text-sm">
            {quote.items.map((item, index) => (
              <li key={index} className="flex items-baseline justify-between gap-3 py-2">
                <span>
                  <span className="font-medium text-zinc-900">{item.description}</span>{' '}
                  <span className="text-zinc-500">
                    ({item.type === 'product' ? 'peça' : 'mão de obra'} · {item.quantity} ×{' '}
                    {formatBRL(item.unit_price_cents)}
                    {item.discount_cents > 0
                      ? ` · desconto ${formatBRL(item.discount_cents)}`
                      : ''})
                  </span>
                </span>
                <span className="font-medium text-zinc-900">
                  {formatBRL(item.line_total_cents)}
                </span>
              </li>
            ))}
          </ul>
          <dl className="mt-3 space-y-1 border-t border-zinc-200 pt-3 text-sm">
            <div className="flex justify-between">
              <dt className="text-zinc-500">Peças</dt>
              <dd>{formatBRL(quote.parts_total_cents)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-zinc-500">Mão de obra</dt>
              <dd>{formatBRL(quote.services_total_cents)}</dd>
            </div>
            <div className="flex justify-between text-base font-semibold text-zinc-900">
              <dt>Total</dt>
              <dd>{formatBRL(quote.total_cents)}</dd>
            </div>
          </dl>

          {!success && (
            <form
              className="mt-5 space-y-4 border-t border-zinc-200 pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                void handleApprove();
              }}
            >
              <ErrorBox message={formError} />
              <Field label="Nome de quem aprova">
                <input
                  className={inputCls}
                  value={approvedByName}
                  onChange={(event) => setApprovedByName(event.target.value)}
                  autoComplete="name"
                  required
                />
              </Field>
              <div>
                <span className={labelCls}>Assinatura (desenhe com o dedo ou o mouse)</span>
                <SignaturePad strokesRef={strokesRef} onChange={setHasSignature} />
              </div>
              <label className="flex items-start gap-2 text-sm text-zinc-700">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={accepted}
                  onChange={(event) => setAccepted(event.target.checked)}
                  required
                />
                <span>
                  Li o orçamento da OS #{quote.code} no valor de {formatBRL(quote.total_cents)}{' '}
                  e aprovo a execução do serviço.
                </span>
              </label>
              <button type="submit" className={`${btnCls} w-full`} disabled={!canApprove}>
                {submitting ? 'Registrando aprovação…' : 'Aprovar orçamento'}
              </button>
            </form>
          )}
        </Section>
      ) : data.approved_quote ? (
        <Section title="Orçamento aprovado">
          <p className="text-sm text-zinc-700">
            O orçamento da OS #{data.approved_quote.code} ({formatBRL(data.approved_quote.total_cents)})
            foi aprovado por {data.approved_quote.approved_by_name_masked} em{' '}
            {formatDateTime(data.approved_quote.approved_at)}.
            Situação atual: {STATUS_LABELS[data.approved_quote.status]}.
          </p>
        </Section>
      ) : (
        <Section title="Orçamento">
          <p className="text-sm text-zinc-600">
            Não há orçamento aberto aguardando aprovação para este equipamento.
          </p>
        </Section>
      )}

      <Section title="Histórico de ordens de serviço">
        {data.service_orders.length === 0 ? (
          <p className="text-sm text-zinc-600">Nenhuma ordem de serviço registrada.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {data.service_orders.map((order) => (
              <li key={order.code} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <span className="font-medium text-zinc-900">OS #{order.code}</span>
                <span className="text-zinc-600">{STATUS_LABELS[order.status]}</span>
                <span className="text-zinc-500">{formatDate(order.opened_at)}</span>
                <span className="text-zinc-700">{formatBRL(order.total_cents)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </main>
  );
}
