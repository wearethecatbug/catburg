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

const at = (second) => new Date(Date.UTC(2026, 11, 3, 12, 0, second)).toISOString();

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

function stateWith(tasks) {
  return {
    tasks,
    workspace: 'all',
    searchQuery: '',
    selectedIds: new Set(),
    undoGeneration: 0,
    viewTarget: null,
    filter: {
      status: 'active',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'createdAt', direction: 'desc' },
  };
}

function records(before, after, ids) {
  return ids.map((id) => ({
    before: before.tasks.find((item) => item.id === id),
    after: after.tasks.find((item) => item.id === id),
  }));
}

test('lifecycle Undo restores only still-matching targets and retains exact pin and timer snapshots', () => {
  const first = task('first', { pinned: true });
  const second = task('second', { pinned: true });
  const unaffected = task('unaffected', { timerStatus: 'paused', remainingSec: 444 });
  const before = stateWith([first, second, unaffected]);
  const transitioned = taskReducer(before, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [first.id, second.id], status: 'done', nowIso: at(10) },
  });
  const receipt = records(before, transitioned, [first.id, second.id]);

  assert.equal(transitioned.tasks.find((item) => item.id === first.id).pinned, false, 'completion removes active pin');
  assert.equal(transitioned.tasks.find((item) => item.id === first.id).timerStatus, 'paused', 'completion freezes the running timer');

  const changedSecond = taskReducer(transitioned, {
    type: 'UPDATE_TASK',
    payload: { id: second.id, updates: { status: 'active', title: 'Newer second state' }, nowIso: at(11) },
  });
  const restored = taskReducer(changedSecond, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: receipt, generation: 0 },
  });
  const byId = new Map(restored.tasks.map((item) => [item.id, item]));

  assert.deepEqual(byId.get(first.id), first, 'matching target recovers its exact active pin and timer predecessor');
  assert.equal(byId.get(second.id).title, 'Newer second state', 'Undo does not overwrite a newer target mutation');
  assert.equal(byId.get(second.id).status, 'active', 'Undo does not revert a newer target lifecycle state');
  assert.deepEqual(byId.get(unaffected.id), unaffected, 'Undo leaves an unrelated task byte-for-byte intact');
});

test('lifecycle Undo is rejected after a persisted snapshot supersedes its receipt generation', () => {
  const original = task('target', { pinned: true });
  const before = stateWith([original]);
  const transitioned = taskReducer(before, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [original.id], status: 'archived', nowIso: at(10) },
  });
  const receipt = records(before, transitioned, [original.id]);
  const external = taskReducer(transitioned, {
    type: 'REPLACE_PERSISTED_TASKS',
    payload: transitioned.tasks,
    clearSelection: false,
  });
  const afterUndo = taskReducer(external, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: receipt, generation: 0 },
  });

  assert.strictEqual(afterUndo, external, 'a receipt from an older persisted generation cannot restore stale state');
  assert.equal(afterUndo.tasks[0].status, 'archived');
  assert.equal(afterUndo.tasks[0].pinned, false);
});

test('Select all follows an explicit Done view target despite a retained search, then deletes only that target', () => {
  const doneA = task('done-a', { status: 'done', pinned: false, timerStatus: 'paused' });
  const hiddenB = task('hidden-b', { status: 'done', pinned: false, timerStatus: 'paused' });
  const activeC = task('active-c', { status: 'active', pinned: true, timerStatus: 'paused' });
  const searched = { ...stateWith([doneA, hiddenB, activeC]), searchQuery: 'Task hidden-b', selectedIds: new Set([hiddenB.id]) };
  const viewed = taskReducer(searched, { type: 'SHOW_TARGET', payload: { id: doneA.id, status: 'done' } });
  const selected = taskReducer(viewed, { type: 'SELECT_ALL' });
  const deleted = taskReducer(selected, { type: 'DELETE_SELECTED' });
  const reloaded = taskReducer(deleted, {
    type: 'REPLACE_PERSISTED_TASKS',
    payload: deleted.tasks,
    clearSelection: false,
  });

  assert.equal(viewed.searchQuery, 'Task hidden-b', 'View Done retains the existing search query');
  assert.deepEqual([...selected.selectedIds], [doneA.id], 'Select all selects only the explicit View Done target');
  assert.deepEqual(deleted.tasks.map((item) => item.id), [hiddenB.id, activeC.id], 'bulk delete removes only the selected View Done task');
  assert.equal(deleted.selectedIds.size, 0, 'bulk delete clears its consumed selection');
  assert.equal(reloaded.selectedIds.size, 0, 'reload does not restore a deleted target selection');
});
