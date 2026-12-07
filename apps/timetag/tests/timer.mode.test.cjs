const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const subjectPath = path.join(appRoot, 'src', 'domain', 'timer.logic.ts');
const { tickTimer, toggleTimerState } = loadTypeScriptModule(subjectPath);

const epoch = Date.UTC(2026, 10, 2, 12, 0, 0);
const at = (milliseconds) => new Date(epoch + milliseconds).toISOString();

function task(overrides = {}) {
  return {
    id: 'timer-mode-case',
    title: 'Timer mode case',
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 60,
    originalDurationSec: 60,
    timerStatus: 'running',
    lastTimerUpdateAt: at(0),
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

function pomodoro(overrides = {}) {
  return task({
    timerMode: 'pomodoro',
    remainingSec: 60,
    originalDurationSec: 60,
    pomodoro: {
      cycles: 2,
      workDurationMin: 1,
      shortBreakMin: 2,
      longBreakMin: 3,
      currentCycle: 0,
      isBreak: false,
      ...overrides,
    },
  });
}

function apply(value, patch) {
  assert.notEqual(patch, null, 'the real timer subject must produce a transition');
  return { ...value, ...patch };
}

function snapshot(value) {
  return {
    status: value.status,
    timerStatus: value.timerStatus,
    remainingSec: value.remainingSec,
    originalDurationSec: value.originalDurationSec,
    lastTimerUpdateAt: value.lastTimerUpdateAt,
    currentCycle: value.pomodoro?.currentCycle,
    isBreak: value.pomodoro?.isBreak,
  };
}

test('Duration stops at zero by default and overtime keeps the active task running without reset', () => {
  const stopped = apply(task(), tickTimer(task(), at(60_000)));
  const overtimeTask = task({
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: true },
  });
  const overtime = apply(overtimeTask, tickTimer(overtimeTask, at(180_000)));

  assert.deepEqual(snapshot(stopped), {
    status: 'active', timerStatus: 'expired', remainingSec: 0, originalDurationSec: 60,
    lastTimerUpdateAt: undefined, currentCycle: undefined, isBreak: undefined,
  });
  assert.deepEqual(snapshot(overtime), {
    status: 'active', timerStatus: 'running', remainingSec: -120, originalDurationSec: 60,
    lastTimerUpdateAt: at(180_000), currentCycle: undefined, isBreak: undefined,
  });
});

test('Deadline default overdue display keeps the fixed target and task active, while zero display clamps it', () => {
  const targetAt = at(60_000);
  const overdue = task({
    timerMode: 'deadline', targetAt, remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: true },
  });
  const stopped = { ...overdue, timerControls: { ...overdue.timerControls, allowOverdue: false } };

  const afterOverdue = apply(overdue, tickTimer(overdue, at(180_000)));
  const afterStopped = apply(stopped, tickTimer(stopped, at(180_000)));

  assert.deepEqual(
    { status: afterOverdue.status, timerStatus: afterOverdue.timerStatus, remainingSec: afterOverdue.remainingSec, targetAt: afterOverdue.targetAt },
    { status: 'active', timerStatus: 'expired', remainingSec: -120, targetAt },
  );
  assert.deepEqual(
    { status: afterStopped.status, timerStatus: afterStopped.timerStatus, remainingSec: afterStopped.remainingSec, targetAt: afterStopped.targetAt },
    { status: 'active', timerStatus: 'expired', remainingSec: 0, targetAt },
  );
});

test('Pomodoro can pause the configured break after focus without consuming any break time', () => {
  const work = pomodoro({ autoStartBreakAfterFocus: false, autoStartFocusAfterBreak: true });
  const breakPaused = apply(work, tickTimer(work, at(60_000)));

  assert.deepEqual(snapshot(breakPaused), {
    status: 'active', timerStatus: 'paused', remainingSec: 120, originalDurationSec: 120,
    lastTimerUpdateAt: undefined, currentCycle: 1, isBreak: true,
  });
});

test('Pomodoro can start a break then pause the next focus with its full configured interval', () => {
  const work = pomodoro({ autoStartBreakAfterFocus: true, autoStartFocusAfterBreak: false });
  const breakRunning = apply(work, tickTimer(work, at(60_000)));
  const nextFocusPaused = apply(breakRunning, tickTimer(breakRunning, at(180_000)));

  assert.deepEqual(snapshot(breakRunning), {
    status: 'active', timerStatus: 'running', remainingSec: 120, originalDurationSec: 120,
    lastTimerUpdateAt: at(60_000), currentCycle: 1, isBreak: true,
  });
  assert.deepEqual(snapshot(nextFocusPaused), {
    status: 'active', timerStatus: 'paused', remainingSec: 60, originalDurationSec: 60,
    lastTimerUpdateAt: undefined, currentCycle: 1, isBreak: false,
  });
});

test('Pomodoro legacy records remain automatic and the final break still expires', () => {
  const legacy = pomodoro({ cycles: 1 });
  delete legacy.pomodoro.autoStartBreakAfterFocus;
  delete legacy.pomodoro.autoStartFocusAfterBreak;

  const breakRunning = apply(legacy, tickTimer(legacy, at(60_000)));
  const terminal = apply(breakRunning, tickTimer(breakRunning, at(180_000)));

  assert.deepEqual(snapshot(breakRunning), {
    status: 'active', timerStatus: 'running', remainingSec: 120, originalDurationSec: 120,
    lastTimerUpdateAt: at(60_000), currentCycle: 1, isBreak: true,
  });
  assert.deepEqual(snapshot(terminal), {
    status: 'active', timerStatus: 'expired', remainingSec: 0, originalDurationSec: 120,
    lastTimerUpdateAt: undefined, currentCycle: 1, isBreak: true,
  });
});
