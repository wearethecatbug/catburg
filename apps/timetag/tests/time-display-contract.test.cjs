const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const taskTimePath = path.join(appRoot, 'src', 'entities', 'task', 'taskTime.ts');
const { getTaskClock, getTaskTimeDescription, getCompactTaskClock } = loadTypeScriptModule(taskTimePath);

function task(overrides = {}) {
  return {
    id: 'time-display',
    title: 'Time display',
    workspace: 'work',
    status: 'active',
    timerMode: 'deadline',
    targetAt: '2026-12-08T12:00:00.000Z',
    remainingSec: 0,
    originalDurationSec: 0,
    timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: '2026-12-07T05:00:00.000Z',
    updatedAt: '2026-12-07T05:00:00.000Z',
    ...overrides,
  };
}

test('long Deadline clocks have deliberate row and Pinned precisions', () => {
  const longDeadline = task({ remainingSec: 1 * 86_400 + 23 * 3_600 + 54 * 60 + 37 });
  assert.equal(
    getTaskClock(longDeadline),
    '1d 23h',
  );
  assert.equal(getTaskClock(longDeadline, 'pinned'), '1d 23h 54m');

  const oneDay = task({ remainingSec: 86_400 });
  assert.equal(getTaskClock(oneDay), '1d 0h');
  assert.equal(getTaskClock(oneDay, 'pinned'), '1d 0h 0m');
});
test('long Deadline accessible description retains minutes and seconds', () => {
  const deadline = task({ remainingSec: 1 * 86_400 + 23 * 3_600 + 54 * 60 + 37 });
  assert.equal(getTaskTimeDescription(deadline), '1d 23h 54m 37s');
});

test('legacy Deadline without a target keeps stale remaining time from becoming a countdown', () => {
  const targetlessDeadline = task({
    targetAt: undefined,
    remainingSec: 1 * 86_400 + 23 * 3_600 + 54 * 60 + 37,
  });

  assert.equal(getTaskClock(targetlessDeadline), '—');
  assert.equal(getTaskTimeDescription(targetlessDeadline), 'Deadline date and time are not set');
});

test('under-day, zero, and negative clocks preserve their existing signed forms on both surfaces', () => {
  const underDay = task({ remainingSec: 86_399.99 });
  const zero = task({ remainingSec: 0 });
  const overdue = task({ remainingSec: -47 * 3_600 - 54 * 60 });

  for (const surface of [undefined, 'pinned']) {
    assert.equal(getTaskClock(underDay, surface), '23:59:59');
    assert.equal(getTaskClock(zero, surface), '0:00');
    assert.equal(getTaskClock(overdue, surface), '-47:54:00');
  }
});

test('an overdue Deadline tooltip retains the negative elapsed-time sign', () => {
  const overdue = task({ remainingSec: -47 * 3_600 - 54 * 60 });

  assert.equal(getTaskTimeDescription(overdue), '-1d 23h 54m');
});

test('stopped Mode clocks use a distinct zero display while idle zero remains unchanged', () => {
  const stoppedDuration = task({
    timerMode: 'duration',
    remainingSec: 0,
    timerStatus: 'expired',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  });
  const clampedDeadline = task({
    timerMode: 'deadline',
    remainingSec: 0,
    timerStatus: 'expired',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  });

  for (const surface of [undefined, 'pinned']) {
    assert.equal(getTaskClock(stoppedDuration, surface), '00:00');
    assert.equal(getTaskClock(clampedDeadline, surface), '00:00');
  }
});

test('Duration overtime has a positive elapsed prefix on both surfaces', () => {
  const overtime = task({
    timerMode: 'duration',
    remainingSec: -3 * 60,
    timerStatus: 'running',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: true },
  });

  for (const surface of [undefined, 'pinned']) {
    assert.equal(getTaskClock(overtime, surface), '+03:00');
  }
  assert.equal(getTaskTimeDescription(overtime), 'Overtime: 3m');
});

test('Duration and Pomodoro clock contracts remain unchanged on both surfaces', () => {
  const longDuration = task({ timerMode: 'duration', remainingSec: 47 * 3_600 + 54 * 60 + 37 });
  for (const surface of [undefined, 'pinned']) {
    assert.equal(getTaskClock(longDuration, surface), '47:54:37');
  }

  assert.equal(getTaskClock(task({ timerMode: 'duration', remainingSec: 65 })), '1:05');
  assert.equal(
    getTaskClock(task({
      timerMode: 'pomodoro',
      remainingSec: 1_500,
      pomodoro: {
        cycles: 4,
        workDurationMin: 25,
        shortBreakMin: 5,
        longBreakMin: 15,
        currentCycle: 0,
        isBreak: false,
      },
    })),
    '25:00',
  );
});

test('mid-width row clock keeps short values legacy-compact and promotes fixed Duration values through days, months, and years', () => {
  const fourDays = task({ timerMode: 'duration', remainingSec: 4 * 86_400 + 22 * 3_600 + 41 });
  const oneMonth = task({ timerMode: 'duration', remainingSec: 34 * 86_400 + 22 * 3_600 + 41 });
  const oneYear = task({ timerMode: 'duration', remainingSec: 424 * 86_400 + 22 * 3_600 + 41 });

  assert.equal(getCompactTaskClock(task({ timerMode: 'duration', remainingSec: 23 * 3_600 + 59 * 60 + 59 })), '23:59:59');
  assert.equal(getCompactTaskClock(fourDays), '4d 22h');
  assert.equal(getCompactTaskClock(oneMonth), '≈1mo 4d 22h');
  assert.equal(getCompactTaskClock(oneYear), '≈1y 2mo 4d');
});

test('mid-width Deadline clock uses calendar months and years while preserving the overdue sign', () => {
  const from = new Date('2026-01-15T10:00:00.000Z');
  const future = task({
    targetAt: '2027-02-20T15:00:00.000Z',
    remainingSec: 401 * 86_400 + 5 * 3_600,
  });
  const overdue = task({
    targetAt: '2026-01-13T16:00:00.000Z',
    remainingSec: -(1 * 86_400 + 18 * 3_600),
  });

  assert.equal(getCompactTaskClock(future, undefined, from), '1y 1mo 5d');
  assert.equal(getCompactTaskClock(overdue, undefined, from), '-1d 18h');
});

test('mid-width Deadline calendar arithmetic does not create a twelfth remainder month at the leap-year boundary', () => {
  const from = new Date('2020-02-29T12:00:00.000Z');
  const oneDayBeforeFourYears = task({
    targetAt: '2024-02-28T12:00:00.000Z',
    remainingSec: 1_460 * 86_400,
  });

  assert.equal(getCompactTaskClock(oneDayBeforeFourYears, undefined, from), '3y 11mo 30d');
});
