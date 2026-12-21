const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const contractPath = path.join(appRoot, 'src', 'domain', 'reminder.contract.ts');
const persistencePath = path.join(appRoot, 'src', 'store', 'task.persistence.ts');
const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const pipelinePath = path.join(appRoot, 'src', 'domain', 'task.pipeline.ts');
const {
  applyReminderCommandResult,
  createReminderCommand,
  createReminderContractEmulator,
} = loadTypeScriptModule(contractPath);
const { canonicalTaskSnapshot, decodeTaskStorage } = loadTypeScriptModule(persistencePath);
const { applyPipeline } = loadTypeScriptModule(pipelinePath);
const { taskReducer } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer };\n` : source;
  },
});

const NOW = '2026-12-08T12:00:00.000Z';
const FUTURE = '2026-12-08T12:15:00.000Z';

function scheduled(id, overrides = {}) {
  return {
    id,
    taskId: 'task-a',
    enabled: true,
    kind: 'scheduled',
    schedule: {
      cadence: 'once',
      localDate: '2026-12-08',
      localTime: '12:15',
      timeZone: 'UTC',
      nextOccurrenceAt: FUTURE,
    },
    remote: { state: 'active', scheduleId: `schedule-${id}`, version: 3 },
    ...overrides,
  };
}

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 600,
    originalDurationSec: 600,
    timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function command(operation, reminderId, overrides = {}) {
  return {
    operation,
    reminderId,
    taskId: 'task-a',
    scheduleId: `schedule-${reminderId}`,
    expectedVersion: 3,
    occurrenceId: `occurrence-${reminderId}`,
    idempotencyKey: `${operation}:${reminderId}:${overrides.suffix ?? 'one'}`,
    issuedAt: NOW,
    ...overrides,
  };
}

function byId(emulator, id) {
  const found = emulator.snapshot().find((record) => record.id === id);
  assert.ok(found, `fixture must expose ${id}`);
  return found;
}

function stateWith(tasks, reminders = []) {
  return {
    tasks,
    reminders,
    workspace: 'all',
    searchQuery: '',
    selectedIds: new Set(),
    visibleTaskCount: 10,
    undoGeneration: 0,
    lifecyclePointers: new Map(),
    nextLifecycleToken: 0,
    viewTarget: null,
    workspaceEntries: [{ id: 'work', label: 'Work' }, { id: 'home', label: 'Home' }],
    timerRuntime: 'multiple',
    filter: {
      status: 'active',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'createdAt', direction: 'desc' },
  };
}

test('raw Task[] migration retains historical markers but makes them non-deliverable canonical records', () => {
  const decoded = decodeTaskStorage(JSON.stringify([
    task('legacy-task', { reminders: [{ id: 'old-on', enabled: true }, { id: 'old-off', enabled: false }] }),
  ]));

  assert.ok(decoded);
  assert.equal(decoded.migrated, true);
  assert.deepEqual(decoded.tasks[0].reminders, [{ id: 'old-on', enabled: true }, { id: 'old-off', enabled: false }]);
  assert.equal(decoded.reminders.length, 2);
  assert.ok(decoded.reminders.every((record) => record.kind === 'legacy-marker'));
  assert.ok(decoded.reminders.every((record) => record.remote.state !== 'active'), 'legacy markers must not become schedulable delivery work');
  assert.equal(new Set(decoded.reminders.map((record) => record.id)).size, 2, 'duplicate old marker labels retain distinct migration identities');
});

test('versioned snapshots round-trip canonical reminders and rebuild task projection without trusting a stale embedded projection', () => {
  const linked = scheduled('linked');
  const standalone = scheduled('standalone', { taskId: undefined });
  const original = task('task-a', { reminders: [{ id: 'stale-projection', enabled: true }] });
  const persisted = { formatVersion: 1, tasks: [original], reminders: [linked, standalone] };
  const canonical = canonicalTaskSnapshot([original], [linked, standalone]);
  const decoded = decodeTaskStorage(JSON.stringify(persisted));

  assert.ok(decoded);
  assert.equal(decoded.migrated, true, 'stale task markers are rewritten from the canonical reminder collection');
  assert.deepEqual(decoded.tasks[0].reminders, [{ id: 'linked', enabled: true }]);
  assert.deepEqual(decoded.reminders.map((record) => record.id), ['linked', 'standalone']);
  assert.equal(
    JSON.stringify(canonicalTaskSnapshot(decoded.tasks, decoded.reminders)),
    JSON.stringify(canonical),
    'reload preserves the JSON-persisted canonical record exactly',
  );
  const cleanV1 = { formatVersion: 1, tasks: decoded.tasks, reminders: decoded.reminders };
  const migratedV1 = decodeTaskStorage(JSON.stringify(cleanV1));
  assert.ok(migratedV1);
  assert.equal(migratedV1.migrated, true, 'a clean v1 reminder envelope migrates to the current format');
  assert.deepEqual(migratedV1.tasks, decoded.tasks, 'v1 migration preserves canonical task projections');
  assert.deepEqual(migratedV1.reminders, decoded.reminders, 'v1 migration preserves every valid reminder record');
  assert.deepEqual(migratedV1.todos, [], 'v1 migration introduces no implicit todos');

  assert.equal(canonical.formatVersion, 2, 'canonical snapshots always use the current v2 envelope');
  const cleanV2 = decodeTaskStorage(JSON.stringify(canonical));
  assert.ok(cleanV2);
  assert.equal(cleanV2.migrated, false, 'a clean v2 envelope is not migrated again on reload');
  assert.deepEqual(cleanV2.tasks, decoded.tasks, 'v2 round-trip retains task projections');
  assert.deepEqual(cleanV2.reminders, decoded.reminders, 'v2 round-trip retains reminders');
  assert.deepEqual(cleanV2.todos, [], 'v2 round-trip retains the empty todo collection');
});

test('an older scheduled reminder without a display title remains a valid canonical record', () => {
  const legacyScheduled = canonicalTaskSnapshot([task('task-a')], [scheduled('scheduled-before-title')]);
  assert.equal(Object.hasOwn(legacyScheduled.reminders[0], 'title'), false, 'the fixture represents the pre-title persisted shape');

  const decoded = decodeTaskStorage(JSON.stringify(legacyScheduled));
  assert.ok(decoded, 'a durable record written before reminder titles existed still restores');
  assert.equal(decoded.reminders[0].kind, 'scheduled');
  assert.equal(decoded.reminders[0].title, undefined, 'compatibility preserves the absent field rather than manufacturing user text');
});

test('decoder rejects malformed or internally inconsistent reminder envelopes rather than partially loading them', () => {
  const valid = canonicalTaskSnapshot([task('task-a')], [scheduled('linked')]);
  const malformedSchedule = structuredClone(valid);
  malformedSchedule.reminders[0].schedule.timeZone = 'not/a-time-zone';
  const duplicateRecord = structuredClone(valid);
  duplicateRecord.reminders.push(structuredClone(duplicateRecord.reminders[0]));
  const wrongFormat = { ...valid, formatVersion: 3 };

  assert.equal(decodeTaskStorage(JSON.stringify(malformedSchedule)), null, 'invalid timezone is never a deliverable schedule');
  assert.equal(decodeTaskStorage(JSON.stringify(duplicateRecord)), null, 'a duplicate canonical id is ambiguous and rejected');
  assert.equal(decodeTaskStorage(JSON.stringify(wrongFormat)), null, 'unknown format versions are not guessed');
});

test('decoder rejects invalid wall-clock fields and a next instant inconsistent with its declared local schedule', () => {
  const valid = canonicalTaskSnapshot([task('task-a')], [scheduled('linked')]);
  const invalidWallTime = structuredClone(valid);
  invalidWallTime.reminders[0].schedule.localDate = '2026-02-30';
  invalidWallTime.reminders[0].schedule.localTime = '25:75';
  const inconsistentInstant = structuredClone(valid);
  inconsistentInstant.reminders[0].schedule = {
    cadence: 'daily', localDate: '2026-03-09', localTime: '09:00', timeZone: 'America/New_York',
    nextOccurrenceAt: '2026-03-09T14:00:00.000Z',
  };

  assert.equal(decodeTaskStorage(JSON.stringify(invalidWallTime)), null, 'invalid local calendar/time fields cannot enter persisted scheduling');
  assert.equal(decodeTaskStorage(JSON.stringify(inconsistentInstant)), null, 'a persisted UTC instant must represent the declared local wall clock');
});

test('decoder rejects malformed remote identities and incomplete pending intents while accepting a complete valid v1 pending control', () => {
  const validPending = canonicalTaskSnapshot([task('task-a')], [scheduled('pending-control', {
    remote: {
      state: 'pending', scheduleId: 'schedule-pending-control', version: 3,
      occurrenceId: 'occurrence-pending-control', pendingOperation: 'update',
      idempotencyKey: 'update:pending-control:3:1', intentSequence: 1, issuedAt: NOW,
    },
  })]);
  const malformed = [
    ['numeric schedule ID', (snapshot) => { snapshot.reminders[0].remote.scheduleId = 7; }],
    ['numeric occurrence ID', (snapshot) => { snapshot.reminders[0].remote.occurrenceId = 7; }],
    ['numeric idempotency key', (snapshot) => { snapshot.reminders[0].remote.idempotencyKey = 7; }],
    ['non-integer version', (snapshot) => { snapshot.reminders[0].remote.version = 3.5; }],
    ['unknown pending operation', (snapshot) => { snapshot.reminders[0].remote.pendingOperation = 'replay'; }],
    ['missing pending idempotency key', (snapshot) => { delete snapshot.reminders[0].remote.idempotencyKey; }],
    ['missing pending issued time', (snapshot) => { delete snapshot.reminders[0].remote.issuedAt; }],
    ['missing pending sequence', (snapshot) => { delete snapshot.reminders[0].remote.intentSequence; }],
  ];

  assert.ok(decodeTaskStorage(JSON.stringify(validPending)), 'a complete current pending intent remains a valid v1 record');
  for (const [name, corrupt] of malformed) {
    const snapshot = structuredClone(validPending);
    corrupt(snapshot);
    assert.equal(decodeTaskStorage(JSON.stringify(snapshot)), null, `${name} cannot enter the durable command-retry boundary`);
  }
});

test('reminder command replay is idempotent and a stale version is refused without overwriting the server record', async () => {
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [scheduled('linked')] });
  const first = await emulator.execute(command('cancel', 'linked'));
  const replay = await emulator.execute(command('cancel', 'linked'));
  const reusedKeyForDifferentRequest = await emulator.execute(command('task-reopen', 'linked', {
    expectedVersion: 4,
    idempotencyKey: 'cancel:linked:one',
  }));
  const stale = await emulator.execute(command('task-reopen', 'linked', {
    expectedVersion: 3,
    suffix: 'stale-reopen',
  }));

  assert.equal(first.kind, 'success');
  assert.equal(first.reminder.remote.state, 'cancelled');
  assert.equal(first.reminder.remote.version, 4);
  assert.deepEqual(replay, first, 'retry with the same idempotency key must not create a second schedule mutation');
  assert.deepEqual(reusedKeyForDifferentRequest, { kind: 'rejected', code: 'idempotency_key_reused' }, 'a key reused with a different request cannot smuggle a second mutation');
  assert.equal(byId(emulator, 'linked').remote.state, 'cancelled', 'the rejected reused key leaves the original receipt state intact');
  assert.equal(stale.kind, 'conflict');
  assert.equal(stale.current.remote.version, 4, 'a stale client receives the current version for recovery');
  assert.equal(byId(emulator, 'linked').remote.state, 'cancelled', 'stale Reopen cannot override a later cancellation');
});

test('pending command receipts apply only to their current intent, preserve retry state, and surface a rejected command as failed', () => {
  const pending = scheduled('pending', {
    remote: {
      state: 'pending', scheduleId: 'schedule-pending', version: 9,
      occurrenceId: 'occurrence-pending', pendingOperation: 'task-delete', idempotencyKey: 'intent-new',
    },
  });
  const currentCommand = createReminderCommand(pending, 'task-undo-delete', NOW, 'intent-new');
  const oldCommand = createReminderCommand(pending, 'task-reopen', NOW, 'intent-old');
  const serverCurrent = scheduled('pending', { remote: { state: 'active', scheduleId: 'schedule-pending', version: 10 } });

  assert.deepEqual(currentCommand, {
    operation: 'task-undo-delete', reminderId: 'pending', taskId: 'task-a', scheduleId: 'schedule-pending',
    expectedVersion: 9, occurrenceId: 'occurrence-pending', idempotencyKey: 'intent-new', issuedAt: NOW,
  }, 'the command carries identity, version, occurrence and idempotency inputs for a server receipt');
  assert.strictEqual(
    applyReminderCommandResult(pending, oldCommand, { kind: 'success', reminder: serverCurrent }),
    pending,
    'a late Reopen receipt cannot overwrite a newer pending Delete intent',
  );
  assert.strictEqual(
    applyReminderCommandResult(pending, currentCommand, { kind: 'retryable', code: 'offline' }),
    pending,
    'a retryable transport result preserves the pending intent for recovery after reload',
  );
  assert.deepEqual(
    applyReminderCommandResult(pending, currentCommand, { kind: 'success', reminder: serverCurrent }),
    serverCurrent,
    'the matching acknowledgement advances to the server-authoritative version',
  );
  const failed = applyReminderCommandResult(pending, currentCommand, { kind: 'rejected', code: 'expired_schedule' });
  assert.equal(failed.remote.state, 'failed');
  assert.equal(failed.remote.pendingOperation, undefined);
});

test('create and update carry the schedule draft and owner, then acknowledge the exact created or updated canonical record', async () => {
  const emulator = createReminderContractEmulator({ now: () => NOW });
  const draft = scheduled('draft', {
    remote: { state: 'pending', pendingOperation: 'create', idempotencyKey: 'create-intent' },
  });
  const createCommand = createReminderCommand(draft, 'create', NOW, 'create-intent');
  assert.deepEqual(createCommand.reminder, draft, 'create builder carries the selected pending draft instead of relying on a caller-supplied transport field');
  const created = await emulator.execute(createCommand);

  assert.equal(created.kind, 'success');
  assert.equal(created.reminder.taskId, 'task-a');
  assert.equal(created.reminder.remote.version, 1);
  assert.equal(created.reminder.schedule.cadence, 'once');

  const updateDraft = {
    ...created.reminder,
    schedule: { ...created.reminder.schedule, cadence: 'weekly', localDate: '2026-12-15', nextOccurrenceAt: '2026-12-15T12:15:00.000Z' },
    remote: { ...created.reminder.remote, state: 'pending', pendingOperation: 'update', idempotencyKey: 'update-intent' },
  };
  const updateCommand = createReminderCommand(updateDraft, 'update', NOW, 'update-intent');
  assert.deepEqual(updateCommand.reminder, updateDraft, 'update builder carries the selected canonical schedule draft');
  const updated = await emulator.execute(updateCommand);

  assert.equal(updated.kind, 'success');
  assert.equal(updated.reminder.remote.version, 2);
  assert.deepEqual(updated.reminder.schedule, updateDraft.schedule, 'the server acknowledgement preserves the requested weekly schedule draft');
  const wrongOwner = await emulator.execute({
    operation: 'create', reminderId: 'wrong-owner', reminder: scheduled('wrong-owner'), taskId: 'task-b',
    idempotencyKey: 'wrong-owner', issuedAt: NOW,
  });
  assert.equal(wrongOwner.kind, 'rejected', 'create rejects a command owner inconsistent with its linked reminder');
});

test('daily and weekly restores choose a strictly future occurrence while preserving the New York 09:00 wall clock across spring DST', async () => {
  const newYorkDaily = scheduled('daily', {
    schedule: { cadence: 'daily', localDate: '2026-03-07', localTime: '09:00', timeZone: 'America/New_York', nextOccurrenceAt: '2026-03-07T14:00:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-daily', version: 3 },
  });
  const newYorkWeekly = scheduled('weekly', {
    schedule: { cadence: 'weekly', localDate: '2026-03-02', localTime: '09:00', timeZone: 'America/New_York', nextOccurrenceAt: '2026-03-02T14:00:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-weekly', version: 3 },
  });
  const utcDaily = scheduled('utc-daily', {
    schedule: { cadence: 'daily', localDate: '2026-12-07', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-07T09:00:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-utc-daily', version: 3 },
  });
  const now = '2026-03-08T14:30:00.000Z';
  const dstEmulator = createReminderContractEmulator({ now: () => now, initial: [newYorkDaily, newYorkWeekly] });
  const utcEmulator = createReminderContractEmulator({ now: () => NOW, initial: [utcDaily] });

  const daily = await dstEmulator.execute(command('task-reopen', 'daily', { suffix: 'dst-daily' }));
  const weekly = await dstEmulator.execute(command('task-reopen', 'weekly', { suffix: 'dst-weekly' }));
  const utc = await utcEmulator.execute(command('task-reopen', 'utc-daily', { suffix: 'utc-daily' }));

  assert.equal(daily.kind, 'success');
  assert.equal(daily.nextOccurrenceAt, '2026-03-09T13:00:00.000Z', 'daily recurrence stays at 09:00 after the UTC offset changes');
  assert.equal(weekly.kind, 'success');
  assert.equal(weekly.nextOccurrenceAt, '2026-03-09T13:00:00.000Z', 'weekly recurrence stays at 09:00 after the UTC offset changes');
  assert.equal(utc.kind, 'success');
  assert.equal(utc.nextOccurrenceAt, '2026-12-09T09:00:00.000Z', 'UTC daily cadence advances from a historical occurrence to the first strictly future day');
});

test('task reducer Delete and Undo persist only target task intents, supersede the pending command, and retain unrelated schedules', () => {
  const linked = scheduled('linked');
  const manuallyOff = scheduled('manual-off', { enabled: false, remote: { state: 'cancelled', scheduleId: 'schedule-manual-off', version: 3 } });
  const standalone = scheduled('standalone', { taskId: undefined });
  const other = scheduled('other', { taskId: 'task-b', remote: { state: 'active', scheduleId: 'schedule-other', version: 3 } });
  const before = stateWith([task('task-a'), task('task-b')], [linked, manuallyOff, standalone, other]);
  const deleted = taskReducer(before, { type: 'DELETE_TASK', payload: 'task-a' });
  const restored = taskReducer(deleted, {
    type: 'UNDO_DELETE',
    payload: { records: [{ task: before.tasks[0], order: 0, lifecyclePointer: null }], currentOrders: { 'task-b': 1 }, generation: 0, nowIso: NOW },
  });
  const deletedLinked = deleted.reminders.find((record) => record.id === 'linked');
  const restoredLinked = restored.reminders.find((record) => record.id === 'linked');

  assert.deepEqual(deleted.tasks.map((item) => item.id), ['task-b']);
  assert.equal(deletedLinked.remote.state, 'pending');
  assert.equal(deletedLinked.remote.pendingOperation, 'task-delete');
  assert.ok(deletedLinked.remote.idempotencyKey, 'Delete persists an explicit remote-cancellation intent');
  assert.deepEqual(deleted.reminders.filter((record) => record.id !== 'linked'), [manuallyOff, standalone, other], 'Delete leaves manual-off, standalone, and another task untouched');
  assert.deepEqual(restored.tasks.map((item) => item.id), ['task-a', 'task-b']);
  assert.equal(restoredLinked.remote.state, 'pending');
  assert.equal(restoredLinked.remote.pendingOperation, 'task-undo-delete');
  assert.notEqual(restoredLinked.remote.idempotencyKey, deletedLinked.remote.idempotencyKey, 'Undo supersedes the pending Delete intent');
  const reload = decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(restored.tasks, restored.reminders)));
  assert.ok(reload);
  const serializedById = (records) => Object.fromEntries(records.map((record) => [record.id, JSON.stringify(record)]));
  assert.deepEqual(serializedById(reload.reminders), serializedById(restored.reminders), 'reload retains the pending intent and its identity for an explicit later receipt');
});

test('task reducer bulk Done and bulk Delete issue pending commands only for each selected task-linked future reminder', () => {
  const a = scheduled('a');
  const b = scheduled('b', { taskId: 'task-b', remote: { state: 'active', scheduleId: 'schedule-b', version: 2 } });
  const standalone = scheduled('standalone', { taskId: undefined });
  const manuallyOff = scheduled('off', { enabled: false, remote: { state: 'cancelled', scheduleId: 'schedule-off', version: 3 } });
  const initial = stateWith([task('task-a'), task('task-b'), task('task-c')], [a, b, standalone, manuallyOff]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: ['task-a', 'task-b'], status: 'done', nowIso: NOW } });
  const reopened = taskReducer(done, { type: 'TRANSITION_TASKS', payload: { ids: ['task-a'], status: 'active', nowIso: NOW } });
  const deleting = taskReducer({ ...initial, selectedIds: new Set(['task-a', 'task-b']) }, { type: 'DELETE_SELECTED' });
  const operationById = (state) => Object.fromEntries(state.reminders.map((record) => [record.id, record.remote.pendingOperation]));

  assert.deepEqual(operationById(done), { a: 'task-done', b: 'task-done', standalone: undefined, off: undefined });
  assert.deepEqual(done.tasks.map((item) => [item.id, item.status]), [['task-a', 'done'], ['task-b', 'done'], ['task-c', 'active']]);
  const doneA = done.reminders.find((record) => record.id === 'a');
  const reopenedA = reopened.reminders.find((record) => record.id === 'a');
  assert.equal(reopenedA.remote.pendingOperation, 'task-reopen');
  assert.notEqual(reopenedA.remote.idempotencyKey, doneA.remote.idempotencyKey, 'Reopen supersedes the pending Done intent for its own task only');
  assert.equal(reopened.reminders.find((record) => record.id === 'b').remote.pendingOperation, 'task-done');
  assert.deepEqual(reopened.reminders.filter((record) => ['standalone', 'off'].includes(record.id)), [standalone, manuallyOff]);
  assert.deepEqual(operationById(deleting), { a: 'task-delete', b: 'task-delete', standalone: undefined, off: undefined });
  assert.deepEqual(deleting.tasks.map((item) => item.id), ['task-c']);
});

test('Done or Delete changes only the selected future task reminder; standalone and other-task schedules survive', async () => {
  const selected = scheduled('selected');
  const other = scheduled('other', { taskId: 'task-b', remote: { state: 'active', scheduleId: 'schedule-other', version: 7 } });
  const standalone = scheduled('standalone', { taskId: undefined, remote: { state: 'active', scheduleId: 'schedule-standalone', version: 5 } });
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [selected, other, standalone] });

  const done = await emulator.execute(command('task-done', 'selected'));

  assert.equal(done.kind, 'success');
  assert.equal(byId(emulator, 'selected').remote.state, 'cancelled');
  assert.equal(byId(emulator, 'other').remote.state, 'active');
  assert.equal(byId(emulator, 'standalone').remote.state, 'active');

  const mismatched = await emulator.execute(command('task-delete', 'other', {
    taskId: 'task-a', expectedVersion: 7, suffix: 'wrong-task',
  }));
  assert.equal(mismatched.kind, 'rejected', 'a lifecycle command must not cancel a reminder owned by another task');
  assert.equal(byId(emulator, 'other').remote.state, 'active');
});

test('Undo Delete and Reopen restore only previously active future schedules and never replay disabled, expired, delivered, or legacy markers', async () => {
  const future = scheduled('future');
  const manuallyOff = scheduled('manual-off', {
    enabled: false,
    remote: { state: 'cancelled', scheduleId: 'schedule-manual-off', version: 3 },
  });
  const expired = scheduled('expired', {
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '11:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T11:00:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-expired', version: 3 },
  });
  const delivered = scheduled('delivered', {
    remote: { state: 'already-delivered', scheduleId: 'schedule-delivered', version: 3, occurrenceId: 'delivered-once' },
  });
  const legacy = {
    id: 'legacy-record', markerId: 'legacy-marker', taskId: 'task-a', enabled: true,
    kind: 'legacy-marker', remote: { state: 'active' },
  };
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [future, manuallyOff, expired, delivered, legacy] });

  const deleted = await emulator.execute(command('task-delete', 'future'));
  assert.equal(deleted.kind, 'success');
  const restored = await emulator.execute(command('task-undo-delete', 'future', { expectedVersion: 4, suffix: 'undo' }));
  assert.equal(restored.kind, 'success');
  assert.equal(byId(emulator, 'future').remote.state, 'active', 'Undo restores a formerly active future schedule');

  for (const id of ['manual-off', 'expired', 'delivered', 'legacy-record']) {
    const record = byId(emulator, id);
    const outcome = await emulator.execute(command('task-reopen', id, {
      expectedVersion: record.remote.version,
      suffix: `reopen-${id}`,
    }));
    assert.equal(outcome.kind, 'rejected', `Reopen rejects ${id} instead of resurrecting it`);
  }
  assert.equal(byId(emulator, 'manual-off').remote.state, 'cancelled');
  assert.equal(byId(emulator, 'expired').remote.state, 'cancelled');
  assert.equal(byId(emulator, 'delivered').remote.state, 'already-delivered');
  assert.equal(byId(emulator, 'legacy-record').kind, 'legacy-marker');
});

test('subscription commands require a complete Web Push endpoint and keys, and their replay has no delivery side effect', async () => {
  const emulator = createReminderContractEmulator({ now: () => NOW });
  const valid = {
    operation: 'subscription-register',
    subscription: { endpoint: 'https://push.example.test/subscription/1', keys: { auth: 'auth-key', p256dh: 'p256dh-key' }, expirationTime: null },
    idempotencyKey: 'subscribe:one',
    issuedAt: NOW,
  };
  const accepted = await emulator.execute(valid);
  const replay = await emulator.execute(valid);
  const invalid = await emulator.execute({
    ...valid,
    operation: 'subscription-update',
    subscription: { endpoint: 'https://push.example.test/subscription/2', keys: { auth: '', p256dh: '' } },
    idempotencyKey: 'subscribe:invalid',
  });

  assert.equal(accepted.kind, 'success');
  assert.deepEqual(replay, accepted, 'subscription retry has one stable receipt');
  assert.equal(invalid.kind, 'rejected', 'an incomplete Web Push subscription is not silently accepted');
  assert.deepEqual(emulator.snapshot(), [], 'subscription acknowledgement alone does not fabricate a reminder delivery');
});

test('reducer restores past daily and delivered weekly schedules as durable future intents without reviving one-off or manual-off records', async () => {
  const pastDaily = scheduled('past-daily', {
    schedule: { cadence: 'daily', localDate: '2026-12-07', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-07T09:00:00.000Z' },
    remote: { state: 'active', scheduleId: 'schedule-past-daily', version: 3, occurrenceId: 'occurrence-past-daily' },
  });
  const deliveredWeekly = scheduled('delivered-weekly', {
    schedule: { cadence: 'weekly', localDate: '2026-12-01', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-01T09:00:00.000Z' },
    remote: { state: 'already-delivered', scheduleId: 'schedule-delivered-weekly', version: 4, occurrenceId: 'occurrence-delivered-weekly' },
  });
  const manualOff = scheduled('manual-off-weekly', {
    enabled: false,
    schedule: { ...deliveredWeekly.schedule },
    remote: { state: 'cancelled', scheduleId: 'schedule-manual-off-weekly', version: 2 },
  });
  const expiredOnce = scheduled('expired-once', {
    schedule: { cadence: 'once', localDate: '2026-12-07', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-07T09:00:00.000Z' },
    remote: { state: 'already-delivered', scheduleId: 'schedule-expired-once', version: 2, occurrenceId: 'occurrence-expired-once' },
  });

  const deleted = taskReducer(stateWith([task('task-a')], [pastDaily, manualOff, expiredOnce]), { type: 'DELETE_TASK', payload: 'task-a' });
  const undone = taskReducer(deleted, {
    type: 'UNDO_DELETE',
    payload: { records: [{ task: task('task-a'), order: 0, lifecyclePointer: null }], currentOrders: {}, generation: 0, nowIso: NOW },
  });
  const reopened = taskReducer(
    stateWith([task('task-a', { status: 'done' })], [deliveredWeekly, manualOff, expiredOnce]),
    { type: 'TRANSITION_TASKS', payload: { ids: ['task-a'], status: 'active', nowIso: NOW } },
  );

  const undoDaily = undone.reminders.find((record) => record.id === 'past-daily');
  const reopenWeekly = reopened.reminders.find((record) => record.id === 'delivered-weekly');
  assert.equal(undoDaily.remote.pendingOperation, 'task-undo-delete');
  assert.equal(reopenWeekly.remote.pendingOperation, 'task-reopen');
  assert.equal(undone.reminders.find((record) => record.id === 'manual-off-weekly').remote.state, 'cancelled');
  assert.equal(undone.reminders.find((record) => record.id === 'expired-once').remote.state, 'already-delivered');
  assert.equal(reopened.reminders.find((record) => record.id === 'manual-off-weekly').remote.state, 'cancelled');
  assert.equal(reopened.reminders.find((record) => record.id === 'expired-once').remote.state, 'already-delivered');

  const reload = decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(undone.tasks, undone.reminders)));
  assert.ok(reload, 'pending Undo intent survives a codec reload before retry');
  const reloadedDaily = reload.reminders.find((record) => record.id === 'past-daily');
  const retry = createReminderCommand(reloadedDaily, 'task-undo-delete', reloadedDaily.remote.issuedAt, reloadedDaily.remote.idempotencyKey);
  assert.deepEqual(retry, createReminderCommand(undoDaily, 'task-undo-delete', undoDaily.remote.issuedAt, undoDaily.remote.idempotencyKey), 'reload retains the exact retry payload identity');

  const emulator = createReminderContractEmulator({
    now: () => NOW,
    initial: [
      { ...pastDaily, remote: { ...pastDaily.remote, state: 'cancelled' } },
      deliveredWeekly,
    ],
  });
  const restoredDaily = await emulator.execute(retry);
  const restoredWeekly = await emulator.execute(createReminderCommand(reopenWeekly, 'task-reopen', reopenWeekly.remote.issuedAt, reopenWeekly.remote.idempotencyKey));
  assert.equal(restoredDaily.kind, 'success');
  assert.equal(restoredWeekly.kind, 'success');
  assert.ok(Date.parse(restoredDaily.nextOccurrenceAt) > Date.parse(NOW), 'Undo advances a past daily occurrence instead of replaying it');
  assert.ok(Date.parse(restoredWeekly.nextOccurrenceAt) > Date.parse(NOW), 'Reopen advances a delivered weekly occurrence instead of replaying it');
  assert.notEqual(restoredWeekly.reminder.remote.occurrenceId, deliveredWeekly.remote.occurrenceId, 'the restored repeat has a new occurrence identity');
});

test('store accepts an assigned schedule ID when a pending create acknowledgement returns it', () => {
  const pendingCreate = scheduled('pending-create', {
    remote: { state: 'pending', pendingOperation: 'create', idempotencyKey: 'create:pending-create:1', issuedAt: NOW, intentSequence: 1 },
  });
  const acknowledged = scheduled('pending-create', {
    remote: { state: 'active', scheduleId: 'assigned-schedule-id', version: 1, occurrenceId: 'assigned-occurrence-id' },
  });
  const next = taskReducer(stateWith([task('task-a')], [pendingCreate]), {
    type: 'APPLY_REMINDER_RESULT',
    payload: { reminderId: 'pending-create', idempotencyKey: 'create:pending-create:1', result: { kind: 'success', reminder: acknowledged } },
  });

  assert.equal(next.reminders[0].remote.state, 'active');
  assert.equal(next.reminders[0].remote.scheduleId, 'assigned-schedule-id', 'the server-assigned ID is accepted only for the current pending create intent');
});

test('a stale Delete after a successful recurring Reopen rebases onto the new occurrence before cancelling it', async () => {
  const oldOccurrence = scheduled('recurring', {
    schedule: { cadence: 'daily', localDate: '2026-12-07', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-07T12:15:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-recurring', version: 4, occurrenceId: 'occurrence-recurring:old' },
  });
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [oldOccurrence] });
  const reopenIntent = {
    ...oldOccurrence,
    remote: { ...oldOccurrence.remote, state: 'pending', pendingOperation: 'task-reopen', idempotencyKey: 'reopen:recurring:4:1', intentSequence: 1, issuedAt: NOW },
  };
  const reopen = createReminderCommand(reopenIntent, 'task-reopen', NOW, reopenIntent.remote.idempotencyKey);
  const opened = await emulator.execute(reopen);
  assert.equal(opened.kind, 'success');
  assert.ok(Date.parse(opened.nextOccurrenceAt) > Date.parse(NOW), 'the server advances the recurring schedule to a future occurrence');
  assert.notEqual(opened.reminder.remote.occurrenceId, oldOccurrence.remote.occurrenceId, 'the reopened repeat receives a new occurrence identity');

  const deleteIntent = {
    ...reopenIntent,
    remote: { ...reopenIntent.remote, state: 'pending', pendingOperation: 'task-delete', idempotencyKey: 'delete:recurring:4:2', intentSequence: 2, issuedAt: '2026-12-08T12:01:00.000Z' },
  };
  assert.strictEqual(
    applyReminderCommandResult(deleteIntent, reopen, opened),
    deleteIntent,
    'a late Reopen receipt cannot overwrite the newer Delete intent',
  );

  const staleDelete = createReminderCommand(deleteIntent, 'task-delete', deleteIntent.remote.issuedAt, deleteIntent.remote.idempotencyKey);
  const conflict = await emulator.execute(staleDelete);
  assert.equal(conflict.kind, 'conflict', 'a stale version takes the recoverable conflict path even when its occurrence is also stale');

  const rebased = applyReminderCommandResult(deleteIntent, staleDelete, conflict);
  assert.equal(rebased.remote.pendingOperation, 'task-delete', 'rebase retains the latest operation');
  assert.equal(rebased.remote.issuedAt, deleteIntent.remote.issuedAt, 'rebase retains the latest operation time');
  assert.equal(rebased.remote.version, opened.reminder.remote.version, 'rebase uses the server revision');
  assert.equal(rebased.remote.occurrenceId, opened.reminder.remote.occurrenceId, 'rebase targets the replacement recurring occurrence');
  assert.notEqual(rebased.remote.idempotencyKey, staleDelete.idempotencyKey, 'the rebased payload receives a new idempotency key');

  const retry = createReminderCommand(rebased, 'task-delete', rebased.remote.issuedAt, rebased.remote.idempotencyKey);
  assert.equal(retry.occurrenceId, opened.reminder.remote.occurrenceId, 'retry addresses the re-opened occurrence rather than the stale one');
  const cancelled = await emulator.execute(retry);
  assert.equal(cancelled.kind, 'success');
  assert.equal(byId(emulator, 'recurring').remote.state, 'cancelled', 'retry cancels the current recurring occurrence without leaving an active orphan');
});

test('ADD_TASK preserves supplied reminder markers through the canonical codec and reminder filter without creating an Undo intent', () => {
  const created = taskReducer(stateWith([]), {
    type: 'ADD_TASK',
    payload: { title: 'new reminder task', workspace: 'work', durationSec: 600, reminders: [{ id: 'new-marker', enabled: true }] },
    nowIso: NOW,
  });
  assert.equal(created.tasks.length, 1, 'valid CreateTaskInput produces one task');
  assert.equal(created.reminders.length, 1, 'the supplied marker is materialized as a canonical reminder record');
  assert.equal(created.reminders[0].kind, 'legacy-marker');
  assert.equal(created.reminders[0].remote.pendingOperation, undefined, 'creating a task is not interpreted as Undo Delete');

  const decoded = decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(created.tasks, created.reminders)));
  assert.ok(decoded, 'the created task and its canonical marker survive a persistence round-trip');
  assert.deepEqual(decoded.tasks[0].reminders, [{ id: 'new-marker', enabled: true }]);
  const visible = applyPipeline(decoded.tasks, {
    workspace: 'all', searchQuery: '', sort: { field: 'createdAt', direction: 'desc' },
    filter: { ...stateWith([]).filter, hasReminders: 'yes' }, nowMs: Date.parse(NOW),
  });
  assert.deepEqual(visible.map((item) => item.id), [decoded.tasks[0].id], 'the marker remains observable through the existing reminders filter');
});

test('restoring a recurrence preserves an explicitly selected future fold and skips a DST gap', async () => {
  const selectedFold = scheduled('selected-fold', {
    schedule: { cadence: 'daily', localDate: '2026-11-01', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-01T06:30:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-selected-fold', version: 3, occurrenceId: 'fold-later-occurrence' },
  });
  const gap = scheduled('gap', {
    schedule: { cadence: 'daily', localDate: '2026-03-07', localTime: '02:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-03-07T07:30:00.000Z' },
    remote: { state: 'cancelled', scheduleId: 'schedule-gap', version: 3, occurrenceId: 'gap-before-transition' },
  });
  const foldEmulator = createReminderContractEmulator({ now: () => '2026-11-01T06:00:00.000Z', initial: [selectedFold] });
  const gapEmulator = createReminderContractEmulator({ now: () => '2026-03-08T12:00:00.000Z', initial: [gap] });

  const fold = await foldEmulator.execute(createReminderCommand(selectedFold, 'task-reopen', NOW, 'selected-fold-reopen'));
  const skippedGap = await gapEmulator.execute(createReminderCommand(gap, 'task-reopen', NOW, 'gap-reopen'));

  assert.equal(fold.kind, 'success');
  assert.equal(fold.reminder.schedule.timeZone, 'America/New_York', 'the persisted explicit zone, not the runtime zone, controls recurrence');
  assert.equal(fold.nextOccurrenceAt, '2026-11-01T06:30:00.000Z', 'the selected later fold remains the future occurrence');
  assert.equal(skippedGap.kind, 'success');
  assert.equal(skippedGap.nextOccurrenceAt, '2026-03-09T06:30:00.000Z', 'a restored daily schedule skips the non-existent spring-forward wall time');
});

test('update command snapshots are immutable and a delivered once restore reaches the eligibility guard', async () => {
  const updateDraft = scheduled('immutable-update', {
    schedule: { cadence: 'daily', localDate: '2026-12-09', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-09T12:15:00.000Z' },
    remote: { state: 'active', scheduleId: 'schedule-immutable-update', version: 3, occurrenceId: 'immutable-update-occurrence' },
  });
  const update = createReminderCommand(updateDraft, 'update', NOW, 'update:immutable:1');
  updateDraft.schedule.nextOccurrenceAt = '2030-01-01T00:00:00.000Z';
  updateDraft.schedule.localDate = '2030-01-01';
  assert.equal(update.reminder.schedule.nextOccurrenceAt, '2026-12-09T12:15:00.000Z', 'a caller mutation cannot alter the stored update payload');

  const deliveredOnce = scheduled('delivered-guard', {
    remote: { state: 'already-delivered', scheduleId: 'schedule-delivered-guard', version: 3, occurrenceId: 'delivered-once-occurrence' },
  });
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [deliveredOnce] });
  const restore = await emulator.execute(createReminderCommand(deliveredOnce, 'task-reopen', NOW, 'delivered-guard-reopen'));
  assert.deepEqual(restore, { kind: 'rejected', code: 'restore_ineligible' }, 'matching owner, version, and occurrence reach the delivered-once restore guard');
});

test('Undo Done reopens its future reminder, while Undo Delete of an already Done task preserves cancellation', () => {
  const linked = scheduled('lifecycle');
  const initial = stateWith([task('task-a')], [linked]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: ['task-a'], status: 'done', nowIso: NOW } });
  const record = { before: initial.tasks[0], after: done.tasks[0], token: done.lifecyclePointers.get('task-a'), previousToken: null };
  const undoneDone = taskReducer(done, { type: 'UNDO_LIFECYCLE', payload: { records: [record], generation: 0, nowIso: '2026-12-08T12:01:00.000Z' } });
  assert.equal(undoneDone.tasks[0].status, 'active');
  assert.equal(undoneDone.reminders[0].remote.pendingOperation, 'task-reopen', 'Undo Done is the lifecycle inverse that restores the previously active future reminder');

  const deletedDone = taskReducer(done, { type: 'DELETE_TASK', payload: { id: 'task-a', nowIso: '2026-12-08T12:02:00.000Z' } });
  const restoredDone = taskReducer(deletedDone, {
    type: 'UNDO_DELETE',
    payload: { records: [{ task: done.tasks[0], order: 0, lifecyclePointer: done.lifecyclePointers.get('task-a') ?? null }], currentOrders: {}, generation: 0, nowIso: '2026-12-08T12:03:00.000Z' },
  });
  assert.equal(restoredDone.tasks[0].status, 'done');
  assert.equal(restoredDone.reminders[0].remote.pendingOperation, 'task-done', 'Undo Delete does not revive a reminder that was already cancelled by Done');
});

test('UPDATE_TASK reconciles legacy marker changes without cloning projected scheduled reminders', () => {
  const marker = { id: '', markerId: '', taskId: 'task-a', enabled: false, kind: 'legacy-marker', remote: { state: 'cancelled' } };
  const scheduledRecord = scheduled('scheduled-record');
  const taskWithProjection = task('task-a', { reminders: [{ id: 'scheduled-record', enabled: true }, { id: '', enabled: false }] });
  const enabled = taskReducer(stateWith([taskWithProjection], [marker, scheduledRecord]), {
    type: 'UPDATE_TASK', payload: { id: 'task-a', updates: { reminders: [{ id: '', enabled: true }, { id: 'scheduled-record', enabled: true }] }, nowIso: NOW },
  });
  assert.equal(enabled.reminders.filter((record) => record.kind === 'legacy-marker').length, 1, 'a normally projected scheduled record does not acquire a bogus legacy clone');
  assert.equal(enabled.reminders.find((record) => record.kind === 'legacy-marker').enabled, true, 'an existing empty-ID legacy marker receives its explicit enabled update');

  const removed = taskReducer(enabled, { type: 'UPDATE_TASK', payload: { id: 'task-a', updates: { reminders: [{ id: 'scheduled-record', enabled: true }] }, nowIso: '2026-12-08T12:01:00.000Z' } });
  assert.equal(removed.reminders.some((record) => record.kind === 'legacy-marker'), false, 'removing the marker from a task update removes its canonical legacy record');
});

test('Delete and Undo retain a locally unacknowledged Create draft while late Create receipts remain inert', () => {
  const pendingCreate = scheduled('local-create', {
    remote: { state: 'pending', pendingOperation: 'create', idempotencyKey: 'create:local-create:1', intentSequence: 1, issuedAt: NOW },
  });
  const initial = stateWith([task('task-a')], [pendingCreate]);
  const create = createReminderCommand(pendingCreate, 'create', NOW, pendingCreate.remote.idempotencyKey);
  const deleted = taskReducer(initial, { type: 'DELETE_TASK', payload: { id: 'task-a', nowIso: '2026-12-08T12:01:00.000Z' } });
  const deleteDraft = deleted.reminders[0];
  const deleteCommand = createReminderCommand(deleteDraft, 'task-delete', deleteDraft.remote.issuedAt, deleteDraft.remote.idempotencyKey);
  assert.equal(deleteCommand.reminder?.id, 'local-create', 'an unsent lifecycle tombstone carries the scheduled draft when no server schedule ID exists');
  assert.equal(deleteCommand.intentSequence, 2, 'the later Delete is explicitly ordered after the unsent Create');

  const restored = taskReducer(deleted, {
    type: 'UNDO_DELETE',
    payload: { records: [{ task: initial.tasks[0], order: 0, lifecyclePointer: null }], currentOrders: {}, generation: 0, nowIso: '2026-12-08T12:02:00.000Z' },
  });
  const undoDraft = restored.reminders[0];
  assert.equal(undoDraft.remote.pendingOperation, 'task-undo-delete');
  assert.equal(undoDraft.remote.intentSequence, 3, 'Undo is ordered after the local Delete rather than replaying Create');
  assert.strictEqual(
    applyReminderCommandResult(undoDraft, create, { kind: 'success', reminder: scheduled('local-create', { remote: { state: 'active', scheduleId: 'server-local-create', version: 1 } }) }),
    undoDraft,
    'the late Create acknowledgement cannot overwrite the newer Undo intent',
  );
  const reloaded = decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(restored.tasks, restored.reminders)));
  assert.ok(reloaded, 'the final local intent remains retryable after a codec reload');
  const retry = createReminderCommand(reloaded.reminders[0], 'task-undo-delete', reloaded.reminders[0].remote.issuedAt, reloaded.reminders[0].remote.idempotencyKey);
  assert.equal(retry.intentSequence, 3, 'reload retains the newest logical intent sequence for replay protection');
  assert.deepEqual(retry.reminder.schedule, pendingCreate.schedule, 'retry retains the original local draft without requiring a server round trip');
});

test('Undo Delete restores an unacknowledged recurring draft at its first future occurrence and rejects an expired one-time draft', async () => {
  const elapsedNow = '2026-12-09T12:16:00.000Z';
  const fixture = (cadence) => scheduled(`local-${cadence}`, {
    remote: { state: 'pending', pendingOperation: 'create', idempotencyKey: `create:local-${cadence}:1`, intentSequence: 1, issuedAt: NOW },
    schedule: { cadence, localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: FUTURE },
  });
  const restoreDraft = (draft) => {
    const initial = stateWith([task('task-a')], [draft]);
    const deleted = taskReducer(initial, { type: 'DELETE_TASK', payload: { id: 'task-a', nowIso: '2026-12-08T12:01:00.000Z' } });
    const restored = taskReducer(deleted, {
      type: 'UNDO_DELETE',
      payload: { records: [{ task: initial.tasks[0], order: 0, lifecyclePointer: null }], currentOrders: {}, generation: 0, nowIso: '2026-12-08T12:02:00.000Z' },
    });
    const pending = restored.reminders[0];
    assert.equal(pending.remote.pendingOperation, 'task-undo-delete', 'Undo keeps the latest local lifecycle intent for an unsent draft');
    return createReminderCommand(pending, 'task-undo-delete', pending.remote.issuedAt, pending.remote.idempotencyKey);
  };

  for (const [cadence, expected] of [['daily', '2026-12-10T12:15:00.000Z'], ['weekly', '2026-12-15T12:15:00.000Z']]) {
    const emulator = createReminderContractEmulator({ now: () => elapsedNow });
    const result = await emulator.execute(restoreDraft(fixture(cadence)));
    assert.equal(result.kind, 'success', `${cadence} draft restores without a prior Create receipt`);
    assert.equal(result.nextOccurrenceAt, expected, `${cadence} restoration skips elapsed occurrences and chooses the first strictly future instant`);
    assert.equal(byId(emulator, `local-${cadence}`).schedule.nextOccurrenceAt, expected, 'the emulator persists the rebased schedule');
  }

  const expired = await createReminderContractEmulator({ now: () => elapsedNow }).execute(restoreDraft(fixture('once')));
  assert.deepEqual(expired, { kind: 'rejected', code: 'restore_ineligible' }, 'Undo never revives an elapsed one-time draft');
});

test('accepted update and absent-server restore commands retain their own recurring schedule snapshots', async () => {
  const future = '2026-12-09T12:15:00.000Z';
  const futureSchedule = { cadence: 'daily', localDate: '2026-12-09', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: future };
  const cases = [
    {
      name: 'update',
      record: scheduled('alias-update', { schedule: futureSchedule, remote: { state: 'pending', scheduleId: 'schedule-alias-update', version: 3, pendingOperation: 'update', idempotencyKey: 'update-alias' } }),
      operation: 'update',
      initial: [scheduled('alias-update')],
    },
    ...['task-undo-delete', 'task-reopen'].map((operation) => ({
      name: operation,
      record: scheduled(`alias-${operation}`, { schedule: futureSchedule, remote: { state: 'pending', pendingOperation: operation, idempotencyKey: `${operation}-alias`, intentSequence: 2, issuedAt: NOW } }),
      operation,
      initial: [],
    })),
  ];

  for (const scenario of cases) {
    const emulator = createReminderContractEmulator({ now: () => NOW, initial: scenario.initial });
    const acceptedCommand = createReminderCommand(scenario.record, scenario.operation, NOW, scenario.record.remote.idempotencyKey);
    const canonicalReplay = structuredClone(acceptedCommand);
    const accepted = await emulator.execute(acceptedCommand);
    assert.equal(accepted.kind, 'success', `${scenario.name} command is accepted before its caller mutates the sent payload`);
    const originalReceipt = structuredClone(accepted);

    acceptedCommand.reminder.schedule.localDate = '2026-12-10';
    acceptedCommand.reminder.schedule.nextOccurrenceAt = '2026-12-10T12:15:00.000Z';
    assert.equal(byId(emulator, scenario.record.id).schedule.nextOccurrenceAt, future, `${scenario.name} cannot mutate the stored accepted schedule through its command payload`);
    assert.deepEqual(accepted, originalReceipt, `${scenario.name} cannot mutate the receipt already returned to its caller`);
    assert.deepEqual(await emulator.execute(canonicalReplay), originalReceipt, `${scenario.name} canonical replay receives its original acknowledgement`);
    assert.deepEqual(await emulator.execute(acceptedCommand), { kind: 'rejected', code: 'idempotency_key_reused' }, `${scenario.name} changed payload cannot reuse the accepted idempotency key`);
  }
});

test('an empty-string task owner remains linked through Done/Delete and command identity serialization', () => {
  const emptyLinked = scheduled('empty-linked', {
    taskId: '',
    remote: { state: 'active', scheduleId: '', version: 3, occurrenceId: '' },
  });
  const initial = stateWith([task('')], [emptyLinked]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [''], status: 'done', nowIso: NOW } });
  assert.equal(done.reminders[0].remote.pendingOperation, 'task-done', 'an empty string is a linked task ID, not an absent owner');
  const doneCommand = createReminderCommand(done.reminders[0], 'task-done', done.reminders[0].remote.issuedAt, done.reminders[0].remote.idempotencyKey);
  assert.equal(doneCommand.taskId, '', 'the command retains an explicitly admitted empty linked task ID');
  assert.equal(doneCommand.scheduleId, '', 'the command does not erase an explicitly admitted empty schedule ID');
  assert.equal(doneCommand.occurrenceId, '', 'the command does not erase an explicitly admitted empty occurrence ID');

  const deleted = taskReducer(initial, { type: 'DELETE_TASK', payload: { id: '', nowIso: NOW } });
  assert.equal(deleted.reminders[0].remote.pendingOperation, 'task-delete', 'Delete also cancels the empty-ID linked schedule');
});

test('UPDATE_TASK preserves multiple same-value legacy markers while leaving its scheduled projection unchanged', () => {
  const scheduledRecord = scheduled('shared-id');
  const legacyOne = { id: 'legacy-one', markerId: 'shared-id', taskId: 'task-a', enabled: true, kind: 'legacy-marker', remote: { state: 'cancelled' } };
  const legacyTwo = { id: 'legacy-two', markerId: 'shared-id', taskId: 'task-a', enabled: true, kind: 'legacy-marker', remote: { state: 'cancelled' } };
  const original = task('task-a', { reminders: [{ id: 'shared-id', enabled: true }, { id: 'shared-id', enabled: true }, { id: 'shared-id', enabled: true }] });
  const next = taskReducer(stateWith([original], [scheduledRecord, legacyOne, legacyTwo]), {
    type: 'UPDATE_TASK', payload: { id: 'task-a', updates: { reminders: [...original.reminders] }, nowIso: NOW },
  });
  assert.strictEqual(next.reminders.find((record) => record.kind === 'scheduled'), scheduledRecord, 'the legitimate scheduled record remains the existing canonical object');
  assert.deepEqual(
    next.reminders.filter((record) => record.kind === 'legacy-marker').map((record) => [record.markerId, record.enabled]),
    [['shared-id', true], ['shared-id', true]],
    'two equal legacy markers remain distinct after subtracting one projected scheduled marker',
  );
});

test('UPSERT_REMINDER compares its expected snapshot so a stale peer editor cannot replace, cancel, or duplicate the live record', () => {
  const v1 = scheduled('peer-race', {
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '18:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T18:00:00.000Z' },
    remote: { state: 'active', scheduleId: 'schedule-peer-race', version: 1 },
  });
  const v2 = scheduled('peer-race', {
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '19:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T19:00:00.000Z' },
    remote: { state: 'active', scheduleId: 'schedule-peer-race', version: 2 },
  });
  const neighbour = scheduled('unrelated', { taskId: undefined });
  const peerState = { ...stateWith([task('task-a')], [v2, neighbour]), selectedIds: new Set(['task-a']) };

  const freshDraft = structuredClone(v2);
  freshDraft.schedule.localTime = '19:30';
  freshDraft.schedule.nextOccurrenceAt = '2026-12-08T19:30:00.000Z';
  const fresh = taskReducer(peerState, { type: 'UPSERT_REMINDER', payload: freshDraft, expected: structuredClone(v2) });
  assert.equal(fresh.reminders.find((record) => record.id === 'peer-race').schedule.localTime, '19:30', 'a current editor can update its matching live snapshot');
  assert.strictEqual(fresh.reminders.find((record) => record.id === 'unrelated'), neighbour, 'a matching update leaves neighbouring records intact');
  assert.deepEqual([...fresh.selectedIds], ['task-a'], 'a matching update preserves the current selection');

  const staleEdit = structuredClone(v1);
  staleEdit.remote = { ...staleEdit.remote, state: 'pending', pendingOperation: 'update', idempotencyKey: 'update:peer-race:1:1', intentSequence: 1, issuedAt: NOW };
  const staleEditResult = taskReducer(peerState, { type: 'UPSERT_REMINDER', payload: staleEdit, expected: structuredClone(v1) });
  assert.strictEqual(staleEditResult, peerState, 'a stale editor cannot replace the authoritative peer record or start a pending update');

  const staleCancel = structuredClone(v1);
  staleCancel.remote = { ...staleCancel.remote, state: 'pending', pendingOperation: 'cancel', idempotencyKey: 'cancel:peer-race:1:1', intentSequence: 1, issuedAt: NOW };
  assert.strictEqual(
    taskReducer(peerState, { type: 'UPSERT_REMINDER', payload: staleCancel, expected: structuredClone(v1) }),
    peerState,
    'a stale editor cannot cancel the newer peer schedule',
  );

  const duplicate = scheduled('peer-race', { schedule: { ...v1.schedule }, remote: { ...v1.remote } });
  assert.strictEqual(
    taskReducer(peerState, { type: 'UPSERT_REMINDER', payload: duplicate, expected: null }),
    peerState,
    'a create expecting absence cannot duplicate a record already persisted by another tab',
  );

  const absent = scheduled('new-absent', { taskId: undefined });
  const created = taskReducer(peerState, { type: 'UPSERT_REMINDER', payload: absent, expected: null });
  assert.equal(created.reminders.find((record) => record.id === 'new-absent'), absent, 'a create with an honestly absent expected record remains accepted');
});

test('an explicit update can move a schedule owner while stale or mismatched owner commands stay rejected', async () => {
  const original = scheduled('move-owner', {
    taskId: 'task-a',
    remote: { state: 'active', scheduleId: 'schedule-move-owner', version: 3, occurrenceId: 'occurrence-move-owner' },
  });
  const emulator = createReminderContractEmulator({ now: () => NOW, initial: [original] });
  const moved = {
    ...structuredClone(original),
    taskId: 'task-b',
    remote: { ...original.remote, state: 'pending', pendingOperation: 'update', idempotencyKey: 'move-owner-a-to-b', intentSequence: 4, issuedAt: NOW },
  };
  const moveCommand = createReminderCommand(moved, 'update', NOW, 'move-owner-a-to-b');
  const moveResult = await emulator.execute(moveCommand);
  assert.equal(moveResult.kind, 'success');
  assert.equal(byId(emulator, original.id).taskId, 'task-b');

  const standalone = {
    ...structuredClone(byId(emulator, original.id)),
    taskId: undefined,
    remote: {
      ...byId(emulator, original.id).remote,
      state: 'pending',
      pendingOperation: 'update',
      idempotencyKey: 'move-owner-b-to-standalone',
      intentSequence: 5,
      issuedAt: NOW,
    },
  };
  const standaloneResult = await emulator.execute(createReminderCommand(standalone, 'update', NOW, 'move-owner-b-to-standalone'));
  assert.equal(standaloneResult.kind, 'success');
  assert.equal(byId(emulator, original.id).taskId, undefined);

  const stale = {
    ...structuredClone(original),
    taskId: undefined,
    remote: { ...original.remote, state: 'pending', pendingOperation: 'update', idempotencyKey: 'move-owner-stale', intentSequence: 3, issuedAt: NOW },
  };
  const staleResult = await emulator.execute(createReminderCommand(stale, 'update', NOW, 'move-owner-stale'));
  assert.deepEqual(staleResult, { kind: 'rejected', code: 'stale_intent' });

  const mismatched = {
    ...structuredClone(moved),
    taskId: undefined,
    remote: { ...moved.remote, idempotencyKey: 'move-owner-mismatch', intentSequence: 5, issuedAt: NOW },
  };
  const mismatchCommand = { ...createReminderCommand(mismatched, 'update', NOW, 'move-owner-mismatch'), taskId: 'task-b' };
  const mismatchResult = await emulator.execute(mismatchCommand);
  assert.deepEqual(mismatchResult, { kind: 'rejected', code: 'task_owner_mismatch' });
});
