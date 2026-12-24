import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Sem internet — ERP OS + PDV' };

/**
 * Fallback estatico servido pelo service worker sem internet.
 * Sem chamadas de API e com estilos inline p/ renderizar mesmo sem
 * os assets do Next em cache.
 */
export default function OfflinePage() {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: 24,
        textAlign: 'center',
        fontFamily: 'system-ui, sans-serif',
        backgroundColor: '#fafafa',
        color: '#18181b',
      }}
    >
      <h1 style={{ fontSize: 24, fontWeight: 600, margin: 0 }}>Sem internet</h1>
      <p style={{ margin: 0, color: '#52525b', maxWidth: 420 }}>
        Este PC está sem conexão. O ERP OS + PDV precisa de internet para funcionar — verifique a
        rede e tente novamente.
      </p>
      <a
        href="/"
        style={{
          marginTop: 8,
          borderRadius: 6,
          backgroundColor: '#18181b',
          color: '#ffffff',
          padding: '8px 16px',
          fontSize: 14,
          fontWeight: 500,
          textDecoration: 'none',
        }}
      >
        Tentar novamente
      </a>
    </main>
  );
}
