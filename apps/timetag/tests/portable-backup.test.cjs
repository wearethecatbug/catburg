const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const subjectPath = path.join(appRoot, 'src', 'features', 'data', 'portable-backup.ts');
const {
  captureRestoreExpectation,
  createPortableBackup,
  getPortableBackupSummary,
  replacePortableBackup,
  validatePortableBackup,
} = loadTypeScriptModule(subjectPath);
const plannerStoragePath = path.join(appRoot, 'src', 'features', 'data', 'planner-storage.ts');
const {
  getActivePlannerGenerationStrict,
  onPlannerStorageChange,
  PLANNER_RESTORE_JOURNAL_KEY,
  readPlannerValueStrict,
  writePlannerValues,
} = loadTypeScriptModule(plannerStoragePath);
const persistencePath = path.join(appRoot, 'src', 'store', 'task.persistence.ts');
const {
  canonicalTaskSnapshot,
  createPortableTaskSnapshot,
  decodePortableTaskSnapshot,
  decodeTaskStorage,
  restorePortableTaskSnapshot,
} = loadTypeScriptModule(persistencePath);
const notificationEventsPath = path.join(appRoot, 'src', 'features', 'notifications', 'notification-events.ts');
const { getReminderObservation } = loadTypeScriptModule(notificationEventsPath);
const reminderContractPath = path.join(appRoot, 'src', 'domain', 'reminder.contract.ts');
const { createReminderCommand, createReminderContractEmulator } = loadTypeScriptModule(reminderContractPath);
const backupPreferencesPath = path.join(appRoot, 'src', 'features', 'data', 'backup-preferences.ts');
const { normalizePlannerPreferences } = loadTypeScriptModule(backupPreferencesPath);
const timerPresetsPath = path.join(appRoot, 'src', 'domain', 'timer.presets.ts');
const { getVisibleDurationPresets } = loadTypeScriptModule(timerPresetsPath);

const AT = '2026-12-09T12:00:00.000Z';
// Self-contained, short decodable MP3 fixture prepared for the isolated
// browser backup scenario. Its SHA-256 is
// 175684BAFE904CAF3746F7807E610921F1C178A483D7A359AF874ED812F477C2.
const MP3_BYTES = Buffer.from('SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/+0DAAAAAAAAAAAAAAAAAAAAAAABYaW5nAAAADwAAAAYAAAUwAJubm5ubm5ubm5ubm5ubm5uvr6+vr6+vr6+vr6+vr6+vr6vr8PDw8PDw8PDw8PDw8PDw8PX19fX19fX19fX19fX19fX1+vr6+vr6+vr6+vr6+vr6+vr/////////////////////wAAAABMYXZjNjMuMS4AAAAAAAAAAAAAAAAkBBQAAAAAAAAFMOeJw3wAAAAAAP/7sMQAAAOoIV20MAApCAyrvzLQAAAQAE9eAAAA7u7ucRwMDAwMDFnmQABwmOHj/8AAEeDYENnAHAIAOBQAAAAAAHSYlpWXJuJbIU9fw7mKIYUDYlAic6QHWE/oTUFd8J6O4Yb8LsSI9Rw/5kXi8ia/CQNFVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQD4cH7QAAAAmZmAEi8dKh6sLwGxSDZWtFN4AABfggCKykxBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAgA8AAAAAAVeBcJKinwKBFaTEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqgAI4PAAAAAACWWBcElQAH4NAAAp92Gg7tVMQU1FMy4xMDBVVVVVVVUAx2B7wAAAAP96BBKEwEOwNiQlnyehUjy4EJm4A4AoAoAAAAAGlU6xIXSyi0Ii5wwGIQKYDZcUG1pMYqTY/Aucy7/QhWgAkAcGcEYFUJQQAAAAAABLechgymAv8wYszZwKES5v+FBLGIYbH/gaVMBiiaJew4ILSg2gomKHBs+H7hsgntaLJeIVFzDQG8Lj1K/Jw4WUi8a//m4YGjFMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQxOaCwyQncdzAgCgdA264ApyFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xDE3wPBnBt1wB0kqBODboADpJVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7EMTigMGwG3XAFORoKoOuOAWklFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQxPgAAuQlbdSwACixhet7MnAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xDE/4AK+J9b+aoQCAAANIOAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==', 'base64');
const MP3_BASE64 = MP3_BYTES.toString('base64');
const MP3_SHA256 = createHash('sha256').update(MP3_BYTES).digest('hex');
// Includes a real ID3 tag and a valid first frame header, but not the frame.
const TRUNCATED_MP3_BYTES = MP3_BYTES.subarray(0, 48);

