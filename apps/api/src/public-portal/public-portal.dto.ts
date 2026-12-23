import { BadRequestException } from '@nestjs/common';
import { reqString, type JsonBody } from '../common/validation';

/**
 * DTO da aprovacao via portal (F8). A assinatura chega como tracos do
 * canvas (pontos), nunca como SVG/HTML do cliente: o servidor gera o SVG
 * que fica gravado no anexo kind='signature' (inline_data), sem superficie
 * para script/markup arbitrario.
 */

export interface PublicApproveDto {
  approvedByName: string;
  /** SVG gerado no servidor a partir dos tracos validados. */
  signatureSvg: string;
  signatureSizeBytes: number;
}

const MAX_STROKES = 200;
const MAX_POINTS = 3000;
const MAX_CANVAS = 2000;

function parseSignature(body: JsonBody): { svg: string; sizeBytes: number } {
  const signature = body.signature;
  if (!signature || typeof signature !== 'object' || Array.isArray(signature)) {
    throw new BadRequestException('signature is required');
  }
  const { width, height, strokes } = signature as Record<string, unknown>;
  if (
    typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(width) || !Number.isFinite(height)
    || width < 50 || height < 50 || width > MAX_CANVAS || height > MAX_CANVAS
  ) {
    throw new BadRequestException('signature width/height are invalid');
  }
  if (!Array.isArray(strokes) || strokes.length === 0 || strokes.length > MAX_STROKES) {
    throw new BadRequestException('signature strokes are required');
  }
  let totalPoints = 0;
  const polylines: string[] = [];
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length === 0) {
      throw new BadRequestException('signature strokes are invalid');
    }
    totalPoints += stroke.length;
    if (totalPoints > MAX_POINTS) {
      throw new BadRequestException('signature is too large');
    }
    const points = stroke.map((point) => {
      if (
        !Array.isArray(point) || point.length !== 2
        || typeof point[0] !== 'number' || typeof point[1] !== 'number'
        || !Number.isFinite(point[0]) || !Number.isFinite(point[1])
        || point[0] < 0 || point[1] < 0 || point[0] > width || point[1] > height
      ) {
        throw new BadRequestException('signature points are invalid');
      }
      return `${Math.round(point[0] * 10) / 10},${Math.round(point[1] * 10) / 10}`;
    });
    // Traco de 1 ponto vira segmento minimo p/ aparecer no SVG.
    if (points.length === 1) points.push(points[0]);
    polylines.push(
      `<polyline points="${points.join(' ')}" fill="none" stroke="#18181b" `
        + 'stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>',
    );
  }
  if (totalPoints < 2) {
    throw new BadRequestException('signature is required');
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" `
    + `width="${width}" height="${height}">${polylines.join('')}</svg>`;
  return { svg, sizeBytes: Buffer.byteLength(svg, 'utf8') };
}

/** F10: assinatura opcional (aprovacao logada); ausente -> null. */
export function parseOptionalSignature(
  body: JsonBody,
): { signatureSvg: string; signatureSizeBytes: number } | null {
  if (body.signature === undefined || body.signature === null) return null;
  const { svg, sizeBytes } = parseSignature(body);
  return { signatureSvg: svg, signatureSizeBytes: sizeBytes };
}

export function parsePublicApprove(body: JsonBody): PublicApproveDto {
  if (body.accepted !== true) {
    throw new BadRequestException('accepted must be true to approve the quote');
  }
  const { svg, sizeBytes } = parseSignature(body);
  return {
    approvedByName: reqString(body, 'approvedByName', 255),
    signatureSvg: svg,
    signatureSizeBytes: sizeBytes,
  };
}
