import type { ReactNode } from 'react';
import Nav from './components/nav';
import './globals.css';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body className="bg-zinc-50 text-zinc-900 antialiased">
        <Nav>{children}</Nav>
      </body>
    </html>
  );
}
