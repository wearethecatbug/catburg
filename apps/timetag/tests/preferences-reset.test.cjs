const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const resetModule = loadTypeScriptModule(
  path.join(appRoot, 'src/features/data/reset-preferences.ts'),
);
const { PLANNER_PREFERENCE_KEYS } = loadTypeScriptModule(
  path.join(appRoot, 'src/features/data/backup-preferences.ts'),
);
const {
  AUDIO_PREFERENCES_STORAGE_KEY,
  DEFAULT_AUDIO_PREFERENCES,
} = loadTypeScriptModule(path.join(appRoot, 'src/features/audio/audio-preferences.ts'));
const { TIMER_RUNTIME_STORAGE_KEY } = loadTypeScriptModule(
  path.join(appRoot, 'src/domain/timer.runtime.ts'),
);
const {
  PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY,
  arePlannerValuesCurrent,
  getPlannerPreferenceRevisionStrict,
  onPlannerStorageChange,
  readPlannerValue,
  recoverPlannerPreferenceTransaction,
  updatePlannerValues,
  writePlannerValue,
} = loadTypeScriptModule(path.join(appRoot, 'src/features/data/planner-storage.ts'));
const {
  DEFAULT_DURATION_STORAGE_KEY,
  TIMER_PRESET_SETTINGS_STORAGE_KEY,
} = loadTypeScriptModule(path.join(appRoot, 'src/features/theme/useThemePreference.ts'));

const {
  capturePreferenceResetExpectation,
  resetPlannerPreferences,
} = resetModule;

const ACTIVE_GENERATION_KEY = 'timetag-planner-active-generation';
const RESTORE_JOURNAL_KEY = 'timetag-planner-restore-journal';
const WEEK_START_STORAGE_KEY = 'timetag-week-start';
const NEW_TASK_DEFAULT_MODE_STORAGE_KEY = 'timetag-new-task-default-mode';

function storageKey(generation, key) {
  return generation === null ? key : `timetag-planner:${generation}:${key}`;
}

function installPlatform(initialEntries, { failOnMutation = null } = {}) {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const values = new Map(initialEntries);
  const events = new EventTarget();
  let mutationCount = 0;
  let indexedDbOpenCount = 0;
  const mutate = (method, key, value) => {
    mutationCount += 1;
    if (failOnMutation?.({ method, key: String(key), value: value === undefined ? undefined : String(value), mutationCount }))
      throw new Error(`forced durable storage interruption at ${key}`);
    if (method === 'remove') values.delete(String(key));
    else values.set(String(key), String(value));
  };
  const storage = {
    getItem(key) { return values.has(String(key)) ? values.get(String(key)) : null; },
    setItem(key, value) { mutate('set', key, value); },
    removeItem(key) { mutate('remove', key); },
  };
  const browserWindow = {
    localStorage: storage,
    indexedDB: { open() { indexedDbOpenCount += 1; throw new Error('reset must not access the MP3 asset database'); } },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browserWindow });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, callback) => callback() } },
  });
  return {
    storage,
    browserWindow,
    entries: values,
    mutationCount: () => mutationCount,
    indexedDbOpenCount: () => indexedDbOpenCount,
    restore() {
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow);
      else delete globalThis.window;
      if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
      else delete globalThis.navigator;
    },
  };
}

function dispatchPeerStorageEvent(platform, { key, oldValue = null, newValue = null }) {
  const event = new Event('storage');
  Object.defineProperties(event, {
    storageArea: { value: platform.storage },
    key: { value: key },
    oldValue: { value: oldValue },
    newValue: { value: newValue },
  });
  platform.browserWindow.dispatchEvent(event);
}

function createHeldLockManager() {
  let releaseBlocker;
  let signalEntered;
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  let tail = Promise.resolve();
  const locks = {
    request(_name, callback) {
      const prior = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      return prior.then(async () => {
        try {
          return await callback();
        } finally {
          release();
        }
      });
    },
  };
  const occupied = locks.request('timetag-tasks', async () => {
    signalEntered();
    await blocker;
  });
  return { locks, entered, release: releaseBlocker, occupied };
}

