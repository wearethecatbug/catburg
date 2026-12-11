const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const pipelinePath = path.join(appRoot, 'src', 'domain', 'task.pipeline.ts');
const { applyPipeline } = loadTypeScriptModule(pipelinePath);

const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
const iso = (offsetSec) => new Date(nowMs + offsetSec * 1000).toISOString();

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 1_800,
    originalDurationSec: 3_600,
    timerStatus: 'paused',
    reminders: [],
    createdAt: iso(-10_000),
    updatedAt: iso(-5_000),
    ...overrides,
  };
}

function query({ filter: filterOverrides = {}, sort: sortOverrides = {}, ...overrides } = {}) {
  return {
    workspace: 'all',
    searchQuery: '',
    nowMs,
    filter: {
      status: 'all',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
      ...filterOverrides,
    },
    sort: { field: 'myOrder', direction: 'asc', ...sortOverrides },
    ...overrides,
  };
}

const ids = (tasks, value) => applyPipeline(tasks, value).map((item) => item.id);

test('time bands use the controlled target for active and paused Deadlines, including fractional 900-second boundaries', () => {
  const tasks = [
    task('deadline-900', { timerMode: 'deadline', targetAt: iso(900), remainingSec: 1 }),
    task('deadline-over-900', { timerMode: 'deadline', targetAt: iso(900.001), remainingSec: 1 }),
    task('paused-deadline', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(3_600), remainingSec: 1 }),
    task('expired-deadline', { timerMode: 'deadline', targetAt: iso(-1), remainingSec: 9_999 }),
    task('legacy-no-target', { timerMode: 'deadline', remainingSec: 600, originalDurationSec: 3_600 }),
  ];

  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'within15Minutes' } })), ['deadline-900']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'withinHour' } })), ['deadline-900', 'deadline-over-900', 'paused-deadline']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'expired' } })), ['expired-deadline']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'critical' } })), ['expired-deadline']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'approachingCritical' } })), ['deadline-900', 'legacy-no-target']);
});

test('critical predicates handle expiry before zero denominators and preserve legacy duration and Pomodoro phase totals', () => {
  const tasks = [
    task('expired-zero', { timerMode: 'deadline', targetAt: iso(-1), originalDurationSec: 0 }),
    task('done-deadline', { status: 'done', timerMode: 'deadline', targetAt: iso(-1), remainingSec: 600, originalDurationSec: 3_600 }),
    task('zero-total-live', { timerMode: 'deadline', targetAt: iso(60), originalDurationSec: 0 }),
    task('duration-critical', { remainingSec: 360, originalDurationSec: 3_600 }),
    task('duration-approaching', { remainingSec: 900, originalDurationSec: 3_600 }),
    task('pomo-break-critical', {
      timerMode: 'pomodoro', remainingSec: 30, originalDurationSec: 600,
      pomodoro: { cycles: 4, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 10, currentCycle: 4, isBreak: true },
    }),
    task('pomo-break-approaching', {
      timerMode: 'pomodoro', remainingSec: 90, originalDurationSec: 600,
      pomodoro: { cycles: 4, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 10, currentCycle: 4, isBreak: true },
    }),
    task('pomo-break-outside', {
      timerMode: 'pomodoro', remainingSec: 151, originalDurationSec: 600,
      pomodoro: { cycles: 4, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 10, currentCycle: 4, isBreak: true },
    }),
  ];

  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'critical' } })), ['expired-zero', 'duration-critical', 'pomo-break-critical']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'approachingCritical' } })), ['done-deadline', 'duration-approaching', 'pomo-break-approaching']);
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'within15Minutes' } })), [
    'done-deadline', 'zero-total-live', 'duration-critical', 'duration-approaching', 'pomo-break-critical', 'pomo-break-approaching', 'pomo-break-outside',
  ]);
});

test('offered critical and approaching-critical filters keep the 10%, 20%, and 25% boundaries distinct', () => {
  const tasks = [
    task('critical-9', { remainingSec: 324, originalDurationSec: 3_600 }),
    task('critical-10', { remainingSec: 360, originalDurationSec: 3_600 }),
    task('approaching-10.01', { remainingSec: 360.36, originalDurationSec: 3_600 }),
    task('approaching-19.99', { remainingSec: 719.64, originalDurationSec: 3_600 }),
    task('warn-20', { remainingSec: 720, originalDurationSec: 3_600 }),
    task('approaching-25', { remainingSec: 900, originalDurationSec: 3_600 }),
    task('outside-25.01', { remainingSec: 900.36, originalDurationSec: 3_600 }),
  ];
  const redOnly = { normal: false, warn: false, danger: true, overdue: false };

  assert.deepEqual(ids(tasks, query({ filter: { urgency: redOnly } })), [
    'critical-9', 'critical-10', 'approaching-10.01', 'approaching-19.99',
  ], 'Red is strictly below 20%, so the exact 20% task must be excluded');
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'critical' } })), [
    'critical-9', 'critical-10',
  ], 'Critical time includes exactly 10%');
  assert.deepEqual(ids(tasks, query({ filter: { timeBand: 'approachingCritical' } })), [
    'approaching-10.01', 'approaching-19.99', 'warn-20', 'approaching-25',
  ], 'Approaching critical is over 10% through exactly 25%');
});

