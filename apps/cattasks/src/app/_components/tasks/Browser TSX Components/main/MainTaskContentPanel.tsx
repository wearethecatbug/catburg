'use client';
import React, {useEffect, useRef, useState} from 'react';
import styles from './MainTaskContentPanel.module.css';
import {useTaskContext} from '../../context/TaskProvider';
import MainBtnShowSolution from './MainBtnShowSolution';
import MainBtnShowDescription from './MainBtnShowDescription';
import MainTaskSolutionEditor from '@/app/_components/tasks/Browser TSX Components/main/MainTaskSolutionEditor';
import MainBtnInfo from '@/app/_components/tasks/Browser TSX Components/main/MainBtnInfo';
import {combineClassNames} from '@/app/_components/tasks/shared/utils/combineClassNames';
import CollapsedTaskSpine from './CollapsedTaskSpine';
import MainTaskSavedSolution from './MainTaskSavedSolution';
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {declaredBuiltInExamples, type DeclaredBuiltInExample} from '../../catalog/declaredBuiltInExamples';

type Props = React.HTMLAttributes<HTMLDivElement>;

function getDeclaredBuiltInExamples(
    taskId: string,
    entryPoint: string,
    description: string,
): readonly DeclaredBuiltInExample[] | undefined {
    if (!Object.prototype.hasOwnProperty.call(declaredBuiltInExamples, taskId)) return undefined;

    const examples = declaredBuiltInExamples[taskId];
    const declaredFragment = `Examples: ${examples.map(example => `${example.input} returns ${example.output}`).join('; ')}.`;
    const matchesTaskDefinition = examples.every(example => example.input.startsWith(`${entryPoint}(`))
        && description.endsWith(declaredFragment);

    return matchesTaskDefinition ? examples : undefined;
}

