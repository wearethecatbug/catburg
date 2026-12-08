const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const contractPath = path.join(appRoot, 'src', 'domain', 'reminder.contract.ts');
const editorModelPath = path.join(appRoot, 'src', 'features', 'reminders', 'reminder-editor.model.ts');
const {
  applyReminderCommandResult,
  buildReminderSchedule,
  createReminderCommand,
  createReminderContractEmulator,
} = loadTypeScriptModule(contractPath);
const { buildReminderCancellation, buildReminderDraft, reminderStatusText } = loadTypeScriptModule(editorModelPath);

const NOW = '2026-12-08T12:00:00.000Z';

test('editor schedule builder retains the selected wall time and explicit time zone', () => {
  const schedule = buildReminderSchedule({
    cadence: 'once',
    localDate: '2026-12-08',
    localTime: '07:15',
    timeZone: 'America/New_York',
  }, NOW);

  assert.deepEqual(schedule, {
    cadence: 'once',
    localDate: '2026-12-08',
    localTime: '07:15',
    timeZone: 'America/New_York',
    nextOccurrenceAt: '2026-12-08T12:15:00.000Z',
  }, 'the browser zone must not replace the reminder zone selected in the editor');
});

test('editor schedule builder accepts only the approved cadences and finds the next recurring occurrence', () => {
  const daily = buildReminderSchedule({
    cadence: 'daily', localDate: '2026-12-07', localTime: '12:15', timeZone: 'UTC',
  }, NOW);
  const weekly = buildReminderSchedule({
    cadence: 'weekly', localDate: '2026-12-01', localTime: '12:15', timeZone: 'UTC',
  }, NOW);

  assert.equal(daily?.nextOccurrenceAt, '2026-12-08T12:15:00.000Z', 'daily reminders move to the next future local occurrence');
  assert.equal(weekly?.nextOccurrenceAt, '2026-12-08T12:15:00.000Z', 'weekly reminders move by calendar weeks to the next future local occurrence');
  assert.equal(buildReminderSchedule({
    cadence: 'monthly', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC',
  }, NOW), null, 'unapproved repeat cadences cannot become a persisted reminder');
});

test('editor schedule builder rejects invalid, nonexistent, and elapsed one-time choices', () => {
  const invalidCases = [
    { cadence: 'once', localDate: '2026-02-30', localTime: '12:15', timeZone: 'UTC' },
    { cadence: 'once', localDate: '2026-12-08', localTime: '25:15', timeZone: 'UTC' },
    { cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'Unknown/Zone' },
    { cadence: 'once', localDate: '2026-12-08', localTime: '11:59', timeZone: 'UTC' },
  ];

  for (const input of invalidCases) {
    assert.equal(buildReminderSchedule(input, NOW), null, `invalid editor selection is rejected: ${JSON.stringify(input)}`);
  }
});

test('editor schedule builder rejects a named DST gap while accepting a later valid wall time', () => {
  const gap = buildReminderSchedule({
    cadence: 'once', localDate: '2026-03-08', localTime: '02:30', timeZone: 'America/New_York',
  }, '2026-03-01T12:00:00.000Z');
  const validControl = buildReminderSchedule({
    cadence: 'once', localDate: '2026-03-08', localTime: '03:30', timeZone: 'America/New_York',
  }, '2026-03-01T12:00:00.000Z');

  assert.equal(gap, null, 'New York 02:30 does not exist on the 2026 spring-forward date');
  assert.equal(validControl?.nextOccurrenceAt, '2026-03-08T07:30:00.000Z', 'a real local time remains selectable on the same date');
});