function resetFixture(generation = null) {
  const localSounds = [
    { id: 'assigned-mp3', name: 'Focus signal.mp3' },
    { id: 'unassigned-mp3', name: 'Quiet bell.mp3' },
  ];
  const at = '2026-12-09T08:00:00.000Z';
  const taskSnapshot = {
    formatVersion: 2,
    tasks: [{
      id: 'duration-running',
      title: 'Keep running duration',
      workspace: 'work',
      status: 'active',
      timerMode: 'duration',
      remainingSec: 1_800,
      originalDurationSec: 1_800,
      timerStatus: 'running',
      reminders: [],
      createdAt: at,
      updatedAt: at,
      lastTimerUpdateAt: at,
    }],
    reminders: [
      {
        id: 'linked', taskId: 'duration-running', enabled: true, kind: 'scheduled',
        schedule: { cadence: 'once', localDate: '2026-12-09', localTime: '08:30', timeZone: 'UTC', nextOccurrenceAt: '2026-12-09T08:30:00.000Z' },
        remote: { state: 'active', scheduleId: 'linked-schedule', version: 1 },
      },
      {
        id: 'standalone', enabled: true, kind: 'scheduled',
        schedule: { cadence: 'once', localDate: '2026-12-09', localTime: '08:45', timeZone: 'UTC', nextOccurrenceAt: '2026-12-09T08:45:00.000Z' },
        remote: { state: 'active', scheduleId: 'standalone-schedule', version: 1 },
      },
    ],
    todos: [{ id: 'completed-history', title: 'Retain this item', createdAt: at, updatedAt: at, completedAt: '2026-12-09T09:00:00.000Z' }],
  };
  const values = new Map([
    [ACTIVE_GENERATION_KEY, generation],
    [storageKey(generation, 'timetag-tasks'), JSON.stringify(taskSnapshot)],
    [storageKey(generation, 'timetag-workspaces'), JSON.stringify([{ id: 'work', name: 'Work' }, { id: 'client', name: 'Client' }])],
    [storageKey(generation, 'timetag-data-last-exported-at'), '2026-12-08T23:59:00.000Z'],
    ['timetag-tasks-recovery-84-a1b2c3d4', '{"version":2,"recovery":true}'],
    [storageKey(generation, 'unrelated-persisted-value'), 'retain-me'],
    [storageKey(generation, TIMER_RUNTIME_STORAGE_KEY), 'one'],
    [storageKey(generation, AUDIO_PREFERENCES_STORAGE_KEY), JSON.stringify({
      version: 1,
      muted: true,
      volume: 17,
      selections: {
        'timer-ended': { kind: 'local', id: 'assigned-mp3' },
        'pomodoro-break-ended': { kind: 'none' },
        'reminder-due': { kind: 'local', id: 'assigned-mp3' },
      },
      localSounds,
    })],
  ]);
  PLANNER_PREFERENCE_KEYS.forEach((key, index) => {
    values.set(storageKey(generation, key), `custom-${index}`);
  });
  return {
    values,
    localSounds,
    // These bytes model the separate IndexedDB asset records: reset may retain
    // metadata but must neither open nor mutate the durable audio library.
    assetBytes: new Map([
      ['assigned-mp3', Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x41])],
      ['unassigned-mp3', Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x42])],
    ]),
  };
}

function observedRawState(storage, generation) {
  const keys = [
    ...PLANNER_PREFERENCE_KEYS,
    TIMER_RUNTIME_STORAGE_KEY,
    AUDIO_PREFERENCES_STORAGE_KEY,
    'timetag-tasks',
    'timetag-workspaces',
    'timetag-data-last-exported-at',
    'timetag-tasks-recovery-84-a1b2c3d4',
    'unrelated-persisted-value',
  ];
  return Object.fromEntries(keys.map((key) => [key, readProtectedValue(storage, generation, key)]));
}