export default function MainTaskContentPanel({className, ...rest}: Props) {
    const [isMinimized, setIsMinimized] = useState(false);
    const [revealedHints, setRevealedHints] = useState<{taskId: string | undefined; count: number}>({taskId: undefined, count: 0});
    const {theme} = useCatTasksTheme();

    const {
        selectedTask,
        catalogueRows,
        customTasks,
        activeContentTab,
        selectContentTab,
    } = useTaskContext();

    const isTaskSelected = Boolean(selectedTask);
    const useKhorneTabs = isWarhammerTheme(theme);
    // The reference solution is opened by the existing Reveal solution action, not by a
    // separate tab. Keep that action/state intact while exposing its containing
    // Task tab as the active tab to assistive technology.
    const khorneSelectedTab = activeContentTab === 'solution' ? 'description' : activeContentTab;

    const descriptionText = selectedTask?.description ?? 'No task selected.';
    const solutions = selectedTask?.solutions ?? [];
    const hints = selectedTask?.hints ?? [];
    const visibleHintCount = revealedHints.taskId === selectedTask?.id
        ? Math.min(revealedHints.count, hints.length)
        : 0;
    const hasRevealedAllHints = hints.length > 0 && visibleHintCount === hints.length;
    const catalogueRow = selectedTask
        ? catalogueRows.find(row => row.id === selectedTask.id)
        : undefined;
    const firstTest = selectedTask?.tests[0];
    const firstTestExample: DeclaredBuiltInExample | null = firstTest && selectedTask
        ? {input: `${selectedTask.entryPoint}(${firstTest.args.map(value => JSON.stringify(value)).join(', ')})`, output: JSON.stringify(firstTest.expected)}
        : null;
    const isCurrentCustomTask = Boolean(selectedTask && customTasks.some(task => task.id === selectedTask.id));
    const builtInExamples = selectedTask && !isCurrentCustomTask
        ? getDeclaredBuiltInExamples(selectedTask.id, selectedTask.entryPoint, selectedTask.description)
        : undefined;
    const displayExamples: readonly DeclaredBuiltInExample[] = builtInExamples
        ?? (firstTestExample ? [firstTestExample] : []);

    const minimizeButtonRef = useRef<HTMLButtonElement | null>(null);
    const shouldRestoreToggleFocus = useRef(false);

    const taskDescriptionPreElementRef =
        useRef<HTMLPreElement | null>(null);

    function sanitizeSolutionText(input: string): string {
        return input.replace(/[\u00A0\u2007\u202F]/g, ' ').replace(/\r\n?/g, '\n');
    }

    useEffect(() => {
        if (!selectedTask) {
            return;
        }

        // После отрисовки переносим фокус на описание
        requestAnimationFrame(() => {
            const taskDescriptionElement = taskDescriptionPreElementRef.current;
            if (taskDescriptionElement) {
                taskDescriptionElement.focus();
            }
        });
    }, [selectedTask?.id]);

    useEffect(() => {
        setRevealedHints({taskId: selectedTask?.id, count: 0});
    }, [selectedTask?.id]);

    useEffect(() => {
        if (!shouldRestoreToggleFocus.current) return;

        minimizeButtonRef.current?.focus();
        shouldRestoreToggleFocus.current = false;
    }, [isMinimized]);

    const handleToggleMinimize = () => {
        shouldRestoreToggleFocus.current = true;
        setIsMinimized(prev => !prev);
    };

    const handleShowDescription = () => {
        selectContentTab('description');
    };
    const handleShowSolution = () => {
        if (!isTaskSelected) return;
        selectContentTab('solution');
    };
    const handleShowInfo = () => {
        selectContentTab('hint');
    };
    const handleShowMySolution = () => {
        if (!isTaskSelected) return;
        selectContentTab('mySolution');
    };
    const handleRevealNextHint = () => {
        if (hasRevealedAllHints) return;
        setRevealedHints(current => current.taskId === selectedTask?.id
            ? {...current, count: Math.min(current.count + 1, hints.length)}
            : {taskId: selectedTask?.id, count: Math.min(1, hints.length)});
    };

    const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? []);
        const currentIndex = tabs.indexOf(event.currentTarget);
        if (currentIndex < 0) return;
        event.preventDefault();
        const nextIndex = event.key === 'Home'
            ? 0
            : event.key === 'End'
                ? tabs.length - 1
                : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        tabs[nextIndex]?.focus();
        const nextTab = tabs[nextIndex]?.dataset.contentTab;
        if (nextTab === 'description' || nextTab === 'hint' || nextTab === 'mySolution') selectContentTab(nextTab);
    };

    return (
        <div
            className={combineClassNames(styles.root, isMinimized && styles.min, className)}
            data-task-collapsed={isMinimized || undefined}
            {...rest}
        >
            <div className={styles.taskDetailsContainer}>
                {isMinimized ? (
                    <CollapsedTaskSpine
                        ref={minimizeButtonRef}
                        controlsId="taskPanelContent"
                        onExpand={handleToggleMinimize}
                        className={styles.collapsedTaskSpine}
                        assetBasePath={theme === 'slaanesh' || theme === 'tzeentch' ? '/cattasks/themes/shared/recessed-task-toggle' : undefined}
                        desktopImageName={theme === 'slaanesh' ? 'recessed-violet.png' : theme === 'tzeentch' ? 'recessed-blue.png' : undefined}
                        mobileImageName={theme === 'slaanesh' ? 'recessed-mobile-violet.png' : theme === 'tzeentch' ? 'recessed-mobile-blue.png' : undefined}
                    />
                ) : null}

                {!isMinimized && (
                    <div className={combineClassNames(styles.mainButtonsRow, styles.btnContainer, useKhorneTabs && styles.khorneTabBar)}
                         role={useKhorneTabs ? undefined : 'group'} aria-label="Режим содержимого">
                        {useKhorneTabs ? (
                            <div className={styles.khorneTabs} role="tablist" aria-label="Task panel">
                                <button id="task-tab-description" role="tab" type="button" data-content-tab="description" tabIndex={khorneSelectedTab === 'description' ? 0 : -1} aria-selected={khorneSelectedTab === 'description'} aria-controls="taskPanelContent" className={styles.khorneTab} onClick={handleShowDescription} onKeyDown={handleTabKeyDown}>Task</button>
                                <button id="task-tab-hint" role="tab" type="button" data-content-tab="hint" tabIndex={khorneSelectedTab === 'hint' ? 0 : -1} aria-label={`Hints (${hints.length})`} aria-selected={khorneSelectedTab === 'hint'} aria-controls="taskPanelContent" className={styles.khorneTab} disabled={!isTaskSelected} onClick={handleShowInfo} onKeyDown={handleTabKeyDown}>Hints <span className={styles.hintCountPunctuation} aria-hidden="true">(</span><span className={styles.hintCount} aria-hidden="true">{hints.length}</span><span className={styles.hintCountPunctuation} aria-hidden="true">)</span></button>
                                <button id="task-tab-my-solution" role="tab" type="button" data-content-tab="mySolution" tabIndex={khorneSelectedTab === 'mySolution' ? 0 : -1} aria-selected={khorneSelectedTab === 'mySolution'} aria-controls="taskPanelContent" className={styles.khorneTab} disabled={!isTaskSelected} onClick={handleShowMySolution} onKeyDown={handleTabKeyDown}>My solution</button>
                            </div>
                        ) : <>
                        <MainBtnShowDescription
                            isActive={activeContentTab === 'description'}
                            onClick={handleShowDescription}
                            ariaLabel={activeContentTab === 'description' ? 'Показано описание' : 'Показать описание'}
                            className={styles.mainBtnTask}
                        />
                        <MainBtnInfo
                            isActive={activeContentTab === 'hint'}
                            isDisabled={!isTaskSelected}
                            onClick={handleShowInfo}
                            ariaLabel={activeContentTab === 'hint' ? 'Показаны подсказки' : 'Показать подсказки'}
                            hintCount={hints.length}
                            className={styles.mainBtnInfo}
                        />
                        <button
                            type="button"
                            className={styles.mainBtnMySolution}
                            onClick={handleShowMySolution}
                            disabled={!isTaskSelected}
                            aria-disabled={!isTaskSelected}
                            aria-pressed={activeContentTab === 'mySolution'}
                        >
                            <span>My solution</span>
                        </button>
                        </>}
                        <button
                            ref={minimizeButtonRef}
                            type="button"
                            onClick={handleToggleMinimize}
                            aria-expanded={true}
                            aria-controls="taskPanelContent"
                            className={styles.buttonMinimizeBase}
                            aria-label={useKhorneTabs ? 'Hide task' : 'Hide task: Свернуть панель'}
                        >
                            <span>Hide task</span>
                            <span className={styles.collapseIcon} aria-hidden="true"/>
                            <svg
                                className={styles.panelCollapseIcon}
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                                focusable="false"
                            >
                                <rect x="1.5" y="2.5" width="13" height="11" rx="1"/>
                                <path d="M10 3.5v9M7.5 5.5 5.25 8l2.25 2.5"/>
                            </svg>
                        </button>
                    </div>
                )}

                {/* контент — остаётся в DOM, но убирается из потока в .min */}
                <div
                    id="taskPanelContent"
                    className={styles.contentContainerBase}
                    role={useKhorneTabs ? 'tabpanel' : undefined}
                    aria-labelledby={useKhorneTabs ? `task-tab-${khorneSelectedTab === 'mySolution' ? 'my-solution' : khorneSelectedTab}` : undefined}
                    tabIndex={useKhorneTabs ? 0 : undefined}
                    aria-hidden={isMinimized}
                    inert={isMinimized}
                >
                    {activeContentTab === 'solution' && (
                        <div className={combineClassNames(styles.contentContainerFrame, styles.taskSolutionContainer)} role={useKhorneTabs ? 'region' : undefined} aria-label={useKhorneTabs ? 'Reference solution' : undefined}>
                            <div className={styles.editorHost}>
                                {solutions.length ? (
                                    solutions.map(solution => <MainTaskSolutionEditor key={solution.id} value={sanitizeSolutionText(solution.code)} solution={solution}/>)
                                ) : (
                                    <MainTaskSolutionEditor value={sanitizeSolutionText(selectedTask?.solution ?? '')}/>
                                )}
                            </div>
                        </div>
                    )}

                    {activeContentTab === 'description' && (
                        <div
                            className={combineClassNames(styles.contentContainerFrame, styles.taskDescriptionContainer)}>
                            <div className={styles.descriptionBody}>
                                <h2 className={styles.challengeHeading}>The challenge</h2>
                                {selectedTask?.difficulty || catalogueRow ? (
                                    <dl className={styles.taskMetadata}>
                                        {selectedTask?.difficulty ? <div><dt>Difficulty</dt><dd>{selectedTask.difficulty}</dd></div> : null}
                                        {catalogueRow ? <div><dt>Topic</dt><dd>{catalogueRow.topic}</dd></div> : null}
                                    </dl>
                                ) : null}
                                <pre
                                    ref={taskDescriptionPreElementRef}
                                    tabIndex={-1}
                                    className={styles.taskDescriptionPre}
                                    aria-label={isTaskSelected ? 'Описание задачи' : 'Нет выбранной задачи'}
                                >
                                    {descriptionText}
                                </pre>
                                {displayExamples.length ? (
                                    <section className={styles.example} aria-labelledby="taskExampleHeading">
                                        <h3 id="taskExampleHeading">Examples</h3>
                                        <div className={styles.exampleCards}>
                                            {displayExamples.map((example, index) => <dl key={`${example.input}-${index}`} className={styles.exampleCard}>
                                                <div><dt>Input</dt><dd><code>{example.input}</code></dd></div>
                                                <div><dt>Output</dt><dd><code>{example.output}</code></dd></div>
                                            </dl>)}
                                        </div>
                                    </section>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {activeContentTab === 'hint' && (
                        <div className={combineClassNames(styles.contentContainerFrame, styles.taskInfoContainer)}>
                            <div key={selectedTask?.id} className={styles.hintPanel}>
                                <div className={styles.hintHeading}>
                                    <h2>Hints for this task</h2>
                                    <span className={styles.hintProgress} role="status" aria-live="polite" aria-label="Hint progress">
                                        {hints.length ? `${visibleHintCount}/${hints.length} hints revealed` : 'No hint available for this task.'}
                                    </span>
                                </div>
                                {hints.length ? (
                                    <>
                                        <div className={styles.hintList}>
                                            {hints.slice(0, visibleHintCount).map((hint, index) => (
                                                <article key={index} className={styles.hint}>
                                                    <h3 className={styles.hintLabel}>Hint {index + 1}</h3>
                                                    <p>{hint}</p>
                                                </article>
                                            ))}
                                        </div>
                                        <button
                                            type="button"
                                            className={styles.hintReveal}
                                            onClick={handleRevealNextHint}
                                            aria-disabled={hasRevealedAllHints}
                                        >
                                            {hasRevealedAllHints ? 'All hints revealed' : 'Reveal next hint'}
                                        </button>
                                    </>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {activeContentTab === 'mySolution' && selectedTask && <MainTaskSavedSolution/>}
                </div>
                {!isMinimized && (
                    <div className={styles.solutionDisclosure}>
                        <p className={styles.solutionDisclosureHint}>Compare your approach with the reference when you&apos;re ready.</p>
                        <MainBtnShowSolution
                            isActive={activeContentTab === 'solution'}
                            isDisabled={!isTaskSelected}
                            onClick={handleShowSolution}
                            className={styles.mainBtnSolution}
                        />
                    </div>
                )}
            </div>
        </div>
    );
}
