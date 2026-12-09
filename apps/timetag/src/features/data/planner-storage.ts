export const PLANNER_ACTIVE_GENERATION_KEY = 'timetag-planner-active-generation';
export const PLANNER_RESTORE_JOURNAL_KEY = 'timetag-planner-restore-journal';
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

export interface PlannerGenerationCleanup {
  /** null means the first replacement has no retired generation to delete. */
  generation: string | null;
  keys: readonly string[];
}

export type PlannerStoredValues = Record<string, string | null>;
export type PlannerStorageChange = {
  keys: readonly string[];
  generation: string | null;
  /** A complete replacement was published, not an ordinary peer update. */
  activated?: boolean;
};

type PlannerWriteIntent = {
  /** `undefined` means that the active-generation read itself was denied. */
  generation: string | null | undefined;
};

// Optimistic owners deliberately keep their local UI state if a durable write
// fails. Keep that fact in memory only: it is a handoff guard for exports, not
// a new persisted storage format or a second source of truth.
const latestPlannerWriteIntent = new Map<string, PlannerWriteIntent>();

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
    return intent.generation !== generation;
  });
}

export function readPlannerValue(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const generation = getActivePlannerGeneration();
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
  return window.localStorage.getItem(generation === null ? key : scopedKey(generation, key));
}

export function readPlannerSnapshot(keys: readonly string[]): PlannerStoredValues {
  return Object.fromEntries(keys.map((key) => [key, readPlannerValue(key)]));
}

export function readPlannerSnapshotStrict(keys: readonly string[]): PlannerStoredValues {
  return Object.fromEntries(keys.map((key) => [key, readPlannerValueStrict(key)]));
}

export async function withPlannerWrite<T>(writer: () => Promise<T> | T): Promise<T> {
  const lockManager = locks();
  if (!lockManager) throw new Error('Safe planner coordination is unavailable.');
  return lockManager.request(PLANNER_STORAGE_LOCK_NAME, writer);
}

/**
 * Serializes a write against a generation captured by its caller. Legacy
 * pointerless data remains usable without Web Locks, but a generation-backed
 * snapshot must never be written after a replacement has advanced the pointer.
 */
export async function withPlannerWriteForGeneration<T>(
  expectedGeneration: string | null,
  writer: () => Promise<T> | T,
): Promise<T> {
  if (typeof window === 'undefined') throw new Error('Planner storage is unavailable during server rendering.');
  const lockManager = locks();
  if (!lockManager) {
    if (expectedGeneration !== null)
      throw new Error('Safe planner coordination is unavailable.');
    if (getActivePlannerGenerationStrict() !== null)
      throw new Error('Planner data changed before this write could be saved.');
    return writer();
  }
  return lockManager.request(PLANNER_STORAGE_LOCK_NAME, () => {
    if (getActivePlannerGenerationStrict() !== expectedGeneration)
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

export async function writePlannerValues(values: PlannerStoredValues): Promise<void> {
  if (typeof window === 'undefined') return;
  // Register before reading the pointer so either a read or write failure
  // leaves the owner's optimistic values ineligible for export.
  const intent: PlannerWriteIntent = { generation: undefined };
  const keys = Object.keys(values);
  keys.forEach((key) => latestPlannerWriteIntent.set(key, intent));
  const generation = getActivePlannerGenerationStrict();
  intent.generation = generation;
  await withPlannerWriteForGeneration(generation, () => {
    writePlannerValuesUnderLock(values);
  });
  keys.forEach((key) => {
    if (latestPlannerWriteIntent.get(key) === intent) latestPlannerWriteIntent.delete(key);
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

export function onPlannerStorageChange(listener: (change: PlannerStorageChange) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let observedGeneration = getActivePlannerGeneration();
  const publish = (change: PlannerStorageChange, generation?: string | null) => {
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
    listener({ keys: change.keys, generation, ...(activated ? { activated: true } : {}) });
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
    if (event.key === null) {
      publish({ keys: [], generation }, generation);
      return;
    }
    if (generation === null) {
      publish({ keys: [event.key], generation }, generation);
      return;
    }
    const prefix = `timetag-planner:${generation}:`;
    if (event.key.startsWith(prefix))
      publish({ keys: [event.key.slice(prefix.length)], generation }, generation);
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