function readProtectedValue(storage, generation, key) {
  return key.startsWith('timetag-tasks-recovery-')
    ? storage.getItem(key)
    : storage.getItem(storageKey(generation, key));
}

test('reset durably restores all planner preferences while retaining the active generation and MP3 library', async () => {
  const generation = 'existing-generation';
  const fixture = resetFixture(generation);
  const platform = installPlatform(fixture.values);
  const beforeAssets = new Map(fixture.assetBytes);
  const beforeProtected = observedRawState(platform.storage, generation);
  try {
    const result = await resetPlannerPreferences(capturePreferenceResetExpectation());

    assert.deepEqual(result, { ok: true }, 'only a complete durable reset reports success');
    for (const key of PLANNER_PREFERENCE_KEYS)
      assert.equal(platform.storage.getItem(storageKey(generation, key)), null, `${key} reverts to its owner default`);
    assert.equal(platform.storage.getItem(storageKey(generation, TIMER_RUNTIME_STORAGE_KEY)), 'multiple');
    assert.deepEqual(
      JSON.parse(platform.storage.getItem(storageKey(generation, AUDIO_PREFERENCES_STORAGE_KEY))),
      { ...DEFAULT_AUDIO_PREFERENCES, localSounds: fixture.localSounds },
      'audio control values reset without unregistering either MP3',
    );
    assert.equal(platform.storage.getItem(ACTIVE_GENERATION_KEY), generation, 'reset is not a replacement generation');
    assert.equal(platform.storage.getItem(RESTORE_JOURNAL_KEY), null, 'reset does not stage recovery replacement work');
    assert.equal(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'completed preference transaction leaves no replay journal');
    for (const key of ['timetag-tasks', 'timetag-workspaces', 'timetag-data-last-exported-at', 'timetag-tasks-recovery-84-a1b2c3d4', 'unrelated-persisted-value'])
      assert.equal(readProtectedValue(platform.storage, generation, key), beforeProtected[key], `${key} is outside the reset scope`);
    assert.deepEqual(fixture.assetBytes, beforeAssets, 'assigned and unassigned MP3 bytes remain exactly intact');
    assert.equal(platform.indexedDbOpenCount(), 0, 'reset never accesses the MP3 asset database');
  } finally {
    platform.restore();
  }
});

test('the preference-reset transaction owns the week-start and empty-composer mode defaults as raw generation-scoped values', async () => {
  assert.ok(PLANNER_PREFERENCE_KEYS.includes(WEEK_START_STORAGE_KEY), 'reset includes the user-selected Monday/Sunday preference');
  assert.ok(PLANNER_PREFERENCE_KEYS.includes(NEW_TASK_DEFAULT_MODE_STORAGE_KEY), 'reset includes the Timer/Pomodoro/Deadline composer preference');

  const generation = 'regional-defaults-generation';
  const fixture = resetFixture(generation);
  fixture.values.set(storageKey(generation, WEEK_START_STORAGE_KEY), 'sunday');
  fixture.values.set(storageKey(generation, NEW_TASK_DEFAULT_MODE_STORAGE_KEY), 'deadline');
  const platform = installPlatform(fixture.values);
  try {
    assert.deepEqual(await resetPlannerPreferences(capturePreferenceResetExpectation()), { ok: true });
    assert.equal(platform.storage.getItem(storageKey(generation, WEEK_START_STORAGE_KEY)), null, 'reset clears the saved Sunday override so Monday hydrates by default');
    assert.equal(platform.storage.getItem(storageKey(generation, NEW_TASK_DEFAULT_MODE_STORAGE_KEY)), null, 'reset clears the saved Deadline override so Timer hydrates by default');
    assert.equal(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'both preference clears commit as the same atomic reset transaction');
  } finally {
    platform.restore();
  }
});