test('due-date and running toggles intersect all selected predicates instead of replacing one another', () => {
  const tasks = [
    task('running-due', { timerStatus: 'running', dueAt: iso(7_200), remainingSec: 7_201 }),
    task('paused-due', { timerStatus: 'paused', dueAt: iso(7_200) }),
    task('running-undated', { timerStatus: 'running' }),
    task('deadline-idle', { timerMode: 'deadline', timerStatus: 'idle', targetAt: iso(7_200) }),
    task('deadline-paused', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(7_200) }),
    task('deadline-expired-legacy', { timerMode: 'deadline', timerStatus: 'expired', targetAt: iso(7_200) }),
    task('deadline-overdue', { timerMode: 'deadline', timerStatus: 'idle', targetAt: iso(-1) }),
    task('deadline-legacy-missing', { timerMode: 'deadline', timerStatus: 'idle' }),
  ];

  assert.deepEqual(ids(tasks, query({ filter: { runningOnly: true, hasDueDate: true } })), [
    'running-due', 'deadline-idle', 'deadline-paused', 'deadline-expired-legacy',
  ]);
  assert.deepEqual(ids(tasks, query({ filter: { runningOnly: true, hasDueDate: true, timeBand: 'withinHour' } })), []);
  assert.deepEqual(ids(tasks, query({ filter: {
    mode: { duration: true, pomodoro: false, deadline: true }, runningOnly: true,
  } })), [
    'running-due', 'running-undated', 'deadline-idle', 'deadline-paused', 'deadline-expired-legacy',
  ]);
});

test('My order preserves canonical stored order while explicit sort retains stable ties and live Deadline ordering', () => {
  const tasks = [
    task('third', { title: 'same', createdAt: iso(2), remainingSec: 200 }),
    task('first', { title: 'same', createdAt: iso(1), remainingSec: 100 }),
    task('second', { title: 'same', createdAt: iso(1), remainingSec: 100 }),
    task('deadline-first', { timerMode: 'deadline', targetAt: iso(50), remainingSec: 999, createdAt: iso(3) }),
  ];

  assert.deepEqual(ids(tasks, query()), ['third', 'first', 'second', 'deadline-first']);
  assert.deepEqual(ids(tasks, query({ sort: { field: 'createdAt', direction: 'asc' } })), ['first', 'second', 'third', 'deadline-first']);
  assert.deepEqual(ids(tasks, query({ sort: { field: 'title', direction: 'asc' } })), ['deadline-first', 'third', 'first', 'second']);
  assert.deepEqual(ids(tasks, query({ sort: { field: 'remainingSec', direction: 'asc' } })), ['deadline-first', 'first', 'second', 'third']);
});

test('normalized search matches title, current custom workspace label, and display mode label but never an opaque workspace slug', () => {
  const tasks = [
    task('custom', { title: 'Pay invoice', workspace: 'ws-opaque-42' }),
    task('mode', { title: 'Focus', timerMode: 'pomodoro' }),
    task('other', { title: 'Elsewhere', workspace: 'home' }),
  ];
  const workspaceEntries = [
    { id: 'work', label: 'Work' },
    { id: 'home', label: 'Home' },
    { id: 'ws-opaque-42', label: 'ДОМ' },
  ];

  assert.deepEqual(ids(tasks, query({ searchQuery: '  дом  ', workspaceEntries })), ['custom']);
  assert.deepEqual(ids(tasks, query({ searchQuery: 'POMODORO', workspaceEntries })), ['mode']);
  assert.deepEqual(ids(tasks, query({ searchQuery: 'opaque-42', workspaceEntries })), []);
});

test('mode search accepts approved English and Russian names while retaining legacy Duration aliases', () => {
  const tasks = [
    task('timer', { title: 'Prepare report' }),
    task('pomodoro', { title: 'Sort receipts', timerMode: 'pomodoro' }),
    task('deadline', { title: 'Pay invoice', timerMode: 'deadline' }),
  ];

  for (const [searchQuery, expected] of [
    ['Timer', ['timer']],
    ['Таймер', ['timer']],
    ['Duration', ['timer']],
    ['Длительность', ['timer']],
    ['Pomodoro', ['pomodoro']],
    ['Помодоро', ['pomodoro']],
    ['Deadline', ['deadline']],
    ['Дедлайн', ['deadline']],
  ]) {
    assert.deepEqual(ids(tasks, query({ searchQuery })), expected, `mode search resolves ${searchQuery}`);
  }
});

test('retained urgency and 5/10-minute forecast use a paused active Deadline target without changing saved or terminal timing', () => {
  const tasks = [
    task('paused-four', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(960), remainingSec: 3_601 }),
    task('paused-six', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(1_080), remainingSec: 3_601 }),
    task('paused-danger', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(719), remainingSec: 3_601 }),
    task('paused-overdue', { timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(-1), remainingSec: 3_601 }),
    task('duration-four', { remainingSec: 960, originalDurationSec: 3_600 }),
    task('done-deadline', { status: 'done', timerMode: 'deadline', timerStatus: 'paused', targetAt: iso(-1), remainingSec: 960 }),
  ];
  const before = JSON.stringify(tasks);
  const warnOnly = { normal: false, warn: true, danger: false, overdue: false };

  assert.deepEqual(ids(tasks, query({ filter: { urgency: warnOnly } })), [
    'paused-four', 'paused-six', 'duration-four', 'done-deadline',
  ]);
  assert.deepEqual(ids(tasks, query({ filter: { approachingRed: { enabled: true, windowMinutes: 5 } } })), [
    'paused-four', 'paused-danger', 'paused-overdue', 'duration-four', 'done-deadline',
  ]);
  assert.deepEqual(ids(tasks, query({ filter: { approachingRed: { enabled: true, windowMinutes: 10 } } })), [
    'paused-four', 'paused-six', 'paused-danger', 'paused-overdue', 'duration-four', 'done-deadline',
  ]);
  assert.equal(JSON.stringify(tasks), before, 'query evaluation must not write the saved timer or task state');
});
