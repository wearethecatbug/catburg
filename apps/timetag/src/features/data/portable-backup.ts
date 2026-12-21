import {
  readAudioBackup,
  stageValidatedAudioBackup,
  validatePortableAudioPreferences,
  validateAudioBackup,
  type PortableAudioBackup,
} from '@/features/audio/audio-backup';
import {
  AUDIO_PREFERENCES_STORAGE_KEY,
  DEFAULT_AUDIO_PREFERENCES,
} from '@/features/audio/audio-preferences';
import { discardStagedLocalSounds } from '@/features/audio/audio-storage';
import {
  PLANNER_PREFERENCE_KEYS,
  normalizePlannerPreferences,
  normalizeStoredPlannerPreferences,
  type PortablePlannerPreferences,
} from './backup-preferences';
import {
  DEFAULT_WORKSPACES,
  WORKSPACE_STORAGE_KEY,
  type WorkspaceEntry,
} from '@/domain/workspaces';
import {
  DEFAULT_TIMER_RUNTIME,
  isTimerRuntime,
  TIMER_RUNTIME_STORAGE_KEY,
  type TimerRuntime,
} from '@/domain/timer.runtime';
import {
  createPortableTaskSnapshot,
  canonicalTaskSnapshot,
  decodeTaskStorage,
  preserveTaskRecoveryRawUnderLock,
  restorePortableTaskSnapshot,
  TASK_STORAGE_KEY,
  TASK_V2_REFERENCE_KEY,
  legacyRecoveryKey,
  type PortableTaskSnapshot,
} from '@/store/task.persistence';
import {
  beginPlannerGenerationUnderLock,
  commitPlannerGenerationUnderLock,
  completePlannerGenerationCleanupUnderLock,
  discardPlannerGenerationUnderLock,
  getActivePlannerGenerationStrict,
  pendingPlannerGenerationCleanupUnderLock,
  readLocalDeletionJournalStrict,
  readPlannerSnapshotStrict,
  withPlannerWrite,
  type PlannerStoredValues,
} from './planner-storage';

export const PORTABLE_BACKUP_SCHEMA_VERSION = 2 as const;

const PREFERENCE_KEYS = PLANNER_PREFERENCE_KEYS;
const TIMER_PRESET_SETTINGS_STORAGE_KEY = 'timetag-timer-preset-settings';

export const PLANNER_BACKUP_STORAGE_KEYS = [
  TASK_STORAGE_KEY,
  // This is recovery metadata for the active task payload, not backup data.
  // Keeping it in a generation makes a restored pointer self-contained and
  // lets the replacement journal roll it back with the rest of the snapshot.
  TASK_V2_REFERENCE_KEY,
  WORKSPACE_STORAGE_KEY,
  TIMER_RUNTIME_STORAGE_KEY,
  ...PREFERENCE_KEYS,
  AUDIO_PREFERENCES_STORAGE_KEY,
] as const;

export interface PortablePlannerBackup {
  tasks: PortableTaskSnapshot;
  workspaces: WorkspaceEntry[];
  timerRuntime: TimerRuntime;
  preferences: PortablePlannerPreferences;
}

export interface PortableBackup {
  schemaVersion: typeof PORTABLE_BACKUP_SCHEMA_VERSION;
  createdAt: string;
  planner: PortablePlannerBackup;
  audio: PortableAudioBackup;
}

export interface BackupSummary {
  tasks: { active: number; done: number; archived: number };
  todos: { open: number; completed: number };
  workspaces: number;
  reminders: { linked: number; standalone: number };
  presets: number;
  settings: number;
  audio: { assets: number; assignments: number };
}

export type BackupValidationError =
  | 'invalid-root'
  | 'unsupported-version'
  | 'invalid-created-at'
  | 'invalid-planner'
  | 'invalid-tasks'
  | 'invalid-workspaces'
  | 'invalid-runtime'
  | 'invalid-preferences'
  | 'invalid-audio';

export type BackupValidationResult =
  | { ok: true; backup: PortableBackup; summary: BackupSummary; sourceSchemaVersion: 1 | typeof PORTABLE_BACKUP_SCHEMA_VERSION }
  | { ok: false; reason: BackupValidationError };

export interface RestoreExpectation {
  generation: string | null;
  semanticToken: string;
  /** Counts captured with the token so the confirmation can describe loss. */
  todos: { open: number; completed: number } | null;
}

