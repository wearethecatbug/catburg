import { discardRetiredLocalSounds } from '@/features/audio/audio-storage';
import { DEFAULT_AUDIO_PREFERENCES, AUDIO_PREFERENCES_STORAGE_KEY } from '@/features/audio/audio-preferences';
import { DEFAULT_TIMER_RUNTIME, TIMER_RUNTIME_STORAGE_KEY } from '@/domain/timer.runtime';
import { DEFAULT_WORKSPACES, WORKSPACE_STORAGE_KEY, type WorkspaceEntry } from '@/domain/workspaces';
import { canonicalTaskSnapshot, decodeTaskStorage, TASK_RECOVERY_KEY, TASK_STORAGE_KEY, TASK_V2_REFERENCE_KEY } from '@/store/task.persistence';
import {
  PLANNER_ACTIVE_GENERATION_KEY,
  PLANNER_DELETION_JOURNAL_KEY,
  PLANNER_PREFERENCE_REVISION_KEY,
  PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY,
  PLANNER_RESTORE_JOURNAL_KEY,
  beginPlannerGenerationUnderLock,
  clearLocalDeletionJournalUnderLock,
  completePlannerGenerationCleanupUnderLock,
  commitPlannerGenerationUnderLock,
  discardPlannerGenerationUnderLock,
  getActivePlannerGenerationStrict,
  hasPendingPlannerGenerationCleanupStrict,
  readLocalDeletionJournalStrict,
  readPlannerSnapshotStrict,
  withPlannerReadLock,
  withPlannerWrite,
  writeLocalDeletionJournalUnderLock,
  type PlannerStoredValues,
} from './planner-storage';
import {
  PLANNER_BACKUP_STORAGE_KEYS,
  captureRestoreExpectationFromValues,
  type RestoreExpectation,
} from './portable-backup';

export interface LocalDeletionConfirmation {
  expectation: RestoreExpectation;
  counts: { tasks: number; todos: { open: number; completed: number }; workspaces: number };
}

export type LocalDeletionResult =
  | { status: 'deleted' }
  | { status: 'cleanup-pending'; cause: 'audio' | 'storage' }
  | { status: 'conflict'; confirmation: LocalDeletionConfirmation }
  | { status: 'storage-error' };

export type LocalDeletionRecoveryResult = LocalDeletionResult | { status: 'not-pending' | 'aborted' };

function parseWorkspaceCount(raw: string | null, legacy: boolean): number {
  if (raw === null) {
    if (legacy) return DEFAULT_WORKSPACES.length;
    throw new Error('The active workspace registry is missing.');
  }
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error('The workspace registry is invalid.');
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      typeof (entry as WorkspaceEntry).id !== 'string' ||
      typeof (entry as WorkspaceEntry).label !== 'string' ||
      (entry as WorkspaceEntry).id === 'all' || ids.has((entry as WorkspaceEntry).id))
      throw new Error('The workspace registry is invalid.');
    ids.add((entry as WorkspaceEntry).id);
  }
  return entries.length;
}

function assertUsableGeneration(): string | null {
  const rawPointer = window.localStorage.getItem(PLANNER_ACTIVE_GENERATION_KEY);
  if (rawPointer === '') throw new Error('The active planner generation is invalid.');
  return getActivePlannerGenerationStrict();
}

function confirmationFromValues(values: PlannerStoredValues, generation: string | null): LocalDeletionConfirmation {
  const rawTasks = values[TASK_STORAGE_KEY];
  if (rawTasks === null && generation !== null)
    throw new Error('The active task snapshot is missing.');
  const decoded = rawTasks === null ? { tasks: [], todos: [] } : decodeTaskStorage(rawTasks);
  if (!decoded) throw new Error('The task snapshot is invalid.');
  return {
    expectation: captureRestoreExpectationFromValues(values, generation),
    counts: {
      tasks: decoded.tasks.length,
      todos: decoded.todos.reduce((counts, todo) => todo.completedAt === null
        ? { ...counts, open: counts.open + 1 }
        : { ...counts, completed: counts.completed + 1 }, { open: 0, completed: 0 }),
      workspaces: parseWorkspaceCount(values[WORKSPACE_STORAGE_KEY], generation === null),
    },
  };
}

/** Captures both mandatory counts and the semantic conflict token under one non-mutating shared lock. */
export async function captureLocalDeletionConfirmation(): Promise<LocalDeletionConfirmation> {
  return withPlannerReadLock(() => {
    if (readLocalDeletionJournalStrict() || hasPendingPlannerGenerationCleanupStrict())
      throw new Error('Local planner cleanup is pending.');
    const generation = assertUsableGeneration();
    return confirmationFromValues(readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS), generation);
  });
}

