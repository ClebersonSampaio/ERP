import { createHash, createHmac } from 'node:crypto';

/**
 * F11: recibo em PDF gerado manualmente (sem dependencia nova): PDF 1.4
 * minimo, fonte Helvetica/WinAnsi (acentos em latin1 com escape octal).
 * Hash de autenticidade: HMAC-SHA256 com RECEIPT_HASH_SECRET (fallback
 * JWT_SECRET) sobre os dados canonicos do recibo; sem segredo, SHA-256
 * puro. O hash vai impresso no PDF e no header x-receipt-hash; quem
 * tiver o segredo e os dados confere a autenticidade. issuedAt usa a
 * data do pagamento/conclusao (nao o relogio), entao o hash e estavel
 * entre downloads do mesmo recibo.
 */

export interface ReceiptData {
  kind: 'financial_entry' | 'service_order';
  /** Identificador humano: OS #code ou id curto do titulo. */
  reference: string;
  tenantName: string;
  customerName: string;
  customerDocument: string | null;
  description: string;
  amountCents: number;
  /** Data do pagamento (titulo) ou da conclusao (OS), ISO. */
  settledAt: string;
  lines: string[];
}

export function receiptHash(data: ReceiptData, env: NodeJS.ProcessEnv = process.env): string {
  const canonical = [
    'erp-receipt-v1',
    data.kind,
    data.reference,
    data.tenantName,
    data.customerName,
    data.customerDocument ?? '',
    data.description,
    String(data.amountCents),
    data.settledAt,
    ...data.lines,
  ].join('\n');
  const secret = env.RECEIPT_HASH_SECRET?.trim() || env.JWT_SECRET?.trim();
  return secret
    ? createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
    : createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function formatBRL(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const reais = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}R$ ${reais},${String(abs % 100).padStart(2, '0')}`;
}

function formatDateTimePtBr(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

/** Escapa texto p/ string PDF em WinAnsi/latin1 (octal fora do ASCII). */
function pdfText(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 63;
    if (char === '\\' || char === '(' || char === ')') out += `\\${char}`;
    else if (code >= 32 && code < 127) out += char;
    else if (code <= 255) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += '?';
  }
  return out;
}

function wrap(value: string, max: number): string[] {
  const words = value.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current && current.length + 1 + word.length > max) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

export function buildReceiptPdf(data: ReceiptData, hash: string): Buffer {
  const title = data.kind === 'service_order' ? 'Recibo de serviço' : 'Recibo de pagamento';
  const rows: Array<{ text: string; size: number; bold?: boolean; gap?: number }> = [
    { text: data.tenantName, size: 16, bold: true },
    { text: title, size: 13, bold: true, gap: 6 },
    { text: `Referência: ${data.reference}`, size: 11, gap: 10 },
    { text: `Cliente: ${data.customerName}`, size: 11 },
  ];
  if (data.customerDocument) {
    rows.push({ text: `Documento: ${data.customerDocument}`, size: 11 });
  }
  for (const line of wrap(data.description, 88)) rows.push({ text: line, size: 11 });
  for (const line of data.lines.slice(0, 24)) {
    for (const wrapped of wrap(line, 92)) rows.push({ text: wrapped, size: 10 });
  }
  rows.push(
    { text: `Valor: ${formatBRL(data.amountCents)}`, size: 13, bold: true, gap: 10 },
    {
      text:
        data.kind === 'service_order'
          ? `Concluído em: ${formatDateTimePtBr(data.settledAt)}`
          : `Pago em: ${formatDateTimePtBr(data.settledAt)}`,
      size: 11,
    },
    { text: 'Hash de autenticidade (SHA-256/HMAC):', size: 9, gap: 14 },
    { text: hash.slice(0, 32), size: 9 },
    { text: hash.slice(32), size: 9 },
    {
      text: 'Confira o hash com a assistência para validar este recibo.',
      size: 9,
      gap: 6,
    },
  );

  let y = 800;
  const commands: string[] = [];
  for (const row of rows) {
    y -= (row.gap ?? 0) + row.size + 5;
    if (y < 48) break;
    commands.push(
      `BT /${row.bold ? 'F2' : 'F1'} ${row.size} Tf 48 ${y} Td (${pdfText(row.text)}) Tj ET`,
    );
  }
  const stream = commands.join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
      '/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let length = chunks[0].length;
  objects.forEach((object, index) => {
    offsets.push(length);
    const chunk = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, 'latin1');
    chunks.push(chunk);
    length += chunk.length;
  });
  const xrefAt = length;
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}
