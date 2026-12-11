import type { Metadata } from 'next';
import './globals.css';
import { ClientProviders } from './ClientProviders';

export const metadata: Metadata = {
  title: 'TimeTag - Task Timer',
  description: 'A task list app with per-task timers and deadlines',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <ClientProviders>{children}</ClientProviders>
      </body>
    </html>
  );
}
