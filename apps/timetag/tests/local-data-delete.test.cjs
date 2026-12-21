const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const deletion = loadTypeScriptModule(
  path.join(appRoot, 'src', 'features', 'data', 'delete-local-data.ts'),
);
const { canonicalTaskSnapshot } = loadTypeScriptModule(
  path.join(appRoot, 'src', 'store', 'task.persistence.ts'),
);

const {
  captureLocalDeletionConfirmation,
  deleteLocalPlannerData,
  recoverPendingLocalDeletion,
} = deletion;

const ACTIVE = 'timetag-planner-active-generation';
const DELETION_JOURNAL = 'timetag-planner-local-deletion';
const TASKS = 'timetag-tasks';
const TASK_V2_REFERENCE = 'timetag-tasks-v2-recovery-reference';
const WORKSPACES = 'timetag-workspaces';
const WEEK_START_STORAGE_KEY = 'timetag-week-start';
const NEW_TASK_DEFAULT_MODE_STORAGE_KEY = 'timetag-new-task-default-mode';

function task(id, status = 'active', overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    workspace: 'client',
    status,
    timerMode: 'duration',
    remainingSec: 600,
    originalDurationSec: 900,
    timerStatus: status === 'active' ? 'running' : 'idle',
    lastTimerUpdateAt: '2026-12-09T12:00:00.000Z',
    reminders: [],
    createdAt: '2026-12-09T12:00:00.000Z',
    updatedAt: '2026-12-09T12:00:00.000Z',
    ...overrides,
  };
}

function scoped(generation, key) {
  return `timetag-planner:${generation}:${key}`;
}

function fixtureEntries(generation = 'old-generation') {
  const snapshot = canonicalTaskSnapshot([
    task('running'), task('done', 'done'), task('archived', 'archived'),
  ], [], [
    { id: 'open-todo', title: 'Open local item', createdAt: '2026-12-09T12:00:00.000Z', updatedAt: '2026-12-09T12:00:00.000Z', completedAt: null },
    { id: 'done-todo', title: 'Completed local item', createdAt: '2026-12-09T12:00:00.000Z', updatedAt: '2026-12-09T12:00:00.000Z', completedAt: '2026-12-10T12:00:00.000Z' },
  ]);
  return new Map([
    [ACTIVE, generation],
    [scoped(generation, TASKS), JSON.stringify(snapshot)],
    [scoped(generation, WORKSPACES), JSON.stringify([{ id: 'work', label: 'Work' }, { id: 'client', label: 'Client' }])],
    [scoped(generation, 'timetag-theme'), 'classic-dark'],
    [scoped(generation, WEEK_START_STORAGE_KEY), 'sunday'],
    [scoped(generation, NEW_TASK_DEFAULT_MODE_STORAGE_KEY), 'deadline'],
    [scoped(generation, 'timetag-audio-preferences'), JSON.stringify({ version: 1, muted: false, volume: 65, selections: {}, localSounds: [] })],
    [scoped(generation, 'timetag-data-last-exported-at'), '2026-12-09T11:00:00.000Z'],
    [scoped('retired-generation', TASKS), JSON.stringify(snapshot)],
    // Recovery copies can outlive their source generation. These are owned
    // snapshots, even when the source was the old default, a restore, or a
    // prior deletion generation.
    ['timetag-tasks-recovery-123-abc', JSON.stringify(snapshot)],
    ['timetag-tasks-recovery-default-321-def', JSON.stringify(snapshot)],
    ['timetag-tasks-recovery-restore-1700000000000-deadbeef-321-def', JSON.stringify(snapshot)],
    ['timetag-tasks-recovery-delete-1700000000001-cafebabe-321-def', JSON.stringify(snapshot)],
    // Similar-looking foreign values must never be swept up by a prefix match.
    ['timetag-tasks-recovery-default-321-not-a-hex', 'foreign lookalike'],
    ['timetag-tasks-recovery-unrelated-backup', 'foreign lookalike'],
    ['foreign-origin-control', 'must-survive'],
  ]);
}

