'use client';

import {useEffect, useId, useRef, useState, type KeyboardEvent} from 'react';
import type {TaskRunRecord} from '../../context/taskWorkspaceState';
import styles from './TaskOutput.module.css';

type OutputView = 'tests' | 'console';

type TaskOutputProps = {
    readonly taskId: string | undefined;
    readonly record: TaskRunRecord | undefined;
    readonly isRunning?: boolean;
    readonly launchId: string | null;
};

function hasValidCounts(record: TaskRunRecord) {
    const {passedCount, totalTests} = record.result;
    return Number.isInteger(passedCount) && Number.isInteger(totalTests) &&
        (passedCount ?? 0) >= 0 && (totalTests ?? 0) > 0 && (passedCount ?? 0) <= (totalTests ?? 0);
}

function consoleText(record: TaskRunRecord): string {
    const {result} = record;
    return [result.message, ...result.logs].filter(Boolean).join('\n\n');
}

function statusText(record: TaskRunRecord | undefined, isRunning: boolean): string {
    if (isRunning) return 'Running';
    if (!record) return 'No result';
    if (record.mode === 'test' && record.result.status === 'test-failed') return 'Stopped at the first failing test';
    if (record.result.status === 'runtime-error') return 'Runtime error';
    if (record.result.status === 'timeout') return 'Timed out';
    if (record.result.status === 'cancelled') return 'Run cancelled';
    return record.mode === 'test' ? 'Tests completed' : 'Run completed';
}

export default function TaskOutput({taskId, record, isRunning = false, launchId}: TaskOutputProps) {
    const [view, setView] = useState<OutputView>('tests');
    const [collapsed, setCollapsed] = useState(false);
    const testsRef = useRef<HTMLButtonElement>(null);
    const consoleRef = useRef<HTMLButtonElement>(null);
    const uid = useId();
    const testsPanelId = `${uid}-tests`;
    const consolePanelId = `${uid}-console`;

    useEffect(() => {
        // A task launch must reveal the Tests panel; a finished run keeps that truthful detail in view.
        setView('tests');
        setCollapsed(false);
    }, [taskId, launchId]);

    const selectView = (next: OutputView) => setView(next);
    const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'tests' : event.key === 'End' ? 'console' : view === 'tests' ? 'console' : 'tests';
        selectView(next);
        (next === 'tests' ? testsRef : consoleRef).current?.focus();
    };

    // Workspace state retains the last completed result while a new request is in flight.
    // That result is no longer current, so don't surface its details until the new request settles.
    const displayedRecord = isRunning ? undefined : record;
    const message = displayedRecord?.result.message ?? (isRunning ? 'Running code…' : 'Run code or tests to see output.');
    const count = displayedRecord && displayedRecord.mode === 'test' && hasValidCounts(displayedRecord)
        ? `Passed: ${displayedRecord.result.passedCount}/${displayedRecord.result.totalTests}`
        : null;
    const terminalConsole = displayedRecord ? consoleText(displayedRecord) : (isRunning ? 'Running code…' : 'No console output captured.');
    const run = displayedRecord?.mode === 'run' ? displayedRecord.result.run : undefined;
    const isIdle = !displayedRecord && !isRunning;

    const status = statusText(displayedRecord, isRunning);
    const contentId = `${uid}-content`;
    return (
        <section className={styles.outputPanel} aria-labelledby="taskOutputHeading">
            <header className={styles.outputHeader}>
                <h2 className={styles.headingReset}>
                    <button
                        type="button"
                        className={styles.collapseButton}
                        aria-expanded={!collapsed}
                        aria-controls={contentId}
                        onClick={() => setCollapsed(current => !current)}
                    >
                        <svg className={styles.terminalIcon} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                            <path d="M2 3.5h12v9H2zm2.1 2.1 2.1 2.1-2.1 2.1m4 0h3.8"/>
                        </svg>
                        <span id="taskOutputHeading" className={styles.outputHeading}>Output</span>
                        <span className={styles.outputStatus}>
                            {isIdle ? <>
                                <span className={styles.defaultIdleStatus}>Check result</span>
                                <span className={styles.industrialIdleStatus}>Ready</span>
                            </> : status}
                        </span>
                        <span className={styles.collapseIcon} aria-hidden="true">⌄</span>
                    </button>
                </h2>
            </header>
            <span className={styles.statusAnnouncement} role="status" aria-live="polite" aria-atomic="true">
                {collapsed && (displayedRecord || isRunning) ? status : ''}
            </span>
            <div id={contentId} className={styles.outputContent} hidden={collapsed} tabIndex={0} aria-label="Output details">
            <div className={styles.tabList} role="tablist" aria-label="Output view">
                <button
                    ref={testsRef}
                    type="button"
                    role="tab"
                    aria-selected={view === 'tests'}
                    aria-controls={testsPanelId}
                    id={`${uid}-tests-tab`}
                    className={`${styles.tab} ${styles.testsTab}`}
                    tabIndex={view === 'tests' ? 0 : -1}
                    onClick={() => selectView('tests')}
                    onKeyDown={handleTabKeyDown}
                >
                    Tests
                </button>
                <button
                    ref={consoleRef}
                    type="button"
                    role="tab"
                    aria-selected={view === 'console'}
                    aria-controls={consolePanelId}
                    id={`${uid}-console-tab`}
                    className={`${styles.tab} ${styles.consoleTab}`}
                    tabIndex={view === 'console' ? 0 : -1}
                    onClick={() => selectView('console')}
                    onKeyDown={handleTabKeyDown}
                >
                    Console
                </button>
            </div>
            <div id={testsPanelId} role="tabpanel" aria-labelledby={`${uid}-tests-tab`} className={styles.panel} hidden={view !== 'tests'}>
                    <p className={`${styles.status} ${isIdle ? styles.idleStatus : ''}`}>{status}</p>
                    {count && <p className={styles.count}>{count}</p>}
                    {run ? (
                        <dl className={styles.runDetails} aria-live="polite">
                            <div><dt>Input</dt><dd>{run.inputText}</dd></div>
                            {run.expectedText !== undefined && <div><dt>Expected</dt><dd>{run.expectedText}</dd></div>}
                            <div><dt>Actual</dt><dd>{run.actualText ?? 'No return value'}</dd></div>
                            {typeof run.matchesExpected === 'boolean' && <div><dt>Fixture</dt><dd>{run.matchesExpected ? 'Matches expected result' : 'Does not match expected result'}</dd></div>}
                            <div><dt>Duration</dt><dd>{run.durationMs} ms</dd></div>
                        </dl>
                    ) : <>
                        {isIdle && <div className={styles.idleEmptyState}>
                            <svg className={styles.idleFlask} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                                <path d="M6 1h4m-1 0v5l4.2 6.5A1.5 1.5 0 0 1 11.9 15H4.1a1.5 1.5 0 0 1-1.3-2.5L7 6V1m-2.8 9h7.6"/>
                            </svg>
                            <span>Ready when you are.</span>
                        </div>}
                        <pre className={styles.message} aria-live="polite">{message}</pre>
                    </>}
            </div>
            <div id={consolePanelId} role="tabpanel" aria-labelledby={`${uid}-console-tab`} className={styles.panel} hidden={view !== 'console'}>
                <p className={`${styles.status} ${isIdle ? styles.idleStatus : ''}`}>{status}</p>
                <pre className={styles.message} aria-live="polite">{terminalConsole}</pre>
            </div>
            </div>
        </section>
    );
}
