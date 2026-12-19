import { PLANNER_PREFERENCE_RESET_KEYS } from './backup-preferences';

export const PLANNER_ACTIVE_GENERATION_KEY = 'timetag-planner-active-generation';
export const PLANNER_RESTORE_JOURNAL_KEY = 'timetag-planner-restore-journal';
export const PLANNER_PREFERENCE_REVISION_KEY = 'timetag-planner-preference-revision';
export const PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY = 'timetag-planner-preference-transaction';
export const PLANNER_DELETION_JOURNAL_KEY = 'timetag-planner-local-deletion';
export const PLANNER_STORAGE_LOCK_NAME = 'timetag-tasks';
const PLANNER_STORAGE_EVENT = 'timetag-planner-storage-change';

type LockManagerLike = {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
};

interface RestoreJournal {
  version: 1 | 2;
  previousGeneration: string | null;
  nextGeneration: string;
  keys: readonly string[];
}

interface PreferenceTransactionJournal {
  version: 1;
  generation: string | null;
  revision: number;
  before: PlannerStoredValues;
  after: PlannerStoredValues;
  phase: 'prepared' | 'committed';
}

export interface PlannerValuesExpectation {
  generation: string | null;
  revision: number;
  values: PlannerStoredValues;
}

export type PlannerValuesReplacementResult =
  | { ok: true }
  | { ok: false; reason: 'conflict' | 'storage' };

export interface PlannerGenerationCleanup {
  /** null means the first replacement has no retired generation to delete. */
  generation: string | null;
  keys: readonly string[];
}

export interface LocalDeletionJournal {
  version: 1;
  previousGeneration: string | null;
  nextGeneration: string;
  cleanupKeys: readonly string[];
}

export type PlannerStoredValues = Record<string, string | null>;
export type PlannerStorageChange = {
  keys: readonly string[];
  generation: string | null;
  /** A complete replacement was published, not an ordinary peer update. */
  activated?: boolean;
};

type PlannerPeerStorageChange = {
  previousValue: string | null;
  value: string | null;
};

export interface PlannerWriteIntentSnapshot {
  id: number;
  generation: string | null | undefined;
  preferenceRevision?: number;
}

type PlannerWriteIntent = {
  id: number;
  status: 'pending' | 'failed';
  /** `undefined` means that the active-generation read itself was denied. */
  generation: string | null | undefined;
  /** Present only for a write that reset may supersede across browser tabs. */
  preferenceRevision?: number;
};

// Optimistic owners deliberately keep their local UI state if a durable write
// fails. Keep that fact in memory only: it is a handoff guard for exports, not
// a new persisted storage format or a second source of truth.
const latestPlannerWriteIntent = new Map<string, PlannerWriteIntent>();
let nextPlannerWriteIntentId = 1;

function scopedKey(generation: string, key: string): string {
  return `timetag-planner:${generation}:${key}`;
}

function locks(): LockManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const candidate = (navigator as Navigator & { locks?: LockManagerLike }).locks;
  return candidate && typeof candidate.request === 'function' ? candidate : null;
}

function emit(change: PlannerStorageChange): void {
  if (typeof window === 'undefined') return;
  // Writers update their in-memory compare-and-swap baselines immediately
  // after the storage primitive returns. Publish on the microtask queue so an
  // owning task write cannot observe its own raw value as a competing peer.
  queueMicrotask(() => {
    try {
      window.dispatchEvent(new CustomEvent<PlannerStorageChange>(PLANNER_STORAGE_EVENT, { detail: change }));
    } catch {
      // React listeners must not turn a completed durable write into an error.
    }
  });
}

