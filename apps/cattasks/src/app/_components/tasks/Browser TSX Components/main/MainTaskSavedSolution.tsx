'use client';

import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import {useTaskContext} from '../../context/TaskProvider';
import actionStyles from './TextureActionButton.module.css';
import styles from './MainTaskSavedSolution.module.css';

type ProviderProps = {
    readonly children: React.ReactNode;
};

type SavedSolutionState = {
    readonly isAvailable: boolean;
    readonly savedCode: string | null;
    readonly storageError: string | null;
    readonly saveStatusVersion: number | null;
    readonly outcomeSource: SavedSolutionActionSource | null;
    readonly saveCurrentCode: (source: SavedSolutionActionSource) => void;
    readonly restoreCode: () => void;
};

type SavedSolutionActionSource = 'toolbar' | 'panel';

type SavedSolutionFeedbackProps = {
    readonly source: SavedSolutionActionSource;
    readonly className?: string;
};

const SavedSolutionContext = createContext<SavedSolutionState | null>(null);

// One browser-local snapshot belongs to each stable task identity.
const storageKey = (taskId: string) => `cattasks:saved-solution:v1:${encodeURIComponent(taskId)}`;

export function SavedSolutionProvider({children}: ProviderProps) {
    const {activeContentTab, selectedTask, selectedWorkspace, setSelectedDraft} = useTaskContext();
    const taskId = selectedTask?.id;
    const draft = selectedWorkspace?.draft ?? '';
    const [savedCode, setSavedCode] = useState<string | null>(null);
    const [loadedTaskId, setLoadedTaskId] = useState<string | null>(null);
    const [storageError, setStorageError] = useState<string | null>(null);
    const [saveStatusVersion, setSaveStatusVersion] = useState<number | null>(null);
    const [outcomeSource, setOutcomeSource] = useState<SavedSolutionActionSource | null>(null);
    const lastLoadedTaskId = useRef<string | undefined>(undefined);

    useEffect(() => {
        const taskChanged = lastLoadedTaskId.current !== taskId;
        // A task change always reloads its key; reopening My solution refreshes its visible snapshot.
        if (!taskChanged && activeContentTab !== 'mySolution') return;

        lastLoadedTaskId.current = taskId;
        setSavedCode(null);
        setLoadedTaskId(null);
        setStorageError(null);
        setSaveStatusVersion(null);
        setOutcomeSource(null);
        if (!taskId) return;
        try {
            setSavedCode(window.localStorage.getItem(storageKey(taskId)));
            setLoadedTaskId(taskId);
        } catch {
            setStorageError('Saved solutions are unavailable in this browser.');
        }
    }, [activeContentTab, taskId]);

    const saveCurrentCode = (source: SavedSolutionActionSource) => {
        if (!taskId) return;
        try {
            window.localStorage.setItem(storageKey(taskId), draft);
            setSavedCode(draft);
            setStorageError(null);
            setSaveStatusVersion(version => (version ?? 0) + 1);
            setOutcomeSource(source);
        } catch {
            setStorageError('This solution could not be saved.');
            setSaveStatusVersion(null);
            setOutcomeSource(source);
        }
    };

    const restoreCode = () => {
        if (!taskId || loadedTaskId !== taskId) return;
        if (savedCode === null || savedCode === draft) return;
        if (!window.confirm('Replace the current code in the editor?')) return;
        setSelectedDraft(savedCode);
    };

    const value: SavedSolutionState = {
        isAvailable: Boolean(taskId && loadedTaskId === taskId),
        savedCode: loadedTaskId === taskId ? savedCode : null,
        storageError,
        saveStatusVersion,
        outcomeSource,
        saveCurrentCode,
        restoreCode,
    };

    return <SavedSolutionContext.Provider value={value}>{children}</SavedSolutionContext.Provider>;
}

function useSavedSolution(): SavedSolutionState {
    const savedSolution = useContext(SavedSolutionContext);
    if (!savedSolution) throw new Error('SavedSolutionProvider is required.');
    return savedSolution;
}

export function SavedSolutionToolbar() {
    const {isAvailable, saveCurrentCode} = useSavedSolution();
    const {selectedTask, selectedWorkspace, setSelectedDraft} = useTaskContext();
    const starterCode = selectedTask?.starterCode;
    const canRestoreStarter = Boolean(selectedWorkspace) && starterCode !== undefined && selectedWorkspace?.draft !== starterCode;

    const restoreStarterCode = () => {
        if (!canRestoreStarter || starterCode === undefined) return;
        if (!window.confirm('Replace the current code in the editor with the starter code?')) return;
        setSelectedDraft(starterCode);
    };

    return <div className={styles.toolbar}>
        <div className={styles.toolbarActions} aria-label="Saved solution controls">
            <button type="button" className={`${actionStyles.button} ${styles.toolbarAction} ${styles.toolbarRestore}`} data-material="wood" onClick={restoreStarterCode} disabled={!canRestoreStarter} title="Restore starter code"><span className={actionStyles.icon} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/></svg></span><span className={actionStyles.label}>Restore</span></button>
            <button type="button" className={`${actionStyles.button} ${styles.toolbarAction} ${styles.toolbarSave}`} data-material="wood" onClick={() => saveCurrentCode('toolbar')} disabled={!isAvailable} title="Save current code"><span className={actionStyles.icon} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h8V3"/><path d="M8 21v-7h8v7"/></svg></span><span className={actionStyles.label}>Save</span></button>
        </div>
        <SavedSolutionFeedback source="toolbar" className={styles.toolbarFeedback}/>
    </div>;
}

function SavedSolutionFeedback({source, className}: SavedSolutionFeedbackProps) {
    const {storageError, saveStatusVersion, outcomeSource} = useSavedSolution();
    const {activeContentTab} = useTaskContext();
    const ownsOutcome = outcomeSource === source;
    const readErrorSource = activeContentTab === 'mySolution' ? 'panel' : 'toolbar';
    const showsReadError = outcomeSource === null && source === readErrorSource;

    return <>
        <p className={`${styles.status} ${className ?? ''}`} role="status" aria-live="polite" aria-atomic="true">
            {ownsOutcome && saveStatusVersion !== null && <span key={saveStatusVersion}>Solution saved.</span>}
        </p>
        {(ownsOutcome || showsReadError) && storageError && <p className={`${styles.error} ${className ?? ''}`} role="alert">{storageError}</p>}
    </>;
}

export default function MainTaskSavedSolution() {
    const {isAvailable, savedCode, saveCurrentCode, restoreCode} = useSavedSolution();

    return (
        <section className={styles.panel} aria-labelledby="savedSolutionHeading">
            <h2 id="savedSolutionHeading">Saved solution</h2>
            {savedCode === null ? (
                <p className={styles.empty}>Save your current code to keep a copy for this task.</p>
            ) : (
                <pre tabIndex={0} className={styles.code} aria-label="Saved solution code"><code>{savedCode}</code></pre>
            )}
            <SavedSolutionFeedback source="panel"/>
            <div className={styles.actions}>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.save}`} data-material="wood" onClick={() => saveCurrentCode('panel')} disabled={!isAvailable}>
                    <span className={actionStyles.label}>Save current code</span>
                </button>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood" onClick={restoreCode} disabled={!isAvailable || savedCode === null}>
                    <span className={actionStyles.label}>Restore to editor</span>
                </button>
            </div>
        </section>
    );
}
