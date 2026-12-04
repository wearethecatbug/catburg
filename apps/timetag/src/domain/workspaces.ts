import type { WorkspaceType } from './task.types';

export type WorkspaceEntry = { id: WorkspaceType; label: string };
export const WORKSPACE_STORAGE_KEY = 'timetag-workspaces';
export const DEFAULT_WORKSPACES: readonly WorkspaceEntry[] = [{ id: 'work', label: 'Work' }, { id: 'home', label: 'Home' }];
export function getWorkspaceLabel(id: WorkspaceType, entries: readonly WorkspaceEntry[] = DEFAULT_WORKSPACES): string {
  return entries.find((entry) => entry.id === id)?.label ?? DEFAULT_WORKSPACES.find((entry) => entry.id === id)?.label ?? id;
}
