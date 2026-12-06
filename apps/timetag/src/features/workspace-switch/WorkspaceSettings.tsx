'use client';

import { useCallback, useRef } from 'react';
import type { WorkspaceType } from '@/domain/task.types';
import { useTasks } from '@/store';

const ALL_WORKSPACE: WorkspaceType = 'all';

/** Compact workspace registry management for the planner settings dialog. */
export function WorkspaceSettings() {
  const { state, setWorkspace, workspaceEntries, setWorkspaceEntries } = useTasks();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const userWorkspaces = workspaceEntries.filter((workspace) => workspace.id !== ALL_WORKSPACE);

  const removeWorkspace = useCallback((id: WorkspaceType, label: string) => {
    const confirmed = window.confirm(`Remove workspace “${label}”? Its tasks will remain visible in All.`);
    if (!confirmed) return;

    setWorkspaceEntries(workspaceEntries.filter((workspace) => workspace.id !== id));
    if (state.workspace === id) setWorkspace(ALL_WORKSPACE);
    requestAnimationFrame(() => headingRef.current?.focus());
  }, [setWorkspace, setWorkspaceEntries, state.workspace, workspaceEntries]);

  return (
    <section className="timetag-settings-section timetag-workspace-settings" aria-labelledby="timetag-settings-workspaces">
      <h3 id="timetag-settings-workspaces" ref={headingRef} tabIndex={-1}>Workspaces</h3>
      {userWorkspaces.length === 0 ? (
        <p className="timetag-workspace-settings-empty">No workspaces to remove.</p>
      ) : (
        <ul className="timetag-workspace-settings-list" aria-label="Workspace management">
          {userWorkspaces.map((workspace) => (
            <li key={workspace.id} className="timetag-workspace-settings-row">
              <span title={workspace.label}>{workspace.label}</span>
              <button type="button" onClick={() => removeWorkspace(workspace.id, workspace.label)} aria-label={`Remove workspace ${workspace.label}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="timetag-workspace-settings-note">Removing a workspace does not remove its tasks. They remain visible in All.</p>
    </section>
  );
}
