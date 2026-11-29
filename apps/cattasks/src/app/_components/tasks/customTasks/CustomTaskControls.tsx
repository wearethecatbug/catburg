'use client';

import {useEffect, useRef, useState} from 'react';
import {parseCustomTask} from './customTaskTransfer';
import {CUSTOM_TASK_TOPICS} from './customTaskTypes';
import {useTaskContext} from '../context/TaskProvider';
import {CatalogueFieldArt, CatalogueFileChoose, CatalogueMetalButton, CataloguePlus} from '../Browser TSX Components/allTasks/controlsV3/AllTasksControlsV3';
import styles from './CustomTaskControls.module.css';

type FormValues = Record<'id' | 'title' | 'description' | 'entryPoint' | 'starterCode' | 'solution' | 'tests' | 'topic', string>;
const emptyForm: FormValues = {id: '', title: '', description: '', entryPoint: '', starterCode: '', solution: '', tests: '[]', topic: ''};
const fields: readonly [keyof FormValues, string, 'input' | 'textarea'][] = [
    ['id', 'Task ID', 'input'], ['title', 'Title', 'input'], ['description', 'Description', 'textarea'],
    ['entryPoint', 'Entry point', 'input'], ['starterCode', 'Starter code', 'textarea'],
    ['solution', 'Reference solution', 'textarea'], ['tests', 'Tests (JSON)', 'textarea'],
];

function fieldFromMessage(message: string): keyof FormValues | null {
    const match = /^custom task\.(id|title|description|entryPoint|starterCode|solution|tests|topic)/.exec(message);
    return match?.[1] as keyof FormValues | undefined ?? null;
}

type CustomTaskControlsProps = {
    readonly useV3Controls?: boolean;
    readonly className?: string;
};