export type RestoreResult =
  | { ok: true; generation: string; summary: BackupSummary }
  | { ok: false; reason: BackupValidationError | 'conflict' | 'storage' | 'audio' | 'cleanup-pending' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function parseWorkspaces(raw: string | null): WorkspaceEntry[] | null {
  if (raw === null) return [...DEFAULT_WORKSPACES];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const entries = parsed.map((entry) => {
      if (!isRecord(entry) || !hasOnlyKeys(entry, ['id', 'label']) ||
        typeof entry.id !== 'string' || entry.id === 'all' ||
        typeof entry.label !== 'string') return null;
      return { id: entry.id, label: entry.label } as WorkspaceEntry;
    });
    if (entries.some((entry) => entry === null)) return null;
    const valid = entries as WorkspaceEntry[];
    return new Set(valid.map((entry) => entry.id)).size === valid.length ? valid : null;
  } catch {
    return null;
  }
}

function preferencesFrom(values: PlannerStoredValues): PortablePlannerPreferences | null {
  const preferences = Object.fromEntries(PREFERENCE_KEYS.map((key) => [key, values[key] ?? null]));
  return normalizeStoredPlannerPreferences(preferences);
}

function taskCounts(tasks: PortableTaskSnapshot['tasks']): BackupSummary['tasks'] {
  return tasks.reduce((counts, task) => ({ ...counts, [task.status]: counts[task.status] + 1 }), { active: 0, done: 0, archived: 0 });
}

function todoCounts(todos: PortableTaskSnapshot['todos']): BackupSummary['todos'] {
  return todos.reduce((counts, todo) => todo.completedAt === null
    ? { ...counts, open: counts.open + 1 }
    : { ...counts, completed: counts.completed + 1 }, { open: 0, completed: 0 });
}

function currentTodoCounts(raw: string | null): BackupSummary['todos'] | null {
  if (raw === null) return { open: 0, completed: 0 };
  const decoded = decodeTaskStorage(raw);
  if (decoded) return todoCounts(decoded.todos);
  return null;
}

export function getPortableBackupSummary(backup: PortableBackup): BackupSummary {
  const reminderCounts = backup.planner.tasks.reminders.reduce(
    (counts, reminder) => reminder.taskId === undefined
      ? { ...counts, standalone: counts.standalone + 1 }
      : { ...counts, linked: counts.linked + 1 },
    { linked: 0, standalone: 0 },
  );
  return {
    tasks: taskCounts(backup.planner.tasks.tasks),
    todos: todoCounts(backup.planner.tasks.todos),
    workspaces: backup.planner.workspaces.length,
    reminders: reminderCounts,
    presets: backup.planner.preferences[TIMER_PRESET_SETTINGS_STORAGE_KEY] === null ? 0 : 1,
    settings: PREFERENCE_KEYS.filter((key) => backup.planner.preferences[key] !== null).length + 1,
    audio: {
      assets: backup.audio.assets.length,
      assignments: Object.values(backup.audio.preferences.selections)
        .filter((selection) => selection.kind === 'local').length,
    },
  };
}

export async function validatePortableBackup(value: unknown): Promise<BackupValidationResult> {
  if (!isRecord(value) || !hasOnlyKeys(value, ['schemaVersion', 'createdAt', 'planner', 'audio']))
    return { ok: false, reason: 'invalid-root' };
  if (value.schemaVersion !== 1 && value.schemaVersion !== PORTABLE_BACKUP_SCHEMA_VERSION)
    return { ok: false, reason: 'unsupported-version' };
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt)))
    return { ok: false, reason: 'invalid-created-at' };
  if (!isRecord(value.planner) || !hasOnlyKeys(value.planner, ['tasks', 'workspaces', 'timerRuntime', 'preferences']))
    return { ok: false, reason: 'invalid-planner' };
  if (value.schemaVersion === PORTABLE_BACKUP_SCHEMA_VERSION &&
    (!isRecord(value.planner.tasks) || !Object.prototype.hasOwnProperty.call(value.planner.tasks, 'todos') || !Array.isArray(value.planner.tasks.todos)))
    return { ok: false, reason: 'invalid-tasks' };
  const legacyTasks = value.schemaVersion === 1 && isRecord(value.planner.tasks) &&
    hasOnlyKeys(value.planner.tasks, ['tasks', 'reminders'])
    ? { ...value.planner.tasks, todos: [] }
    : value.planner.tasks;
  const tasks = restorePortableTaskSnapshot(legacyTasks);
  if (!tasks) return { ok: false, reason: 'invalid-tasks' };
  if (!Array.isArray(value.planner.workspaces) || value.planner.workspaces.some((entry) => !isRecord(entry) || !hasOnlyKeys(entry, ['id', 'label']) || typeof entry.id !== 'string' || entry.id === 'all' || typeof entry.label !== 'string') || new Set(value.planner.workspaces.map((entry) => (entry as WorkspaceEntry).id)).size !== value.planner.workspaces.length)
    return { ok: false, reason: 'invalid-workspaces' };
  if (!isTimerRuntime(value.planner.timerRuntime)) return { ok: false, reason: 'invalid-runtime' };
  const preferences = normalizePlannerPreferences(value.planner.preferences);
  if (!preferences) return { ok: false, reason: 'invalid-preferences' };
  const audio = await validateAudioBackup(value.audio);
  if (!audio) return { ok: false, reason: 'invalid-audio' };
  const backup: PortableBackup = {
    schemaVersion: PORTABLE_BACKUP_SCHEMA_VERSION,
    createdAt: value.createdAt,
    planner: {
      tasks: createPortableTaskSnapshot(tasks.tasks, tasks.reminders, tasks.todos),
      workspaces: value.planner.workspaces as WorkspaceEntry[],
      timerRuntime: value.planner.timerRuntime,
      preferences,
    },
    audio,
  };
  return { ok: true, backup, summary: getPortableBackupSummary(backup), sourceSchemaVersion: value.schemaVersion };
}

