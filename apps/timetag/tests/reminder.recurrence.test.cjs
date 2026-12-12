const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const contractPath = path.join(appRoot, 'src', 'domain', 'reminder.contract.ts');
const {
  buildReminderSchedule,
  createReminderCommand,
  createReminderContractEmulator,
  nextFutureOccurrence,
  previewFutureOccurrences,
} = loadTypeScriptModule(contractPath);

function monthlySchedule(overrides = {}, nowIso = '2026-01-01T00:00:00.000Z') {
  const schedule = buildReminderSchedule({
    cadence: 'monthly',
    localDate: '2026-01-30',
    localTime: '09:00',
    timeZone: 'UTC',
    ...overrides,
  }, nowIso);
  assert.ok(schedule, 'fixture must produce a coherent initial recurrence');
  return schedule;
}

test('monthly fixed-date recurrence skips missing dates by default and keeps its original anchor date', () => {
  const initial = monthlySchedule();
  const next = nextFutureOccurrence(initial, '2026-02-01T00:00:00.000Z');

  assert.ok(next);
  assert.equal(next.anchorDate, '2026-01-30');
  assert.equal(next.localDate, '2026-03-30', '30 February is skipped instead of silently shifted');
  assert.equal(next.nextOccurrenceAt, '2026-03-30T09:00:00.000Z');
});

test('monthly fixed-date recurrence can clamp the missing February date and then returns to its anchor day', () => {
  const initial = monthlySchedule({ missingDatePolicy: 'last-day' });
  const february = nextFutureOccurrence(initial, '2026-02-01T00:00:00.000Z');

  assert.ok(february);
  assert.equal(february.anchorDate, '2026-01-30');
  assert.equal(february.localDate, '2026-02-28');

  const march = nextFutureOccurrence(february, '2026-03-01T00:00:00.000Z');
  assert.ok(march);
  assert.equal(march.anchorDate, '2026-01-30');
  assert.equal(march.localDate, '2026-03-30', 'the temporary February clamp does not become the new monthly day');
});

test('last-day monthly recurrence remains the last calendar day rather than a clamped fixed-date recurrence', () => {
  const initial = buildReminderSchedule({
    cadence: 'monthly-last-day', localDate: '2026-01-31', localTime: '09:00', timeZone: 'UTC',
  }, '2026-01-01T00:00:00.000Z');
  assert.ok(initial);

  const dates = previewFutureOccurrences(initial, '2026-02-01T00:00:00.000Z', 3).map((schedule) => schedule.localDate);
  assert.deepEqual(dates, ['2026-02-28', '2026-03-31', '2026-04-30']);
});

test('monthly-last-day normalizes the calendar day before validating a DST wall time', () => {
  const schedule = buildReminderSchedule({
    cadence: 'monthly-last-day',
    // This source date is a New York spring-forward gap. The actual March
    // occurrence is March 31, where 02:30 is a valid local wall time.
    localDate: '2027-03-14',
    localTime: '02:30',
    timeZone: 'America/New_York',
  }, '2027-03-01T00:00:00.000Z');

  assert.ok(schedule, 'the normalized month-end occurrence is schedulable');
  assert.equal(schedule.localDate, '2027-03-31');
  assert.equal(schedule.nextOccurrenceAt, '2027-03-31T06:30:00.000Z');
});

test('yearly February 29 follows the selected missing-date policy while preserving the leap-day anchor', () => {
  const skip = buildReminderSchedule({
    cadence: 'yearly', localDate: '2024-02-29', localTime: '09:00', timeZone: 'UTC',
  }, '2024-01-01T00:00:00.000Z');
  const clamp = buildReminderSchedule({
    cadence: 'yearly', localDate: '2024-02-29', localTime: '09:00', timeZone: 'UTC', missingDatePolicy: 'last-day',
  }, '2024-01-01T00:00:00.000Z');
  assert.ok(skip && clamp);

  const skipped = nextFutureOccurrence(skip, '2025-01-01T00:00:00.000Z');
  const clamped = nextFutureOccurrence(clamp, '2025-01-01T00:00:00.000Z');
  assert.ok(skipped && clamped);
  assert.equal(skipped.localDate, '2028-02-29');
  assert.equal(clamped.localDate, '2025-02-28');
  assert.equal(clamped.anchorDate, '2024-02-29');
});

test('a future persisted instant inconsistent with its calendar wall time is recalculated instead of trusted', () => {
  const stale = {
    ...monthlySchedule(),
    localDate: '2026-01-30',
    localTime: '09:00',
    // This instant is still future at `now`, but represents 10:00 rather than
    // the persisted 09:00 wall clock. Returning it unchanged would deliver at
    // the wrong local time after a stale/partial write.
    nextOccurrenceAt: '2026-01-30T10:00:00.000Z',
  };
  const resolved = nextFutureOccurrence(stale, '2026-01-01T00:00:00.000Z');

  assert.ok(resolved);
  assert.notEqual(resolved.nextOccurrenceAt, stale.nextOccurrenceAt);
  assert.equal(resolved.localDate, '2026-01-30', 'the still-future calendar occurrence is recomputed from the schedule');
  assert.equal(resolved.nextOccurrenceAt, '2026-01-30T09:00:00.000Z');
});

test('a persisted recurrence advances idempotently after reload and transport replay cannot create a duplicate delivery record', async () => {
  const initial = monthlySchedule({ missingDatePolicy: 'last-day' });
  const nowIso = '2026-02-01T00:00:00.000Z';
  const resumed = nextFutureOccurrence(structuredClone(initial), nowIso);
  const resumedAgain = nextFutureOccurrence(structuredClone(initial), nowIso);
  assert.deepEqual(resumedAgain, resumed, 'reloading the same persisted schedule resolves one stable next occurrence');

  const reminder = {
    id: 'monthly-replay', taskId: 'task-a', enabled: true, kind: 'scheduled', schedule: resumed,
    remote: { state: 'pending', idempotencyKey: 'monthly-replay-create', intentSequence: 1 },
  };
  const emulator = createReminderContractEmulator({ now: () => nowIso });
  const command = createReminderCommand(reminder, 'create', nowIso, 'monthly-replay-create');
  const first = await emulator.execute(command);
  const replay = await emulator.execute(command);
  assert.deepEqual(replay, first, 'the same delivery request is idempotent');
  assert.equal(emulator.snapshot().length, 1, 'a reload/retry cannot create a second server-side schedule');
});