function installPlatform(entries, { failMutation = null, failRead = null, failAudioClear = false, locks = true } = {}) {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const values = new Map(entries);
  let audioClearFails = failAudioClear;
  let mutations = 0;
  const storage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) {
      if (failRead?.(String(key))) throw new Error('forced storage read failure');
      return values.has(String(key)) ? values.get(String(key)) : null;
    },
    setItem(key, value) {
      mutations += 1;
      if (failMutation?.({ method: 'set', key: String(key), mutations })) throw new Error('forced storage failure');
      values.set(String(key), String(value));
    },
    removeItem(key) {
      mutations += 1;
      if (failMutation?.({ method: 'remove', key: String(key), mutations })) throw new Error('forced storage failure');
      values.delete(String(key));
    },
  };
  const stores = new Map([
    ['sounds', new Map([['assigned', { id: 'assigned', name: 'Assigned.mp3', blob: new Blob(['assigned'], { type: 'audio/mpeg' }) }], ['unassigned', { id: 'unassigned', name: 'Unassigned.mp3', blob: new Blob(['unassigned'], { type: 'audio/mpeg' }) }]])],
    ['backup-sounds', new Map([[['retired-generation', 'staged'].join('|'), { generation: 'retired-generation', soundId: 'staged' }]])],
    ['foreign-store', new Map([['foreign', { id: 'foreign' }]])],
  ]);
  const database = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    close() {},
    transaction(names) {
      const requested = Array.isArray(names) ? names : [names];
      const transaction = { error: null, oncomplete: null, onabort: null, onerror: null };
      transaction.objectStore = (name) => ({
        clear() {
          if (!requested.includes(name) || name === 'foreign-store') throw new Error(`unexpected clear ${name}`);
          if (audioClearFails) {
            transaction.error = new Error('forced audio clear failure');
            setImmediate(() => transaction.onerror?.());
            return;
          }
          stores.get(name).clear();
        },
        getAllKeys() {
          const request = { result: null, error: null, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            request.result = [...stores.get(name).keys()].map((key) =>
              name === 'backup-sounds' ? String(key).split('|') : key,
            );
            request.onsuccess?.();
          });
          return request;
        },
        delete(key) {
          const stableKey = Array.isArray(key) ? key.join('|') : key;
          stores.get(name).delete(stableKey);
        },
      });
      setImmediate(() => { if (!transaction.error) transaction.oncomplete?.(); });
      return transaction;
    },
  };
  const indexedDB = {
    open() {
      const request = { result: database, error: null, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage, indexedDB, dispatchEvent: () => true } });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: locks ? { locks: { request: async (_name, callback) => callback() } } : {},
  });
  return {
    storage, values, stores,
    allowAudioClear() { audioClearFails = false; },
    restore() {
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow); else delete globalThis.window;
      if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator); else delete globalThis.navigator;
    },
  };
}

test('deletion counts the whole active snapshot and removes only owned local payloads and both audio stores', async () => {
  const platform = installPlatform(fixtureEntries());
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    assert.deepEqual(confirmation.counts, { tasks: 3, todos: { open: 1, completed: 1 }, workspaces: 2 }, 'counts include active, done, archived, indefinite checklist history, and only real workspaces');
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'deleted' });

    const active = platform.storage.getItem(ACTIVE);
    assert.ok(active?.startsWith('delete-'), 'empty successor becomes authoritative');
    assert.deepEqual(JSON.parse(platform.storage.getItem(scoped(active, WORKSPACES))), [], 'the committed registry is intentionally empty');
    assert.deepEqual(JSON.parse(platform.storage.getItem(scoped(active, TASKS))).tasks, [], 'no active task survives');
    assert.equal(platform.storage.getItem(scoped('old-generation', TASKS)), null, 'old active generation is physically removed');
    assert.equal(platform.storage.getItem(scoped('old-generation', WEEK_START_STORAGE_KEY)), null, 'deletion removes the prior saved Sunday first-weekday preference');
    assert.equal(platform.storage.getItem(scoped('old-generation', NEW_TASK_DEFAULT_MODE_STORAGE_KEY)), null, 'deletion removes the prior saved Deadline new-task preference');
    assert.equal(platform.storage.getItem(scoped(active, WEEK_START_STORAGE_KEY)), null, 'the empty successor has no regional-week override and therefore hydrates Monday');
    assert.equal(platform.storage.getItem(scoped(active, NEW_TASK_DEFAULT_MODE_STORAGE_KEY)), null, 'the empty successor has no composer-mode override and therefore hydrates Timer');
    assert.equal(platform.storage.getItem(scoped('retired-generation', TASKS)), null, 'retired generation is physically removed');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-123-abc'), null, 'raw recovery cannot resurrect tasks');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-default-321-def'), null, 'default-generation recovery cannot resurrect tasks');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-restore-1700000000000-deadbeef-321-def'), null, 'restore-generation recovery cannot resurrect tasks');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-delete-1700000000001-cafebabe-321-def'), null, 'delete-generation recovery cannot resurrect tasks');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-default-321-not-a-hex'), 'foreign lookalike', 'malformed recovery lookalikes are not owned planner snapshots');
    assert.equal(platform.storage.getItem('timetag-tasks-recovery-unrelated-backup'), 'foreign lookalike', 'unrelated recovery-prefixed data is not owned planner data');
    assert.equal(platform.storage.getItem(DELETION_JOURNAL), null, 'success leaves no pending cleanup marker');
    assert.equal(platform.stores.get('sounds').size, 0, 'assigned and unassigned MP3 records are removed');
    assert.equal(platform.stores.get('backup-sounds').size, 0, 'staged MP3 records are removed');
    assert.equal(platform.stores.get('foreign-store').size, 1, 'foreign same-origin IndexedDB data is untouched');
    assert.equal(platform.storage.getItem('foreign-origin-control'), 'must-survive', 'foreign same-origin storage is untouched');
  } finally { platform.restore(); }
});

