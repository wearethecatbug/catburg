'use client';

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isBuiltInWorkspaceId, localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import { MAX_WORKSPACE_LABEL_LENGTH } from '@/domain/sync-contract/index.cjs';
import type { WorkspaceType } from '@/domain/task.types';
import { useTasks, type WorkspaceRegistryMutation } from '@/store';
import styles from './WorkspaceSettings.module.css';

const ALL_WORKSPACE: WorkspaceType = 'all';
type MutationFailure = 'empty' | 'reserved' | 'duplicate' | 'built-in' | 'storage';
type ErrorTarget = 'create' | 'remove' | { kind: 'rename'; id: WorkspaceType };
type ValidationFocus = { target: 'create' | { kind: 'rename'; id: WorkspaceType }; origin: Element | null };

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
  const [validationFocus, setValidationFocus] = useState<ValidationFocus | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const handledValidationFocus = useRef<ValidationFocus | null>(null);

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

  useLayoutEffect(() => {
    if (!validationFocus || handledValidationFocus.current === validationFocus || pendingMutation) return;
    handledValidationFocus.current = validationFocus;
    const target = validationFocus.target;
    const matchesError = target === 'create'
      ? errorTarget === 'create'
      : typeof errorTarget === 'object' && errorTarget !== null && errorTarget.id === target.id && renameId === target.id;
    const input = target === 'create' ? createInputRef.current : renameInputRef.current;
    const active = document.activeElement;
    if (matchesError && input?.isConnected && !input.disabled && !input.closest('[hidden], [inert], [aria-hidden="true"]')
      && input.getClientRects().length > 0 && (active === document.body || active === validationFocus.origin || active === input)) {
      input.focus();
    }
  }, [validationFocus, pendingMutation, errorTarget, renameId]);

  const saveMutation = useCallback(async (mutation: WorkspaceRegistryMutation) => {
    const focusOrigin = document.activeElement;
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
      if ((result.reason === 'empty' || result.reason === 'reserved' || result.reason === 'duplicate') && mutation.kind !== 'remove') {
        setValidationFocus({ target: mutation.kind === 'create' ? 'create' : { kind: 'rename', id: mutation.id }, origin: focusOrigin });
      }
      return;
    }
    finishMutation(mutation, result.createdId);
  }, [errorFor, finishMutation, mutateWorkspaceEntries]);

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

  const rejectOverlongLabel = (label: string, target: ValidationFocus['target']) => {
    if (label.trim().length <= MAX_WORKSPACE_LABEL_LENGTH) return false;
    setError(t('workspace.nameTooLong', { max: MAX_WORKSPACE_LABEL_LENGTH }));
    setErrorTarget(target === 'create' ? 'create' : { kind: 'rename', id: target.id });
    setFailedMutation(null);
    setValidationFocus({ target, origin: document.activeElement });
    return true;
  };
  const createWorkspace = () => {
    if (rejectOverlongLabel(newLabel, 'create')) return;
    void saveMutation({ kind: 'create', label: newLabel, reservedLabels });
  };
  const renameWorkspace = (id: WorkspaceType) => {
    if (rejectOverlongLabel(renameLabel, { kind: 'rename', id })) return;
    void saveMutation({ kind: 'rename', id, expectedLabel: renameExpectedLabel, label: renameLabel, reservedLabels });
  };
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
        <button type="button" onClick={createWorkspace} disabled={Boolean(pendingMutation)}>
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
                      <button type="button" onClick={() => renameWorkspace(workspace.id)} disabled={Boolean(pendingMutation)}>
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