test('editing an unchanged later fall-back occurrence preserves its selected instant', () => {
  const nowIso = '2027-11-07T06:00:00.000Z';
  const laterFold = {
    id: 'later-fold',
    taskId: 'task-a',
    enabled: true,
    kind: 'scheduled',
    schedule: {
      cadence: 'weekly',
      localDate: '2027-11-07',
      localTime: '01:30',
      timeZone: 'America/New_York',
      nextOccurrenceAt: '2027-11-07T06:30:00.000Z',
    },
    remote: {
      state: 'active',
      scheduleId: 'server-later-fold',
      version: 4,
      occurrenceId: 'occurrence-later-fold',
      intentSequence: 4,
    },
  };

  const unchanged = buildReminderDraft({
    id: laterFold.id,
    taskId: laterFold.taskId,
    cadence: 'weekly',
    localDate: '2027-11-07',
    localTime: '01:30',
    timeZone: 'America/New_York',
    nowIso,
    idempotencyKey: 'later-fold-update',
  }, laterFold);

  assert.equal(unchanged.ok, true);
  assert.deepEqual(unchanged.reminder.schedule, laterFold.schedule, 'an unchanged editor submission retains the persisted later fallback instant');
  assert.equal(unchanged.reminder.remote.pendingOperation, 'update');
  assert.equal(unchanged.reminder.remote.scheduleId, laterFold.remote.scheduleId);
  assert.equal(unchanged.reminder.remote.version, laterFold.remote.version);

  const changedWallTime = buildReminderDraft({
    id: laterFold.id,
    taskId: laterFold.taskId,
    cadence: 'weekly',
    localDate: '2027-11-07',
    localTime: '02:15',
    timeZone: 'America/New_York',
    nowIso,
    idempotencyKey: 'later-fold-new-time',
  }, laterFold);

  assert.equal(changedWallTime.ok, true);
  assert.equal(changedWallTime.reminder.schedule.nextOccurrenceAt, '2027-11-07T07:15:00.000Z', 'a real wall-clock edit receives a freshly resolved instant');
});

test('editor draft keeps standalone and task ownership distinct while awaiting a real server receipt', () => {
  const standalone = buildReminderDraft({
    id: 'standalone', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'standalone-create',
  });
  const linked = buildReminderDraft({
    id: 'linked', taskId: 'deadline-task', cadence: 'weekly', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'linked-create',
  });

  assert.equal(standalone.ok, true);
  assert.equal(linked.ok, true);
  assert.equal(standalone.reminder.taskId, undefined, 'a standalone editor entry must not acquire a task owner');
  assert.equal(linked.reminder.taskId, 'deadline-task', 'the shared editor retains the initiating task ID');
  assert.equal(standalone.reminder.remote.state, 'pending', 'local save cannot claim server delivery');
  assert.equal(standalone.reminder.remote.pendingOperation, 'create');
  assert.equal(reminderStatusText(standalone.reminder), 'Saved locally — awaiting server confirmation');
});

test('editor cancels through a new pending intent and distinguishes user-visible remote states', () => {
  const created = buildReminderDraft({
    id: 'reminder-a', taskId: 'task-a', cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-a',
  });
  assert.equal(created.ok, true);
  const cancelling = buildReminderCancellation({
    ...created.reminder,
    remote: { ...created.reminder.remote, state: 'active', scheduleId: 'server-a', version: 2, intentSequence: 4 },
  }, '2026-12-08T12:01:00.000Z', 'cancel-a');

  assert.equal(cancelling.remote.state, 'pending');
  assert.equal(cancelling.remote.pendingOperation, 'cancel');
  assert.equal(cancelling.remote.intentSequence, 5, 'cancellation must supersede the prior intent');
  assert.equal(reminderStatusText(cancelling), 'Cancellation pending');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'active' } }), 'Confirmed');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'cancelled' } }), 'Cancelled');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'failed' } }), 'Failed');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'already-delivered' } }), 'Already delivered');
});