export async function createPortableBackup(): Promise<{ backup: PortableBackup; summary: BackupSummary }> {
  return withPlannerWrite(async () => {
    if (readLocalDeletionJournalStrict())
      throw new Error('Local data deletion cleanup is pending.');
    await settlePendingPortableReplacementUnderLock();
    const generation = getActivePlannerGenerationStrict();
    const values = readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS);
    const decoded = values[TASK_STORAGE_KEY] === null
      ? { tasks: [], reminders: [], todos: [] }
      : decodeTaskStorage(values[TASK_STORAGE_KEY]);
    const workspaces = parseWorkspaces(values[WORKSPACE_STORAGE_KEY]);
    if (!decoded || !workspaces) throw new Error('Current planner data cannot be exported safely.');
    const preferences = preferencesFrom(values);
    if (!preferences) throw new Error('Current planner preferences cannot be exported safely.');
    const rawAudioPreferences = values[AUDIO_PREFERENCES_STORAGE_KEY];
    let audioPreferences: ReturnType<typeof validatePortableAudioPreferences>;
    try {
      audioPreferences = rawAudioPreferences === null
        ? validatePortableAudioPreferences(DEFAULT_AUDIO_PREFERENCES)
        : validatePortableAudioPreferences(JSON.parse(rawAudioPreferences));
    } catch {
      audioPreferences = null;
    }
    if (!audioPreferences)
      throw new Error('Current audio preferences cannot be exported safely.');
    const rawTimerRuntime = values[TIMER_RUNTIME_STORAGE_KEY];
    if (rawTimerRuntime !== null && !isTimerRuntime(rawTimerRuntime))
      throw new Error('Current timer runtime cannot be exported safely.');
    const audio = await readAudioBackup(audioPreferences, generation);
    const backup: PortableBackup = {
      schemaVersion: PORTABLE_BACKUP_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      planner: {
        tasks: createPortableTaskSnapshot(decoded.tasks, decoded.reminders, decoded.todos),
        workspaces,
        timerRuntime: rawTimerRuntime === null ? DEFAULT_TIMER_RUNTIME : rawTimerRuntime,
        preferences,
      },
      audio,
    };
    // Revalidate the just-generated representation too: IndexedDB assets and
    // every serialised planner value must be portable before a download layer
    // is allowed to hand it to the user.
    const validated = await validatePortableBackup(backup);
    if (!validated.ok) throw new Error(`Current planner backup is invalid: ${validated.reason}`);
    return { backup: validated.backup, summary: validated.summary };
  });
}

/** Best-effort cleanup after a committed pointer; never changes selected data. */
async function settlePendingPortableReplacementUnderLock(): Promise<void> {
  try {
    const cleanup = pendingPlannerGenerationCleanupUnderLock(PLANNER_BACKUP_STORAGE_KEYS);
    if (!cleanup) return;
    if (cleanup.generation !== null) {
      discardPlannerGenerationUnderLock(cleanup.generation, cleanup.keys);
      await discardStagedLocalSounds(cleanup.generation);
    }
    completePlannerGenerationCleanupUnderLock(cleanup.generation);
  } catch {
    // Pointer state is already authoritative. Retain the journal for another
    // coordinated export or restore instead of reporting a false rollback.
  }
}