function task(id, status, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    workspace: 'opaque-removed-workspace',
    status,
    timerMode: 'duration',
    remainingSec: 600,
    originalDurationSec: 900,
    timerStatus: status === 'active' ? 'running' : 'idle',
    lastTimerUpdateAt: status === 'active' ? AT : undefined,
    reminders: [],
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function preferences() {
  return {
    'timetag-theme': 'classic-dark',
    'timetag-density': 'compact',
    'timetag-night-shift-lamp': 'on',
    'timetag-animations': 'on',
    'timetag-default-duration-minutes': '30',
    'timetag-auto-start-new-tasks': 'on',
    'timetag-timer-mode-preferences': JSON.stringify({
      durationAllowOverdue: false,
      deadlineAllowOverdue: true,
      pomodoro: {
        cycles: 4,
        workDurationMin: 25,
        shortBreakMin: 5,
        longBreakMin: 15,
        autoStartBreakAfterFocus: true,
        autoStartFocusAfterBreak: true,
      },
    }),
    'timetag-timer-preset-settings': JSON.stringify({
      hiddenDurationMinutes: [],
      pomodoro: { defaultId: 'extended', hiddenIds: [] },
      deadline: { defaultId: '1d', hiddenIds: [] },
    }),
    'timetag-notification-preferences': JSON.stringify({
      alerts: {
        'timer-ended': { visual: true, sound: true, system: false },
        'pomodoro-break-ended': { visual: true, sound: true, system: false },
        'reminder-due': { visual: true, sound: true, system: false },
      },
      focusMode: false,
    }),
    'timetag-language': 'en',
    // These defaults deliberately stay raw storage values: both are owned by
    // their settings surfaces and must survive a portable restore unchanged.
    'timetag-week-start': 'sunday',
    'timetag-new-task-default-mode': 'pomodoro',
  };
}

function audio() {
  return {
    version: 1,
    preferences: {
      version: 1,
      muted: false,
      volume: 65,
      selections: {
        'timer-ended': { kind: 'local', id: 'shared-sound' },
        'pomodoro-break-ended': { kind: 'local', id: 'shared-sound' },
        'reminder-due': { kind: 'builtin', id: 'tap' },
      },
      localSounds: [
        { id: 'shared-sound', name: 'Shared.mp3' },
        { id: 'unassigned-sound', name: 'Keep me.mp3' },
      ],
    },
    assets: [
      { id: 'shared-sound', name: 'Shared.mp3', mime: 'audio/mpeg', bytesBase64: MP3_BASE64, sha256: MP3_SHA256 },
      { id: 'unassigned-sound', name: 'Keep me.mp3', mime: 'audio/mpeg', bytesBase64: MP3_BASE64, sha256: MP3_SHA256 },
    ],
  };
}

function backup() {
  return {
    schemaVersion: 2,
    createdAt: AT,
    planner: {
      tasks: {
        tasks: [task('running', 'active'), task('done', 'done'), task('archived', 'archived')],
        reminders: [
          {
            id: 'linked', taskId: 'running', enabled: true, kind: 'scheduled',
            schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
            state: 'active',
          },
          {
            id: 'standalone', enabled: true, kind: 'scheduled',
            schedule: { cadence: 'once', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
            state: 'already-delivered',
          },
          { id: 'removed-history', taskId: 'removed', detached: true, enabled: false, kind: 'legacy-marker', markerId: 'old', state: 'cancelled' },
        ],
        todos: [
          { id: 'open-todo', title: 'Open checklist item', createdAt: AT, updatedAt: AT, completedAt: null },
          { id: 'done-todo', title: 'Completed checklist item', createdAt: AT, updatedAt: AT, completedAt: AT },
        ],
      },
      workspaces: [],
      timerRuntime: 'multiple',
      preferences: preferences(),
    },
    audio: audio(),
  };
}

function backupWithoutLocalAudio() {
  const candidate = backup();
  candidate.audio.preferences = {
    version: 1,
    muted: false,
    volume: 65,
    selections: {
      'timer-ended': { kind: 'builtin', id: 'chime' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
      'reminder-due': { kind: 'builtin', id: 'tap' },
    },
    localSounds: [],
  };
  candidate.audio.assets = [];
  return candidate;
}

function installIsolatedRestorePlatform({ failSetItem, initialValues = {} } = {}) {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const values = new Map(Object.entries(initialValues));
  const storage = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => {
      if (failSetItem?.(String(key), String(value))) throw new Error(`forced storage failure for ${key}`);
      values.set(String(key), String(value));
    },
    removeItem: (key) => values.delete(key),
  };
  const request = (result) => {
    const value = { result, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => value.onsuccess?.());
    return value;
  };
  const database = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => {},
    close: () => {},
    transaction: () => {
      const transaction = { error: null, oncomplete: null, onabort: null, onerror: null };
      const store = {
        getAllKeys: () => request([]),
        getAll: () => request([]),
        delete: () => {},
        put: () => {},
      };
      transaction.objectStore = () => store;
      setImmediate(() => transaction.oncomplete?.());
      return transaction;
    },
  };
  const indexedDB = {
    open: () => {
      const openRequest = { result: database, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => openRequest.onsuccess?.());
      return openRequest;
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage, indexedDB, dispatchEvent: () => true },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, callback) => callback() } },
  });
  return {
    storage,
    values,
    restore() {
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow);
      else delete globalThis.window;
      if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
      else delete globalThis.navigator;
    },
  };
}