test('a stale expectation rejects a substantive peer preference update without reverting that peer', async () => {
  const generation = 'shared-generation';
  const fixture = resetFixture(generation);
  const platform = installPlatform(fixture.values);
  try {
    const expected = capturePreferenceResetExpectation();
    const peerKey = PLANNER_PREFERENCE_KEYS[0];
    platform.storage.setItem(storageKey(generation, peerKey), 'peer-selected-theme');
    const before = observedRawState(platform.storage, generation);

    const result = await resetPlannerPreferences(expected);

    assert.deepEqual(result, { ok: false, reason: 'conflict' });
    assert.deepEqual(observedRawState(platform.storage, generation), before, 'conflict has no partial write and leaves the peer change intact');
    assert.equal(platform.storage.getItem(ACTIVE_GENERATION_KEY), generation);
  } finally {
    platform.restore();
  }
});

test('a mid-transaction durable storage interruption rolls every reset value back and never reports success', async () => {
  const fixture = resetFixture(null);
  let armed = false;
  const platform = installPlatform(fixture.values, {
    failOnMutation({ mutationCount }) {
      return armed && mutationCount === 4;
    },
  });
  try {
    const expected = capturePreferenceResetExpectation();
    const before = observedRawState(platform.storage, null);
    armed = true;

    const result = await resetPlannerPreferences(expected);

    assert.deepEqual(result, { ok: false, reason: 'storage' });
    assert.ok(platform.mutationCount() >= 4, 'control: failure occurs after earlier writes, not before the transaction starts');
    assert.deepEqual(observedRawState(platform.storage, null), before, 'interruption leaves the complete previous durable preference set readable after reload');
    assert.equal(platform.storage.getItem(ACTIVE_GENERATION_KEY), null, 'failure cannot create or activate a replacement generation');
    assert.notEqual(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'interrupted transaction is durably identifiable for recovery');

    await recoverPlannerPreferenceTransaction();

    assert.deepEqual(observedRawState(platform.storage, null), before, 'recovery retains the full pre-reset value set after a restarted tab');
    assert.equal(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'recovery settles the interrupted transaction instead of replaying it later');
  } finally {
    platform.restore();
  }
});

test('a prepared reset journal projects its prior preference epoch so the next preference save recovers and succeeds', async () => {
  const fixture = resetFixture(null);
  let rejectCommitMarker = false;
  const platform = installPlatform(fixture.values, {
    failOnMutation({ method, key, value }) {
      return rejectCommitMarker && method === 'set' && key === PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY &&
        JSON.parse(value).phase === 'committed';
    },
  });
  const preferenceKey = PLANNER_PREFERENCE_KEYS[0];
  const taskBefore = platform.storage.getItem('timetag-tasks');
  try {
    const expected = capturePreferenceResetExpectation();
    const priorPreference = expected.values[preferenceKey];
    const priorRevision = expected.revision;
    rejectCommitMarker = true;

    assert.deepEqual(await resetPlannerPreferences(expected), { ok: false, reason: 'storage' }, 'failure to make the durable commit marker must not report a reset success');
    const prepared = JSON.parse(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY));
    assert.equal(prepared.phase, 'prepared', 'the failed commit marker leaves the transaction recoverable as prepared');
    assert.equal(platform.storage.getItem(preferenceKey), null, 'control: raw reset values and epoch were already written before the marker failure');
    assert.equal(readPlannerValue(preferenceKey), priorPreference, 'the prepared journal still projects the complete prior preference value');
    assert.equal(getPlannerPreferenceRevisionStrict(), priorRevision, 'the prepared journal projects the prior epoch that a new preference writer captures');

    rejectCommitMarker = false;
    await writePlannerValue(preferenceKey, 'saved-after-recovery');

    assert.equal(platform.storage.getItem(preferenceKey), 'saved-after-recovery', 'the first normal preference save recovers prepared state and persists its new value');
    assert.equal(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'the successful normal save consumes the prepared recovery journal');
    assert.equal(platform.storage.getItem('timetag-tasks'), taskBefore, 'recovery and the normal preference save leave task data outside their scope');
  } finally {
    platform.restore();
  }
});

