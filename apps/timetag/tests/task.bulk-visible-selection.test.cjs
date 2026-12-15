const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const { taskReducer } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer };\n` : source;
  },
});

const at = (second) => new Date(Date.UTC(2026, 11, 4, 12, 0, second)).toISOString();

function task(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 600,
    originalDurationSec: 900,
    timerStatus: 'running',
    lastTimerUpdateAt: at(1),
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(1),
    ...overrides,
  };
}

function stateWith(tasks, selectedIds = []) {
  return {
    tasks,
    workspace: 'all',
    searchQuery: '',
    selectedIds: new Set(selectedIds),
    taskPageNumber: 1,
    undoGeneration: 0,
    lifecyclePointers: new Map(),
    nextLifecycleToken: 0,
    viewTarget: null,
    filter: {
      status: 'active',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'title', direction: 'asc' },
  };
}

function assertSelectedIds(state, expected, message) {
  assert.deepEqual(new Set(state.selectedIds), new Set(expected), message);
}

test('Select all follows the current ten-row page and page navigation never carries implicit cross-page selection', () => {
  const tasks = Array.from({ length: 11 }, (_, index) => task(String(index + 1).padStart(2, '0')));
  const initial = stateWith(tasks);
  const firstSelected = taskReducer(initial, { type: 'SELECT_ALL' });
  const secondPage = taskReducer(firstSelected, { type: 'SET_TASK_PAGE', payload: 2 });
  const secondPageSelected = taskReducer(secondPage, { type: 'SELECT_ALL' });

  assertSelectedIds(firstSelected, tasks.slice(0, 10).map(({ id }) => id), 'Select all selects only the initial ten rendered rows');
  assertSelectedIds(secondPage, [], 'moving to page two reconciles the first-page selection instead of carrying it across pages');
  assertSelectedIds(secondPageSelected, [tasks[10].id], 'Select all on page two selects only the actual eleventh row');
});

const commands = [
  { type: 'DELETE_SELECTED', expectsA: (after) => !after.tasks.some(({ id }) => id === 'A') },
  { type: 'ARCHIVE_SELECTED', payload: { nowIso: at(10) }, expectsA: (after) => after.tasks.find(({ id }) => id === 'A').status === 'archived' },
  { type: 'MARK_DONE_SELECTED', payload: { nowIso: at(10) }, expectsA: (after) => after.tasks.find(({ id }) => id === 'A').status === 'done' },
  { type: 'PAUSE_SELECTED', payload: { nowIso: at(10) }, expectsA: (after) => after.tasks.find(({ id }) => id === 'A').timerStatus === 'paused' },
  { type: 'PLAY_SELECTED', payload: { nowIso: at(10) }, setup: { timerStatus: 'paused', lastTimerUpdateAt: undefined }, expectsA: (after) => after.tasks.find(({ id }) => id === 'A').timerStatus === 'running' },
  { type: 'RESET_SELECTED', payload: { nowIso: at(10) }, setup: { remainingSec: 123 }, expectsA: (after) => after.tasks.find(({ id }) => id === 'A').remainingSec === 900 },
];

for (const visibility of [
  {
    name: 'search',
    hide: (state) => taskReducer(state, { type: 'SET_SEARCH', payload: 'Task A' }),
    restore: (state) => taskReducer(state, { type: 'SET_SEARCH', payload: '' }),
  },
  {
    name: 'filter',
    hide: (state) => taskReducer(state, { type: 'SET_FILTER', payload: { mode: { duration: true, pomodoro: false, deadline: false } } }),
    restore: (state) => taskReducer(state, { type: 'SET_FILTER', payload: { mode: { duration: true, pomodoro: true, deadline: true } } }),
  },
]) {
  for (const command of commands) {
    test(`${command.type} only changes visible A after ${visibility.name} hides selected B`, () => {
      const a = task('A', command.setup);
      const b = task('B', { ...command.setup, timerMode: 'pomodoro', pinned: true });
      const before = stateWith([a, b], [a.id, b.id]);
      const hidden = visibility.hide(before);
      const restored = visibility.restore(hidden);
      const after = taskReducer(hidden, { type: command.type, ...(command.payload ? { payload: command.payload } : {}) });
      const bAfter = after.tasks.find(({ id }) => id === b.id);

      assertSelectedIds(hidden, [a.id], 'changing the rendered collection prunes the hidden selected ID immediately');
      assertSelectedIds(restored, [a.id], 'clearing the query or filter never restores B into selection');
      assert.ok(command.expectsA(after), 'the visible selected task receives the requested bulk command');
      assert.deepEqual(bAfter, b, 'hidden B retains its full status, timer baseline, run state, and pin snapshot');
    });
  }
}

test('sort turnover prunes a no-longer-rendered selection before an immediate bulk command', () => {
  const tasks = Array.from({ length: 11 }, (_, index) => task(String(index + 1).padStart(2, '0')));
  const selected = taskReducer(stateWith(tasks), { type: 'SELECT_ALL' });
  const reordered = taskReducer(selected, { type: 'SET_SORT', payload: { field: 'title', direction: 'desc' } });
  const deleted = taskReducer(reordered, { type: 'DELETE_SELECTED' });

  assertSelectedIds(reordered, tasks.slice(1, 10).map(({ id }) => id), 'sort keeps only IDs still present in the current ten-row page');
  assert.deepEqual(deleted.tasks.map(({ id }) => id), ['01', '11'], 'an immediate Delete retains old-page 01 and the newly visible unselected 11');
});
