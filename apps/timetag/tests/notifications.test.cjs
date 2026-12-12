const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const subjectPath = path.join(appRoot, 'src', 'features', 'notifications', 'notification-events.ts');
const { deriveDueReminderAlertEvents, deriveTimerAlertEvents, getReminderObservation } = loadTypeScriptModule(subjectPath);
const timerPath = path.join(appRoot, 'src', 'domain', 'timer.logic.ts');
const { tickTimer, tickTimerWithBoundaries, recoverPomodoroBoundariesFromSnapshot, toggleTimerState } = loadTypeScriptModule(timerPath);

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const DUE = new Date(NOW).toISOString();

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 60,
    originalDurationSec: 60,
    timerStatus: 'running',
    timerControls: { autoStart: false, autoPlay: true, autoReset: false, allowOverdue: true },
    reminders: [],
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

function reminder(id, overrides = {}) {
  return {
    id,
    enabled: true,
    kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: DUE },
    remote: { state: 'active', scheduleId: `schedule-${id}`, version: 1, occurrenceId: `occurrence-${id}` },
    ...overrides,
  };
}

test('delivery text uses authored reminder text, while an older linked record falls back to its task title', () => {
  const standalone = reminder('passport', { title: 'Renew passport' });
  const linked = reminder('documents', { title: 'Bring passport', taskId: 'travel-task' });
  const olderLinked = reminder('old-documents', { taskId: 'travel-task' });
  const [standaloneEvent] = deriveDueReminderAlertEvents([standalone], [], NOW);
  const [linkedEvent] = deriveDueReminderAlertEvents([linked], [task('travel-task', { title: 'Prepare travel documents' })], NOW);
  const [olderLinkedEvent] = deriveDueReminderAlertEvents([olderLinked], [task('travel-task', { title: 'Prepare travel documents' })], NOW);

  assert.equal(standaloneEvent.title, 'Reminder: Renew passport', 'standalone delivery speaks the user-entered reminder text');
  assert.equal(linkedEvent.title, 'Reminder: Bring passport', 'a task link does not erase the user-authored reminder text');
  assert.equal(olderLinkedEvent.title, 'Reminder: Prepare travel documents', 'older linked records without the new title retain their established task-title fallback');
  assert.equal(linkedEvent.taskId, 'travel-task');
});

test('an older already-delivered one-time schedule can deliver its one explicit local snooze', () => {
  const snoozedAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const delivered = reminder('older-once', {
    title: 'Call the dentist',
    remote: { state: 'already-delivered', scheduleId: 'server-older-once', version: 2, occurrenceId: 'server-occurrence-older-once' },
    snoozedUntil: snoozedAt,
    snoozedForOccurrenceId: 'server-occurrence-older-once',
  });
  const observation = getReminderObservation(delivered, [], new Date(NOW).toISOString());
  assert.equal(observation?.schedule.nextOccurrenceAt, snoozedAt, 'the old server receipt has one explicit local snooze observation');
  assert.equal(deriveDueReminderAlertEvents([{ ...delivered, schedule: observation.schedule }], [], Date.parse(snoozedAt) - 1).length, 0, 'the deferral does not signal early');
  assert.equal(deriveDueReminderAlertEvents([{ ...delivered, schedule: observation.schedule }], [], Date.parse(snoozedAt)).length, 1, 'the deferred one-time observation signals once at its local snooze instant');
});

test('a snooze remains locally deliverable at its exact due instant', () => {
  const snoozedAt = new Date(NOW + 60_000).toISOString();
  const delivered = reminder('snooze-boundary', {
    remote: { state: 'already-delivered', scheduleId: 'server-snooze-boundary', version: 2, occurrenceId: 'observed-boundary' },
    snoozedUntil: snoozedAt,
    snoozedForOccurrenceId: 'observed-boundary',
  });
  const originalDateNow = Date.now;
  Date.now = () => Date.parse(snoozedAt);
  try {
    assert.equal(
      deriveDueReminderAlertEvents([{ ...delivered, schedule: { ...delivered.schedule, nextOccurrenceAt: snoozedAt } }], [], Date.parse(snoozedAt)).length,
      1,
      'an unconsumed snooze signals when due instead of becoming ineligible at its boundary',
    );
  } finally {
    Date.now = originalDateNow;
  }
});