function installPlannerStorageEventPlatform(initialValues = {}) {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const values = new Map(Object.entries(initialValues));
  let failActivePointerRead = false;
  const storage = {
    getItem(key) {
      if (failActivePointerRead && key === 'timetag-planner-active-generation')
        throw new Error('forced active pointer read failure');
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) { values.set(String(key), String(value)); },
    removeItem(key) { values.delete(String(key)); },
  };
  const events = new EventTarget();
  const browserWindow = {
    localStorage: storage,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browserWindow });

  return {
    storage,
    failActivePointerRead(value) { failActivePointerRead = value; },
    dispatchStorage(key, newValue = null) {
      const event = new Event('storage');
      Object.defineProperties(event, {
        key: { value: key },
        newValue: { value: newValue },
        storageArea: { value: storage },
      });
      browserWindow.dispatchEvent(event);
    },
    restore() {
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow);
      else delete globalThis.window;
    },
  };
}

async function expectRejected(candidate, reason) {
  const before = structuredClone(candidate);
  const result = await validatePortableBackup(candidate);
  assert.deepEqual(result, { ok: false, reason }, `must reject ${reason}`);
  assert.deepEqual(candidate, before, 'validation must never mutate the candidate');
}

test('portable backup accepts full planner data and one shared MP3 plus an unassigned registered MP3', async () => {
  const candidate = backup();
  const result = await validatePortableBackup(candidate);

  assert.ok(result.ok, `expected valid full backup, got ${JSON.stringify(result)}`);
  assert.equal(result.summary.tasks.active, 1);
  assert.deepEqual(result.summary.todos, { open: 1, completed: 1 }, 'v2 backup summary distinguishes the indefinite completed checklist history');
  assert.equal(result.summary.tasks.done, 1);
  assert.equal(result.summary.tasks.archived, 1);
  assert.deepEqual(result.summary.reminders, { linked: 2, standalone: 1 });
  assert.deepEqual(result.summary.audio, { assets: 2, assignments: 2 });
  assert.equal(result.backup.audio.assets.filter((asset) => asset.id === 'shared-sound').length, 1, 'one asset backs both local selections');
  assert.ok(result.backup.audio.assets.some((asset) => asset.id === 'unassigned-sound'), 'registered but unassigned audio is portable');
  assert.deepEqual(getPortableBackupSummary(result.backup), result.summary, 'summary describes the accepted canonical value');
});

