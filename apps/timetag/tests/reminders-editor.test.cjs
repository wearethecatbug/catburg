const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const contractPath = path.join(appRoot, 'src', 'domain', 'reminder.contract.ts');
const editorModelPath = path.join(appRoot, 'src', 'features', 'reminders', 'reminder-editor.model.ts');
const reminderResourcesPath = path.join(appRoot, 'src', 'features', 'language', 'reminderResources.ts');
const {
  applyReminderCommandResult,
  buildReminderSchedule,
  createReminderCommand,
  createReminderContractEmulator,
} = loadTypeScriptModule(contractPath);
const {
  buildReminderCancellation,
  buildReminderDeletion,
  buildReminderDraft,
  buildReminderEnabled,
  buildReminderSnooze,
  rebaseReminderEditorSave,
  reminderStatusText,
} = loadTypeScriptModule(editorModelPath);
const { reminderText } = loadTypeScriptModule(reminderResourcesPath);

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

test('editor schedule builder accepts the approved recurring cadences and finds the next recurring occurrence', () => {
  const daily = buildReminderSchedule({
    cadence: 'daily', localDate: '2026-12-07', localTime: '12:15', timeZone: 'UTC',
  }, NOW);
  const weekly = buildReminderSchedule({
    cadence: 'weekly', localDate: '2026-12-01', localTime: '12:15', timeZone: 'UTC',
  }, NOW);

  assert.equal(daily?.nextOccurrenceAt, '2026-12-08T12:15:00.000Z', 'daily reminders move to the next future local occurrence');
  assert.equal(weekly?.nextOccurrenceAt, '2026-12-08T12:15:00.000Z', 'weekly reminders move by calendar weeks to the next future local occurrence');
  const monthly = buildReminderSchedule({
    cadence: 'monthly', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC',
  }, NOW);
  assert.equal(monthly?.cadence, 'monthly');
  assert.equal(monthly?.anchorDate, '2026-12-08', 'calendar recurrences retain their user-selected anchor date');
  assert.equal(monthly?.missingDatePolicy, 'skip', 'fixed monthly dates default to skipping unavailable days');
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

test('a historical Berlin calendar gap advances after a policy edit while a one-time gap remains invalid', () => {
  const historical = {
    id: 'berlin-gap-monthly',
    title: 'Historical monthly gap',
    taskId: 'task-berlin-gap',
    enabled: true,
    kind: 'scheduled',
    schedule: {
      cadence: 'monthly',
      anchorDate: '2026-03-29',
      missingDatePolicy: 'skip',
      localDate: '2026-03-29',
      localTime: '02:30',
      timeZone: 'Europe/Berlin',
      nextOccurrenceAt: '2026-04-29T00:30:00.000Z',
    },
    remote: { state: 'active', scheduleId: 'schedule-berlin-gap', version: 2 },
  };

  const edited = buildReminderDraft({
    id: historical.id,
    title: historical.title,
    taskId: historical.taskId,
    cadence: 'monthly',
    missingDatePolicy: 'last-day',
    localDate: '2026-03-29',
    localTime: '02:30',
    timeZone: 'Europe/Berlin',
    nowIso: '2026-03-30T00:00:00.000Z',
    idempotencyKey: 'berlin-gap-policy-edit',
  }, historical);

  assert.equal(edited.ok, true);
  assert.equal(edited.reminder.schedule.localDate, '2026-04-29');
  assert.equal(edited.reminder.schedule.nextOccurrenceAt, '2026-04-29T00:30:00.000Z');
  assert.equal(
    buildReminderSchedule({ cadence: 'once', localDate: '2026-03-29', localTime: '02:30', timeZone: 'Europe/Berlin' }, '2026-03-01T00:00:00.000Z'),
    null,
    'a one-time nonexistent Berlin wall time cannot be moved to a different day',
  );
});

test('a historical Nuuk daily gap advances to the next real local date while a one-time gap remains invalid', () => {
  const daily = buildReminderSchedule({
    cadence: 'daily', localDate: '2026-03-28', localTime: '23:30', timeZone: 'America/Nuuk',
  }, '2026-03-30T00:10:00.000Z');

  assert.ok(daily, 'a daily recurrence can advance after the historical Nuuk spring-forward gap');
  assert.equal(daily.localDate, '2026-03-29', 'the next eligible local calendar date is retained rather than an arbitrary UTC day');
  assert.equal(daily.nextOccurrenceAt, '2026-03-30T00:30:00.000Z', '23:30 on 29 March 2026 in Nuuk is the first valid daily instant after the cutoff');
  assert.equal(
    buildReminderSchedule({ cadence: 'once', localDate: '2026-03-28', localTime: '23:30', timeZone: 'America/Nuuk' }, '2026-01-01T00:00:00.000Z'),
    null,
    'a one-time reminder cannot silently move out of the Nuuk gap',
  );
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
    title: 'Fold reminder',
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
    title: 'Fold reminder',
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

test('relinking a later fall-back occurrence preserves its selected instant but clears prior task receipts', () => {
  const laterFold = {
    id: 'later-fold-relink', title: 'Later fold relink', taskId: 'task-a', enabled: true, kind: 'scheduled',
    schedule: { cadence: 'weekly', localDate: '2027-11-07', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2027-11-07T06:30:00.000Z' },
    lastFiredOccurrenceId: 'receipt-before-relink', lastFiredAt: '2027-11-07T06:30:00.000Z', snoozeConsumedOccurrenceId: 'snooze-before-relink',
    remote: { state: 'active', scheduleId: 'server-later-fold-relink', version: 4, occurrenceId: 'later-fold-occurrence' },
  };
  const relinked = buildReminderDraft({
    id: laterFold.id, title: laterFold.title, taskId: 'task-b', cadence: 'weekly', localDate: '2027-11-07', localTime: '01:30',
    timeZone: 'America/New_York', nowIso: '2027-11-07T06:00:00.000Z', idempotencyKey: 'later-fold-relink',
  }, laterFold);

  assert.equal(relinked.ok, true);
  assert.equal(relinked.reminder.schedule.nextOccurrenceAt, '2027-11-07T06:30:00.000Z', 'a relink does not replace the deliberately selected later fold instant');
  assert.equal(relinked.reminder.lastFiredOccurrenceId, undefined, 'the old task firing receipt cannot cross an owner change');
  assert.equal(relinked.reminder.lastFiredAt, undefined);
  assert.equal(relinked.reminder.snoozeConsumedOccurrenceId, undefined);
});

test('editor draft keeps standalone and task ownership distinct without promising server confirmation', () => {
  const standalone = buildReminderDraft({
    id: 'standalone', title: 'Water the plants', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'standalone-create',
  });
  const linked = buildReminderDraft({
    id: 'linked', title: 'Prepare deadline notes', taskId: 'deadline-task', cadence: 'weekly', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'linked-create',
  });

  assert.equal(standalone.ok, true);
  assert.equal(linked.ok, true);
  assert.equal(standalone.reminder.taskId, undefined, 'a standalone editor entry must not acquire a task owner');
  assert.equal(linked.reminder.taskId, 'deadline-task', 'the shared editor retains the initiating task ID');
  assert.equal(standalone.reminder.remote.state, 'pending', 'local save cannot claim server delivery');
  assert.equal(standalone.reminder.remote.pendingOperation, 'create');
  assert.equal(reminderStatusText(standalone.reminder), 'Saved on this device. Keep this tab open.');
});

test('local pending reminder copy stops instructing a guest to keep the tab open once local delivery is unavailable', () => {
  const pending = {
    id: 'local-copy', title: 'Local copy', enabled: true, kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:15:00.000Z' },
    remote: { state: 'pending', pendingOperation: 'create', idempotencyKey: 'local-copy-create' },
  };
  const english = reminderText('en').reminder;
  const russian = reminderText('ru').reminder;

  const firedOneTime = { ...pending, lastFiredOccurrenceId: 'reminder:local-copy:2026-12-08T12:15:00.000Z' };
  assert.equal(reminderStatusText(firedOneTime, english, undefined, false), 'Saved on this device.', 'a fired or exhausted one-time guest reminder has neutral local status');
  assert.equal(reminderStatusText(pending, russian, undefined, false), 'Сохранено на этом устройстве.', 'the exhausted status remains neutral in Russian');
  assert.equal(reminderStatusText(pending, english, undefined, true), 'Saved on this device. Keep this tab open.', 'a future local reminder retains the open-tab delivery guidance');
  assert.equal(reminderStatusText({ ...pending, snoozedUntil: '2026-12-08T12:25:00.000Z' }, english, undefined, true), 'Saved on this device. Keep this tab open.', 'a future snooze retains the open-tab delivery guidance');
  assert.equal(reminderStatusText({ ...pending, schedule: { ...pending.schedule, cadence: 'daily' } }, english, undefined, true), 'Saved on this device. Keep this tab open.', 'a recurring reminder retains the guidance after an earlier occurrence');
  assert.equal(reminderStatusText({ ...pending, enabled: false, remote: { ...pending.remote, pendingOperation: 'cancel' } }, english, undefined, false), 'Cancellation pending', 'a disabled reminder does not receive delivery guidance');

  const held = new Map([[pending.id, pending.remote.idempotencyKey]]);
  assert.equal(reminderStatusText(pending, english, held, false), 'Waiting for server confirmation.', 'a held operation keeps its explicit pending transport status');
});

test('editor draft rejects an empty title but trims a valid standalone title without inventing a task owner', () => {
  const blank = buildReminderDraft({
    id: 'blank-title', title: '   ', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'blank-title-create',
  });
  assert.deepEqual(blank, { ok: false, message: 'Enter a reminder.' }, 'a whitespace-only prompt is not a usable reminder');

  const valid = buildReminderDraft({
    id: 'trimmed-title', title: '  Bring passport  ', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'trimmed-title-create',
  });
  assert.equal(valid.ok, true, 'a visible reminder text is a valid standalone reminder');
  assert.equal(valid.reminder.title, 'Bring passport', 'the persisted title has no accidental surrounding whitespace');
  assert.equal(valid.reminder.taskId, undefined, 'adding reminder text alone never creates a task link');
});

test('editor cancels through a new pending intent and only exposes confirmation for a complete remote identity', () => {
  const created = buildReminderDraft({
    id: 'reminder-a', title: 'Daily check-in', taskId: 'task-a', cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-a',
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
  const english = reminderText('en').reminder;
  const russian = reminderText('ru').reminder;
  const projectedActive = { ...cancelling, remote: { state: 'active' } };
  const missingVersion = { ...cancelling, remote: { state: 'active', scheduleId: 'server-a' } };
  const missingScheduleId = { ...cancelling, remote: { state: 'active', version: 2 } };
  const confirmed = { ...cancelling, remote: { state: 'active', scheduleId: 'server-a', version: 2 } };

  assert.equal(reminderStatusText(projectedActive, english), english.statusSavedLocally, 'an active planner projection alone is only saved on this device');
  assert.equal(reminderStatusText(projectedActive, russian), russian.statusSavedLocally, 'the localized projection status remains saved-only');
  assert.equal(reminderStatusText(missingVersion, english), english.statusSavedLocally, 'a schedule identity without its version is not confirmed');
  assert.equal(reminderStatusText(missingScheduleId, russian), russian.statusSavedLocally, 'a version without its schedule identity is not confirmed');
  assert.equal(reminderStatusText(confirmed, english), english.statusConfirmed, 'both accepted identity fields confirm the English status');
  assert.equal(reminderStatusText(confirmed, russian), russian.statusConfirmed, 'both accepted identity fields confirm the Russian status');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'cancelled' } }), 'Cancelled');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'failed' } }), 'Failed');
  assert.equal(reminderStatusText({ ...cancelling, remote: { state: 'already-delivered' } }), 'Reminder already delivered');
});