function parseJournal(raw: string | null): RestoreJournal | null {
  if (raw === null) return null;
  try {
    const candidate = JSON.parse(raw) as Partial<RestoreJournal>;
    if ((candidate.version === 1 || candidate.version === 2) &&
      typeof candidate.nextGeneration === 'string' && candidate.nextGeneration.length > 0 &&
      (typeof candidate.previousGeneration === 'string' || candidate.previousGeneration === null)) {
      const keys = candidate.version === 2 && Array.isArray(candidate.keys) &&
        candidate.keys.every((key) => typeof key === 'string')
        ? candidate.keys
        : [];
      return { version: candidate.version, previousGeneration: candidate.previousGeneration, nextGeneration: candidate.nextGeneration, keys };
    }
    return null;
  } catch {
    return null;
  }
}

function parsePreferenceTransactionJournal(raw: string | null): PreferenceTransactionJournal | null {
  if (raw === null) return null;
  try {
    const candidate = JSON.parse(raw) as Partial<PreferenceTransactionJournal>;
    const revision = candidate.revision;
    if (
      candidate.version !== 1 ||
      (typeof candidate.generation !== 'string' && candidate.generation !== null) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      (candidate.phase !== 'prepared' && candidate.phase !== 'committed') ||
      typeof candidate.before !== 'object' || candidate.before === null ||
      typeof candidate.after !== 'object' || candidate.after === null
    ) return null;
    const isValues = (values: unknown): values is PlannerStoredValues =>
      Object.values(values as Record<string, unknown>).every((value) => typeof value === 'string' || value === null);
    if (!isValues(candidate.before) || !isValues(candidate.after)) return null;
    return {
      version: 1,
      generation: candidate.generation,
      revision,
      before: candidate.before,
      after: candidate.after,
      phase: candidate.phase,
    };
  } catch {
    return null;
  }
}

function committedPreferenceResetKeys(raw: string | null, generation: string | null): readonly string[] | null {
  const journal = parsePreferenceTransactionJournal(raw);
  if (!journal || journal.phase !== 'committed' || journal.generation !== generation) return null;
  const hasExactResetKeys = (values: PlannerStoredValues) => {
    const keys = Object.keys(values);
    return keys.length === PLANNER_PREFERENCE_RESET_KEYS.length &&
      PLANNER_PREFERENCE_RESET_KEYS.every((key) => Object.prototype.hasOwnProperty.call(values, key));
  };
  return hasExactResetKeys(journal.before) && hasExactResetKeys(journal.after)
    ? PLANNER_PREFERENCE_RESET_KEYS
    : null;
}

export function getActivePlannerGeneration(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const generation = window.localStorage.getItem(PLANNER_ACTIVE_GENERATION_KEY);
    return generation && generation.length > 0 ? generation : null;
  } catch {
    return null;
  }
}

/** Transaction callers use this so storage denial can never resemble empty data. */
export function getActivePlannerGenerationStrict(): string | null {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const generation = window.localStorage.getItem(PLANNER_ACTIVE_GENERATION_KEY);
  return generation && generation.length > 0 ? generation : null;
}

/**
 * Returns false while the supplied portable-data keys have a newer pending or
 * failed optimistic write. A denied generation read is never treated as
 * current; a restored generation ignores intents tied to its predecessor.
 */
export function arePlannerValuesCurrent(keys: readonly string[]): boolean {
  let generation: string | null;
  try {
    generation = getActivePlannerGenerationStrict();
  } catch {
    return false;
  }
  return keys.every((key) => {
    const intent = latestPlannerWriteIntent.get(key);
    if (!intent) return true;
    if (intent.generation === undefined) return false;
    if (intent.generation !== generation) return true;
    if (intent.preferenceRevision === undefined) return false;
    try {
      // A preference reset in another tab cannot clear this tab's local
      // failed intent. Its committed epoch proves this stale write lost, so it
      // must not keep a later export falsely ineligible.
      return getPlannerPreferenceRevisionStrict() !== intent.preferenceRevision;
    } catch {
      return false;
    }
  });
}