test('v1 portable backups remain importable without todos, while v2 requires a complete todos collection', async () => {
  const legacy = backup();
  legacy.schemaVersion = 1;
  delete legacy.planner.tasks.todos;
  const acceptedLegacy = await validatePortableBackup(legacy);
  assert.ok(acceptedLegacy.ok, `a v1 planner snapshot without todos remains supported: ${JSON.stringify(acceptedLegacy)}`);
  assert.deepEqual(acceptedLegacy.summary.todos, { open: 0, completed: 0 }, 'legacy import reports an explicit checklist-loss warning count');

  const invalidCurrent = backup();
  delete invalidCurrent.planner.tasks.todos;
  await expectRejected(invalidCurrent, 'invalid-tasks');

  const malformedCurrent = backup();
  malformedCurrent.planner.tasks.todos = [{
    id: 'malformed-todo',
    title: 'Malformed current todo',
    createdAt: AT,
    updatedAt: AT,
    completedAt: 'not-an-iso-date',
  }];
  await expectRejected(malformedCurrent, 'invalid-tasks');
});

test('portable backup rejects foreign fields, narrow/internal roots, and duplicate identities before restore', async () => {
  const foreignRoot = backup();
  foreignRoot.account = { token: 'must-not-transfer' };
  await expectRejected(foreignRoot, 'invalid-root');

  const foreignTask = backup();
  foreignTask.planner.tasks.tasks[0].unknown = 'opaque internal value';
  await expectRejected(foreignTask, 'invalid-tasks');

  const internalSnapshot = backup();
  internalSnapshot.planner.tasks = { formatVersion: 1, tasks: [], reminders: [] };
  await expectRejected(internalSnapshot, 'invalid-tasks');

  const duplicateReminder = backup();
  duplicateReminder.planner.tasks.reminders.push(structuredClone(duplicateReminder.planner.tasks.reminders[0]));
  await expectRejected(duplicateReminder, 'invalid-tasks');
});

test('portable backup rejects unsafe reminder transport data and broken task lifecycle relations', async () => {
  const remoteField = backup();
  remoteField.planner.tasks.reminders[0].scheduleId = 'remote-schedule';
  await expectRejected(remoteField, 'invalid-tasks');

  const missingActiveTask = backup();
  missingActiveTask.planner.tasks.reminders[0].taskId = 'no-longer-present';
  await expectRejected(missingActiveTask, 'invalid-tasks');

  const malformedSchedule = backup();
  malformedSchedule.planner.tasks.reminders[0].schedule.timeZone = 'not/a-zone';
  await expectRejected(malformedSchedule, 'invalid-tasks');

  const detachedPending = backup();
  detachedPending.planner.tasks.reminders[2].state = 'pending';
  await expectRejected(detachedPending, 'invalid-tasks');
});

test('portable backup rejects preference data current settings owners cannot author', async () => {
  const unexpectedNestedMode = backup();
  unexpectedNestedMode.planner.preferences['timetag-timer-mode-preferences'] = JSON.stringify({
    durationAllowOverdue: false,
    deadlineAllowOverdue: true,
    pomodoro: {
      cycles: 4,
      workDurationMin: 25,
      shortBreakMin: 5,
      longBreakMin: 15,
      autoStartBreakAfterFocus: true,
      autoStartFocusAfterBreak: true,
      injected: 'not-a-setting',
    },
  });
  await expectRejected(unexpectedNestedMode, 'invalid-preferences');

  const unexpectedNestedPreset = backup();
  unexpectedNestedPreset.planner.preferences['timetag-timer-preset-settings'] = JSON.stringify({
    hiddenDurationMinutes: [],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [], remotePresetId: 'forbidden' },
  });
  await expectRejected(unexpectedNestedPreset, 'invalid-preferences');
});