test('a committed reset survives journal-cleanup failure, publishes once, and recovery never restores task data', async () => {
  const generation = 'cleanup-failure-generation';
  const fixture = resetFixture(generation);
  let failCommittedCleanup = false;
  const platform = installPlatform(fixture.values, {
    failOnMutation({ method, key }) {
      return failCommittedCleanup && method === 'remove' && key === PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY;
    },
  });
  const changes = [];
  const stopListening = onPlannerStorageChange((change) => changes.push(change));
  const taskBefore = platform.storage.getItem(storageKey(generation, 'timetag-tasks'));
  try {
    const expected = capturePreferenceResetExpectation();
    failCommittedCleanup = true;
    const result = await resetPlannerPreferences(expected);
    await new Promise((resolve) => queueMicrotask(resolve));

    assert.deepEqual(result, { ok: true }, 'a committed reset must not be reported as a failed reset when only journal cleanup fails');
    assert.equal(platform.storage.getItem(storageKey(generation, PLANNER_PREFERENCE_KEYS[0])), null, 'the committed default remains visible before recovery');
    assert.equal(platform.storage.getItem(storageKey(generation, 'timetag-tasks')), taskBefore, 'cleanup failure cannot mutate tasks');
    assert.equal(JSON.parse(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY)).phase, 'committed', 'a failed cleanup leaves a durable committed marker for reload recovery');
    assert.equal(changes.length, 1, 'the same tab receives exactly one coherent reset notification');
    assert.deepEqual(new Set(changes[0].keys), new Set([...PLANNER_PREFERENCE_KEYS, TIMER_RUNTIME_STORAGE_KEY, AUDIO_PREFERENCES_STORAGE_KEY]));
    assert.equal(changes[0].generation, generation);

    stopListening();
    failCommittedCleanup = false;
    await recoverPlannerPreferenceTransaction();

    assert.equal(platform.storage.getItem(storageKey(generation, PLANNER_PREFERENCE_KEYS[0])), null, 'recovery preserves committed defaults instead of replaying predecessors');
    assert.equal(platform.storage.getItem(storageKey(generation, 'timetag-tasks')), taskBefore, 'recovery keeps task data outside the reset transaction');
    assert.equal(platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY), null, 'recovery retires the committed cleanup marker');
  } finally {
    stopListening();
    platform.restore();
  }
});