/** Captures the current optimistic write for a later, generation-bound reconciliation. */
export function capturePlannerWriteIntent(key: string): PlannerWriteIntentSnapshot | null {
  const intent = latestPlannerWriteIntent.get(key);
  return intent ? {
    id: intent.id,
    generation: intent.generation,
    ...(intent.preferenceRevision === undefined ? {} : { preferenceRevision: intent.preferenceRevision }),
  } : null;
}

/**
 * Clears only the exact failed optimistic write when a later durable update has
 * already made the supplied value authoritative in the same generation/revision.
 */
export function reconcilePlannerWriteIntent(key: string, expected: PlannerWriteIntentSnapshot, value: string | null): boolean {
  const intent = latestPlannerWriteIntent.get(key);
  if (!intent || intent.id !== expected.id || intent.generation !== expected.generation || intent.preferenceRevision !== expected.preferenceRevision)
    return false;
  if (intent.status !== 'failed') return false;
  try {
    if (getActivePlannerGenerationStrict() !== expected.generation ||
      (expected.preferenceRevision !== undefined && getPlannerPreferenceRevisionStrict() !== expected.preferenceRevision) ||
      readPlannerValueStrict(key) !== value) return false;
  } catch {
    return false;
  }
  latestPlannerWriteIntent.delete(key);
  return true;
}

export function readPlannerValue(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const generation = getActivePlannerGeneration();
    const journalRaw = window.localStorage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
    const journal = parsePreferenceTransactionJournal(journalRaw);
    if (journalRaw !== null && journal === null) return null;
    if (journal && journal.generation === generation && Object.prototype.hasOwnProperty.call(journal.before, key))
      return (journal.phase === 'committed' ? journal.after : journal.before)[key] ?? null;
    return generation === null
      ? window.localStorage.getItem(key)
      : window.localStorage.getItem(scopedKey(generation, key));
  } catch {
    return null;
  }
}

/** Transaction callers use this variant and handle storage failures explicitly. */
export function readPlannerValueStrict(key: string): string | null {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const generation = getActivePlannerGenerationStrict();
  const journalRaw = window.localStorage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
  const journal = parsePreferenceTransactionJournal(journalRaw);
  if (journalRaw !== null && journal === null)
    throw new Error('Planner preference transaction journal is invalid.');
  if (journal && journal.generation === generation && Object.prototype.hasOwnProperty.call(journal.before, key))
    return (journal.phase === 'committed' ? journal.after : journal.before)[key] ?? null;
  return window.localStorage.getItem(generation === null ? key : scopedKey(generation, key));
}

export function readPlannerSnapshot(keys: readonly string[]): PlannerStoredValues {
  return Object.fromEntries(keys.map((key) => [key, readPlannerValue(key)]));
}

export function readPlannerSnapshotStrict(keys: readonly string[]): PlannerStoredValues {
  return Object.fromEntries(keys.map((key) => [key, readPlannerValueStrict(key)]));
}

function preferenceRevisionDestination(generation: string | null): string {
  return generation === null
    ? PLANNER_PREFERENCE_REVISION_KEY
    : scopedKey(generation, PLANNER_PREFERENCE_REVISION_KEY);
}

/** A reset-only epoch: ordinary queued preference edits deliberately do not advance it. */
export function getPlannerPreferenceRevisionStrict(): number {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const generation = getActivePlannerGenerationStrict();
  const journalRaw = window.localStorage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
  const journal = parsePreferenceTransactionJournal(journalRaw);
  if (journalRaw !== null && journal === null)
    throw new Error('Planner preference transaction journal is invalid.');
  const raw = window.localStorage.getItem(preferenceRevisionDestination(generation));
  if (raw === null) return 0;
  const revision = Number(raw);
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new Error('Planner preference revision is invalid.');
  if (journal?.generation === generation)
    return journal.phase === 'committed' ? journal.revision + 1 : journal.revision;
  return revision;
}

