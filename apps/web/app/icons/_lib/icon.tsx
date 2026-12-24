import { ImageResponse } from 'next/og';

/**
 * Icone PWA gerado em PNG (192/512) via next/og, sem dependencia nova e
 * sem binario no repo. Fundo zinc-900 full-bleed e conteudo centrado na
 * zona segura: serve p/ purpose "any" e "maskable".
 */
export function pwaIcon(size: number): ImageResponse {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: '#18181b',
          color: '#ffffff',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ fontSize: size * 0.3, fontWeight: 700, lineHeight: 1 }}>ERP</div>
        <div
          style={{
            width: size * 0.42,
            height: Math.max(2, size * 0.02),
            backgroundColor: '#a1a1aa',
            marginTop: size * 0.06,
            marginBottom: size * 0.06,
          }}
        />
        <div style={{ fontSize: size * 0.11, fontWeight: 600, color: '#d4d4d8', lineHeight: 1 }}>
          OS + PDV
        </div>
      </div>
    ),
    { width: size, height: size },
  );
}