test('a peer publishes only the committed preference-reset snapshot after its prepared per-key storage events', () => {
  for (const generation of [null, 'peer-generation']) {
    const fixture = resetFixture(generation);
    const platform = installPlatform(fixture.values);
    const preferenceKey = PLANNER_PREFERENCE_KEYS[0];
    const resetKeys = [...PLANNER_PREFERENCE_KEYS, TIMER_RUNTIME_STORAGE_KEY, AUDIO_PREFERENCES_STORAGE_KEY];
    const before = Object.fromEntries(resetKeys.map((key, index) => [key, key === preferenceKey ? 'night-shift' : `before-${index}`]));
    const after = Object.fromEntries(resetKeys.map((key, index) => [key, key === preferenceKey ? 'classic-light' : `after-${index}`]));
    const prepared = JSON.stringify({ version: 1, generation, revision: 4, before, after, phase: 'prepared' });
    const committed = JSON.stringify({ version: 1, generation, revision: 4, before, after, phase: 'committed' });
    const changes = [];
    const observedPreferenceValues = [];
    const stopListening = onPlannerStorageChange((change) => {
      changes.push(change);
      if (change.keys.includes(preferenceKey)) observedPreferenceValues.push(readPlannerValue(preferenceKey));
    });
    try {
      platform.storage.setItem(storageKey(generation, preferenceKey), before[preferenceKey]);
      const journalBefore = platform.storage.getItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
      platform.storage.setItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY, prepared);
      dispatchPeerStorageEvent(platform, {
        key: PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY,
        oldValue: journalBefore,
        newValue: prepared,
      });

      for (const key of resetKeys) {
        const destination = storageKey(generation, key);
        const oldValue = platform.storage.getItem(destination);
        platform.storage.setItem(destination, after[key]);
        dispatchPeerStorageEvent(platform, { key: destination, oldValue, newValue: after[key] });
      }
      assert.deepEqual(observedPreferenceValues, ['night-shift'], `${generation ?? 'legacy'} prepared journal keeps the peer on its complete old preference snapshot`);

      platform.storage.setItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY, committed);
      dispatchPeerStorageEvent(platform, {
        key: PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY,
        oldValue: prepared,
        newValue: committed,
      });
      platform.storage.removeItem(PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY);
      dispatchPeerStorageEvent(platform, {
        key: PLANNER_PREFERENCE_TRANSACTION_JOURNAL_KEY,
        oldValue: committed,
        newValue: null,
      });

      assert.deepEqual(observedPreferenceValues, ['night-shift', 'classic-light'], `${generation ?? 'legacy'} committed journal refreshes the peer with the post-reset preference value exactly once`);
      const preferenceChanges = changes.filter((change) => change.keys.includes(preferenceKey));
      assert.equal(preferenceChanges.length, 2, 'only the prepared per-key event and committed journal refresh this preference subscriber');
      const committedChange = preferenceChanges[1];
      assert.ok(committedChange, 'the committed journal produces a preference-key notification after cleanup has removed the journal');
      assert.equal(committedChange.generation, generation, 'the peer remains in the existing planner generation');
      assert.equal(committedChange.activated, undefined, 'a preference reset does not activate or replace a planner generation');
      assert.equal(changes.some((change) => change.keys.includes('timetag-tasks') || change.keys.includes('timetag-workspaces')), false, 'task and workspace subscribers are never refreshed by the preference-reset commit');
    } finally {
      stopListening();
      platform.restore();
    }
  }
});

test('a queued reset rejects an older preference write but lets an older workspace write finish durably', async () => {
  const fixture = resetFixture(null);
  const platform = installPlatform(fixture.values);
  const held = createHeldLockManager();
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: held.locks } });
  const preferenceKey = PLANNER_PREFERENCE_KEYS[0];
  const workspaceKey = 'timetag-workspaces';
  const replacementWorkspaces = JSON.stringify([{ id: 'work', name: 'Work' }, { id: 'after-reset', name: 'After reset' }]);
  const taskBefore = platform.storage.getItem('timetag-tasks');
  try {
    await held.entered;
    const reset = resetPlannerPreferences(capturePreferenceResetExpectation());
    const stalePreferenceWrite = writePlannerValue(preferenceKey, 'must-not-resurrect');
    const workspaceWrite = writePlannerValue(workspaceKey, replacementWorkspaces);
    held.release();

    assert.deepEqual(await reset, { ok: true });
    await assert.rejects(stalePreferenceWrite, /Planner data changed before this write could be saved/, 'an older preference write must not resurrect a reset value');
    await workspaceWrite;
    assert.equal(platform.storage.getItem(preferenceKey), null, 'the queued pre-reset preference remains reset');
    assert.equal(platform.storage.getItem(workspaceKey), replacementWorkspaces, 'the queued workspace update completes after the reset');
    assert.equal(platform.storage.getItem('timetag-tasks'), taskBefore, 'the queued sequence does not mutate tasks');
  } finally {
    held.release();
    await held.occupied;
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
    else delete globalThis.navigator;
    platform.restore();
  }
});