function writePlannerPreferenceRevision(storage: Storage, generation: string | null, revision: number): void {
  storage.setItem(preferenceRevisionDestination(generation), String(revision));
}

function samePlannerValues(left: PlannerStoredValues, right: PlannerStoredValues): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

export async function withPlannerWrite<T>(writer: () => Promise<T> | T): Promise<T> {
  const lockManager = locks();
  if (!lockManager) throw new Error('Safe planner coordination is unavailable.');
  return lockManager.request(PLANNER_STORAGE_LOCK_NAME, () => {
    recoverPreferenceTransactionUnderLock();
    return writer();
  });
}

/** A lock-bound observation which deliberately performs no journal recovery. */
export async function withPlannerReadLock<T>(reader: () => Promise<T> | T): Promise<T> {
  const lockManager = locks();
  if (!lockManager) throw new Error('Safe planner coordination is unavailable.');
  return lockManager.request(PLANNER_STORAGE_LOCK_NAME, reader);
}

function parseLocalDeletionJournal(raw: string | null): LocalDeletionJournal | null {
  if (raw === null) return null;
  try {
    const candidate = JSON.parse(raw) as Partial<LocalDeletionJournal>;
    if (candidate.version !== 1 || typeof candidate.nextGeneration !== 'string' || candidate.nextGeneration.length === 0 ||
      (typeof candidate.previousGeneration !== 'string' && candidate.previousGeneration !== null) ||
      !Array.isArray(candidate.cleanupKeys) || !candidate.cleanupKeys.every((key) => typeof key === 'string')) return null;
    return { version: 1, previousGeneration: candidate.previousGeneration, nextGeneration: candidate.nextGeneration, cleanupKeys: candidate.cleanupKeys };
  } catch {
    return null;
  }
}

/** Invalid deletion intent is a fail-closed storage error, never an empty planner. */
export function readLocalDeletionJournalStrict(): LocalDeletionJournal | null {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const raw = window.localStorage.getItem(PLANNER_DELETION_JOURNAL_KEY);
  const journal = parseLocalDeletionJournal(raw);
  if (raw !== null && journal === null) throw new Error('Planner deletion journal is invalid.');
  return journal;
}

export function writeLocalDeletionJournalUnderLock(journal: LocalDeletionJournal): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(PLANNER_DELETION_JOURNAL_KEY, JSON.stringify(journal));
}

export function clearLocalDeletionJournalUnderLock(expectedGeneration: string): void {
  if (typeof window === 'undefined') return;
  const journal = readLocalDeletionJournalStrict();
  if (journal?.nextGeneration === expectedGeneration)
    window.localStorage.removeItem(PLANNER_DELETION_JOURNAL_KEY);
}

/**
 * Serializes a write against a generation captured by its caller. Legacy
 * pointerless data remains usable without Web Locks, but a generation-backed
 * snapshot must never be written after a replacement has advanced the pointer.
 */
export async function withPlannerWriteForGeneration<T>(
  expectedGeneration: string | null,
  writer: () => Promise<T> | T,
  expectedPreferenceRevision?: number,
): Promise<T> {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const lockManager = locks();
  if (!lockManager) {
    if (expectedGeneration !== null)
      throw new Error('Safe planner coordination is unavailable.');
    if (getActivePlannerGenerationStrict() !== null ||
      window.localStorage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY) !== null ||
      (expectedPreferenceRevision !== undefined && getPlannerPreferenceRevisionStrict() !== expectedPreferenceRevision))
      throw new Error('Planner data changed before this write could be saved.');
    return writer();
  }
  return lockManager.request(PLANNER_STORAGE_LOCK_NAME, () => {
    recoverPreferenceTransactionUnderLock();
    if (getActivePlannerGenerationStrict() !== expectedGeneration ||
      (expectedPreferenceRevision !== undefined && getPlannerPreferenceRevisionStrict() !== expectedPreferenceRevision))
      throw new Error('Planner data changed before this write could be saved.');
    return writer();
  });
}

