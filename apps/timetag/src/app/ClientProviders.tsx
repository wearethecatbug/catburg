'use client';

import type { ReactNode } from 'react';
import { LanguageProvider } from '@/features/language';
import { TaskProvider } from '@/store';

export function ClientProviders({ children }: { children: ReactNode }) {
  return <LanguageProvider><TaskProvider>{children}</TaskProvider></LanguageProvider>;
}