test('a pending snooze retains a remote observed occurrence identity', () => {
  const snoozedAt = new Date(NOW + 10 * 60_000).toISOString();
  const record = reminder('remote-observation', {
    remote: { state: 'pending', pendingOperation: 'update', scheduleId: 'server-remote-observation', version: 4, occurrenceId: 'remote-observed' },
    snoozedUntil: snoozedAt,
    snoozedForOccurrenceId: 'remote-observed',
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '12:00', timeZone: 'UTC', nextOccurrenceAt: DUE },
  });
  const originalDateNow = Date.now;
  Date.now = () => NOW;
  try {
    assert.equal(getReminderObservation(record, [], new Date(NOW).toISOString())?.schedule.nextOccurrenceAt, snoozedAt);
  } finally {
    Date.now = originalDateNow;
  }
});

test('a later snooze follows a due regular recurrence instead of being discarded', () => {
  const record = reminder('snooze-after-regular', {
    remote: { state: 'active', scheduleId: 'server-snooze-after-regular', version: 4, occurrenceId: 'observed-earlier' },
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:05', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:05:00.000Z' },
    lastFiredOccurrenceId: 'observed-earlier',
    lastFiredAt: '2026-12-08T11:00:00.000Z',
    snoozedUntil: '2026-12-08T12:10:00.000Z',
    snoozedForOccurrenceId: 'observed-earlier',
  });

  assert.equal(
    getReminderObservation(record, [], '2026-12-08T12:00:00.000Z')?.schedule.nextOccurrenceAt,
    '2026-12-08T12:05:00.000Z',
    'the canonical regular occurrence stays first',
  );

  const afterRegular = {
    ...record,
    lastFiredOccurrenceId: 'regular-observed',
    lastFiredAt: '2026-12-08T12:05:00.000Z',
  };
  assert.equal(
    getReminderObservation(afterRegular, [], '2026-12-08T12:05:00.000Z')?.schedule.nextOccurrenceAt,
    afterRegular.snoozedUntil,
    'the old occurrence snooze remains available before tomorrow\'s regular recurrence',
  );
});

test('an observation cursor past a snooze advances a recurring schedule to its next real occurrence', () => {
  const record = reminder('expired-snooze-recurring', {
    remote: { state: 'active', scheduleId: 'server-expired-snooze-recurring', version: 4, occurrenceId: 'observed-before-snooze' },
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:05', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:05:00.000Z' },
    lastFiredOccurrenceId: 'observed-before-snooze',
    lastFiredAt: '2026-12-08T11:00:00.000Z',
    snoozedUntil: '2026-12-08T12:10:00.000Z',
    snoozedForOccurrenceId: 'observed-before-snooze',
  });

  assert.equal(
    getReminderObservation(record, [], '2026-12-08T12:11:00.000Z')?.schedule.nextOccurrenceAt,
    '2026-12-09T12:05:00.000Z',
    'a stale snooze cannot be selected again after the observation cursor has passed it',
  );
});

