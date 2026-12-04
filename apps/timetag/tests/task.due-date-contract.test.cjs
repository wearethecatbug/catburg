const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const persistencePath = path.join(appRoot, 'src', 'store', 'task.persistence.ts');
const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const pipelinePath = path.join(appRoot, 'src', 'domain', 'task.pipeline.ts');
const datePath = path.join(appRoot, 'src', 'domain', 'task.date.ts');

const { decodeTaskStorage } = loadTypeScriptModule(persistencePath);
const { taskReducer } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer };\n` : source;
  },
});
const { applyPipeline } = loadTypeScriptModule(pipelinePath);

const epoch = Date.UTC(2026, 10, 3, 12, 0, 0);
const at = (second) => new Date(epoch + second * 1_000).toISOString();

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 300,
    originalDurationSec: 300,
    timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

function stateWith(tasks) {
  return {
    tasks,
    workspace: 'all',
    searchQuery: '',
    selectedIds: new Set(),
    undoStack: null,
    filter: {
      status: 'all',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'title', direction: 'asc' },
  };
}

function withFixedNow(action) {
  const RealDate = global.Date;
  class FixedDate extends RealDate {
    constructor(...args) { super(...(args.length === 0 ? [epoch] : args)); }
    static now() { return epoch; }
  }
  global.Date = FixedDate;
  try { return action(); } finally { global.Date = RealDate; }
}

function dateResultIn(zone, expression) {
  const helperPath = path.join(appRoot, 'tests', 'helpers', 'load-typescript-module.cjs');
  const script = [
    `const { loadTypeScriptModule } = require(${JSON.stringify(helperPath)});`,
    `const subject = loadTypeScriptModule(${JSON.stringify(datePath)});`,
    `process.stdout.write(JSON.stringify(${expression}));`,
  ].join(' ');
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: appRoot,
    env: { ...process.env, TZ: zone },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('storage accepts missing or canonical optional dueAt and rejects malformed values', () => {
  const legacy = task('legacy');
  const dueAt = '2026-11-03T23:30:00.000Z';
  const current = task('current', { dueAt });
  const decoded = decodeTaskStorage(JSON.stringify([legacy, current]));

  assert.ok(decoded, 'legacy records without a due date remain compatible');
  assert.equal(decoded.tasks[0].dueAt, undefined);
  assert.equal(decoded.tasks[1].dueAt, dueAt, 'canonical instants survive hydration exactly');
  assert.equal(
    decodeTaskStorage(JSON.stringify([task('bad-date', { dueAt: '2026-11-03T23:30' })])),
    null,
    'a local wall-time string must not be accepted as persisted data',
  );
});

test('ADD_TASK retains an explicit concrete workspace and never persists All', () => {
  const created = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Opaque workspace', workspace: 'ws-opaque-42' },
  }).tasks[0]);
  const fromAll = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Default from All', workspace: 'all' },
  }).tasks[0]);

  assert.equal(created.workspace, 'ws-opaque-42');
  assert.equal(fromAll.workspace, 'work');
});

test('workspace-label search filters the same visible collection used by selection and bulk actions', () => {
  const opaque = task('opaque', { title: 'Pay invoice', workspace: 'ws-opaque-42' });
  const other = task('other', { title: 'Pay rent', workspace: 'home' });
  const visible = applyPipeline([opaque, other], {
    ...stateWith([]),
    searchQuery: 'дом',
    workspaceEntries: [
      { id: 'work', label: 'Work' },
      { id: 'home', label: 'Home' },
      { id: 'ws-opaque-42', label: 'Дом' },
    ],
  });

  assert.deepEqual(visible.map((item) => item.id), ['opaque']);
});

test('a dueAt is metadata for duration and pomodoro, not a timer command', () => {
  const dueAt = '2026-11-03T23:30:00.000Z';
  const duration = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Duration', timerMode: 'duration', durationSec: 777, dueAt },
  }).tasks[0]);
  const pomodoro = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: {
      title: 'Pomodoro', timerMode: 'pomodoro', dueAt,
      pomodoro: { cycles: 2, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 15 },
    },
  }).tasks[0]);

  assert.equal(duration.dueAt, dueAt);
  assert.equal(duration.timerStatus, 'idle');
  assert.equal(duration.remainingSec, 777);
  assert.equal(pomodoro.dueAt, dueAt);
  assert.equal(pomodoro.timerStatus, 'idle');
  assert.equal(pomodoro.remainingSec, 25 * 60);
});

test('ADD_TASK rejects a malformed optional dueAt for a non-Deadline mode', () => {
  const created = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK',
    payload: { title: 'Malformed optional date', timerMode: 'duration', dueAt: '2026-11-03T23:30' },
  }));

  assert.deepEqual(created.tasks, []);
});

test('Deadline stores exactly its fixed targetAt instead of a second dueAt', () => {
  const targetAt = '2026-11-03T13:00:00.000Z';
  const deadline = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Deadline', timerMode: 'deadline', targetAt, dueAt: '2026-11-03T14:00:00.000Z' },
  }).tasks[0]);

  assert.equal(deadline.targetAt, targetAt);
  assert.equal(deadline.dueAt, undefined);
});

test('Deadline creation rejects a missing target', () => {
  const missing = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Missing deadline target', timerMode: 'deadline' },
  }));
  assert.deepEqual(missing.tasks, [], 'a new Deadline requires a canonical targetAt');
});

test('Deadline creation rejects a malformed target', () => {
  const malformed = withFixedNow(() => taskReducer(stateWith([]), {
    type: 'ADD_TASK', payload: { title: 'Malformed deadline target', timerMode: 'deadline', targetAt: '2026-11-03T13:00' },
  }));

  assert.deepEqual(malformed.tasks, [], 'a local wall-time targetAt is not a valid Deadline');
});

test('Deadline targetAt is immutable and never gains a second dueAt on update', () => {
  const targetAt = '2026-11-03T13:00:00.000Z';
  const original = task('fixed-deadline', { timerMode: 'deadline', targetAt });
  const removed = taskReducer(stateWith([original]), {
    type: 'UPDATE_TASK',
    payload: {
      id: original.id,
      updates: { targetAt: undefined, dueAt: '2026-11-03T14:00:00.000Z' },
      nowIso: at(1),
    },
  });
  assert.deepEqual(
    { targetAt: removed.tasks[0].targetAt, dueAt: removed.tasks[0].dueAt },
    { targetAt, dueAt: undefined },
  );
});

test('upgrading Duration or Pomodoro with a dueAt to Deadline clears the secondary date', () => {
  const targetAt = '2026-11-03T13:00:00.000Z';
  const dueAt = '2026-11-03T14:00:00.000Z';
  const upgraded = ['duration', 'pomodoro'].map((timerMode) => taskReducer(stateWith([
    task(`upgrade-${timerMode}`, { timerMode, dueAt }),
  ]), {
    type: 'UPDATE_TASK',
    payload: {
      id: `upgrade-${timerMode}`,
      updates: { timerMode: 'deadline', targetAt },
      nowIso: at(2),
    },
  }).tasks[0]);

  assert.deepEqual(
    upgraded.map((item) => ({ timerMode: item.timerMode, targetAt: item.targetAt, dueAt: item.dueAt })),
    [
      { timerMode: 'deadline', targetAt, dueAt: undefined },
      { timerMode: 'deadline', targetAt, dueAt: undefined },
    ],
  );
});

test('Deadline decoder rejects a secondary dueAt without rewriting valid records', () => {
  const targetAt = '2026-11-03T13:00:00.000Z';
  const valid = decodeTaskStorage(JSON.stringify([
    task('stored-deadline', { timerMode: 'deadline', targetAt }),
  ]));

  assert.ok(valid);
  assert.equal(valid.tasks[0].targetAt, targetAt);
  assert.equal(valid.tasks[0].dueAt, undefined, 'a canonical Deadline has only targetAt');
  assert.equal(
    decodeTaskStorage(JSON.stringify([
      task('invalid-deadline', { timerMode: 'deadline', targetAt, dueAt: '2026-11-03T14:00:00.000Z' }),
    ])),
    null,
    'a mixed Deadline snapshot is rejected whole, not partially normalized',
  );
});

test('an inert no-target legacy Deadline remains editable without a rewrite', () => {
  const decoded = decodeTaskStorage(JSON.stringify([
    task('legacy-deadline', { timerMode: 'deadline', title: 'Legacy deadline', status: 'archived' }),
  ]));

  assert.ok(decoded);
  assert.equal(decoded.tasks[0].targetAt, undefined, 'old no-target records load without a rewrite');

  const edited = taskReducer(stateWith(decoded.tasks), {
    type: 'UPDATE_TASK',
    payload: {
      id: 'legacy-deadline',
      updates: { title: 'Edited legacy deadline', status: 'done' },
      nowIso: at(3),
    },
  }).tasks.find((item) => item.id === 'legacy-deadline');

  assert.equal(edited.title, 'Edited legacy deadline');
  assert.equal(edited.status, 'done');
  assert.equal(edited.targetAt, undefined);
});

test('parseLocalDateTime persists UTC seconds, rejects a New York DST gap, and chooses the earlier fold', () => {
  const result = dateResultIn('America/New_York', `[
    subject.parseLocalDateTime('2026-03-08T02:30'),
    subject.parseLocalDateTime('2026-11-01T01:30'),
    subject.parseLocalDateTime('2026-11-01T01:30:42'),
    subject.parseLocalDateTime('not-a-date'),
  ]`);

  assert.deepEqual(result, [
    null,
    '2026-11-01T05:30:00.000Z',
    '2026-11-01T05:30:42.000Z',
    null,
  ]);
});

test('parseLocalDateTime preserves a valid four-digit Gregorian year as a canonical instant', () => {
  const result = dateResultIn('UTC', `subject.parseLocalDateTime('0001-01-02T03:04')`);

  assert.equal(result, '0001-01-02T03:04:00.000Z');
});

test('formatTaskDate uses the viewer local day and omits a missing due date', () => {
  const newYork = dateResultIn('America/New_York', `[
    subject.formatTaskDate('2026-11-03T14:30:00.000Z', new Date('2026-11-03T12:00:00.000Z')),
    subject.formatTaskDate('2026-11-04T05:30:00.000Z', new Date('2026-11-03T12:00:00.000Z')),
    subject.formatTaskDate(undefined, new Date('2026-11-03T12:00:00.000Z')),
  ]`);
  const losAngeles = dateResultIn('America/Los_Angeles', `subject.formatTaskDate('2026-11-04T05:30:00.000Z', new Date('2026-11-03T12:00:00.000Z'))`);

  assert.deepEqual(newYork, ['Today, 09:30', 'Tomorrow, 00:30', '']);
  assert.equal(losAngeles, 'Today, 21:30', 'the same stored instant may have another local day');
});

test('formatTaskDate labels the day after the Santiago DST midnight gap as Tomorrow', () => {
  const result = dateResultIn('America/Santiago', `subject.formatTaskDate(
    '2026-09-07T12:15:00.000Z',
    new Date('2026-09-06T16:00:00.000Z'),
  )`);

  assert.equal(result, 'Tomorrow, 09:15');
});

test('formatTaskDate treats the spring-forward civil next day as Tomorrow, not a fixed 24-hour interval', () => {
  const result = dateResultIn('America/New_York', `subject.formatTaskDate(
    '2026-03-09T13:15:00.000Z',
    new Date('2026-03-08T12:00:00.000Z'),
  )`);

  assert.equal(result, 'Tomorrow, 09:15');
});
