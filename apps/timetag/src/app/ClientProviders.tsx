'use client';

import type { ReactNode } from 'react';
import { LanguageProvider } from '@/features/language';
import { TaskProvider } from '@/store';
import { SyncProvider } from '@/features/sync/provider';

export function ClientProviders({ children }: { children: ReactNode }) {
  return <LanguageProvider><TaskProvider><SyncProvider>{children}</SyncProvider></TaskProvider></LanguageProvider>;
}