test('an observation cursor past a one-time snooze has no stale fallback', () => {
  const record = reminder('expired-snooze-once', {
    remote: { state: 'active', scheduleId: 'server-expired-snooze-once', version: 4, occurrenceId: 'observed-before-snooze' },
    schedule: { cadence: 'once', localDate: '2026-12-08', localTime: '12:05', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:05:00.000Z' },
    lastFiredOccurrenceId: 'observed-before-snooze',
    lastFiredAt: '2026-12-08T11:00:00.000Z',
    snoozedUntil: '2026-12-08T12:10:00.000Z',
    snoozedForOccurrenceId: 'observed-before-snooze',
  });

  assert.equal(getReminderObservation(record, [], '2026-12-08T12:11:00.000Z'), null);
});

test('an observation opened exactly at a snooze instant still exposes that snooze', () => {
  const record = reminder('exact-snooze-observation', {
    remote: { state: 'active', scheduleId: 'server-exact-snooze-observation', version: 4, occurrenceId: 'observed-before-snooze' },
    schedule: { cadence: 'daily', localDate: '2026-12-08', localTime: '12:05', timeZone: 'UTC', nextOccurrenceAt: '2026-12-08T12:05:00.000Z' },
    lastFiredOccurrenceId: 'observed-before-snooze',
    lastFiredAt: '2026-12-08T11:00:00.000Z',
    snoozedUntil: '2026-12-08T12:10:00.000Z',
    snoozedForOccurrenceId: 'observed-before-snooze',
  });

  assert.equal(
    getReminderObservation(record, [], '2026-12-08T12:10:00.000Z')?.schedule.nextOccurrenceAt,
    record.snoozedUntil,
  );
});

test('Duration produces one timer event at its first zero crossing, including elapsed overdue time', () => {
  const before = task('duration', { remainingSec: 1, lastTimerUpdateAt: new Date(NOW - 1_000).toISOString() });
  const atZero = { ...before, remainingSec: 0, updatedAt: new Date(NOW).toISOString() };
  const overtime = { ...atZero, remainingSec: -12, updatedAt: new Date(NOW + 12_000).toISOString() };

  const first = deriveTimerAlertEvents([before], [atZero]);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'timer-ended');
  assert.equal(first[0].soundAllowed, true);
  assert.deepEqual(deriveTimerAlertEvents([atZero], [overtime]), [], 'continued overdue time is not a second logical end');
});

test('Pomodoro phase boundaries classify work and break events once, regardless of auto-start state', () => {
  const work = task('pomodoro', {
    timerMode: 'pomodoro',
    pomodoro: { currentCycle: 0, isBreak: false, autoPlay: true, autoStart: true },
  });
  const startedBreak = { ...work, pomodoro: { ...work.pomodoro, isBreak: true }, updatedAt: new Date(NOW + 1_000).toISOString() };
  const nextWork = { ...startedBreak, pomodoro: { ...startedBreak.pomodoro, isBreak: false, currentCycle: 1 }, updatedAt: new Date(NOW + 2_000).toISOString() };

  assert.deepEqual(deriveTimerAlertEvents([work], [startedBreak]).map((event) => event.kind), ['timer-ended']);
  assert.deepEqual(deriveTimerAlertEvents([startedBreak], [nextWork]).map((event) => event.kind), ['pomodoro-break-ended']);
  assert.equal(deriveTimerAlertEvents([work], [work]).length, 0, 'unchanged auto-start state does not duplicate an event');
});

test('a delayed Pomodoro tick publishes the recent break boundary after crossing work and an auto-start break', () => {
  const anchor = new Date(NOW).toISOString();
  const startedWork = task('delayed-pomodoro', {
    timerMode: 'pomodoro',
    remainingSec: 1,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    pomodoro: {
      cycles: 2,
      workDurationMin: 1,
      shortBreakMin: 1,
      longBreakMin: 1,
      currentCycle: 0,
      isBreak: false,
      autoStartBreakAfterFocus: true,
      autoStartFocusAfterBreak: true,
      autoPlay: true,
    },
  });
  const delayedAt = new Date(NOW + 62_000).toISOString();
  const result = tickTimerWithBoundaries(startedWork, delayedAt);
  const after = { ...startedWork, ...result.patch };

  assert.equal(after.pomodoro.isBreak, false, 'the state has already re-entered work');
  assert.equal(after.remainingSec, 59);
  assert.deepEqual(result.boundaries, [
    { kind: 'work-ended', at: new Date(NOW + 1_000).toISOString() },
    { kind: 'break-ended', at: new Date(NOW + 61_000).toISOString() },
  ]);
  assert.deepEqual(
    deriveTimerAlertEvents([startedWork], [after], result.boundaries.map((boundary) => ({ taskId: startedWork.id, ...boundary }))).map((event) => [event.kind, event.occurredAt]),
    [
      ['timer-ended', new Date(NOW + 1_000).toISOString()],
      ['pomodoro-break-ended', new Date(NOW + 61_000).toISOString()],
    ],
    'the event mapper preserves the work boundary for a channel policy that does not use the later break boundary',
  );
  assert.deepEqual(tickTimerWithBoundaries(after, new Date(NOW + 63_000).toISOString()).boundaries, [], 'the next tick does not replay either crossed boundary');
});