test('portable backup carries the regional-week and new-task defaults, accepts both predecessor shapes, and rejects partial or invalid modern settings', async () => {
  const current = preferences();
  assert.deepEqual(normalizePlannerPreferences(current), current, 'a current complete preference snapshot retains the saved Sunday week start and Pomodoro composer default');

  const preLanguage = preferences();
  delete preLanguage['timetag-language'];
  delete preLanguage['timetag-week-start'];
  delete preLanguage['timetag-new-task-default-mode'];
  const normalizedPreLanguage = normalizePlannerPreferences(preLanguage);
  assert.ok(normalizedPreLanguage, 'the historical nine-key shape without interface language remains importable');
  assert.equal(normalizedPreLanguage['timetag-week-start'], null, 'a pre-language backup maps missing week start to the owner default');
  assert.equal(normalizedPreLanguage['timetag-new-task-default-mode'], null, 'a pre-language backup maps missing composer mode to Timer');

  const languageEra = preferences();
  delete languageEra['timetag-week-start'];
  delete languageEra['timetag-new-task-default-mode'];
  const normalizedLanguageEra = normalizePlannerPreferences(languageEra);
  assert.ok(normalizedLanguageEra, 'the ten-key language-era shape remains importable');
  assert.equal(normalizedLanguageEra['timetag-week-start'], null);
  assert.equal(normalizedLanguageEra['timetag-new-task-default-mode'], null);

  const partialModern = preferences();
  delete partialModern['timetag-new-task-default-mode'];
  assert.equal(normalizePlannerPreferences(partialModern), null, 'a modern snapshot cannot omit just one coupled newly introduced preference');

  const invalidWeekStart = preferences();
  invalidWeekStart['timetag-week-start'] = 'saturday';
  assert.equal(normalizePlannerPreferences(invalidWeekStart), null, 'only Monday or Sunday can be restored as a first-weekday preference');

  const invalidMode = preferences();
  invalidMode['timetag-new-task-default-mode'] = 'reminder';
  assert.equal(normalizePlannerPreferences(invalidMode), null, 'only Timer, Pomodoro, or Deadline can be restored as a new-task mode');

  const foreign = preferences();
  foreign['timetag-regional-zone'] = 'UTC';
  assert.equal(normalizePlannerPreferences(foreign), null, 'portable snapshots still reject an unowned regional preference key');
});

test('legacy backup without a saved default duration restores its historical 25-minute default before validating visible presets', () => {
  const legacyPreferences = preferences();
  delete legacyPreferences['timetag-language'];
  delete legacyPreferences['timetag-week-start'];
  delete legacyPreferences['timetag-new-task-default-mode'];
  legacyPreferences['timetag-default-duration-minutes'] = null;
  legacyPreferences['timetag-timer-preset-settings'] = JSON.stringify({
    hiddenDurationMinutes: [30],
    customDurationPresets: [],
    hiddenCustomDurationIds: [],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  });

  const normalized = normalizePlannerPreferences(legacyPreferences);
  assert.ok(normalized, 'a backup made before the 30-minute default remains portable');
  assert.equal(
    normalized['timetag-default-duration-minutes'],
    '25',
    'the legacy implicit default is materialized before the current preset rules are applied',
  );
  assert.deepEqual(
    JSON.parse(normalized['timetag-timer-preset-settings']).hiddenDurationMinutes,
    [30],
    'the user’s historical choice to hide 30 minutes survives the compatibility normalization',
  );
});

test('the public backup producer preserves upgraded 25-minute installations after language is absent or selected later', async () => {
  for (const language of [null, 'ru', 'en']) {
    const platform = installIsolatedRestorePlatform();
    try {
      const upgraded = preferences();
      upgraded['timetag-default-duration-minutes'] = null;
      upgraded['timetag-language'] = language;
      upgraded['timetag-timer-preset-settings'] = JSON.stringify({
        hiddenDurationMinutes: [30],
        customDurationPresets: [],
        hiddenCustomDurationIds: [],
        pomodoro: { defaultId: 'extended', hiddenIds: [] },
        deadline: { defaultId: '1d', hiddenIds: [] },
      });
      for (const [key, value] of Object.entries(upgraded)) {
        if (value !== null) platform.storage.setItem(key, value);
      }

      const exported = await createPortableBackup();
      assert.equal(
        exported.backup.planner.preferences['timetag-default-duration-minutes'],
        '25',
        `a pre-language installation with language ${language ?? 'unset'} keeps its historical timer default`,
      );
      assert.equal(
        exported.backup.planner.preferences['timetag-language'],
        language,
        'the exported preference retains the user’s chosen interface language when one exists',
      );
      assert.deepEqual(
        JSON.parse(exported.backup.planner.preferences['timetag-timer-preset-settings']).hiddenDurationMinutes,
        [30],
        'the historical visibility choice remains valid against the historical default',
      );

      const restored = await replacePortableBackup(exported.backup, captureRestoreExpectation());
      assert.equal(restored.ok, true, 'the producer output can pass the public restore boundary');
    } finally {
      platform.restore();
    }
  }
});