function emptyValues(): PlannerStoredValues {
  return {
    [TASK_STORAGE_KEY]: JSON.stringify(canonicalTaskSnapshot([], [], [])),
    [WORKSPACE_STORAGE_KEY]: JSON.stringify([]),
    [TIMER_RUNTIME_STORAGE_KEY]: DEFAULT_TIMER_RUNTIME,
    ...Object.fromEntries(PLANNER_BACKUP_STORAGE_KEYS
      .filter((key) => ![TASK_STORAGE_KEY, WORKSPACE_STORAGE_KEY, TIMER_RUNTIME_STORAGE_KEY, AUDIO_PREFERENCES_STORAGE_KEY].includes(key))
      .map((key) => [key, null])),
    [AUDIO_PREFERENCES_STORAGE_KEY]: JSON.stringify(DEFAULT_AUDIO_PREFERENCES),
  };
}

function deletionGeneration(): string {
  return `delete-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isOwnedCleanupKey(key: string): boolean {
  if (key === TASK_STORAGE_KEY || key === WORKSPACE_STORAGE_KEY ||
    key === PLANNER_RESTORE_JOURNAL_KEY || key === PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY ||
    key === PLANNER_PREFERENCE_REVISION_KEY ||
    key === TASK_V2_REFERENCE_KEY || PLANNER_BACKUP_STORAGE_KEYS.includes(key as typeof PLANNER_BACKUP_STORAGE_KEYS[number])) return true;
  // Legacy values have no generation; current writers use only default,
  // restore, and delete generations. Math.random() may yield an empty suffix.
  if (new RegExp(`^${TASK_RECOVERY_KEY}-(?:(?:default|(?:restore|delete)-\\d+-[0-9a-f]*)-)?\\d+-[0-9a-f]+$`).test(key)) return true;
  const match = /^timetag-planner:([^:]+):(.+)$/.exec(key);
  return match !== null && (
    PLANNER_BACKUP_STORAGE_KEYS.includes(match[2] as typeof PLANNER_BACKUP_STORAGE_KEYS[number]) ||
    match[2] === PLANNER_PREFERENCE_REVISION_KEY || match[2] === TASK_V2_REFERENCE_KEY
  );
}

/**
 * Version-one deletion journals must stay readable by releases that predate
 * the v2 reference marker. References are metadata for a task payload, not
 * payload themselves, so cleanup derives retired ones after the successor is
 * authenticated instead of recording them in the portable manifest.
 */
function isDerivedV2ReferenceKey(key: string): boolean {
  return key === TASK_V2_REFERENCE_KEY ||
    new RegExp(`^timetag-planner:[^:]+:${TASK_V2_REFERENCE_KEY}$`).test(key);
}

function ownedCleanupKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || key === PLANNER_DELETION_JOURNAL_KEY || key === PLANNER_ACTIVE_GENERATION_KEY) continue;
    // Keep data-bearing recovery copies explicit in the journal. Only v2
    // reference metadata is discovered later, after the new pointer commits.
    if (isOwnedCleanupKey(key) && !isDerivedV2ReferenceKey(key)) keys.push(key);
  }
  return keys;
}

function retiredV2ReferenceKeys(storage: Storage, activeGeneration: string): string[] {
  const activePrefix = `timetag-planner:${activeGeneration}:`;
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isDerivedV2ReferenceKey(key) && !key.startsWith(activePrefix)) keys.push(key);
  }
  return keys;
}

async function finishDeletionCleanupUnderLock(): Promise<'deleted' | 'cleanup-pending' | 'audio-error' | 'storage-error' | 'aborted'> {
  const journal = readLocalDeletionJournalStrict();
  if (!journal) return 'deleted';
  const active = assertUsableGeneration();
  if (active === journal.previousGeneration) {
    try {
      discardPlannerGenerationUnderLock(journal.nextGeneration, PLANNER_BACKUP_STORAGE_KEYS);
      completePlannerGenerationCleanupUnderLock(journal.nextGeneration);
      clearLocalDeletionJournalUnderLock(journal.nextGeneration);
      return 'aborted';
    } catch {
      return 'storage-error';
    }
  }
  // A marker from another/corrupt pointer lineage must never be retried as
  // this deletion. Only the authenticated successor authorizes cleanup.
  if (active !== journal.nextGeneration) return 'storage-error';
  const activePrefix = `timetag-planner:${journal.nextGeneration}:`;
  const activeRecoveryPrefix = `${TASK_RECOVERY_KEY}-${journal.nextGeneration}-`;
  if (new Set(journal.cleanupKeys).size !== journal.cleanupKeys.length ||
    !journal.cleanupKeys.every((key) => isOwnedCleanupKey(key) && !key.startsWith(activePrefix) && !key.startsWith(activeRecoveryPrefix)))
    return 'storage-error';
  try {
    await discardRetiredLocalSounds(journal.nextGeneration);
  } catch {
    return 'audio-error';
  }
  try {
    const storage = window.localStorage;
    const cleanupKeys = new Set([
      ...journal.cleanupKeys,
      ...retiredV2ReferenceKeys(storage, journal.nextGeneration),
    ]);
    cleanupKeys.forEach((key) => storage.removeItem(key));
    completePlannerGenerationCleanupUnderLock(journal.previousGeneration);
    clearLocalDeletionJournalUnderLock(journal.nextGeneration);
    return 'deleted';
  } catch {
    return 'storage-error';
  }
}

/** `cleanup-pending` is valid only for this journal's already-published successor. */
function classifyUnfinishedCleanup(
  outcome: Exclude<Awaited<ReturnType<typeof finishDeletionCleanupUnderLock>>, 'deleted' | 'aborted'>,
  nextGeneration: string,
): Extract<LocalDeletionResult, { status: 'cleanup-pending' }> | Extract<LocalDeletionResult, { status: 'storage-error' }> {
  try {
    if (getActivePlannerGenerationStrict() !== nextGeneration)
      return { status: 'storage-error' };
  } catch {
    return { status: 'storage-error' };
  }
  return { status: 'cleanup-pending', cause: outcome === 'audio-error' ? 'audio' : 'storage' };
}

/** Resumes only a committed deletion and never removes values in its active successor generation. */
export async function recoverPendingLocalDeletion(): Promise<LocalDeletionRecoveryResult> {
  try {
    const pending = await withPlannerReadLock(() => Boolean(readLocalDeletionJournalStrict()));
    if (!pending) return { status: 'not-pending' };
    return await withPlannerWrite(async () => {
      const journal = readLocalDeletionJournalStrict();
      if (!journal) return { status: 'not-pending' };
      const status = await finishDeletionCleanupUnderLock();
      if (status === 'deleted' || status === 'aborted') return { status };
      return classifyUnfinishedCleanup(status, journal.nextGeneration);
    });
  } catch {
    return { status: 'storage-error' };
  }
}

/** Publishes a complete empty successor first; physical cleanup is then resumable and honest. */
export async function deleteLocalPlannerData(
  confirmation: LocalDeletionConfirmation,
): Promise<LocalDeletionResult> {
  try {
    return await withPlannerWrite(async () => {
      const pendingDeletion = readLocalDeletionJournalStrict();
      if (pendingDeletion) {
        const previous = await finishDeletionCleanupUnderLock();
        if (previous === 'deleted') return { status: 'deleted' };
        // A failed pointer write leaves the predecessor authoritative. Its
        // journal is safely aborted above, but a fresh user confirmation is
        // still required for a new attempt.
        if (previous === 'aborted') return { status: 'storage-error' };
        return classifyUnfinishedCleanup(previous, pendingDeletion.nextGeneration);
      }
      // A restore/import journal is not a committed deletion and must never
      // be presented to the deletion UI as one.
      if (hasPendingPlannerGenerationCleanupStrict()) return { status: 'storage-error' };
      const generation = assertUsableGeneration();
      const values = readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS);
      const current = confirmationFromValues(values, generation);
      if (current.expectation.generation !== confirmation.expectation.generation ||
        current.expectation.semanticToken !== confirmation.expectation.semanticToken)
        return { status: 'conflict', confirmation: current };

      const nextGeneration = deletionGeneration();
      const storage = window.localStorage;
      writeLocalDeletionJournalUnderLock({
        version: 1,
        previousGeneration: generation,
        nextGeneration,
        cleanupKeys: ownedCleanupKeys(storage),
      });
      try {
        beginPlannerGenerationUnderLock(nextGeneration, PLANNER_BACKUP_STORAGE_KEYS);
        commitPlannerGenerationUnderLock(nextGeneration, emptyValues());
      } catch {
        // The marker was durable before staging. Resolve this exact journal
        // under the held lock: predecessor means abort only staging; successor
        // means the pointer actually committed and must use normal cleanup.
        const outcome = await finishDeletionCleanupUnderLock();
        if (outcome === 'deleted') return { status: 'deleted' };
        return outcome === 'aborted'
          ? { status: 'storage-error' }
          : classifyUnfinishedCleanup(outcome, nextGeneration);
      }
      const outcome = await finishDeletionCleanupUnderLock();
      return outcome === 'deleted' ? { status: 'deleted' } :
        outcome === 'aborted' ? { status: 'storage-error' } :
          classifyUnfinishedCleanup(outcome, nextGeneration);
    });
  } catch {
    // The durable marker is intentionally left for explicit recovery/retry.
    // `recoverPendingLocalDeletion` first proves which pointer won before it
    // either resumes committed cleanup or aborts an uncommitted successor.
    return { status: 'storage-error' };
  }
}
