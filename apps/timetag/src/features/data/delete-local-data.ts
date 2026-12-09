import { discardRetiredLocalSounds } from '@/features/audio/audio-storage';
import { DEFAULT_AUDIO_PREFERENCES, AUDIO_PREFERENCES_STORAGE_KEY } from '@/features/audio/audio-preferences';
import { DEFAULT_TIMER_RUNTIME, TIMER_RUNTIME_STORAGE_KEY } from '@/domain/timer.runtime';
import { DEFAULT_WORKSPACES, WORKSPACE_STORAGE_KEY, type WorkspaceEntry } from '@/domain/workspaces';
import { canonicalTaskSnapshot, decodeTaskStorage, TASK_RECOVERY_KEY, TASK_STORAGE_KEY } from '@/store/task.persistence';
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
  counts: { tasks: number; workspaces: number };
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
  const decoded = rawTasks === null ? { tasks: [] } : decodeTaskStorage(rawTasks);
  if (!decoded) throw new Error('The task snapshot is invalid.');
  return {
    expectation: captureRestoreExpectationFromValues(values, generation),
    counts: {
      tasks: decoded.tasks.length,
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
    [TASK_STORAGE_KEY]: JSON.stringify(canonicalTaskSnapshot([], [])),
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
    PLANNER_BACKUP_STORAGE_KEYS.includes(key as typeof PLANNER_BACKUP_STORAGE_KEYS[number])) return true;
  if (new RegExp(`^${TASK_RECOVERY_KEY}-\\d+-[0-9a-f]+$`).test(key)) return true;
  const match = /^timetag-planner:([^:]+):(.+)$/.exec(key);
  return match !== null && (
    PLANNER_BACKUP_STORAGE_KEYS.includes(match[2] as typeof PLANNER_BACKUP_STORAGE_KEYS[number]) ||
    match[2] === PLANNER_PREFERENCE_REVISION_KEY
  );
}

function ownedCleanupKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || key === PLANNER_DELETION_JOURNAL_KEY || key === PLANNER_ACTIVE_GENERATION_KEY) continue;
    if (isOwnedCleanupKey(key)) keys.push(key);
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
  if (active !== journal.nextGeneration) return 'cleanup-pending';
  const activePrefix = `timetag-planner:${journal.nextGeneration}:`;
  if (new Set(journal.cleanupKeys).size !== journal.cleanupKeys.length ||
    !journal.cleanupKeys.every((key) => isOwnedCleanupKey(key) && !key.startsWith(activePrefix)))
    return 'storage-error';
  try {
    await discardRetiredLocalSounds(journal.nextGeneration);
  } catch {
    return 'audio-error';
  }
  try {
    const storage = window.localStorage;
    journal.cleanupKeys.filter(isOwnedCleanupKey).forEach((key) => storage.removeItem(key));
    completePlannerGenerationCleanupUnderLock(journal.previousGeneration);
    clearLocalDeletionJournalUnderLock(journal.nextGeneration);
    return 'deleted';
  } catch {
    return 'storage-error';
  }
}

/** Resumes only a committed deletion and never removes values in its active successor generation. */
export async function recoverPendingLocalDeletion(): Promise<LocalDeletionRecoveryResult> {
  try {
    const pending = await withPlannerReadLock(() => Boolean(readLocalDeletionJournalStrict()));
    if (!pending) return { status: 'not-pending' };
    return await withPlannerWrite(async () => {
      if (!readLocalDeletionJournalStrict()) return { status: 'not-pending' };
      const status = await finishDeletionCleanupUnderLock();
      return status === 'deleted' || status === 'aborted' ? { status } : {
        status: 'cleanup-pending',
        cause: status === 'audio-error' ? 'audio' : 'storage',
      };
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
      if (readLocalDeletionJournalStrict() || hasPendingPlannerGenerationCleanupStrict())
        return { status: 'cleanup-pending', cause: 'storage' };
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
      beginPlannerGenerationUnderLock(nextGeneration, PLANNER_BACKUP_STORAGE_KEYS);
      commitPlannerGenerationUnderLock(nextGeneration, emptyValues());
      const outcome = await finishDeletionCleanupUnderLock();
      return outcome === 'deleted' ? { status: 'deleted' } :
        outcome === 'audio-error' || outcome === 'storage-error' ? { status: 'cleanup-pending', cause: outcome === 'audio-error' ? 'audio' : 'storage' } :
          outcome === 'aborted' ? { status: 'storage-error' } : { status: 'cleanup-pending', cause: 'storage' };
    });
  } catch {
    return { status: 'storage-error' };
  }
}
