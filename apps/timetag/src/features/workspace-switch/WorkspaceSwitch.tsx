'use client';

import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import type { WorkspaceType } from '@/domain/task.types';
import { useTasks } from '@/store';
import type { WorkspaceEntry } from '@/domain/workspaces';

type WorkspaceTab = WorkspaceEntry;

// Default user tabs (these are defaults and can be removed by user)
// 'All' is a special, functional tab — always present
const ALL_TAB = { id: 'all' as WorkspaceType, label: 'All' };

/**
 * WorkspaceSwitch — renders user-manageable workspace tabs + All + add-button.
 * Workspaces list persisted to localStorage so user changes survive reloads.
 */
export function WorkspaceSwitch() {
  const { t } = useTranslation();
  const { state, setWorkspace, workspaceEntries: userWorkspaces, mutateWorkspaceEntries } = useTasks();
  const tabListRef = useRef<HTMLDivElement>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const newWorkspaceInputRef = useRef<HTMLInputElement>(null);
  const restoreAddFocusRef = useRef(false);
  const pendingCreatedWorkspaceFocusRef = useRef<WorkspaceType | null>(null);

  // State for the creation row
  const [isAdding, setIsAdding] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [canRetryCreate, setCanRetryCreate] = useState(false);

  // Track if component is mounted (client-side) to prevent flash
  const [isMounted, setIsMounted] = useState(false);

  useEffect(() => {
    setIsMounted(true);
  }, []);

  useEffect(() => {
    if (isAdding || !restoreAddFocusRef.current) return;
    restoreAddFocusRef.current = false;
    addTriggerRef.current?.focus({ preventScroll: true });
  }, [isAdding]);

  const displayWorkspaceLabel = (workspace: WorkspaceTab) => {
    if (workspace.id === 'all') return t('workspace.all');
    return localizeBuiltInWorkspaceLabel(workspace.id, workspace.label, {
      work: t('workspace.defaultWork'),
      home: t('workspace.defaultHome'),
    });
  };


  // Combined tabs for rendering: user tabs (order preserved) + All tab
  const visibleUserWorkspaces = userWorkspaces.filter((workspace) => workspace.id !== ALL_TAB.id);
  const tabs = [ALL_TAB, ...visibleUserWorkspaces];

  useLayoutEffect(() => {
    const createdId = pendingCreatedWorkspaceFocusRef.current;
    if (!createdId || isAdding) return;

    // A newer selection won before this create committed, so do not restore a
    // stale focus target over the user's current control.
    pendingCreatedWorkspaceFocusRef.current = null;
    if (state.workspace !== createdId) return;

    const activeElement = document.activeElement;
    if (activeElement !== document.body && activeElement?.isConnected) return;

    tabListRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.focus({ preventScroll: true });
  }, [isAdding, state.workspace, tabs.length]);

  const keepActiveTabVisible = useCallback(() => {
    const scroller = tabListRef.current;
    const active = scroller?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!scroller || !active) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const leftEdge = activeRect.left - scrollerRect.left + scroller.scrollLeft;
    const rightEdge = activeRect.right - scrollerRect.left + scroller.scrollLeft;
    const nextLeft = leftEdge < scroller.scrollLeft
      ? leftEdge
      : rightEdge > scroller.scrollLeft + scroller.clientWidth
        ? rightEdge - scroller.clientWidth
        : scroller.scrollLeft;
    if (nextLeft !== scroller.scrollLeft) scroller.scrollLeft = Math.max(0, nextLeft);
  }, []);

  useEffect(() => {
    if (!isMounted) return;
    const frame = requestAnimationFrame(keepActiveTabVisible);
    const scroller = tabListRef.current;
    let observer: ResizeObserver | null = null;
    if (scroller && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(keepActiveTabVisible);
      observer.observe(scroller);
    }
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [isMounted, keepActiveTabVisible, state.workspace, tabs.length]);

  // Toggle add input
  const handleToggleAdd = useCallback(() => {
    setIsAdding((prev) => !prev);
    setNewWorkspaceName('');
    setValidationError(null);
    setCanRetryCreate(false);
  }, []);

  const workspaceError = useCallback((reason: 'empty' | 'reserved' | 'duplicate' | 'built-in' | 'storage') => {
    if (reason === 'empty') return t('workspace.emptyName');
    if (reason === 'reserved' || reason === 'built-in') return t('workspace.reserved');
    if (reason === 'duplicate') return t('workspace.duplicate');
    return t('workspace.saveFailed');
  }, [t]);

  // Persist the registry before moving selection so a failed write never
  // creates a tab that disappears on refresh.
  const handleConfirmAdd = useCallback(async () => {
    if (isSaving) return;
    if (!newWorkspaceName.trim()) {
      setValidationError(workspaceError('empty'));
      setCanRetryCreate(false);
      return;
    }
    setIsSaving(true);
    const result = await mutateWorkspaceEntries({
      kind: 'create',
      label: newWorkspaceName,
      reservedLabels: [t('workspace.all'), t('workspace.defaultWork'), t('workspace.defaultHome')],
    });
    setIsSaving(false);
    if (!result.ok) {
      setValidationError(workspaceError(result.reason));
      setCanRetryCreate(result.reason === 'storage');
      requestAnimationFrame(() => newWorkspaceInputRef.current?.focus());
      return;
    }
    pendingCreatedWorkspaceFocusRef.current = result.createdId!;
    setWorkspace(result.createdId!);
    setIsAdding(false);
    setNewWorkspaceName('');
    setValidationError(null);
    setCanRetryCreate(false);
  }, [isSaving, mutateWorkspaceEntries, newWorkspaceName, setWorkspace, t, workspaceError]);

  const selectWorkspace = useCallback((id: WorkspaceType) => {
    setWorkspace(id);
    requestAnimationFrame(keepActiveTabVisible);
  }, [keepActiveTabVisible, setWorkspace]);

  // Cancel add
  const handleCancelAdd = useCallback(() => {
    restoreAddFocusRef.current = true;
    setIsAdding(false);
    setNewWorkspaceName('');
    setValidationError(null);
    setCanRetryCreate(false);
  }, []);

  // Handle Enter key in input
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      handleConfirmAdd();
    } else if (e.key === 'Escape') {
      handleCancelAdd();
    }
  }, [handleConfirmAdd, handleCancelAdd]);

  return (
      <div className={`timetag-workspace-switch${isAdding ? ' timetag-workspace-switch--adding' : ''}`}>
      <div className="timetag-workspace-tabs" ref={tabListRef} role="tablist" aria-label={t('settings.sections.workspaces')}>
        {!isMounted ? (
            // Skeleton loader during SSR/initial mount to prevent flash
            <>
              <div className="px-4 py-2 h-10 w-16 bg-gray-100 animate-pulse rounded" />
              <div className="ml-2 px-4 py-2 h-10 w-16 bg-gray-100 animate-pulse rounded" />
            </>
        ) : (
            <>
              {tabs.map((ws) => {
                const selected = state.workspace === ws.id;
                return (
                    <div key={ws.id} className="relative flex items-center">
                      <button
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          onClick={() => selectWorkspace(ws.id)}
                          className={`timetag-workspace-tab px-4 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-2 ${
                              selected
                                  ? 'timetag-workspace-tab--selected'
                                  : 'border-transparent'
                          }`}
                      >
                        <span className="whitespace-nowrap">{displayWorkspaceLabel(ws)}</span>
                      </button>
                    </div>
                );
              })}

              {/* Keep the tab strip stable. The creation form is a full row below it. */}
              {!isAdding ? (
                  <div className="timetag-workspace-add">
                    <button
                        ref={addTriggerRef}
                        type="button"
                        aria-label={t('workspace.add', { defaultValue: 'Add workspace' })}
                        title={t('workspace.add', { defaultValue: 'Add workspace' })}
                        onClick={handleToggleAdd}
                        className="timetag-workspace-add-trigger"
                    >
                      <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
                        <path strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M12 5v14M5 12h14" />
                      </svg>
                    </button>
                  </div>
              ) : null}

              {/* Placeholder hint when no user workspaces and not adding */}
              {visibleUserWorkspaces.length === 0 && !isAdding && (
                  <div className="timetag-workspace-add-hint">
                    {t('workspace.clickAdd')}
                  </div>
              )}
            </>
        )}
      </div>
      {isAdding && (
        <div className="timetag-workspace-adding" role="group" aria-label={t('workspace.name', { defaultValue: 'New workspace' })}>
          <input
            ref={newWorkspaceInputRef}
            type="text"
            value={newWorkspaceName}
            disabled={isSaving}
            onChange={(e) => {
              setNewWorkspaceName(e.target.value);
              if (validationError) setValidationError(null);
              setCanRetryCreate(false);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t('workspace.name', { defaultValue: 'Workspace name' })}
            aria-label={t('workspace.name', { defaultValue: 'Workspace name' })}
            aria-invalid={validationError ? true : undefined}
            aria-describedby={validationError ? 'timetag-workspace-name-error' : undefined}
            autoFocus
            className="timetag-workspace-name-input"
          />
          <button type="button" onClick={handleConfirmAdd} className="timetag-workspace-create" disabled={isSaving}>
            {isSaving ? t('workspace.saving') : t('workspace.create')}
          </button>
          <button
            type="button"
            aria-label={t('workspace.cancelAdd', { defaultValue: 'Cancel adding workspace' })}
            title={t('workspace.cancelAdd', { defaultValue: 'Cancel adding workspace' })}
            onClick={handleCancelAdd}
            className="timetag-workspace-add-cancel"
            disabled={isSaving}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
              <path strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          {validationError && <div id="timetag-workspace-name-error" className="timetag-workspace-error" role="alert">
            <span>{validationError}</span>
            {canRetryCreate && <button type="button" onClick={handleConfirmAdd}>{t('workspace.retry')}</button>}
          </div>}
        </div>
      )}
      </div>
  );
}