test('current malformed preferences remain nonportable while a fresh missing duration keeps the 30-minute default', async () => {
  const hiddenThirty = JSON.stringify({
    hiddenDurationMinutes: [30],
    customDurationPresets: [],
    hiddenCustomDurationIds: [],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  });

  const importedMalformed = backup();
  importedMalformed.planner.preferences['timetag-default-duration-minutes'] = null;
  importedMalformed.planner.preferences['timetag-language'] = null;
  importedMalformed.planner.preferences['timetag-timer-preset-settings'] = hiddenThirty;
  await expectRejected(importedMalformed, 'invalid-preferences');

  const malformedPlatform = installIsolatedRestorePlatform();
  try {
    const currentMalformed = preferences();
    currentMalformed['timetag-default-duration-minutes'] = '30';
    currentMalformed['timetag-timer-preset-settings'] = hiddenThirty;
    for (const [key, value] of Object.entries(currentMalformed)) {
      if (value !== null) malformedPlatform.storage.setItem(key, value);
    }
    await assert.rejects(
      createPortableBackup(),
      /Current planner preferences cannot be exported safely/,
      'the export producer must not reinterpret an explicit invalid current duration as a legacy profile',
    );
  } finally {
    malformedPlatform.restore();
  }

  const freshPreferences = preferences();
  freshPreferences['timetag-default-duration-minutes'] = null;
  freshPreferences['timetag-language'] = null;
  freshPreferences['timetag-timer-preset-settings'] = JSON.stringify({
    hiddenDurationMinutes: [],
    customDurationPresets: [],
    hiddenCustomDurationIds: [],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  });
  const fresh = normalizePlannerPreferences(freshPreferences);
  assert.ok(fresh, 'a fresh current preference shape with no saved duration is valid');
  assert.equal(fresh['timetag-default-duration-minutes'], null, 'fresh storage keeps the absence that invokes the current default');
  assert.ok(
    getVisibleDurationPresets(JSON.parse(fresh['timetag-timer-preset-settings']), 30).some((preset) => preset.minutes === 30),
    'the current missing-duration default remains a visible 30-minute timer',
  );
});

test('portable backup rejects audio that could create dangling or altered assignments', async () => {
  const missingSelectedAsset = backup();
  missingSelectedAsset.audio.assets = missingSelectedAsset.audio.assets.filter((asset) => asset.id !== 'shared-sound');
  await expectRejected(missingSelectedAsset, 'invalid-audio');

  const corruptBytes = backup();
  corruptBytes.audio.assets[0].bytesBase64 = Buffer.from('not an mp3').toString('base64');
  await expectRejected(corruptBytes, 'invalid-audio');

  const headerOnlyBytes = backup();
  headerOnlyBytes.audio.assets[0].bytesBase64 = TRUNCATED_MP3_BYTES.toString('base64');
  headerOnlyBytes.audio.assets[0].sha256 = createHash('sha256').update(TRUNCATED_MP3_BYTES).digest('hex');
  await expectRejected(headerOnlyBytes, 'invalid-audio');

  const wrongChecksum = backup();
  wrongChecksum.audio.assets[0].sha256 = '0'.repeat(64);
  await expectRejected(wrongChecksum, 'invalid-audio');

  const duplicateAsset = backup();
  duplicateAsset.audio.assets.push(structuredClone(duplicateAsset.audio.assets[0]));
  await expectRejected(duplicateAsset, 'invalid-audio');
});

function pendingReminder(id, taskId, pendingOperation, enabled = true) {
  return {
    id,
    taskId,
    enabled,
    kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
    remote: {
      state: 'pending',
      pendingOperation,
      idempotencyKey: `key-${id}`,
      intentSequence: 1,
      issuedAt: AT,
    },
  };
}

