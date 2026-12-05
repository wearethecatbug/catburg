const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const { taskReducer, selectRenderedTasks } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer, selectRenderedTasks };\n` : source;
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
    timerStatus: 'paused',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(1),
    ...overrides,
  };
}

function stateWith(tasks, overrides = {}) {
  return {
    tasks,
    workspace: 'work',
    searchQuery: 'does-not-match',
    selectedIds: new Set(),
    visibleTaskCount: 10,
    undoGeneration: 0,
    lifecyclePointers: new Map(),
    nextLifecycleToken: 0,
    viewTarget: null,
    filter: {
      status: 'active',
      urgency: { normal: false, warn: true, danger: false, overdue: false },
      approachingRed: { enabled: true, windowMinutes: 7 },
      mode: { duration: false, pomodoro: true, deadline: false },
      hasReminders: 'yes',
    },
    sort: { field: 'title', direction: 'asc' },
    ...overrides,
  };
}

function records(before, after, ids) {
  return ids.map((id) => ({
    before: before.tasks.find((item) => item.id === id),
    after: after.tasks.find((item) => item.id === id),
    token: after.lifecyclePointers.get(id),
    previousToken: before.lifecyclePointers.get(id) ?? null,
  }));
}

function idsInView(state) {
  return selectRenderedTasks(state).map(({ id }) => id);
}

test('receipt-scoped View Done shows only the group, preserves the list context, and restores it explicitly', () => {
  const a = task('A', { pinned: true, timerStatus: 'running', lastTimerUpdateAt: at(1) });
  const b = task('B', { timerStatus: 'paused' });
  const earlierDone = task('C', { status: 'done', timerStatus: 'paused' });
  const initial = stateWith([a, b, earlierDone]);
  const completed = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id, b.id], status: 'done', nowIso: at(10) },
  });
  const viewed = taskReducer(completed, {
    type: 'SHOW_TARGETS',
    payload: { ids: [a.id, b.id], status: 'done' },
  });
  const returned = taskReducer(viewed, { type: 'RETURN_TO_SAVED_VIEW' });

  assert.deepEqual(idsInView(viewed), [a.id, b.id], 'View Done scopes the rendered list to the receipt group and excludes prior Done C');
  assert.deepEqual(viewed.filter, { ...initial.filter, status: 'done' }, 'scoped result changes only the visible status while preserving all filter values');
  assert.equal(viewed.workspace, initial.workspace, 'scoped result retains the selected workspace');
  assert.equal(viewed.searchQuery, initial.searchQuery, 'scoped result retains the search text');
  assert.deepEqual(viewed.sort, initial.sort, 'scoped result retains the sort');
  assert.equal(viewed.selectedIds.size, 0, 'opening a receipt group does not inherit an unrelated bulk selection');
  assert.equal(returned.viewTarget, null, 'explicit return clears the transient receipt view');
  assert.equal(returned.workspace, initial.workspace, 'explicit return restores the workspace');
  assert.equal(returned.searchQuery, initial.searchQuery, 'explicit return restores the search');
  assert.deepEqual(returned.filter, initial.filter, 'explicit return restores the full original filter');
  assert.deepEqual(returned.sort, initial.sort, 'explicit return restores the original sort');
});

test('receipt-scoped View Done shrinks after B changes, and group Undo restores only unchanged A', () => {
  const a = task('A', { pinned: true, timerStatus: 'running', lastTimerUpdateAt: at(1), remainingSec: 555 });
  const b = task('B', { timerStatus: 'paused', remainingSec: 444 });
  const c = task('C', { status: 'done', timerStatus: 'paused' });
  const initial = stateWith([a, b, c]);
  const completed = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id, b.id], status: 'done', nowIso: at(10) },
  });
  const groupReceipt = records(initial, completed, [a.id, b.id]);
  const viewed = taskReducer(completed, { type: 'SHOW_TARGETS', payload: { ids: [a.id, b.id], status: 'done' } });
  const reopenedB = taskReducer(viewed, {
    type: 'UPDATE_TASK',
    payload: { id: b.id, updates: { status: 'active', pinned: true, remainingSec: 321 }, nowIso: at(11) },
  });
  const undone = taskReducer(reopenedB, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: groupReceipt, generation: 0 },
  });

  assert.deepEqual(idsInView(reopenedB), [a.id], 'the original receipt view removes independently reopened B and never adds C');
  assert.deepEqual(undone.tasks.find((item) => item.id === a.id), a, 'Undo restores A’s original running timer and pin snapshot');
  assert.equal(undone.tasks.find((item) => item.id === b.id).status, 'active', 'Undo keeps B’s later Reopen');
  assert.equal(undone.tasks.find((item) => item.id === b.id).pinned, true, 'Undo keeps B’s later pin decision');
  assert.equal(undone.tasks.find((item) => item.id === b.id).remainingSec, 321, 'Undo keeps B’s later timer decision');
  assert.deepEqual(undone.tasks.find((item) => item.id === c.id), c, 'Undo leaves previously completed C untouched');
  assert.deepEqual(idsInView(undone), [], 'a receipt view with no remaining Done members stays scoped instead of falling back to all Done');
});

test('rapid Done groups keep distinct result views and return from an empty scoped group to the original list context', () => {
  const a = task('A');
  const b = task('B');
  const d = task('D');
  const e = task('E');
  const c = task('C', { status: 'done', timerStatus: 'paused' });
  const initial = stateWith([a, b, d, e, c], { searchQuery: 'kept search' });
  const firstDone = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id, b.id], status: 'done', nowIso: at(10) },
  });
  const secondDone = taskReducer(firstDone, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [d.id, e.id], status: 'done', nowIso: at(11) },
  });
  const firstView = taskReducer(secondDone, { type: 'SHOW_TARGETS', payload: { ids: [a.id, b.id], status: 'done' } });
  const secondView = taskReducer(firstView, { type: 'SHOW_TARGETS', payload: { ids: [d.id, e.id], status: 'done' } });
  const noMembers = taskReducer(secondView, {
    type: 'REPLACE_PERSISTED_TASKS',
    payload: [c],
    clearSelection: false,
  });
  const returned = taskReducer(noMembers, { type: 'RETURN_TO_SAVED_VIEW' });

  assert.deepEqual(idsInView(firstView), [a.id, b.id], 'first View Done identifies only first receipt members');
  assert.deepEqual(idsInView(secondView), [d.id, e.id], 'second View Done identifies only second receipt members');
  assert.deepEqual(idsInView(noMembers), [], 'a persisted replacement without receipt members never falls through to C or another receipt');
  assert.equal(returned.searchQuery, initial.searchQuery, 'return after an empty group restores original search context');
  assert.deepEqual(returned.filter, initial.filter, 'return after an empty group restores the original full filter');
  assert.equal(returned.workspace, initial.workspace, 'return after an empty group restores workspace context');
  assert.deepEqual(returned.sort, initial.sort, 'return after an empty group restores sort context');
});

test('Group A and B can be revisited around single C before Return restores the original Active context', () => {
  const a = task('A');
  const b = task('B');
  const c = task('C');
  const initial = stateWith([a, b, c], {
    workspace: 'work',
    searchQuery: 'Task',
    filter: {
      status: 'active',
      urgency: { normal: true, warn: false, danger: false, overdue: false },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: false, deadline: false },
      hasReminders: 'any',
    },
  });
  assert.deepEqual(idsInView(initial), [a.id, b.id, c.id], 'A, B, and C are initially visible through the retained Active workspace, filter, and search');
  const groupDone = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id, b.id], status: 'done', nowIso: at(10) },
  });
  const singleDone = taskReducer(groupDone, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [c.id], status: 'done', nowIso: at(11) },
  });
  const firstGroupView = taskReducer(singleDone, {
    type: 'SHOW_TARGETS',
    payload: { ids: [a.id, b.id], status: 'done' },
  });
  const singleView = taskReducer(firstGroupView, {
    type: 'SHOW_TARGET',
    payload: { id: c.id, status: 'done' },
  });
  const secondGroupView = taskReducer(singleView, {
    type: 'SHOW_TARGETS',
    payload: { ids: [a.id, b.id], status: 'done' },
  });
  const returned = taskReducer(secondGroupView, { type: 'RETURN_TO_SAVED_VIEW' });

  assert.deepEqual(idsInView(firstGroupView), [a.id, b.id], 'the first group receipt excludes single C');
  assert.deepEqual(idsInView(singleView), [c.id], 'the single receipt remains task-bound between group views');
  assert.deepEqual(idsInView(secondGroupView), [a.id, b.id], 'reopening the group restores its own receipt members');
  assert.equal(returned.viewTarget, null, 'Return closes the group receipt view');
  assert.equal(returned.workspace, initial.workspace, 'Return restores the original workspace');
  assert.equal(returned.searchQuery, initial.searchQuery, 'Return restores the original search');
  assert.deepEqual(returned.filter, initial.filter, 'Return restores the original Active filter after group to C to group');
  assert.deepEqual(returned.sort, initial.sort, 'Return restores the original sort');
});