function writeValues(storage: Storage, generation: string | null, values: PlannerStoredValues): void {
  for (const [key, value] of Object.entries(values)) {
    const destination = generation === null ? key : scopedKey(generation, key);
    if (value === null) storage.removeItem(destination);
    else storage.setItem(destination, value);
  }
}

/**
 * localStorage has no multi-key transaction. A normal writer holds the shared
 * lock, records each exact raw predecessor, and compensates every attempted
 * write if a later operation fails. This preserves the linked duration/preset
 * pair (and any other multi-value settings write) for legacy and active
 * generations without changing the established key layout.
 */
function writeValuesAtomically(storage: Storage, generation: string | null, values: PlannerStoredValues): void {
  const entries = Object.entries(values);
  const previous = new Map(entries.map(([key]) => {
    const destination = generation === null ? key : scopedKey(generation, key);
    return [destination, storage.getItem(destination)];
  }));
  const attempted: string[] = [];
  try {
    for (const [key, value] of entries) {
      const destination = generation === null ? key : scopedKey(generation, key);
      attempted.push(destination);
      if (value === null) storage.removeItem(destination);
      else storage.setItem(destination, value);
    }
  } catch (writeError) {
    let rollbackError: unknown = null;
    for (const destination of [...attempted].reverse()) {
      try {
        const prior = previous.get(destination) ?? null;
        if (prior === null) storage.removeItem(destination);
        else storage.setItem(destination, prior);
      } catch (error) {
        rollbackError ??= error;
      }
    }
    if (rollbackError) {
      throw new Error('Planner storage write failed and rollback could not complete.', {
        cause: { writeError, rollbackError },
      });
    }
    throw writeError;
  }
}

async function commitPlannerValues(
  intentKeys: readonly string[],
  getNextValues: () => PlannerStoredValues,
): Promise<void> {
  if (typeof window === 'undefined') return;
  // Register before reading the pointer so either a read or write failure
  // leaves the owner's optimistic values ineligible for export.
  const intent: PlannerWriteIntent = { id: nextPlannerWriteIntentId++, status: 'pending', generation: undefined };
  intentKeys.forEach((key) => latestPlannerWriteIntent.set(key, intent));
  try {
    const generation = getActivePlannerGenerationStrict();
    const revision = intentKeys.some((key) => PLANNER_PREFERENCE_RESET_KEYS.includes(key as typeof PLANNER_PREFERENCE_RESET_KEYS[number]))
      ? getPlannerPreferenceRevisionStrict()
      : undefined;
    intent.preferenceRevision = revision;
    intent.generation = generation;
    await withPlannerWriteForGeneration(generation, () => {
      writePlannerValuesUnderLock(getNextValues());
    }, revision);
  } catch (error) {
    intent.status = 'failed';
    throw error;
  }
  intentKeys.forEach((key) => {
    if (latestPlannerWriteIntent.get(key) === intent) latestPlannerWriteIntent.delete(key);
  });
}

export async function writePlannerValues(values: PlannerStoredValues): Promise<void> {
  await commitPlannerValues(Object.keys(values), () => values);
}

/**
 * Reads a small preference set only after taking the shared planner lock, then
 * writes the resulting patch while still holding it. Use this for preference
 * pairs whose valid representation depends on another tab's current value.
 */
export async function updatePlannerValues(
  readKeys: readonly string[],
  intentKeys: readonly string[],
  updater: (current: PlannerStoredValues) => PlannerStoredValues,
): Promise<void> {
  await commitPlannerValues(intentKeys, () => {
    const current = readPlannerSnapshotStrict(readKeys);
    return updater(current);
  });
}

export async function writePlannerValue(key: string, value: string): Promise<void> {
  await writePlannerValues({ [key]: value });
}

