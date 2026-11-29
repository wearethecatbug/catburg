const DRAFT_STORAGE_VERSION = 1;
const DRAFT_STORAGE_PREFIX = 'cattasks:task-draft:v1:';
const MAX_DRAFT_LENGTH = 200_000;
// JSON can encode one draft character as a six-character escape sequence.
const MAX_STORED_RECORD_LENGTH = MAX_DRAFT_LENGTH * 6 + 1_000;

export type DraftStorageState =
    | { readonly kind: 'ready' }
    | { readonly kind: 'saved' }
    | { readonly kind: 'session'; readonly message: string };

type StoredTaskDraft = {
    readonly version: typeof DRAFT_STORAGE_VERSION;
    readonly taskId: string;
    readonly draft: string;
    readonly updatedAt: number;
};

export type TaskDraftReadResult =
    | { readonly kind: 'missing'; readonly storage: DraftStorageState }
    | { readonly kind: 'found'; readonly draft: string; readonly storage: DraftStorageState };

function storageKey(taskId: string): string {
    return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;
}

function isStoredTaskDraft(value: unknown, taskId: string): value is StoredTaskDraft {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as Partial<StoredTaskDraft>;
    return candidate.version === DRAFT_STORAGE_VERSION &&
        candidate.taskId === taskId &&
        typeof candidate.draft === 'string' &&
        candidate.draft.length <= MAX_DRAFT_LENGTH &&
        typeof candidate.updatedAt === 'number' &&
        Number.isSafeInteger(candidate.updatedAt) &&
        candidate.updatedAt >= 0;
}

export function readTaskDraft(taskId: string): TaskDraftReadResult {
    let raw: string | null;
    try {
        raw = window.localStorage.getItem(storageKey(taskId));
    } catch {
        return {kind: 'missing', storage: {kind: 'session', message: 'Draft kept in this tab.'}};
    }

    if (raw === null || raw.length > MAX_STORED_RECORD_LENGTH) return {kind: 'missing', storage: {kind: 'ready'}};
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!isStoredTaskDraft(parsed, taskId)) return {kind: 'missing', storage: {kind: 'ready'}};
        return {kind: 'found', draft: parsed.draft, storage: {kind: 'saved'}};
    } catch {
        return {kind: 'missing', storage: {kind: 'ready'}};
    }
}

export function writeTaskDraft(taskId: string, draft: string): DraftStorageState {
    if (draft.length > MAX_DRAFT_LENGTH) return {kind: 'session', message: 'Draft kept in this tab.'};
    try {
        const record: StoredTaskDraft = {version: DRAFT_STORAGE_VERSION, taskId, draft, updatedAt: Date.now()};
        const raw = JSON.stringify(record);
        if (raw.length > MAX_STORED_RECORD_LENGTH) return {kind: 'session', message: 'Draft kept in this tab.'};
        window.localStorage.setItem(storageKey(taskId), raw);
        return {kind: 'saved'};
    } catch {
        return {kind: 'session', message: 'Draft kept in this tab.'};
    }
}
