import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import Nav from './components/nav';
import PwaRegister from './components/pwa-register';
import './globals.css';

export const metadata: Metadata = {
  title: 'ERP OS + PDV',
  description: 'Ordens de serviço, Kanban e PDV',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    title: 'ERP OS + PDV',
    statusBarStyle: 'default',
  },
  icons: {
    icon: [
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#18181b',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body className="bg-zinc-50 text-zinc-900 antialiased">
        <PwaRegister />
        <Nav>{children}</Nav>
      </body>
    </html>
  );
}