/** Call only while the caller already owns the shared task persistence lock. */
export function writePlannerValuesUnderLock(values: PlannerStoredValues): void {
  if (typeof window === 'undefined') return;
  const generation = getActivePlannerGenerationStrict();
  if (Object.keys(values).length <= 1) writeValues(window.localStorage, generation, values);
  else writeValuesAtomically(window.localStorage, generation, values);
  emit({ keys: Object.keys(values), generation });
}

/** Captures a raw, generation-bound expectation for a preference-only transaction. */
export function capturePlannerValuesExpectation(keys: readonly string[]): PlannerValuesExpectation {
  const generation = getActivePlannerGenerationStrict();
  const revision = getPlannerPreferenceRevisionStrict();
  const values = readPlannerSnapshotStrict(keys);
  if (getActivePlannerGenerationStrict() !== generation || getPlannerPreferenceRevisionStrict() !== revision)
    throw new Error('Planner data changed while preferences were being read.');
  return { generation, revision, values };
}

function recoverPreferenceTransactionUnderLock(): void {
  if (typeof window === 'undefined') return;
  const storage = window.localStorage;
  const raw = storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
  const journal = parsePreferenceTransactionJournal(raw);
  if (raw !== null && journal === null)
    throw new Error('Planner preference transaction journal is invalid.');
  if (!journal) return;
  if (getActivePlannerGenerationStrict() !== journal.generation)
    throw new Error('A preference transaction belongs to a different planner generation.');
  const values = journal.phase === 'committed' ? journal.after : journal.before;
  writeValuesAtomically(storage, journal.generation, values);
  writePlannerPreferenceRevision(storage, journal.generation, journal.phase === 'committed' ? journal.revision + 1 : journal.revision);
  storage.removeItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
  emit({ keys: Object.keys(values), generation: journal.generation });
}

/** Completes or rolls back an interrupted preference transaction while holding the shared lock. */
export async function recoverPlannerPreferenceTransaction(): Promise<void> {
  await withPlannerWrite(recoverPreferenceTransactionUnderLock);
}

/**
 * Replaces only the supplied raw keys. It never selects a replacement
 * generation, so task data, running timers, and undo state stay untouched.
 */
export async function replacePlannerValues(
  expected: PlannerValuesExpectation,
  next: PlannerStoredValues,
  isStillCurrent?: () => boolean,
): Promise<PlannerValuesReplacementResult> {
  try {
    return await withPlannerWrite(() => {
      recoverPreferenceTransactionUnderLock();
      const generation = getActivePlannerGenerationStrict();
      const current = readPlannerSnapshotStrict(Object.keys(expected.values));
      if (generation !== expected.generation ||
        getPlannerPreferenceRevisionStrict() !== expected.revision ||
        !samePlannerValues(current, expected.values) ||
        (isStillCurrent !== undefined && !isStillCurrent())) return { ok: false, reason: 'conflict' };

      const storage = window.localStorage;
      const journal: PreferenceTransactionJournal = {
        version: 1,
        generation,
        revision: expected.revision,
        before: expected.values,
        after: next,
        phase: 'prepared',
      };
      storage.setItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY, JSON.stringify(journal));
      writeValuesAtomically(storage, generation, next);
      writePlannerPreferenceRevision(storage, generation, expected.revision + 1);
      storage.setItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY, JSON.stringify({ ...journal, phase: 'committed' }));
      // The committed journal is a durable success marker. Cleanup is only
      // housekeeping: if it fails, recovery can safely complete it after a
      // reload, but this tab must still publish the completed reset exactly
      // once and must not report a false storage failure.
      try {
        storage.removeItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
      } catch {
        // Leave the committed journal for lock-bound recovery.
      }
      Object.keys(next).forEach((key) => latestPlannerWriteIntent.delete(key));
      emit({ keys: Object.keys(next), generation });
      return { ok: true };
    });
  } catch {
    return { ok: false, reason: 'storage' };
  }
}