test('portable reminder projection removes pending transport commands while preserving local intent and deletion history', async () => {
  const tasks = [task('running', 'active'), task('done', 'done')];
  const source = [
    pendingReminder('create', 'running', 'create'),
    pendingReminder('update', 'running', 'update'),
    pendingReminder('reopen', 'running', 'task-reopen'),
    pendingReminder('undo', 'running', 'task-undo-delete'),
    pendingReminder('cancel', 'running', 'cancel'),
    pendingReminder('done', 'done', 'task-done'),
    pendingReminder('deleted', 'removed-task', 'task-delete'),
  ];
  assert.ok(
    decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(tasks, source))),
    'control: pending records include the normal internal command metadata',
  );
  const portable = createPortableTaskSnapshot(tasks, source);
  const byId = new Map(portable.reminders.map((reminder) => [reminder.id, reminder]));

  for (const id of ['create', 'update', 'reopen', 'undo']) {
    assert.deepEqual(byId.get(id), {
      id,
      taskId: 'running',
      enabled: true,
      kind: 'scheduled',
      schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
      state: 'active',
    });
  }
  for (const id of ['cancel']) {
    assert.equal(byId.get(id).state, 'cancelled');
    assert.equal(byId.get(id).enabled, false);
    assert.equal('pendingOperation' in byId.get(id), false);
  }
  assert.deepEqual(byId.get('done'), {
    id: 'done',
    taskId: 'done',
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
    state: 'cancelled',
  }, 'done stays locally inactive while retaining the enabled flag required to reopen');
  const restored = restorePortableTaskSnapshot(portable);
  const importedDone = restored.reminders.find((reminder) => reminder.id === 'done');
  const emulator = createReminderContractEmulator({ initial: [importedDone], now: () => AT });
  const reopened = await emulator.execute(createReminderCommand(importedDone, 'task-reopen', AT, 'reopen-after-import'));
  assert.equal(reopened.kind, 'success', 'the actual reminder contract can resume imported done-task intent');
  assert.equal(reopened.reminder.enabled, true);
  assert.equal(reopened.reminder.remote.state, 'active', 'the contract reactivates the imported inactive schedule only after reopen');
  assert.deepEqual(byId.get('deleted'), {
    id: 'deleted',
    taskId: 'removed-task',
    detached: true,
    enabled: false,
    kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: AT },
    state: 'cancelled',
  });
  assert.equal(portable.reminders.some((reminder) => reminder.state === 'pending'), false);
});

test('portable reminder decoder rejects transport state and nested or typed schedule smuggling', () => {
  const pending = backup().planner.tasks;
  pending.reminders[0].state = 'pending';
  assert.equal(decodePortableTaskSnapshot(pending), null, 'portable import cannot revive a pending transport command');

  const unknownScheduleField = backup().planner.tasks;
  unknownScheduleField.reminders[0].schedule.transportScheduleId = 'foreign';
  assert.equal(decodePortableTaskSnapshot(unknownScheduleField), null, 'portable schedules have an exact schema');

  const numericTaskId = backup().planner.tasks;
  numericTaskId.reminders[2].taskId = 42;
  numericTaskId.reminders[2].detached = true;
  assert.equal(decodePortableTaskSnapshot(numericTaskId), null, 'detached history still requires a string task identity');
});

test('accepted portable reminders restore into the actual task-storage decoder', () => {
  const portable = backup().planner.tasks;
  const restored = restorePortableTaskSnapshot(portable);
  assert.ok(restored, 'valid portable reminders produce a persisted snapshot');

  const decoded = decodeTaskStorage(JSON.stringify(restored));
  assert.ok(decoded, 'the generated storage snapshot passes the application decoder');
  assert.deepEqual(decoded.reminders.map((reminder) => reminder.id), ['linked', 'removed-history', 'standalone']);
  assert.equal(decoded.reminders.find((reminder) => reminder.id === 'removed-history').remote.state, 'cancelled');
  assert.equal(decoded.tasks.find((candidate) => candidate.id === 'running').reminders.length, 1);
});

test('an old imported once schedule has no local observation after the import cutoff', () => {
  const record = {
    id: 'old-once',
    taskId: 'running',
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:00:00.000Z' },
    remote: { state: 'active' },
  };
  assert.equal(getReminderObservation(record, [task('running', 'active')], AT), null);
});

test('a legacy pointerless restore retires its null predecessor and permits the next restore', async () => {
  const platform = installIsolatedRestorePlatform();
  try {
    const first = await replacePortableBackup(backupWithoutLocalAudio(), captureRestoreExpectation());
    assert.equal(first.ok, true, 'the pointerless legacy store accepts its first complete replacement');
    assert.equal(platform.storage.getItem(PLANNER_RESTORE_JOURNAL_KEY), null, 'a null predecessor is settled, not left blocking future restores');
    assert.equal(getActivePlannerGenerationStrict(), first.generation, 'the first restore publishes its generation');

    const second = await replacePortableBackup(backupWithoutLocalAudio(), captureRestoreExpectation());
    assert.equal(second.ok, true, 'a later restore is not blocked by the retired null generation');
    assert.notEqual(second.generation, first.generation, 'the later restore publishes a fresh immutable generation');
    assert.equal(platform.storage.getItem(PLANNER_RESTORE_JOURNAL_KEY), null, 'the second completed restore also leaves no blocking journal');
  } finally {
    platform.restore();
  }
});