test('a timer tick and its derived recovery reference keep confirmation valid, but same-count peer content changes conflict without deleting', async () => {
  const platform = installPlatform(fixtureEntries());
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    const raw = JSON.parse(platform.storage.getItem(scoped('old-generation', TASKS)));
    raw.tasks[0].remainingSec = 599;
    raw.tasks[0].lastTimerUpdateAt = '2026-12-09T12:00:01.000Z';
    platform.storage.setItem(scoped('old-generation', TASKS), JSON.stringify(raw));
    platform.storage.setItem(scoped('old-generation', TASK_V2_REFERENCE), 'timetag-tasks-recovery-1700000000001-cafebabe');
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'deleted' }, 'timer maintenance and its derived recovery reference do not starve confirmation');
  } finally { platform.restore(); }

  const peer = installPlatform(fixtureEntries());
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    const raw = JSON.parse(peer.storage.getItem(scoped('old-generation', TASKS)));
    raw.tasks[0].title = 'Same-count peer edit';
    peer.storage.setItem(scoped('old-generation', TASKS), JSON.stringify(raw));
    const result = await deleteLocalPlannerData(confirmation);
    assert.equal(result.status, 'conflict');
    assert.deepEqual(result.confirmation.counts, { tasks: 3, todos: { open: 1, completed: 1 }, workspaces: 2 }, 'conflict refreshes task and checklist counts even when unchanged');
    assert.equal(peer.storage.getItem(ACTIVE), 'old-generation', 'conflict never publishes deletion');
    assert.equal(peer.stores.get('sounds').size, 2, 'conflict cannot delete audio');
  } finally { peer.restore(); }
});

test('unavailable coordination and pre-commit storage faults fail closed without inventing an empty planner', async () => {
  const unavailable = installPlatform(fixtureEntries(), { locks: false });
  try {
    await assert.rejects(captureLocalDeletionConfirmation(), /coordination/i);
    assert.equal(unavailable.storage.getItem(ACTIVE), 'old-generation');
  } finally { unavailable.restore(); }

  const unreadable = installPlatform(fixtureEntries(), { failRead: (key) => key === scoped('old-generation', TASKS) });
  try {
    await assert.rejects(captureLocalDeletionConfirmation(), /read failure/);
    assert.equal(unreadable.storage.getItem(ACTIVE), 'old-generation', 'unreadable data is not represented as zero counts');
  } finally { unreadable.restore(); }

  const platform = installPlatform(fixtureEntries(), { failMutation: ({ key }) => key === DELETION_JOURNAL });
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'storage-error' });
    assert.equal(platform.storage.getItem(ACTIVE), 'old-generation', 'failure before the commit signal retains old generation');
    assert.ok(platform.storage.getItem(scoped('old-generation', TASKS)), 'full predecessor remains readable');
    assert.equal(platform.stores.get('sounds').size, 2, 'pre-commit failure cannot remove audio');
  } finally { platform.restore(); }
});