export function onPlannerStorageChange(listener: (change: PlannerStorageChange, peerChange?: PlannerPeerStorageChange) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let observedGeneration = getActivePlannerGeneration();
  const publish = (change: PlannerStorageChange, generation?: string | null, peerChange?: PlannerPeerStorageChange) => {
    if (generation === undefined) {
      try {
        generation = getActivePlannerGenerationStrict();
      } catch {
        // A denied pointer read cannot mean that the active generation was
        // cleared. Keep the last observation until storage is readable again.
        return;
      }
    }
    // A pointer can become visible before its own storage event. Emit the
    // activation only once per subscriber so the later pointer notification
    // cannot reset newly-created local lifecycle state.
    const activated = generation !== observedGeneration;
    observedGeneration = generation;
    listener({ keys: change.keys, generation, ...(activated ? { activated: true } : {}) }, peerChange);
  };
  const onCustom = (event: Event) => publish((event as CustomEvent<PlannerStorageChange>).detail);
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    let generation: string | null;
    try {
      generation = getActivePlannerGenerationStrict();
    } catch {
      // See publish: do not report a failed pointer read as a replacement.
      return;
    }
    // A browser can deliver a staged value before the pointer event. The
    // generation itself is the commit signal, so surface it once before
    // filtering the key that happened to reveal it.
    if (generation !== observedGeneration) {
      publish({ keys: [], generation }, generation);
      return;
    }
    if (event.key === PLANNER_ACTIVE_GENERATION_KEY) {
      publish({ keys: [], generation }, generation);
      return;
    }
    if (event.key === PLANNER_RESTORE_JOURNAL_KEY) {
      // Journal staging alone does not replace the active snapshot. It can be
      // delivered ahead of the pointer event; the changed-generation check
      // above already handles the only case that needs publication.
      return;
    }
    if (event.key === PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY) {
      // The journal's committed event is the peer-visible preference-reset
      // commit point. Read its event value rather than current storage: a
      // synchronous owner may already have removed the cleanup marker.
      const resetKeys = committedPreferenceResetKeys(event.newValue, generation);
      if (resetKeys) publish({ keys: resetKeys, generation }, generation);
      return;
    }
    if (event.key === null) {
      publish({ keys: [], generation }, generation);
      return;
    }
    const prefix = generation === null ? '' : `timetag-planner:${generation}:`;
    if (event.key.startsWith(prefix))
      publish({
        keys: [event.key.slice(prefix.length)],
        generation,
      }, generation, { previousValue: event.oldValue, value: event.newValue });
  };
  window.addEventListener(PLANNER_STORAGE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PLANNER_STORAGE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Writes a complete immutable replacement generation. Callers stage external
 * resources before this function and only publish in-memory state after it
 * resolves. A restart sees either the old pointer or the complete new set.
 */
export async function commitPlannerGeneration(
  generation: string,
  values: PlannerStoredValues,
): Promise<void> {
  if (!generation) throw new Error('A replacement generation is required.');
  await withPlannerWrite(() => commitPlannerGenerationUnderLock(generation, values));
}

/** Call only while the caller already owns the shared task persistence lock. */
export function commitPlannerGenerationUnderLock(
  generation: string,
  values: PlannerStoredValues,
): void {
  if (typeof window === 'undefined') return;
  const storage = window.localStorage;
  beginPlannerGenerationUnderLock(generation, Object.keys(values));
  writeValues(storage, generation, values);
  storage.setItem(PLANNER_ACTIVE_GENERATION_KEY, generation);
  latestPlannerWriteIntent.clear();
  // Pointer publication is the commit point. Keep the journal until the
  // portable owner also removes the unreachable generation's IndexedDB data.
  try { emit({ keys: Object.keys(values), generation, activated: true }); } catch { /* local listeners never affect durability */ }
}

/** Records a pending replacement before external resources are staged. */
export function beginPlannerGenerationUnderLock(
  generation: string,
  keys: readonly string[],
): void {
  if (typeof window === 'undefined') return;
  const storage = window.localStorage;
  const journal = parseJournal(storage.getItem(PLANNER_RESTORE_JOURNAL_KEY));
  if (journal && journal.nextGeneration !== generation)
    throw new Error('A previous planner replacement still requires cleanup.');
  storage.setItem(
    PLANNER_RESTORE_JOURNAL_KEY,
    JSON.stringify({
      version: 2,
      previousGeneration: getActivePlannerGenerationStrict(),
      nextGeneration: generation,
      keys: [...keys],
    } satisfies RestoreJournal),
  );
}

/**
 * Returns the unreachable scoped generation from a recorded replacement.
 * It never deletes data or selects the staged generation; callers remove the
 * matching external assets first and then acknowledge the journal.
 */
export function pendingPlannerGenerationCleanupUnderLock(
  fallbackKeys: readonly string[],
): PlannerGenerationCleanup | null {
  if (typeof window === 'undefined') return null;
  const journal = parseJournal(window.localStorage.getItem(PLANNER_RESTORE_JOURNAL_KEY));
  if (!journal) return null;
  const active = getActivePlannerGenerationStrict();
  if (active === journal.nextGeneration)
    return {
      generation: journal.previousGeneration,
      keys: journal.previousGeneration === null ? [] : journal.keys.length > 0 ? journal.keys : fallbackKeys,
    };
  if (active === journal.previousGeneration || (active === null && journal.previousGeneration === null))
    return { generation: journal.nextGeneration, keys: journal.keys.length > 0 ? journal.keys : fallbackKeys };
  return null;
}

/** A replacement journal belongs to restore/import and must be settled by that owner first. */
export function hasPendingPlannerGenerationCleanupStrict(): boolean {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const raw = window.localStorage.getItem(PLANNER_RESTORE_JOURNAL_KEY);
  if (raw === null) return false;
  if (!parseJournal(raw)) throw new Error('Planner replacement journal is invalid.');
  return true;
}

/** Removes the journal only after both scoped storage and external cleanup succeeded. */
export function completePlannerGenerationCleanupUnderLock(generation: string | null): void {
  if (typeof window === 'undefined') return;
  const storage = window.localStorage;
  const cleanup = pendingPlannerGenerationCleanupUnderLock([]);
  if (cleanup?.generation !== generation) return;
  storage.removeItem(PLANNER_RESTORE_JOURNAL_KEY);
}

/**
 * Reports an interrupted journal without selecting staged data or deleting
 * paired IndexedDB assets; the portable owner settles it under the same lock.
 */
export async function recoverPlannerGeneration(): Promise<void> {
  await withPlannerWrite(() => {
    if (typeof window === 'undefined') return;
    // A portable replacement also owns IndexedDB assets. Leave the journal
    // intact for that coordinated owner instead of orphaning its cleanup key.
    const cleanup = pendingPlannerGenerationCleanupUnderLock([]);
    if (cleanup) emit({ keys: [], generation: getActivePlannerGenerationStrict() });
  });
}

/** Removes an unreachable staged generation after a failed replacement. */
export async function discardPlannerGeneration(
  generation: string,
  keys: readonly string[],
): Promise<void> {
  await withPlannerWrite(() => {
    if (typeof window === 'undefined') return;
    if (getActivePlannerGenerationStrict() === generation) return;
    const storage = window.localStorage;
    keys.forEach((key) => storage.removeItem(scopedKey(generation, key)));
  });
}

/** Call only while the caller already owns the shared task persistence lock. */
export function discardPlannerGenerationUnderLock(
  generation: string,
  keys: readonly string[],
): void {
  if (typeof window === 'undefined') return;
  if (getActivePlannerGenerationStrict() === generation) return;
  const storage = window.localStorage;
  keys.forEach((key) => storage.removeItem(scopedKey(generation, key)));
}