test('editing a local create sends only the latest create, then an accepted receipt enables an identity-checked update', async () => {
  const first = buildReminderDraft({
    id: 'draft-a', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-a-1',
  });
  assert.equal(first.ok, true);
  const editedBeforeReceipt = buildReminderDraft({
    id: 'draft-a', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:30', timeZone: 'UTC', nowIso: '2026-12-08T12:01:00.000Z', idempotencyKey: 'create-a-2',
  }, first.reminder);
  assert.equal(editedBeforeReceipt.ok, true);
  assert.equal(editedBeforeReceipt.reminder.remote.pendingOperation, 'create', 'an unsent record has no server identity to update');
  assert.equal(editedBeforeReceipt.reminder.remote.intentSequence, 2);
  assert.notEqual(editedBeforeReceipt.reminder.remote.idempotencyKey, first.reminder.remote.idempotencyKey);
  assert.deepEqual(Object.keys(editedBeforeReceipt.reminder.schedule).sort(), ['cadence', 'localDate', 'localTime', 'nextOccurrenceAt', 'timeZone'], 'persisted schedule has no local intent or client metadata');

  const emulator = createReminderContractEmulator({ now: () => NOW });
  const latestCreate = createReminderCommand(editedBeforeReceipt.reminder, 'create', editedBeforeReceipt.reminder.remote.issuedAt, editedBeforeReceipt.reminder.remote.idempotencyKey);
  const receipt = await emulator.execute(latestCreate);
  assert.equal(emulator.snapshot().length, 1, 'only the latest local create reaches the transport');
  assert.equal(emulator.snapshot()[0].schedule.localTime, '12:30');
  const accepted = applyReminderCommandResult(editedBeforeReceipt.reminder, latestCreate, receipt);
  assert.equal(accepted.remote.scheduleId, 'schedule-draft-a', 'the accepted receipt provides the server identity');

  const update = buildReminderDraft({
    id: 'draft-a', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:45', timeZone: 'UTC', nowIso: '2026-12-08T12:02:00.000Z', idempotencyKey: 'update-a-3',
  }, accepted);
  assert.equal(update.ok, true);
  assert.equal(update.reminder.remote.pendingOperation, 'update');
  assert.equal(update.reminder.remote.scheduleId, accepted.remote.scheduleId, 'updates retain the server identity they must match');
  assert.equal(update.reminder.remote.occurrenceId, accepted.remote.occurrenceId);
  assert.notEqual(update.reminder.remote.idempotencyKey, accepted.remote.idempotencyKey);
  const updateCommand = createReminderCommand(update.reminder, 'update', update.reminder.remote.issuedAt, update.reminder.remote.idempotencyKey);
  assert.equal(updateCommand.scheduleId, 'schedule-draft-a');
  assert.equal(updateCommand.expectedVersion, 1);
  const updatedReceipt = await emulator.execute(updateCommand);
  assert.equal(updatedReceipt.kind, 'success');
  assert.equal(emulator.snapshot()[0].schedule.localTime, '12:45');
});

test('manual cancellation disables a reminder and blocks any future Reopen restoration', async () => {
  const draft = buildReminderDraft({
    id: 'manual-off', taskId: 'task-a', cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-manual-off',
  });
  assert.equal(draft.ok, true);
  const emulator = createReminderContractEmulator({ now: () => NOW });
  const create = createReminderCommand(draft.reminder, 'create', NOW, 'create-manual-off');
  const created = applyReminderCommandResult(draft.reminder, create, await emulator.execute(create));
  const cancellation = buildReminderCancellation(created, '2026-12-08T12:01:00.000Z', 'cancel-manual-off');
  assert.equal(cancellation.enabled, false, 'a user cancellation records the manual-off decision before server acknowledgement');
  assert.equal(reminderStatusText(cancellation), 'Cancellation pending');
  const cancel = createReminderCommand(cancellation, 'cancel', cancellation.remote.issuedAt, cancellation.remote.idempotencyKey);
  const cancelled = applyReminderCommandResult(cancellation, cancel, await emulator.execute(cancel));
  assert.equal(cancelled.enabled, false);
  assert.equal(cancelled.remote.state, 'cancelled');

  const reopen = createReminderCommand(cancelled, 'task-reopen', '2026-12-08T12:02:00.000Z', 'reopen-manual-off');
  const rejectedReopen = await emulator.execute(reopen);
  assert.deepEqual(rejectedReopen, { kind: 'rejected', code: 'restore_ineligible' }, 'Reopen may restore earlier active reminders but never a manually disabled one');
});