test('a one-shot pointer failure rolls back uncommitted staging and requires a fresh confirmation', async () => {
  let denyPointer = true;
  let denySuccessorCleanup = true;
  const platform = installPlatform(fixtureEntries(), {
    failMutation: ({ method, key }) => {
      if (method === 'set' && key === ACTIVE && denyPointer) {
        denyPointer = false;
        return true;
      }
      return method === 'remove' && key.startsWith('timetag-planner:delete-') && denySuccessorCleanup;
    },
  });
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'storage-error' });
    assert.equal(platform.storage.getItem(ACTIVE), 'old-generation', 'the prior generation remains authoritative before publication');
    assert.ok(platform.storage.getItem(DELETION_JOURNAL), 'a temporarily denied rollback remains observable instead of being treated as committed');
    const predecessor = platform.storage.getItem(scoped('old-generation', TASKS));
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'storage-error' }, 'a retry during denied rollback never impersonates committed cleanup');
    assert.equal(platform.storage.getItem(ACTIVE), 'old-generation');
    assert.equal(platform.storage.getItem(scoped('old-generation', TASKS)), predecessor, 'the repeated request cannot alter the predecessor');
    denySuccessorCleanup = false;
    assert.deepEqual(await recoverPendingLocalDeletion(), { status: 'aborted' }, 'recovery discards the unselected staging generation');
    assert.equal(platform.storage.getItem(DELETION_JOURNAL), null);
    const replacementConfirmation = await captureLocalDeletionConfirmation();
    assert.notStrictEqual(replacementConfirmation, confirmation, 'the caller must reacquire explicit confirmation after abort');
    assert.deepEqual(replacementConfirmation.counts, { tasks: 3, todos: { open: 1, completed: 1 }, workspaces: 2 });
    assert.ok(platform.storage.getItem(scoped('old-generation', TASKS)), 'abort preserves the full old snapshot');
    assert.equal(platform.storage.getItem(ACTIVE), 'old-generation', 'rollback never treats the original confirmation as a second delete request');
  } finally { platform.restore(); }
});

test('post-commit audio failure is pending, then recovery preserves new active data while removing only old remnants', async () => {
  const platform = installPlatform(fixtureEntries(), { failAudioClear: true });
  try {
    const confirmation = await captureLocalDeletionConfirmation();
    assert.deepEqual(await deleteLocalPlannerData(confirmation), { status: 'cleanup-pending', cause: 'audio' });
    const successor = platform.storage.getItem(ACTIVE);
    assert.ok(successor?.startsWith('delete-'));
    assert.ok(platform.storage.getItem(DELETION_JOURNAL), 'recovery state remains observable after failed cleanup');
    assert.ok(platform.storage.getItem(scoped('old-generation', TASKS)), 'failure does not masquerade as physically complete cleanup');

    const newSnapshot = canonicalTaskSnapshot([task('new-after-delete')], []);
    platform.storage.setItem(scoped(successor, TASKS), JSON.stringify(newSnapshot));
    platform.stores.get('backup-sounds').set([successor, 'new-after-delete'].join('|'), {
      generation: successor, soundId: 'new-after-delete', name: 'New.mp3', blob: new Blob(['new'], { type: 'audio/mpeg' }),
    });
    platform.allowAudioClear();
    assert.deepEqual(await recoverPendingLocalDeletion(), { status: 'deleted' }, 'retry completes the already committed deletion');
    assert.ok(platform.storage.getItem(scoped(successor, TASKS)).includes('new-after-delete'), 'retry cannot erase newer successor data');
    assert.ok(platform.stores.get('backup-sounds').has([successor, 'new-after-delete'].join('|')), 'retry preserves a new active-generation MP3');
    assert.equal(platform.storage.getItem(scoped('old-generation', TASKS)), null, 'retry removes only predecessor remnants');
    assert.equal(platform.storage.getItem(DELETION_JOURNAL), null, 'completed retry retires its marker');
    assert.equal(platform.storage.getItem('foreign-origin-control'), 'must-survive');
  } finally { platform.restore(); }
});

test('the published interrupted-cleanup manifest remains within the legacy closed key contract', async () => {
  const entries = fixtureEntries();
  for (const key of [...entries.keys()]) {
    if (/^timetag-tasks-recovery-(?:default|restore|delete)-/u.test(key)) entries.delete(key);
  }
  const platform = installPlatform(entries, { failAudioClear: true });
  try {
    const previous = 'old-generation';
    const unscopedReference = TASK_V2_REFERENCE;
    const scopedReference = scoped(previous, TASK_V2_REFERENCE);
    platform.storage.setItem(unscopedReference, 'timetag-tasks-recovery-default-321-def');
    platform.storage.setItem(scopedReference, 'timetag-tasks-recovery-delete-1700000000001-cafebabe-321-def');

    const confirmation = await captureLocalDeletionConfirmation();
    assert.equal((await deleteLocalPlannerData(confirmation)).status, 'cleanup-pending');
    const successor = platform.storage.getItem(ACTIVE);
    assert.ok(successor?.startsWith('delete-'), 'the successor is published before the interrupted cleanup is retried');
    const journal = JSON.parse(platform.storage.getItem(DELETION_JOURNAL));
    const expectedLegacyKeys = [
      scoped(previous, TASKS),
      scoped(previous, WORKSPACES),
      scoped(previous, 'timetag-theme'),
      scoped(previous, WEEK_START_STORAGE_KEY),
      scoped(previous, NEW_TASK_DEFAULT_MODE_STORAGE_KEY),
      scoped(previous, 'timetag-audio-preferences'),
      scoped('retired-generation', TASKS),
      'timetag-tasks-recovery-123-abc',
    ];
    assert.equal(new Set(journal.cleanupKeys).size, journal.cleanupKeys.length, 'the durable manifest has no duplicate cleanup claims');
    assert.deepEqual([...journal.cleanupKeys].sort(), [...expectedLegacyKeys].sort(), 'the durable published manifest contains only the legacy reader’s closed set, not current derived references');
  } finally { platform.restore(); }
});

