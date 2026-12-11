'use client';

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkspaceType } from '@/domain/task.types';
import { localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import { useTasks } from '@/store';

const ALL_WORKSPACE: WorkspaceType = 'all';

/** Compact workspace registry management for the planner settings dialog. */
export function WorkspaceSettings() {
  const { t } = useTranslation();
  const { state, setWorkspace, workspaceEntries, setWorkspaceEntries } = useTasks();
  const userWorkspaces = workspaceEntries.filter((workspace) => workspace.id !== ALL_WORKSPACE);

  const removeWorkspace = useCallback((id: WorkspaceType, label: string) => {
    const confirmed = window.confirm(t('workspace.removeConfirm', { label }));
    if (!confirmed) return;

    setWorkspaceEntries(workspaceEntries.filter((workspace) => workspace.id !== id));
    if (state.workspace === id) setWorkspace(ALL_WORKSPACE);
    requestAnimationFrame(() => document.getElementById('timetag-settings-page-title')?.focus());
  }, [setWorkspace, setWorkspaceEntries, state.workspace, t, workspaceEntries]);

  return (
    <section className="timetag-settings-section timetag-workspace-settings">
      {userWorkspaces.length === 0 ? (
        <p className="timetag-workspace-settings-empty">{t('workspace.empty')}</p>
      ) : (
        <ul className="timetag-workspace-settings-list" aria-label={t('workspace.management')}>
          {userWorkspaces.map((workspace) => (
            <li key={workspace.id} className="timetag-workspace-settings-row">
              {(() => {
                const label = localizeBuiltInWorkspaceLabel(workspace.id, workspace.label, { work: t('workspace.defaultWork'), home: t('workspace.defaultHome') });
                return <><span title={label}>{label}</span>
                  <button type="button" onClick={() => removeWorkspace(workspace.id, label)} aria-label={t('workspace.removeLabel', { label })}>
                {t('workspace.remove')}
                  </button></>;
              })()}
            </li>
          ))}
        </ul>
      )}
      <p className="timetag-workspace-settings-note">{t('workspace.removeNote')}</p>
    </section>
  );
}