test('a queued preset-only normalization cannot repopulate values after a confirmed preference reset', async () => {
  const fixture = resetFixture(null);
  const platform = installPlatform(fixture.values);
  const held = createHeldLockManager();
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: held.locks } });
  let updaterCalls = 0;
  try {
    await held.entered;
    const reset = resetPlannerPreferences(capturePreferenceResetExpectation());
    const stalePresetUpdate = updatePlannerValues(
      [DEFAULT_DURATION_STORAGE_KEY, TIMER_PRESET_SETTINGS_STORAGE_KEY],
      [TIMER_PRESET_SETTINGS_STORAGE_KEY],
      (stored) => {
        updaterCalls += 1;
        return { [TIMER_PRESET_SETTINGS_STORAGE_KEY]: `${stored[DEFAULT_DURATION_STORAGE_KEY]}:must-not-resurrect` };
      },
    );
    held.release();

    assert.deepEqual(await reset, { ok: true });
    await assert.rejects(stalePresetUpdate, /Planner data changed before this write could be saved/);
    assert.equal(updaterCalls, 0, 'the stale updater never reads or normalizes a post-reset duration');
    assert.equal(platform.storage.getItem(TIMER_PRESET_SETTINGS_STORAGE_KEY), null, 'the old queued preset write cannot repopulate reset values');
  } finally {
    held.release();
    await held.occupied;
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
    else delete globalThis.navigator;
    platform.restore();
  }
});

test('a successful visibility-only preset update does not clear an earlier failed duration export guard', async () => {
  const fixture = resetFixture(null);
  let rejectDuration = true;
  const platform = installPlatform(fixture.values, {
    failOnMutation({ method, key }) {
      return rejectDuration && method === 'set' && key === DEFAULT_DURATION_STORAGE_KEY;
    },
  });
  try {
    await assert.rejects(writePlannerValue(DEFAULT_DURATION_STORAGE_KEY, '45'), /forced durable storage interruption/);
    assert.equal(arePlannerValuesCurrent([DEFAULT_DURATION_STORAGE_KEY, TIMER_PRESET_SETTINGS_STORAGE_KEY]), false, 'the failed explicit duration remains an export guard');

    rejectDuration = false;
    await updatePlannerValues(
      [DEFAULT_DURATION_STORAGE_KEY, TIMER_PRESET_SETTINGS_STORAGE_KEY],
      [TIMER_PRESET_SETTINGS_STORAGE_KEY],
      (stored) => ({ [TIMER_PRESET_SETTINGS_STORAGE_KEY]: `visibility-only:${stored[DEFAULT_DURATION_STORAGE_KEY]}` }),
    );

    assert.equal(arePlannerValuesCurrent([TIMER_PRESET_SETTINGS_STORAGE_KEY]), true, 'the successful visibility-only write is current on its own key');
    assert.equal(arePlannerValuesCurrent([DEFAULT_DURATION_STORAGE_KEY, TIMER_PRESET_SETTINGS_STORAGE_KEY]), false, 'it cannot erase the unrelated failed-duration guard');

    await writePlannerValue(DEFAULT_DURATION_STORAGE_KEY, '30');
    assert.equal(arePlannerValuesCurrent([DEFAULT_DURATION_STORAGE_KEY, TIMER_PRESET_SETTINGS_STORAGE_KEY]), true, 'cleanup confirms the guard belongs to the duration intent itself');
  } finally {
    platform.restore();
  }
});

test('a preference reset succeeds without interpreting, replacing, or erasing corrupt task bytes', async () => {
  const generation = 'corrupt-task-generation';
  const fixture = resetFixture(generation);
  const corruptRaw = '{"formatVersion":2,"tasks":"corrupt"}';
  fixture.values.set(storageKey(generation, 'timetag-tasks'), corruptRaw);
  const platform = installPlatform(fixture.values);
  try {
    const expected = capturePreferenceResetExpectation();
    assert.deepEqual(await resetPlannerPreferences(expected), { ok: true }, 'preference-only recovery remains available when task decoding is unsafe');
    assert.equal(platform.storage.getItem(storageKey(generation, 'timetag-tasks')), corruptRaw, 'the reset preserves the original corrupt bytes exactly for explicit data recovery');
    assert.equal(platform.storage.getItem(ACTIVE_GENERATION_KEY), generation, 'reset does not evade corrupt task data by activating a replacement generation');
    for (const key of PLANNER_PREFERENCE_KEYS)
      assert.equal(platform.storage.getItem(storageKey(generation, key)), null, `${key} still resets to its default`);
  } finally {
    platform.restore();
  }
});