test('toggle, delete, and snooze preserve a recurring schedule rather than changing its remote recurrence boundary', () => {
  const recurring = {
    id: 'recurring-actions', title: 'Weekly review', taskId: 'task-a', enabled: true, kind: 'scheduled',
    schedule: { cadence: 'weekly', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:15:00.000Z' },
    remote: { state: 'active', scheduleId: 'server-recurring-actions', version: 3, occurrenceId: 'occurrence-recurring-actions', intentSequence: 3 },
  };
  const snoozed = buildReminderSnooze(recurring, NOW, 'snooze-recurring-actions');
  assert.equal(snoozed.snoozedUntil, '2026-12-08T12:10:00.000Z', 'snooze is exactly one local ten-minute observation');
  assert.deepEqual(snoozed.schedule, recurring.schedule, 'snoozing never rewrites the canonical recurring wall-clock schedule');
  assert.equal(snoozed.remote.scheduleId, recurring.remote.scheduleId, 'a local snooze retains the remote schedule identity');

  const disabled = buildReminderEnabled(snoozed, false, '2026-12-08T12:01:00.000Z', 'disable-recurring-actions');
  assert.equal(disabled?.enabled, false, 'the switch sends a cancellation intent rather than removing history');
  assert.equal(disabled?.remote.pendingOperation, 'cancel');
  const removed = buildReminderDeletion(snoozed, '2026-12-08T12:01:00.000Z', 'delete-recurring-actions');
  assert.equal(removed.deleted, true, 'delete hides the local card only after retaining its cancellation boundary');
  assert.deepEqual(removed.schedule, recurring.schedule, 'deleting does not mutate recurrence data a remote peer may still acknowledge');
});

test('editing a disabled reminder changes its text without reviving its pending remote cancellation', () => {
  const disabled = {
    id: 'disabled-edit', title: 'Old text', enabled: false, kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:15:00.000Z' },
    remote: { state: 'pending', pendingOperation: 'cancel', scheduleId: 'server-disabled-edit', version: 4, occurrenceId: 'occurrence-disabled-edit', idempotencyKey: 'cancel-k', intentSequence: 7, issuedAt: NOW },
  };
  const edited = buildReminderDraft({
    id: disabled.id, title: 'New text', cadence: 'daily', localDate: '2026-12-08', localTime: '12:30', timeZone: 'UTC', nowIso: '2026-12-08T12:01:00.000Z', idempotencyKey: 'must-not-replace-cancel',
  }, disabled);
  assert.equal(edited.ok, true);
  assert.equal(edited.reminder.enabled, false, 'text editing is not an enable action');
  assert.deepEqual(edited.reminder.remote, disabled.remote, 'the exact cancellation receipt boundary survives the editor');
  assert.equal(edited.reminder.title, 'New text');
  assert.equal(edited.reminder.schedule.localTime, '12:30');
});

test('editing a local create sends only the latest create, then an accepted receipt enables an identity-checked update', async () => {
  const first = buildReminderDraft({
    id: 'draft-a', title: 'Draft reminder', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-a-1',
  });
  assert.equal(first.ok, true);
  const editedBeforeReceipt = buildReminderDraft({
    id: 'draft-a', title: 'Draft reminder', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:30', timeZone: 'UTC', nowIso: '2026-12-08T12:01:00.000Z', idempotencyKey: 'create-a-2',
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
    id: 'draft-a', title: 'Draft reminder', taskId: 'task-a', cadence: 'once', localDate: '2026-12-08', localTime: '12:45', timeZone: 'UTC', nowIso: '2026-12-08T12:02:00.000Z', idempotencyKey: 'update-a-3',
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
    id: 'manual-off', title: 'Manual off reminder', taskId: 'task-a', cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nowIso: NOW, idempotencyKey: 'create-manual-off',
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

test('a time-only edit of a clamped monthly recurrence keeps the original monthly anchor', () => {
  const existing = {
    id: 'monthly-clamp',
    enabled: true,
    kind: 'scheduled',
    schedule: {
      cadence: 'monthly',
      anchorDate: '2026-01-30',
      missingDatePolicy: 'last-day',
      localDate: '2026-02-28',
      localTime: '09:00',
      timeZone: 'UTC',
      nextOccurrenceAt: '2026-02-28T09:00:00.000Z',
    },
    remote: { state: 'active', scheduleId: 'schedule-monthly-clamp', version: 3 },
  };

  const edited = buildReminderDraft({
    id: existing.id,
    title: 'Monthly anchor reminder',
    cadence: 'monthly',
    missingDatePolicy: 'last-day',
    localDate: '2026-02-28',
    localTime: '10:30',
    timeZone: 'UTC',
    nowIso: '2026-02-01T00:00:00.000Z',
    idempotencyKey: 'monthly-clamp-time-edit',
  }, existing);

  assert.equal(edited.ok, true);
  assert.equal(edited.reminder.schedule.anchorDate, '2026-01-30');
  assert.equal(edited.reminder.schedule.localDate, '2026-02-28');
  assert.equal(edited.reminder.schedule.localTime, '10:30');
  assert.equal(edited.reminder.schedule.nextOccurrenceAt, '2026-02-28T10:30:00.000Z');
});

test('changing a monthly missing-date policy rebuilds from the original anchor', () => {
  const existing = {
    id: 'monthly-policy',
    title: 'Pay rent',
    enabled: true,
    kind: 'scheduled',
    schedule: {
      cadence: 'monthly',
      anchorDate: '2026-01-30',
      missingDatePolicy: 'skip',
      localDate: '2026-03-30',
      localTime: '09:00',
      timeZone: 'UTC',
      nextOccurrenceAt: '2026-03-30T09:00:00.000Z',
    },
    remote: { state: 'active', scheduleId: 'schedule-monthly-policy', version: 3 },
  };

  const changed = buildReminderDraft({
    id: existing.id,
    title: existing.title,
    cadence: 'monthly',
    missingDatePolicy: 'last-day',
    localDate: existing.schedule.localDate,
    localTime: existing.schedule.localTime,
    timeZone: 'UTC',
    nowIso: '2026-02-01T00:00:00.000Z',
    idempotencyKey: 'monthly-policy-clamp',
  }, existing);

  assert.equal(changed.ok, true);
  assert.equal(changed.reminder.schedule.anchorDate, '2026-01-30');
  assert.equal(changed.reminder.schedule.localDate, '2026-02-28', 'the newly eligible February occurrence is not skipped');
  assert.equal(changed.reminder.schedule.nextOccurrenceAt, '2026-02-28T09:00:00.000Z');
});

test('a title-only update retains an active snooze and delivery receipts', () => {
  const existing = {
    id: 'editing-snooze',
    title: 'Old title',
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-09T12:15:00.000Z' },
    snoozedUntil: '2026-12-08T12:26:00.000Z',
    snoozedForOccurrenceId: 'daily-observed',
    lastFiredOccurrenceId: 'daily-observed',
    lastFiredAt: '2026-12-08T12:15:00.000Z',
    snoozeConsumedOccurrenceId: undefined,
    remote: { state: 'active', scheduleId: 'schedule-editing-snooze', version: 5, occurrenceId: 'daily-observed' },
  };

  const edited = buildReminderDraft({
    id: existing.id,
    title: 'New title',
    cadence: 'daily',
    localDate: existing.schedule.localDate,
    localTime: existing.schedule.localTime,
    timeZone: existing.schedule.timeZone,
    nowIso: '2026-12-08T12:17:00.000Z',
    idempotencyKey: 'editing-snooze-title',
  }, existing);

  assert.equal(edited.ok, true);
  assert.equal(edited.reminder.title, 'New title');
  assert.equal(edited.reminder.snoozedUntil, existing.snoozedUntil);
  assert.equal(edited.reminder.snoozedForOccurrenceId, existing.snoozedForOccurrenceId);
  assert.equal(edited.reminder.lastFiredOccurrenceId, existing.lastFiredOccurrenceId);
  assert.equal(edited.reminder.lastFiredAt, existing.lastFiredAt);
});

test('only a text edit retains delivery receipts when the next recurring occurrence advances', () => {
  const existing = {
    id: 'advanced-receipt',
    title: 'Original text',
    taskId: 'task-a',
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:15:00.000Z' },
    snoozedUntil: '2026-12-08T12:25:00.000Z',
    snoozedForOccurrenceId: 'old-occurrence',
    lastFiredOccurrenceId: 'old-occurrence',
    lastFiredAt: '2026-12-08T12:15:00.000Z',
    snoozeConsumedOccurrenceId: 'older-snooze',
    remote: { state: 'active', scheduleId: 'schedule-advanced-receipt', version: 4, occurrenceId: 'old-occurrence' },
  };
  const input = {
    id: existing.id,
    title: 'Renamed text',
    cadence: 'daily',
    localDate: existing.schedule.localDate,
    localTime: existing.schedule.localTime,
    timeZone: existing.schedule.timeZone,
    nowIso: '2026-12-09T12:17:00.000Z',
    idempotencyKey: 'advanced-receipt-title',
  };

  const titleOnly = buildReminderDraft({ ...input, taskId: 'task-a' }, existing);
  assert.equal(titleOnly.ok, true);
  assert.equal(titleOnly.reminder.schedule.nextOccurrenceAt, '2026-12-10T12:15:00.000Z');
  assert.equal(titleOnly.reminder.lastFiredOccurrenceId, existing.lastFiredOccurrenceId);
  assert.equal(titleOnly.reminder.lastFiredAt, existing.lastFiredAt);
  assert.equal(titleOnly.reminder.snoozeConsumedOccurrenceId, existing.snoozeConsumedOccurrenceId);

  const rescheduled = buildReminderDraft({ ...input, taskId: 'task-a', localTime: '12:30', idempotencyKey: 'advanced-receipt-reschedule' }, existing);
  assert.equal(rescheduled.ok, true);
  assert.equal(rescheduled.reminder.lastFiredOccurrenceId, undefined);
  assert.equal(rescheduled.reminder.lastFiredAt, undefined);
  assert.equal(rescheduled.reminder.snoozeConsumedOccurrenceId, undefined);

  const relinked = buildReminderDraft({ ...input, taskId: 'task-b', idempotencyKey: 'advanced-receipt-relink' }, existing);
  assert.equal(relinked.ok, true);
  assert.equal(relinked.reminder.lastFiredOccurrenceId, undefined);
  assert.equal(relinked.reminder.lastFiredAt, undefined);
  assert.equal(relinked.reminder.snoozeConsumedOccurrenceId, undefined);
});

function savedReminder(overrides = {}) {
  return {
    id: 'save-rebase',
    title: 'Original title',
    taskId: 'task-save-rebase',
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2026-12-09', localTime: '12:15', timeZone: 'UTC', nextOccurrenceAt: '2026-12-09T12:15:00.000Z' },
    remote: { state: 'active', scheduleId: 'schedule-save-rebase', version: 7, occurrenceId: 'occurrence-save-rebase' },
    ...overrides,
  };
}

function firingReceipt(record) {
  return {
    ...record,
    lastFiredOccurrenceId: 'fired-save-rebase',
    lastFiredAt: '2026-12-09T12:15:00.000Z',
    snoozeConsumedOccurrenceId: 'snooze-save-rebase',
  };
}

test('a concurrent firing receipt rebases onto a title-only editor save', () => {
  const expected = savedReminder();
  const current = firingReceipt(expected);
  const draft = { ...expected, title: 'Renamed reminder' };

  const rebased = rebaseReminderEditorSave(draft, expected, current);

  assert.ok(rebased);
  assert.equal(rebased.expected, current, 'the newest receipt becomes the CAS expected value');
  assert.equal(rebased.record.title, 'Renamed reminder');
  assert.equal(rebased.record.lastFiredOccurrenceId, current.lastFiredOccurrenceId);
  assert.equal(rebased.record.lastFiredAt, current.lastFiredAt);
  assert.equal(rebased.record.snoozeConsumedOccurrenceId, current.snoozeConsumedOccurrenceId);
});

test('a reschedule clears stale firing receipts even without a concurrent receipt', () => {
  const expected = savedReminder();
  const draft = {
    ...firingReceipt(expected),
    schedule: { ...expected.schedule, localDate: '2026-12-10', nextOccurrenceAt: '2026-12-10T12:15:00.000Z' },
  };

  const rebased = rebaseReminderEditorSave(draft, expected, expected);

  assert.ok(rebased);
  assert.equal(rebased.record.lastFiredOccurrenceId, undefined);
  assert.equal(rebased.record.lastFiredAt, undefined);
  assert.equal(rebased.record.snoozeConsumedOccurrenceId, undefined);
});

test('a reschedule never carries a concurrently fired receipt into the new occurrence', () => {
  const expected = savedReminder();
  const current = firingReceipt(expected);
  const draft = {
    ...firingReceipt(expected),
    schedule: { ...expected.schedule, localDate: '2026-12-10', nextOccurrenceAt: '2026-12-10T12:15:00.000Z' },
  };

  const rebased = rebaseReminderEditorSave(draft, expected, current);

  assert.ok(rebased);
  assert.equal(rebased.expected, current);
  assert.equal(rebased.record.lastFiredOccurrenceId, undefined);
  assert.equal(rebased.record.lastFiredAt, undefined);
  assert.equal(rebased.record.snoozeConsumedOccurrenceId, undefined);
});

test('a real concurrent title or schedule edit cannot be rebased as a receipt-only save', () => {
  const expected = savedReminder();
  const draft = { ...expected, title: 'My editor title' };
  const changedTitle = { ...expected, title: 'Other editor title' };
  const changedSchedule = {
    ...expected,
    schedule: { ...expected.schedule, localDate: '2026-12-10', nextOccurrenceAt: '2026-12-10T12:15:00.000Z' },
  };

  assert.equal(rebaseReminderEditorSave(draft, expected, changedTitle), null);
  assert.equal(rebaseReminderEditorSave(draft, expected, changedSchedule), null);
});