test('current retry removes retired derived references while preserving successor and lookalike values', async () => {
  const platform = installPlatform(fixtureEntries(), { failAudioClear: true });
  try {
    const previous = 'old-generation';
    const unscopedReference = TASK_V2_REFERENCE;
    const scopedReference = scoped(previous, TASK_V2_REFERENCE);
    const lookalike = `${TASK_V2_REFERENCE}-foreign`;
    platform.storage.setItem(unscopedReference, 'timetag-tasks-recovery-default-321-def');
    platform.storage.setItem(scopedReference, 'timetag-tasks-recovery-delete-1700000000001-cafebabe-321-def');
    platform.storage.setItem(lookalike, 'must-survive');

    const confirmation = await captureLocalDeletionConfirmation();
    assert.equal((await deleteLocalPlannerData(confirmation)).status, 'cleanup-pending');
    const successor = platform.storage.getItem(ACTIVE);
    const successorReference = scoped(successor, TASK_V2_REFERENCE);
    platform.storage.setItem(successorReference, 'new-successor-reference');
    platform.allowAudioClear();

    assert.deepEqual(await recoverPendingLocalDeletion(), { status: 'deleted' }, 'the current reader validates and completes its journal on retry');
    assert.equal(platform.storage.getItem(unscopedReference), null, 'retry removes the retired unscoped derived reference');
    assert.equal(platform.storage.getItem(scopedReference), null, 'retry removes the retired scoped derived reference');
    assert.equal(platform.storage.getItem(successorReference), 'new-successor-reference', 'retry never removes a derived reference created by the published successor');
    assert.equal(platform.storage.getItem(lookalike), 'must-survive', 'retry never sweeps a similarly named foreign value');
    assert.equal(platform.storage.getItem(DELETION_JOURNAL), null, 'a validated manifest is retired only after successful cleanup');
  } finally { platform.restore(); }
});

for (const candidate of [
  { label: 'foreign value', key: () => 'foreign-origin-control', value: 'must-survive' },
  { label: 'foreign recovery lookalike', key: () => 'timetag-tasks-recovery-default-321-not-a-hex', value: 'foreign lookalike' },
  { label: 'active successor task storage', key: (successor) => scoped(successor, TASKS) },
  { label: 'active successor recovery', key: (successor) => `timetag-tasks-recovery-${successor}-321-def`, value: 'active successor recovery bytes' },
]) {
  test(`a tampered cleanup manifest cannot remove ${candidate.label} during retry`, async () => {
    const platform = installPlatform(fixtureEntries(), { failAudioClear: true });
    try {
      const confirmation = await captureLocalDeletionConfirmation();
      assert.equal((await deleteLocalPlannerData(confirmation)).status, 'cleanup-pending');
      const successor = platform.storage.getItem(ACTIVE);
      const key = candidate.key(successor);
      const expected = candidate.value ?? platform.storage.getItem(key);
      if (candidate.value !== undefined) platform.storage.setItem(key, candidate.value);
      const journal = JSON.parse(platform.storage.getItem(DELETION_JOURNAL));
      journal.cleanupKeys.push(key);
      platform.storage.setItem(DELETION_JOURNAL, JSON.stringify(journal));
      platform.allowAudioClear();
      assert.deepEqual(await recoverPendingLocalDeletion(), { status: 'cleanup-pending', cause: 'storage' });
      assert.equal(platform.storage.getItem(key), expected, `tampering cannot claim ${candidate.label}`);
      assert.ok(platform.storage.getItem(DELETION_JOURNAL), 'retry remains pending rather than claiming success');
    } finally { platform.restore(); }
  });
}