test('a failed legacy shared-preferences write restores both linked raw values', async () => {
  const defaultDurationKey = 'timetag-default-duration-minutes';
  const presetSettingsKey = 'timetag-timer-preset-settings';
  let failed = false;
  const platform = installIsolatedRestorePlatform({
    failSetItem(key, value) {
      if (key !== presetSettingsKey || value !== '{"defaultId":"50"}' || failed) return false;
      failed = true;
      return true;
    },
  });
  try {
    platform.storage.setItem(defaultDurationKey, '25');
    platform.storage.setItem(presetSettingsKey, '{"defaultId":"25"}');

    await assert.rejects(
      writePlannerValues({
        [defaultDurationKey]: '50',
        [presetSettingsKey]: '{"defaultId":"50"}',
      }),
      /forced storage failure/,
    );
    assert.equal(platform.storage.getItem(defaultDurationKey), '25', 'the first linked preference is rolled back');
    assert.equal(platform.storage.getItem(presetSettingsKey), '{"defaultId":"25"}', 'the failed linked preference retains its original raw value');
  } finally {
    platform.restore();
  }
});

test('planner storage subscribers surface a real replacement once without treating pointer-read failure or clear as a replacement', () => {
  const pointerKey = 'timetag-planner-active-generation';
  const platform = installPlannerStorageEventPlatform({ [pointerKey]: 'generation-a' });
  const changes = [];
  const unsubscribe = onPlannerStorageChange((change) => changes.push(change));
  try {
    platform.failActivePointerRead(true);
    platform.dispatchStorage(pointerKey, 'generation-a');
    assert.equal(changes.some((change) => change.activated), false, 'an unreadable pointer must not impersonate a replacement');

    platform.failActivePointerRead(false);
    platform.storage.setItem(pointerKey, 'generation-b');
    platform.dispatchStorage('unrelated-preference', 'changed');
    assert.deepEqual(changes.at(-1), {
      keys: [],
      generation: 'generation-b',
      activated: true,
    }, 'the first event after an observed pointer replacement must notify every subscriber');

    platform.dispatchStorage(pointerKey, 'generation-b');
    assert.equal(
      changes.filter((change) => change.activated).length,
      1,
      'the later pointer event for the same replacement cannot reset consumers twice',
    );

    platform.dispatchStorage(null);
    assert.deepEqual(changes.at(-1), {
      keys: [],
      generation: 'generation-b',
    }, 'an ordinary storage clear remains a peer event after the replacement is already observed');
  } finally {
    unsubscribe();
    platform.restore();
  }
});

test('a valid explicit restore replaces malformed current task bytes only with an unchanged-byte CAS and preserves those bytes for recovery', async () => {
  const corruptRaw = '{"formatVersion":2,"tasks":"not-an-array"}';
  const platform = installIsolatedRestorePlatform({ initialValues: { 'timetag-tasks': corruptRaw } });
  try {
    const expected = captureRestoreExpectation();
    platform.storage.setItem('timetag-tasks', '{"formatVersion":2,"tasks":"changed-by-peer"}');
    assert.deepEqual(
      await replacePortableBackup(backupWithoutLocalAudio(), expected),
      { ok: false, reason: 'conflict' },
      'a restore confirmation captured against corrupt bytes must not replace different bytes written by a peer',
    );
    assert.equal(platform.storage.getItem('timetag-tasks'), '{"formatVersion":2,"tasks":"changed-by-peer"}', 'the peer bytes remain authoritative after the failed CAS');

    const freshExpected = captureRestoreExpectation();
    const restored = await replacePortableBackup(backupWithoutLocalAudio(), freshExpected);
    assert.equal(restored.ok, true, 'a user-confirmed valid backup can recover a stable malformed active snapshot');
    assert.equal(JSON.parse(readPlannerValueStrict('timetag-tasks')).formatVersion, 2, 'the restored active pointer-scoped payload is current and valid');
    assert.ok(
      [...platform.values.entries()].some(([key, value]) => key.startsWith('timetag-tasks-recovery-') && value === '{"formatVersion":2,"tasks":"changed-by-peer"}'),
      'the exact malformed predecessor bytes are retained for an explicit recovery path before replacement',
    );
  } finally {
    platform.restore();
  }
});