export function CustomTaskControls({useV3Controls = false, className}: CustomTaskControlsProps) {
    const {customStorageError, customStorageReady, recoveryCustomTaskExport, addCustomTasks, prepareCustomTaskImport, exportCustomTasks, retryCustomStorage} = useTaskContext();
    const [isOpen, setIsOpen] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [values, setValues] = useState<FormValues>(emptyForm);
    const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof FormValues, string>>>({});
    const [transferError, setTransferError] = useState<string | null>(null);
    const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
    const mounted = useRef(true);
    const importVersion = useRef(0);
    const exportVersion = useRef(0);
    const importController = useRef<AbortController | null>(null);
    const newTaskButton = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            importVersion.current += 1;
            exportVersion.current += 1;
            importController.current?.abort();
        };
    }, []);

    const update = (field: keyof FormValues, value: string) => {
        setValues(current => ({...current, [field]: value}));
        setFieldErrors(current => ({...current, [field]: undefined}));
    };

    const focusField = (field: keyof FormValues) => {
        requestAnimationFrame(() => document.getElementById(`custom-task-${field}`)?.focus());
    };

    const closeForm = () => {
        setIsOpen(false);
        setFieldErrors({});
        requestAnimationFrame(() => newTaskButton.current?.focus());
    };

    const save = async () => {
        if (isSaving) return;
        let tests: unknown;
        try {
            tests = JSON.parse(values.tests);
        } catch {
            setFieldErrors({tests: 'Tests must be valid JSON.'});
            focusField('tests');
            return;
        }
        try {
            const {topic, ...taskValues} = values;
            const record = parseCustomTask({...taskValues, tests, ...(topic === '' ? {} : {topic})});
            setIsSaving(true);
            if (await addCustomTasks([record]) && mounted.current) {
                setValues(emptyForm);
                setTransferError(null);
                closeForm();
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Task could not be saved.';
            const field = fieldFromMessage(message);
            if (field) {
                setFieldErrors({[field]: message});
                focusField(field);
            }
            else setTransferError(message);
        } finally {
            if (mounted.current) setIsSaving(false);
        }
    };

    const importTasks = async (file: File | undefined) => {
        if (!file) return;
        importController.current?.abort();
        const controller = new AbortController();
        importController.current = controller;
        const request = ++importVersion.current;
        setTransferError(null);
        try {
            const text = await file.text();
            if (!mounted.current || controller.signal.aborted || request !== importVersion.current) return;
            const incoming = prepareCustomTaskImport(text);
            if (!incoming.ok) {
                setTransferError(incoming.message);
                return;
            }
            await addCustomTasks(incoming.tasks, controller.signal);
        } catch (error) {
            if (mounted.current && !controller.signal.aborted && request === importVersion.current) {
                setTransferError(error instanceof Error ? error.message : 'Import could not be read.');
            }
        } finally {
            if (importController.current === controller) importController.current = null;
        }
    };

    const exportTasks = async () => {
        const request = ++exportVersion.current;
        setIsExporting(true);
        try {
            const text = recoveryCustomTaskExport ?? await exportCustomTasks();
            if (!mounted.current || request !== exportVersion.current || !text) return;
            const blob = new Blob([text], {type: 'application/json'});
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = 'cattasks-custom-tasks.json';
            anchor.click();
            URL.revokeObjectURL(url);
        } finally {
            if (mounted.current && request === exportVersion.current) setIsExporting(false);
        }
    };

    return (
        <section className={`${styles.controls} ${className ?? ''}`} aria-label="Custom tasks">
            <div className={styles.actions}>
                {useV3Controls ? (
                    <CatalogueMetalButton ref={newTaskButton} type="button" frame="wide" tone="accent" onClick={() => setIsOpen(true)} disabled={!customStorageReady}>
                        <CataloguePlus/> New task
                    </CatalogueMetalButton>
                ) : (
                    <button ref={newTaskButton} type="button" onClick={() => setIsOpen(true)} disabled={!customStorageReady}>New task</button>
                )}
                <label className={styles.fileInput}>
                    <span>Import tasks JSON</span>
                    <input type="file" accept="application/json" disabled={!customStorageReady} onChange={event => {
                        const file = event.currentTarget.files?.[0];
                        setSelectedFileName(useV3Controls ? file?.name ?? null : null);
                        event.currentTarget.value = '';
                        void importTasks(file);
                    }}/>
                    {useV3Controls ? (
                        <span className={styles.fileSelection} aria-hidden="true"><CatalogueFieldArt/><CatalogueFileChoose/><span>{selectedFileName ?? 'No file selected'}</span></span>
                    ) : (
                        <span className={styles.fileSelection} aria-hidden="true"><span className={styles.fileButton}>Choose file</span><span>{selectedFileName ?? 'No file selected'}</span></span>
                    )}
                </label>
                {useV3Controls ? (
                    <CatalogueMetalButton type="button" frame="wide" tone="neutral" onClick={() => void exportTasks()} disabled={(!customStorageReady && !recoveryCustomTaskExport) || isExporting}>{recoveryCustomTaskExport ? 'Export recovery JSON' : 'Export tasks'}</CatalogueMetalButton>
                ) : (
                    <button type="button" onClick={() => void exportTasks()} disabled={(!customStorageReady && !recoveryCustomTaskExport) || isExporting}>{recoveryCustomTaskExport ? 'Export recovery JSON' : 'Export tasks'}</button>
                )}
            </div>
            {customStorageError && <div className={styles.storageError} role="alert"><p>{customStorageError}</p><button className={styles.retry} type="button" onClick={retryCustomStorage}>Retry storage</button></div>}
            {transferError && <p className={styles.notice} role="alert">{transferError}</p>}
            {isOpen && (
                <form className={styles.form} onSubmit={event => { event.preventDefault(); void save(); }}>
                    {fields.map(([name, label, kind]) => {
                        const error = fieldErrors[name];
                        const id = `custom-task-${name}`;
                        const errorId = `${id}-error`;
                        return <label className={styles.field} key={name}>
                            <span>{label}</span>
                            {kind === 'textarea' ? <textarea id={id} value={values[name]} onChange={event => update(name, event.target.value)} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}/> : <input id={id} value={values[name]} onChange={event => update(name, event.target.value)} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}/>}
                            {error && <span className={styles.error} id={errorId} role="alert">{error}</span>}
                        </label>;
                    })}
                    <label className={styles.field}>
                        <span>Topic (optional)</span>
                        <select value={values.topic} onChange={event => update('topic', event.target.value)}>
                            <option value="">Uncategorized</option>
                            {CUSTOM_TASK_TOPICS.map(topic => <option key={topic} value={topic}>{topic}</option>)}
                        </select>
                    </label>
                    <div className={styles.formActions}>
                        <button type="submit" disabled={isSaving}>Save task</button>
                        <button type="button" onClick={closeForm} disabled={isSaving}>Cancel</button>
                    </div>
                </form>
            )}
        </section>
    );
}