function semanticToken(values: PlannerStoredValues): string {
  // The reference follows the task payload and may rotate during timer
  // maintenance; it is generation metadata, not a user-visible edit.
  const semanticValues = { ...values };
  delete semanticValues[TASK_V2_REFERENCE_KEY];
  const raw = values[TASK_STORAGE_KEY];
  const decoded = raw === null ? null : decodeTaskStorage(raw);
  if (!decoded) return JSON.stringify(semanticValues);
  // A running timer's clock fields are deterministic maintenance. They are
  // not a user edit and must not starve a confirmation dialog indefinitely.
  const tasks = decoded.tasks.map(({ remainingSec: _remainingSec, lastTimerUpdateAt: _lastTimerUpdateAt, ...task }) => task);
  return JSON.stringify({ ...semanticValues, [TASK_STORAGE_KEY]: { tasks, reminders: decoded.reminders, todos: decoded.todos } });
}

export function captureRestoreExpectation(): RestoreExpectation {
  const values = readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS);
  return captureRestoreExpectationFromValues(values, getActivePlannerGenerationStrict());
}

/** Lets another lock-bound command capture the exact same values it counted. */
export function captureRestoreExpectationFromValues(
  values: PlannerStoredValues,
  generation: string | null,
): RestoreExpectation {
  return { generation, semanticToken: semanticToken(values), todos: currentTodoCounts(values[TASK_STORAGE_KEY]) };
}

/** Reuses the restore token for confirmation flows that must ignore timer ticks. */
export function isRestoreExpectationCurrent(expected: RestoreExpectation): boolean {
  const values = readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS);
  return getActivePlannerGenerationStrict() === expected.generation &&
    semanticToken(values) === expected.semanticToken;
}

function valuesFor(backup: PortableBackup): PlannerStoredValues {
  const preferences = backup.planner.preferences;
  const taskSnapshot = restorePortableTaskSnapshot(backup.planner.tasks);
  if (!taskSnapshot) throw new Error('Validated task data could not be restored.');
  const taskRaw = JSON.stringify(canonicalTaskSnapshot(taskSnapshot.tasks, taskSnapshot.reminders, taskSnapshot.todos));
  return {
    [TASK_STORAGE_KEY]: taskRaw,
    [TASK_V2_REFERENCE_KEY]: legacyRecoveryKey(taskRaw),
    [WORKSPACE_STORAGE_KEY]: JSON.stringify(backup.planner.workspaces),
    [TIMER_RUNTIME_STORAGE_KEY]: backup.planner.timerRuntime,
    ...preferences,
    [AUDIO_PREFERENCES_STORAGE_KEY]: JSON.stringify(backup.audio.preferences),
  };
}

function replacementGeneration(): string {
  return `restore-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function replacePortableBackup(
  backup: PortableBackup,
  expected: RestoreExpectation,
): Promise<RestoreResult> {
  const validated = await validatePortableBackup(backup);
  if (!validated.ok) return { ok: false, reason: validated.reason };
  const generation = replacementGeneration();
  let failure: 'storage' | 'audio' = 'storage';
  let published = false;
  try {
    return await withPlannerWrite(async () => {
      if (readLocalDeletionJournalStrict())
        return { ok: false, reason: 'cleanup-pending' };
      await settlePendingPortableReplacementUnderLock();
      if (!isRestoreExpectationCurrent(expected))
        return { ok: false, reason: 'conflict' };
      const predecessor = readPlannerSnapshotStrict(PLANNER_BACKUP_STORAGE_KEYS)[TASK_STORAGE_KEY];
      if (predecessor !== null && !decodeTaskStorage(predecessor) && !preserveTaskRecoveryRawUnderLock(predecessor, expected.generation))
        return { ok: false, reason: 'storage' };
      beginPlannerGenerationUnderLock(generation, PLANNER_BACKUP_STORAGE_KEYS);
      try {
        failure = 'audio';
        await stageValidatedAudioBackup(generation, validated.backup.audio);
        failure = 'storage';
        commitPlannerGenerationUnderLock(generation, valuesFor(validated.backup));
        published = true;
      } catch (error) {
        discardPlannerGenerationUnderLock(generation, PLANNER_BACKUP_STORAGE_KEYS);
        throw error;
      }
      await settlePendingPortableReplacementUnderLock();
      return { ok: true, generation, summary: validated.summary };
    });
  } catch {
    try {
      // A pointer write can fail ambiguously. Remove staged audio only when a
      // strict read proves this generation is not selected; never delete an
      // active generation because post-commit housekeeping later failed.
      if (!published && getActivePlannerGenerationStrict() !== generation)
        await discardStagedLocalSounds(generation);
    } catch {
      // The journal/active generation still selects the untouched prior state.
    }
    return { ok: false, reason: failure };
  }
}
