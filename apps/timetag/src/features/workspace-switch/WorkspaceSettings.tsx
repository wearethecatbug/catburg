'use client';

import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isBuiltInWorkspaceId, localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import type { WorkspaceType } from '@/domain/task.types';
import { useTasks, type WorkspaceRegistryMutation } from '@/store';
import styles from './WorkspaceSettings.module.css';

const ALL_WORKSPACE: WorkspaceType = 'all';
type MutationFailure = 'empty' | 'reserved' | 'duplicate' | 'built-in' | 'storage';
type ErrorTarget = 'create' | 'remove' | { kind: 'rename'; id: WorkspaceType };

/** Create, rename, and remove user lists from the settings dialog. */
export function WorkspaceSettings() {
  const { t } = useTranslation();
  const { workspaceEntries, mutateWorkspaceEntries, setWorkspace } = useTasks();
  const [newLabel, setNewLabel] = useState('');
  const [renameId, setRenameId] = useState<WorkspaceType | null>(null);
  const [renameLabel, setRenameLabel] = useState('');
  const [renameExpectedLabel, setRenameExpectedLabel] = useState('');
  const [pendingMutation, setPendingMutation] = useState<WorkspaceRegistryMutation | null>(null);
  const [failedMutation, setFailedMutation] = useState<WorkspaceRegistryMutation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorTarget, setErrorTarget] = useState<ErrorTarget | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const userWorkspaces = workspaceEntries.filter((workspace) => workspace.id !== ALL_WORKSPACE);
  const reservedLabels = [t('workspace.all'), t('workspace.defaultWork'), t('workspace.defaultHome')];

  const errorFor = useCallback((reason: MutationFailure) => {
    if (reason === 'empty') return t('workspace.emptyName');
    if (reason === 'reserved' || reason === 'built-in') return t('workspace.reserved');
    if (reason === 'duplicate') return t('workspace.duplicate');
    return t('workspace.saveFailed');
  }, [t]);

  const finishMutation = useCallback((mutation: WorkspaceRegistryMutation, createdId?: WorkspaceType) => {
    if (mutation.kind === 'create') {
      if (createdId) setWorkspace(createdId);
      setNewLabel('');
      return;
    }
    if (mutation.kind === 'rename') {
      setRenameId(null);
      setRenameLabel('');
      return;
    }
    requestAnimationFrame(() => document.getElementById('timetag-settings-page-title')?.focus());
  }, [setWorkspace]);

  const focusValidationError = useCallback((mutation: WorkspaceRegistryMutation, reason: MutationFailure) => {
    if (reason !== 'empty' && reason !== 'reserved' && reason !== 'duplicate') return;

    requestAnimationFrame(() => {
      const input = mutation.kind === 'create'
        ? createInputRef.current
        : mutation.kind === 'rename' && renameId === mutation.id
          ? renameInputRef.current
          : null;
      if (input?.isConnected) input.focus();
    });
  }, [renameId]);

  const saveMutation = useCallback(async (mutation: WorkspaceRegistryMutation) => {
    setPendingMutation(mutation);
    setFailedMutation(null);
    setError(null);
    setErrorTarget(null);
    const result = await mutateWorkspaceEntries(mutation);
    setPendingMutation(null);
    if (!result.ok) {
      setError(errorFor(result.reason));
      const rearmDestructiveMutation = mutation.kind !== 'create' && result.reason === 'storage';
      setErrorTarget(rearmDestructiveMutation ? null : mutation.kind === 'create' ? 'create' : mutation.kind === 'rename' ? { kind: 'rename', id: mutation.id } : 'remove');
      if (result.reason === 'storage') setFailedMutation(mutation);
      if (mutation.kind === 'rename' && rearmDestructiveMutation) {
        setRenameId(null);
        setRenameLabel('');
        setRenameExpectedLabel('');
      }
      focusValidationError(mutation, result.reason);
      return;
    }
    finishMutation(mutation, result.createdId);
  }, [errorFor, finishMutation, focusValidationError, mutateWorkspaceEntries]);

  const beginRename = useCallback((id: WorkspaceType, label: string) => {
    setRenameId(id);
    setRenameLabel(label);
    setRenameExpectedLabel(label);
    setError(null);
    setErrorTarget(null);
    setFailedMutation(null);
  }, []);

  const cancelRename = useCallback(() => {
    if (pendingMutation) return;
    setRenameId(null);
    setRenameLabel('');
    setRenameExpectedLabel('');
    setError(null);
    setErrorTarget(null);
    setFailedMutation(null);
  }, [pendingMutation]);

  const isPending = (mutation: WorkspaceRegistryMutation) => {
    if (!pendingMutation || pendingMutation.kind !== mutation.kind) return false;
    if (mutation.kind === 'create') return true;
    return pendingMutation.kind !== 'create' && pendingMutation.id === mutation.id;
  };

  const createWorkspace = () => saveMutation({ kind: 'create', label: newLabel, reservedLabels });
  const renameWorkspace = (id: WorkspaceType) => saveMutation({ kind: 'rename', id, expectedLabel: renameExpectedLabel, label: renameLabel, reservedLabels });
  const removeWorkspace = (id: WorkspaceType, label: string, expectedLabel: string) => {
    if (!window.confirm(t('workspace.removeConfirm', { label }))) return;
    void saveMutation({ kind: 'remove', id, expectedLabel });
  };
  const retryFailedMutation = () => {
    if (!failedMutation) return;
    if (failedMutation.kind === 'create') {
      void saveMutation(failedMutation);
      return;
    }
    const current = workspaceEntries.find((workspace) => workspace.id === failedMutation.id);
    if (!current) {
      setFailedMutation(null);
      return;
    }
    if (failedMutation.kind === 'rename') {
      beginRename(current.id, current.label);
      return;
    }
    const label = localizeBuiltInWorkspaceLabel(current.id, current.label, {
      work: t('workspace.defaultWork'),
      home: t('workspace.defaultHome'),
    });
    removeWorkspace(current.id, label, current.label);
  };

  return (
    <section className={`timetag-settings-section timetag-workspace-settings ${styles.settings}`}>
      <div className={styles.createRow}>
        <label className={styles.field}>
          <span>{t('workspace.name')}</span>
          <input
            type="text"
            value={newLabel}
            onChange={(event) => { setNewLabel(event.target.value); setError(null); setErrorTarget(null); setFailedMutation(null); }}
            aria-label={t('workspace.name')}
            aria-invalid={errorTarget === 'create' ? true : undefined}
            aria-describedby={errorTarget === 'create' ? 'timetag-workspace-create-error' : undefined}
            disabled={Boolean(pendingMutation)}
            ref={createInputRef}
          />
        </label>
        <button type="button" onClick={() => void createWorkspace()} disabled={Boolean(pendingMutation)}>
          {isPending({ kind: 'create', label: '', reservedLabels }) ? t('workspace.saving') : t('workspace.createList')}
        </button>
      </div>

      {userWorkspaces.length === 0 ? (
        <p className="timetag-workspace-settings-empty">{t('workspace.empty')}</p>
      ) : (
        <ul className="timetag-workspace-settings-list" aria-label={t('workspace.management')}>
          {userWorkspaces.map((workspace) => {
            const label = localizeBuiltInWorkspaceLabel(workspace.id, workspace.label, {
              work: t('workspace.defaultWork'),
              home: t('workspace.defaultHome'),
            });
            const canRename = !isBuiltInWorkspaceId(workspace.id);
            const isRenaming = renameId === workspace.id;
            return (
              <li key={workspace.id} className={`timetag-workspace-settings-row ${styles.row}`}>
                {isRenaming ? (
                  <>
                    <label className={styles.field}>
                      <span className="sr-only">{t('workspace.renameLabel', { label })}</span>
                      <input
                        type="text"
                        value={renameLabel}
                        onChange={(event) => { setRenameLabel(event.target.value); setError(null); setErrorTarget(null); setFailedMutation(null); }}
                        aria-label={t('workspace.renameLabel', { label })}
                        aria-invalid={errorTarget !== null && typeof errorTarget === 'object' && errorTarget.id === workspace.id ? true : undefined}
                        aria-describedby={errorTarget !== null && typeof errorTarget === 'object' && errorTarget.id === workspace.id ? `timetag-workspace-rename-error-${workspace.id}` : undefined}
                        disabled={Boolean(pendingMutation)}
                        autoFocus
                        ref={renameInputRef}
                      />
                    </label>
                    <div className={styles.actions}>
                      <button type="button" onClick={() => void renameWorkspace(workspace.id)} disabled={Boolean(pendingMutation)}>
                        {isPending({ kind: 'rename', id: workspace.id, expectedLabel: renameExpectedLabel, label: '', reservedLabels }) ? t('workspace.saving') : t('workspace.saveName')}
                      </button>
                      <button type="button" onClick={cancelRename} disabled={Boolean(pendingMutation)}>{t('workspace.cancelRename')}</button>
                    </div>
                  </>
                ) : (
                  <>
                    <span title={label}>{label}</span>
                    <div className={styles.actions}>
                      {canRename && <button type="button" onClick={() => beginRename(workspace.id, workspace.label)} disabled={Boolean(pendingMutation)}>{t('workspace.renameList')}</button>}
                      <button type="button" onClick={() => removeWorkspace(workspace.id, label, workspace.label)} disabled={Boolean(pendingMutation)} aria-label={t('workspace.removeLabel', { label })}>
                        {t('workspace.remove')}
                      </button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {error && (
        <div
          id={errorTarget === 'create' ? 'timetag-workspace-create-error' : errorTarget && typeof errorTarget === 'object' ? `timetag-workspace-rename-error-${errorTarget.id}` : 'timetag-workspace-settings-error'}
          className={styles.error}
          role="alert"
          aria-label={errorTarget === 'remove' ? t('workspace.management') : undefined}
        >
          <span>{error}</span>
          {failedMutation && <button type="button" onClick={retryFailedMutation}>{t('workspace.retry')}</button>}
        </div>
      )}
      <p className="timetag-workspace-settings-note">{t('workspace.removeNote')}</p>
    </section>
  );
}