test('a live peer snapshot recovers the canonical work boundary that its silent hydration already crossed', () => {
  const anchor = new Date(NOW).toISOString();
  const previous = task('peer-work-boundary', {
    timerMode: 'pomodoro',
    remainingSec: 1,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    pomodoro: {
      cycles: 2,
      workDurationMin: 1,
      shortBreakMin: 1,
      longBreakMin: 1,
      currentCycle: 0,
      isBreak: false,
      autoStartBreakAfterFocus: true,
      autoStartFocusAfterBreak: true,
      autoPlay: true,
    },
  });
  const peerSnapshot = {
    ...previous,
    remainingSec: 59,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW + 2_000).toISOString(),
    updatedAt: new Date(NOW + 2_000).toISOString(),
    pomodoro: { ...previous.pomodoro, currentCycle: 1, isBreak: true },
  };

  assert.deepEqual(
    recoverPomodoroBoundariesFromSnapshot(previous, peerSnapshot, new Date(NOW + 2_000).toISOString()),
    [{ kind: 'work-ended', at: new Date(NOW + 1_000).toISOString() }],
    'the recovered event keeps the canonical boundary identity used by a normal tick',
  );
});

test('a reset or changed Pomodoro lineage cannot manufacture a live peer boundary', () => {
  const anchor = new Date(NOW).toISOString();
  const previous = task('peer-reset', {
    timerMode: 'pomodoro',
    remainingSec: 1,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    pomodoro: {
      cycles: 2,
      workDurationMin: 1,
      shortBreakMin: 1,
      longBreakMin: 1,
      currentCycle: 0,
      isBreak: false,
      autoStartBreakAfterFocus: true,
      autoStartFocusAfterBreak: true,
      autoPlay: true,
    },
  });
  const resetSnapshot = {
    ...previous,
    remainingSec: 120,
    originalDurationSec: 120,
    lastTimerUpdateAt: new Date(NOW + 2_000).toISOString(),
    pomodoro: { ...previous.pomodoro, workDurationMin: 2, isBreak: false },
  };

  assert.deepEqual(
    recoverPomodoroBoundariesFromSnapshot(previous, resetSnapshot, new Date(NOW + 2_000).toISOString()),
    [],
    'a changed configuration is a new lineage, not a delayed completion',
  );
});

test('a live peer terminal final-break snapshot preserves its prior-anchor boundary without crossing into a new epoch', () => {
  const anchor = new Date(NOW).toISOString();
  const previous = task('peer-final-break', {
    timerMode: 'pomodoro',
    remainingSec: 2,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    pomodoro: {
      cycles: 1,
      workDurationMin: 1,
      shortBreakMin: 1,
      longBreakMin: 1,
      currentCycle: 1,
      isBreak: true,
      autoStartBreakAfterFocus: true,
      autoStartFocusAfterBreak: true,
      autoPlay: true,
    },
  });
  const terminalSnapshot = {
    ...previous,
    remainingSec: 0,
    timerStatus: 'expired',
    lastTimerUpdateAt: undefined,
  };
  const liveAt = new Date(NOW + 7_000).toISOString();

  assert.deepEqual(
    recoverPomodoroBoundariesFromSnapshot(previous, terminalSnapshot, liveAt),
    [{ kind: 'break-ended', at: new Date(NOW + 2_000).toISOString() }],
    'a terminal peer state has the same boundary identity as the running timer that reached it',
  );
  assert.deepEqual(
    recoverPomodoroBoundariesFromSnapshot(previous, { ...terminalSnapshot, updatedAt: liveAt }, liveAt),
    [],
    'a new epoch cannot be inferred as a late final-break completion',
  );
});

