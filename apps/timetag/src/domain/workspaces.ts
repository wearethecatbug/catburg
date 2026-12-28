import type { WorkspaceType } from './task.types';
import { MAX_ID_LENGTH } from './sync-contract/index.cjs';

export type WorkspaceEntry = { id: WorkspaceType; label: string };
export type BuiltInWorkspaceLabels = { work: string; home: string };
export const WORKSPACE_STORAGE_KEY = 'timetag-workspaces';
export const DEFAULT_WORKSPACES: readonly WorkspaceEntry[] = [{ id: 'work', label: 'Work' }, { id: 'home', label: 'Home' }];

export function normalizeWorkspaceLabel(label: string): string {
  return label.normalize('NFKC').trim().toLowerCase();
}

export function isBuiltInWorkspaceId(id: WorkspaceType): boolean {
  return id === 'all' || id === 'work' || id === 'home';
}

export function createWorkspaceId(label: string, fallbackId: () => string): WorkspaceType {
  const slug = label.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '');
  return slug && slug.length <= MAX_ID_LENGTH ? slug : `ws-${fallbackId()}`;
}
export function getWorkspaceLabel(id: WorkspaceType, entries: readonly WorkspaceEntry[] = DEFAULT_WORKSPACES): string {
  return entries.find((entry) => entry.id === id)?.label ?? DEFAULT_WORKSPACES.find((entry) => entry.id === id)?.label ?? id;
}

/** Localize only built-in canonical labels. User-entered labels remain verbatim. */
export function localizeBuiltInWorkspaceLabel(
  id: WorkspaceType,
  label: string,
  localized: BuiltInWorkspaceLabels,
): string {
  if (id === 'work' && label === 'Work') return localized.work;
  if (id === 'home' && label === 'Home') return localized.home;
  return label;
}
