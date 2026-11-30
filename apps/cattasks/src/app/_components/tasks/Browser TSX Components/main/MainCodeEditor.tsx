'use client';
import dynamic from 'next/dynamic';
import type {BeforeMount, OnMount} from '@monaco-editor/react';
import type {editor, IDisposable} from 'monaco-editor';
import {useTaskContext} from '../../context/TaskProvider';
import styles from './MainCodeEditor.module.css';
import MainBtnRunCode from "@/app/_components/tasks/Browser TSX Components/main/MainBtnRunCode";
import MainBtnTest from "@/app/_components/tasks/Browser TSX Components/main/MainBtnTest";
import TaskOutput from "@/app/_components/tasks/Browser TSX Components/main/TaskOutput";
import {parseTaskRunArguments, runIsolatedTask, type IsolatedTaskRequest} from "../../lib/IsolatedTaskRunner";
import {useCallback, useEffect, useRef, useState} from "react";
import {useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {defineCatTasksThemes, getMonacoThemeName} from './monacoTheme';
import {SavedSolutionToolbar} from './MainTaskSavedSolution';

const Monaco = dynamic(() => import('@monaco-editor/react'), {ssr: false});

type MainCodeEditorProps = {
    readonly className?: string;
    readonly children?: React.ReactNode;
};

type PendingAction = {
    readonly taskId: string;
    readonly mode: IsolatedTaskRequest["mode"];
};

export default function MainCodeEditor({className}: MainCodeEditorProps) {
    const {theme} = useCatTasksTheme();
    const {
        selectedTask,
        selectedWorkspace,
        setSelectedDraft,
        beginSelectedRun,
        completeRun,
        selectedDraftStorage,
    } = useTaskContext();
    const activeAbortController = useRef<AbortController | null>(null);
    const configuredJavaScriptDefaults = useRef<unknown>(null);
    const codeEditor = useRef<editor.IStandaloneCodeEditor | null>(null);
    const ownedModels = useRef(new Set<editor.ITextModel>());
    const modelChangeSubscription = useRef<IDisposable | null>(null);
    const cursorPositionSubscription = useRef<IDisposable | null>(null);
    const runActionSubscription = useRef<IDisposable | null>(null);
    const mounted = useRef(true);
    const argumentsInput = useRef<HTMLInputElement>(null);
    const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
    const [outputLaunchId, setOutputLaunchId] = useState<string | null>(null);
    const [argumentsText, setArgumentsText] = useState('[]');
    const [argumentsError, setArgumentsError] = useState<string | null>(null);
    const [cursorPosition, setCursorPosition] = useState<{lineNumber: number; column: number} | null>(null);
    const defaultArgumentsText = JSON.stringify(selectedTask?.tests[0]?.args ?? []);

    const abortActiveRun = useCallback(() => {
        activeAbortController.current?.abort();
        activeAbortController.current = null;
        if (mounted.current) setPendingAction(null);
    }, []);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            activeAbortController.current?.abort();
            activeAbortController.current = null;
            modelChangeSubscription.current?.dispose();
            cursorPositionSubscription.current?.dispose();
            runActionSubscription.current?.dispose();
            const activeModel = codeEditor.current?.getModel();
            for (const model of ownedModels.current) {
                if (model !== activeModel && !model.isDisposed()) model.dispose();
            }
            ownedModels.current.clear();
            codeEditor.current = null;
        };
    }, []);
    useEffect(() => () => {
        abortActiveRun();
    }, [abortActiveRun, selectedTask?.id]);
    useEffect(() => {
        setArgumentsText(defaultArgumentsText);
        setArgumentsError(null);
    }, [defaultArgumentsText, selectedTask?.id]);

    const execute = useCallback(async (request: IsolatedTaskRequest): Promise<void> => {
        const token = beginSelectedRun(request.mode);
        if (!token) return;
        abortActiveRun();
        const controller = new AbortController();
        activeAbortController.current = controller;
        setOutputLaunchId(request.requestId);
        setPendingAction({taskId: token.taskId, mode: request.mode});
        try {
            const result = await runIsolatedTask(request, controller.signal);
            if (mounted.current && !controller.signal.aborted) completeRun(token, result);
        } finally {
            // A superseded request must not clear the newer action's pending state.
            if (activeAbortController.current === controller) {
                activeAbortController.current = null;
                if (mounted.current) setPendingAction(null);
            }
        }
    }, [abortActiveRun, beginSelectedRun, completeRun]);

    const handleEditorChange = (editorValue: string | undefined) => {
        const safeEditorValue = editorValue ?? '';
        if (setSelectedDraft(safeEditorValue, selectedTask?.id)) abortActiveRun();
    };
    const runWithArguments = useCallback(async (): Promise<boolean> => {
        if (!selectedTask || !selectedWorkspace) return false;
        const parsed = parseTaskRunArguments(argumentsText);
        if (!parsed.ok) {
            setArgumentsError(parsed.message);
            argumentsInput.current?.focus();
            return false;
        }
        setArgumentsError(null);
        await execute({requestId: crypto.randomUUID(), mode: 'run', code: selectedWorkspace.draft, entryPoint: selectedTask.entryPoint, args: parsed.args, tests: selectedTask.tests});
        return true;
    }, [argumentsText, execute, selectedTask, selectedWorkspace]);
    const draftStatus = selectedDraftStorage.kind === 'saved'
        ? 'Draft saved automatically'
        : selectedDraftStorage.kind === 'session'
            ? selectedDraftStorage.message
            : 'No saved draft yet';
    const runWithArgumentsRef = useRef(runWithArguments);
    runWithArgumentsRef.current = runWithArguments;

    const configureJavaScriptDefaults = useCallback<BeforeMount>((monaco) => {
        defineCatTasksThemes(monaco);
        const {javascriptDefaults} = monaco.languages.typescript;
        if (configuredJavaScriptDefaults.current === javascriptDefaults) return;

        javascriptDefaults.setDiagnosticsOptions({
            noSemanticValidation: true,
        });
        javascriptDefaults.setCompilerOptions({
            allowNonTsExtensions: true,
            checkJs: false,
            target: monaco.languages.typescript.ScriptTarget.ES2020,
        });
        configuredJavaScriptDefaults.current = javascriptDefaults;
    }, []);

    const trackOwnedModel = useCallback<OnMount>((editorInstance, monaco) => {
        codeEditor.current = editorInstance;
        const registerCurrentModel = () => {
            const model = editorInstance.getModel();
            if (model) ownedModels.current.add(model);
        };
        const sampleCursorPosition = () => {
            const position = editorInstance.getPosition();
            setCursorPosition(position ? {lineNumber: position.lineNumber, column: position.column} : null);
        };
        const subscribeToCursorPosition = () => {
            cursorPositionSubscription.current?.dispose();
            cursorPositionSubscription.current = editorInstance.onDidChangeCursorPosition(event => {
                setCursorPosition({lineNumber: event.position.lineNumber, column: event.position.column});
            });
            sampleCursorPosition();
        };

        registerCurrentModel();
        subscribeToCursorPosition();
        modelChangeSubscription.current?.dispose();
        modelChangeSubscription.current = editorInstance.onDidChangeModel(() => {
            registerCurrentModel();
            subscribeToCursorPosition();
        });
        runActionSubscription.current?.dispose();
        runActionSubscription.current = editorInstance.addAction({id: 'cattasks-run-code', label: 'Run Code', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter], run: async () => { await runWithArgumentsRef.current(); }});
    }, []);

    const value = selectedWorkspace?.draft ?? "";
    const actionMaterial = "wood" as const;
    // Monaco decodes URI paths once, so task IDs are double-encoded for safe model paths.
    const modelPath = selectedTask
        ? `solution-${encodeURIComponent(encodeURIComponent(selectedTask.id))}.js`
        : 'solution.js';

    return (
        <div className={styles.codeEditorContainer}>
            <section className={styles.solutionCard} aria-labelledby="taskSolutionHeading">
                <header className={styles.solutionHeader}>
                    <div>
                        <h2 id="taskSolutionHeading" className={styles.solutionHeading}>
                            <span className={styles.codeMarker} aria-hidden="true" />
                            Your solution
                        </h2>
                        <div className={styles.editorContext} role="group" aria-label="Editor context">
                            <span>solution.js</span>
                            <span>JavaScript</span>
                            {cursorPosition ? <span className={styles.contextCursor}>Ln {cursorPosition.lineNumber}, Col {cursorPosition.column}</span> : null}
                        </div>
                    </div>
                    <SavedSolutionToolbar/>
                </header>

                <div className={`${styles.codeEditorFrame} ${className ?? ''}`}>
                    <Monaco
                        height="100%"
                        language="javascript"
                        path={modelPath}
                        beforeMount={configureJavaScriptDefaults}
                        onMount={trackOwnedModel}
                        value={value}
                        onChange={handleEditorChange}
                        theme={getMonacoThemeName(theme)}
                        options={{
                            automaticLayout: true,
                            minimap: {enabled: false},
                            occurrencesHighlight: 'off',
                            wordWrap: 'on',
                            fontSize: 14,
                            tabSize: 2,
                            scrollBeyondLastLine: false,
                            padding: {top: 8, bottom: 8},
                            ariaLabel: 'User JavaScript code',
                        }}
                    />
                </div>
                <div className={styles.editorMetadata}>
                    <p className={styles.languageLabel} role="status" aria-live="polite" aria-atomic="true" aria-label="Draft autosave status">
                        {draftStatus}
                    </p>
                    {cursorPosition ? <p className={styles.cursorStatus}>Ln {cursorPosition.lineNumber}, Col {cursorPosition.column}</p> : null}
                </div>
                <div className={styles.runBar}>
                    <div className={styles.argumentsField}>
                        <label htmlFor="task-run-arguments">Arguments <span>JSON array</span></label>
                        <input ref={argumentsInput} id="task-run-arguments" type="text" value={argumentsText} onChange={(event) => { setArgumentsText(event.target.value); if (argumentsError) setArgumentsError(null); }} aria-invalid={argumentsError ? true : undefined} aria-describedby={argumentsError ? 'task-run-arguments-error' : undefined} spellCheck={false}/>
                        {argumentsError && <p id="task-run-arguments-error" className={styles.argumentsError} role="alert">{argumentsError}</p>}
                    </div>
                    <div className={styles.buttonsRow} data-material={actionMaterial}>
                        <MainBtnRunCode run={runWithArguments} isPending={pendingAction?.mode === "run" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                        <MainBtnTest execute={execute} isDisabled={!selectedTask} isPending={pendingAction?.mode === "test" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                    </div>
                </div>
                <span className={styles.runShortcut}>Ctrl/Cmd + Enter to run</span>
            </section>
            <TaskOutput taskId={selectedTask?.id} record={selectedWorkspace?.result} isRunning={Boolean(pendingAction && selectedTask && pendingAction.taskId === selectedTask.id)} launchId={outputLaunchId}/>
        </div>
    );
}