test('explicit task sound opt-out survives globally enabled alert defaults', () => {
  const before = task('muted', { remainingSec: 1, timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: true } });
  const after = { ...before, remainingSec: 0 };
  const [event] = deriveTimerAlertEvents([before], [after]);

  assert.ok(event);
  assert.equal(event.soundAllowed, false);
  assert.equal(event.kind, 'timer-ended');
});

test('Duration auto-reset retains one end event without replaying it after the reset tick', () => {
  const before = task('auto-reset', {
    remainingSec: 10,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW - 10_000).toISOString(),
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const reset = { ...before, remainingSec: 60, lastTimerUpdateAt: new Date(NOW).toISOString() };
  const later = { ...reset, remainingSec: 59, lastTimerUpdateAt: new Date(NOW + 1_000).toISOString() };

  assert.equal(deriveTimerAlertEvents([before], [reset]).length, 1);
  assert.deepEqual(deriveTimerAlertEvents([reset], [later]), []);
});

test('an explicit pause after an auto-reset Duration crossing preserves its one canonical end event', () => {
  const before = task('paused-auto-reset', {
    remainingSec: 10,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW).toISOString(),
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const pausedAfterReset = {
    ...before,
    remainingSec: 60,
    timerStatus: 'paused',
    lastTimerUpdateAt: undefined,
    pausedTimerRemainderMs: 0,
    updatedAt: new Date(NOW + 10_000).toISOString(),
  };

  const pauseAtByTask = new Map([[before.id, new Date(NOW + 10_000).toISOString()]]);
  const [event] = deriveTimerAlertEvents([before], [pausedAfterReset], [], pauseAtByTask);

  assert.ok(event);
  assert.equal(event.kind, 'timer-ended');
  assert.equal(event.occurredAt, new Date(NOW + 10_000).toISOString());
  assert.deepEqual(deriveTimerAlertEvents([pausedAfterReset], [pausedAfterReset], [], pauseAtByTask), [], 'the paused post-reset sample does not replay the end');
});

test('an auto-reset Duration restart begins a fresh alert epoch after a fractional pause', () => {
  const running = task('restarted-auto-reset', {
    remainingSec: 1,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW).toISOString(),
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const paused = { ...running, ...toggleTimerState(running, new Date(NOW + 500).toISOString()) };
  const resumed = { ...paused, ...toggleTimerState(paused, new Date(NOW + 2_000).toISOString()) };

  assert.equal(resumed.lastTimerUpdateAt, new Date(NOW + 1_500).toISOString(), 'resume retains the fractional pause remainder as its fresh run anchor');
  assert.deepEqual(
    deriveTimerAlertEvents([running], [resumed]),
    [],
    'elapsed time spanning a pause is not an auto-reset crossing in the new run epoch',
  );
  assert.deepEqual(deriveTimerAlertEvents([resumed], [resumed]), [], 'the resumed snapshot cannot replay an old run');

  const crossed = { ...resumed, ...tickTimer(resumed, new Date(NOW + 2_500).toISOString()) };
  const [event] = deriveTimerAlertEvents([resumed], [crossed]);

  assert.ok(event, 'the first uninterrupted tick in the new epoch crosses once');
  assert.equal(event.occurredAt, new Date(NOW + 2_500).toISOString());
  assert.equal(event.id, `timer:${running.id}:${event.occurredAt}`);
  assert.deepEqual(deriveTimerAlertEvents([crossed], [crossed]), [], 'the new crossing does not replay from a stable snapshot');
});

test('a peer paused Duration snapshot cannot infer an auto-reset end from later lifecycle metadata', () => {
  const before = task('peer-paused-auto-reset', {
    remainingSec: 10,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW).toISOString(),
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const peerPausedAfterLifecycleChange = {
    ...before,
    remainingSec: 60,
    timerStatus: 'paused',
    lastTimerUpdateAt: undefined,
    pausedTimerRemainderMs: 0,
    updatedAt: new Date(NOW + 86_400_000).toISOString(),
  };

  assert.deepEqual(
    deriveTimerAlertEvents([before], [peerPausedAfterLifecycleChange], []),
    [],
    'a generic peer snapshot has no authoritative local pause sample',
  );
});

test('a user pause exposes only crossed Pomodoro boundaries to the alert contract', () => {
  const runningWork = task('paused-pomodoro-boundary', {
    timerMode: 'pomodoro',
    remainingSec: 1,
    originalDurationSec: 60,
    lastTimerUpdateAt: new Date(NOW).toISOString(),
    pomodoro: {
      cycles: 2,
      workDurationMin: 1,
      shortBreakMin: 1,
      longBreakMin: 1,
      currentCycle: 0,
      isBreak: false,
      autoStartBreakAfterFocus: false,
      autoStartFocusAfterBreak: true,
      autoPlay: true,
    },
  });
  const pausedBreak = {
    ...runningWork,
    remainingSec: 60,
    originalDurationSec: 60,
    timerStatus: 'paused',
    lastTimerUpdateAt: undefined,
    pausedTimerRemainderMs: undefined,
    pomodoro: { ...runningWork.pomodoro, currentCycle: 1, isBreak: true },
    updatedAt: new Date(NOW + 1_000).toISOString(),
  };
  const boundaries = [{ taskId: runningWork.id, kind: 'work-ended', at: new Date(NOW + 1_000).toISOString() }];

  assert.deepEqual(
    deriveTimerAlertEvents([runningWork], [pausedBreak], boundaries).map((event) => [event.kind, event.occurredAt]),
    [['timer-ended', new Date(NOW + 1_000).toISOString()]],
  );
  assert.deepEqual(deriveTimerAlertEvents([runningWork], [{ ...runningWork, timerStatus: 'paused', lastTimerUpdateAt: undefined }], []), [], 'a pause before the boundary stays silent');
});

test('a delayed auto-reset Duration reports its latest completed interval boundary', () => {
  const anchor = new Date(NOW).toISOString();
  const before = task('delayed-auto-reset', {
    remainingSec: 60,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const after = { ...before, remainingSec: 59, lastTimerUpdateAt: new Date(NOW + 181_000).toISOString() };
  const [event] = deriveTimerAlertEvents([before], [after]);

  assert.ok(event);
  assert.equal(event.kind, 'timer-ended');
  assert.equal(event.occurredAt, new Date(NOW + 180_000).toISOString(), 'the notification represents the latest completed 12:03 interval, not the stale first one');
  assert.equal(event.id, `timer:${before.id}:${event.occurredAt}`);
  assert.deepEqual(deriveTimerAlertEvents([after], [{ ...after, remainingSec: 58, lastTimerUpdateAt: new Date(NOW + 182_000).toISOString() }]), []);
});

test('a partial first auto-reset interval reports its last real crossing instead of an elapsed-minute multiple', () => {
  const anchor = new Date(NOW).toISOString();
  const before = task('partial-auto-reset', {
    remainingSec: 10,
    originalDurationSec: 60,
    lastTimerUpdateAt: anchor,
    timerControls: { autoStart: true, autoPlay: true, autoReset: true, allowOverdue: false },
  });
  const firstPatch = tickTimer(before, new Date(NOW + 181_000).toISOString());
  const afterFirstDelay = { ...before, ...firstPatch };
  const [firstEvent] = deriveTimerAlertEvents([before], [afterFirstDelay]);

  assert.equal(afterFirstDelay.remainingSec, 9, 'the domain tick remains the source of truth for the delayed state');
  assert.ok(firstEvent);
  assert.equal(firstEvent.occurredAt, new Date(NOW + 130_000).toISOString(), 'crossings are at +10, +70 and +130 seconds');

  const secondPatch = tickTimer(afterFirstDelay, new Date(NOW + 190_000).toISOString());
  const afterSecondDelay = { ...afterFirstDelay, ...secondPatch };
  const [secondEvent] = deriveTimerAlertEvents([afterFirstDelay], [afterSecondDelay]);

  assert.equal(afterSecondDelay.remainingSec, 60);
  assert.ok(secondEvent);
  assert.equal(secondEvent.occurredAt, new Date(NOW + 190_000).toISOString(), 'the next genuine crossing becomes the new single cue');
  assert.equal(deriveTimerAlertEvents([afterSecondDelay], [afterSecondDelay]).length, 0, 'a stable sample never replays the cue');
});

test('the final Pomodoro break emits once when it expires and has no stale replay', () => {
  const finalBreak = task('final-break', {
    timerMode: 'pomodoro',
    remainingSec: 1,
    pomodoro: { currentCycle: 1, cycles: 1, isBreak: true, autoPlay: true, autoStart: true },
    lastTimerUpdateAt: new Date(NOW - 1_000).toISOString(),
  });
  const expired = { ...finalBreak, remainingSec: 0, timerStatus: 'expired', lastTimerUpdateAt: undefined };

  assert.deepEqual(deriveTimerAlertEvents([finalBreak], [expired]).map((event) => event.kind), ['pomodoro-break-ended']);
  assert.deepEqual(deriveTimerAlertEvents([expired], [expired]), [], 'an already expired final break is not replayed');
});

test('due reminders retain the approved local pending intent cases and reject cancellation or terminal states', () => {
  const activeTask = task('linked');
  const deliverable = [
    reminder('active'),
    reminder('create', { remote: { state: 'pending', pendingOperation: 'create' } }),
    reminder('update', { remote: { state: 'pending', pendingOperation: 'update' } }),
    reminder('undo', { remote: { state: 'pending', pendingOperation: 'task-undo-delete', issuedAt: new Date(NOW - 1_000).toISOString() } }),
    reminder('reopen', { remote: { state: 'pending', pendingOperation: 'task-reopen', issuedAt: new Date(NOW - 1_000).toISOString() } }),
  ];
  const blocked = [
    reminder('cancel', { remote: { state: 'pending', pendingOperation: 'cancel' } }),
    reminder('done', { remote: { state: 'pending', pendingOperation: 'task-done' } }),
    reminder('delete', { remote: { state: 'pending', pendingOperation: 'task-delete' } }),
    reminder('failed', { remote: { state: 'failed' } }),
    reminder('delivered', { remote: { state: 'already-delivered' } }),
    { id: 'legacy', markerId: 'legacy', taskId: 'linked', enabled: true, kind: 'legacy-marker', remote: { state: 'cancelled' } },
  ];

  assert.equal(deriveDueReminderAlertEvents(deliverable, [activeTask], NOW).length, deliverable.length);
  assert.deepEqual(deriveDueReminderAlertEvents(blocked, [activeTask], NOW), []);
});

test('any active running Pomodoro work phase marks ordinary reminders quiet while visual delivery remains eligible', () => {
  const workingTask = task('focus-task', {
    timerMode: 'pomodoro',
    pomodoro: { currentCycle: 0, isBreak: false, autoPlay: true, autoStart: true },
  });
  const [event] = deriveDueReminderAlertEvents([reminder('focus')], [workingTask], NOW);

  assert.ok(event);
  assert.equal(event.kind, 'reminder-due');
  assert.equal(event.focusQuiet, true);
  assert.equal(event.soundAllowed, true, 'Focus policy, rather than the task setting, decides quiet delivery');
});

test('a paused Pomodoro task does not quiet an ordinary reminder', () => {
  const pausedWork = task('paused-focus', {
    timerMode: 'pomodoro',
    timerStatus: 'paused',
    pomodoro: { currentCycle: 0, isBreak: false, autoPlay: true, autoStart: true },
  });
  const [event] = deriveDueReminderAlertEvents([reminder('paused-focus')], [pausedWork], NOW);

  assert.ok(event);
  assert.equal(event.focusQuiet, false);
});

test('restored daily and weekly linked reminders observe only their next future occurrence without rewriting the canonical schedule', () => {
  const linkedTask = task('restored-task');
  const restoreAt = '2026-12-08T11:30:00.000Z';
  const cases = [
    { cadence: 'daily', originalDate: '2026-12-01', expected: '2026-12-09T10:00:00.000Z', operation: 'task-undo-delete' },
    { cadence: 'weekly', originalDate: '2026-12-01', expected: '2026-12-15T10:00:00.000Z', operation: 'task-reopen' },
  ];

  for (const fixture of cases) {
    const canonical = reminder(`restored-${fixture.cadence}`, {
      taskId: linkedTask.id,
      schedule: {
        cadence: fixture.cadence,
        localDate: fixture.originalDate,
        localTime: '10:00',
        timeZone: 'UTC',
        nextOccurrenceAt: `${fixture.originalDate}T10:00:00.000Z`,
      },
      remote: { state: 'pending', pendingOperation: fixture.operation, issuedAt: restoreAt },
    });
    const before = structuredClone(canonical);
    const observation = getReminderObservation(canonical, [linkedTask], new Date(NOW).toISOString());

    assert.ok(observation, fixture.cadence);
    assert.equal(observation.schedule.nextOccurrenceAt, fixture.expected);
    assert.deepEqual(canonical, before, 'open-tab observation never mutates the server schedule or pending receipt');
    assert.deepEqual(deriveDueReminderAlertEvents([{ ...canonical, schedule: observation.schedule }], [linkedTask], NOW), [], 'the missed canonical occurrence is never replayed');
    assert.equal(
      deriveDueReminderAlertEvents([{ ...canonical, schedule: observation.schedule }], [linkedTask], Date.parse(fixture.expected)).length,
      1,
      'the first genuinely future occurrence remains locally observable',
    );
  }
});

test('a changed restore intent selects a fresh future recurrence and disabled or consumed once records have no observation fallback', () => {
  const linkedTask = task('intent-task');
  const base = reminder('intent-daily', {
    taskId: linkedTask.id,
    schedule: { cadence: 'daily', localDate: '2026-12-01', localTime: '10:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-01T10:00:00.000Z' },
    remote: { state: 'pending', pendingOperation: 'task-reopen', issuedAt: '2026-12-08T09:00:00.000Z' },
  });
  const changedIntent = { ...base, remote: { ...base.remote, issuedAt: '2026-12-09T11:00:00.000Z' } };
  const openedAt = '2026-12-08T00:00:00.000Z';

  assert.equal(getReminderObservation(base, [linkedTask], openedAt)?.schedule.nextOccurrenceAt, '2026-12-08T10:00:00.000Z');
  assert.equal(getReminderObservation(changedIntent, [linkedTask], openedAt)?.schedule.nextOccurrenceAt, '2026-12-10T10:00:00.000Z', 'a newer restore intent cannot reuse an older cached occurrence');

  const consumedOnce = reminder('consumed-once', {
    taskId: linkedTask.id,
    schedule: { cadence: 'once', localDate: '2026-12-01', localTime: '10:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-01T10:00:00.000Z' },
    remote: { state: 'already-delivered' },
  });
  const disabledFuture = reminder('disabled-future', { enabled: false, taskId: linkedTask.id, schedule: { cadence: 'once', localDate: '2026-12-12', localTime: '10:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-12T10:00:00.000Z' } });
  const normalFuture = reminder('normal-future', { taskId: linkedTask.id, schedule: { cadence: 'once', localDate: '2026-12-12', localTime: '10:00', timeZone: 'UTC', nextOccurrenceAt: '2026-12-12T10:00:00.000Z' } });

  assert.equal(getReminderObservation(consumedOnce, [linkedTask], openedAt), null);
  assert.equal(getReminderObservation(disabledFuture, [linkedTask], openedAt), null);
  assert.equal(getReminderObservation(normalFuture, [linkedTask], openedAt)?.schedule.nextOccurrenceAt, normalFuture.schedule.nextOccurrenceAt);
});
