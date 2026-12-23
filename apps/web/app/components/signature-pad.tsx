'use client';

/**
 * Canvas de assinatura (F8, extraido na F10 p/ reuso no portal logado):
 * coleta tracos; o servidor valida e gera o SVG gravado como anexo da OS.
 */
import { useCallback, useEffect, useRef } from 'react';
import { btnSecondaryCls } from '../lib/ui';

export const SIGNATURE_WIDTH = 600;
export const SIGNATURE_HEIGHT = 220;

export function SignaturePad({ strokesRef, onChange }: {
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
