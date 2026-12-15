const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const { taskReducer, selectSelectedVisibleTasks } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer, selectSelectedVisibleTasks };\n` : source;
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

function stateWith(tasks, selectedIds = [], taskPageNumber = 1) {
  return {
    tasks,
    workspace: 'all',
    searchQuery: '',
    selectedIds: new Set(selectedIds),
    taskPageNumber,
    undoGeneration: 0,
    lifecyclePointers: new Map(),
    nextLifecycleToken: 0,
    viewTarget: null,
    filter: {
      status: 'all',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'createdAt', direction: 'desc' },
  };
}

function receipt(before, after, ids) {
  return ids.map((id) => ({
    before: before.tasks.find((current) => current.id === id),
    after: after.tasks.find((current) => current.id === id),
    token: after.lifecyclePointers.get(id),
    previousToken: before.lifecyclePointers.get(id) ?? null,
  }));
}

test('group Reopen uses only selected visible Done members and one Undo restores both snapshots', () => {
  const doneA = task('done-a', { status: 'done', timerStatus: 'paused', pinned: false, remainingSec: 411 });
  const doneB = task('done-b', { status: 'done', timerStatus: 'paused', pinned: false, remainingSec: 422 });
  const archived = task('archived', { status: 'archived', timerStatus: 'paused', pinned: false, remainingSec: 433 });
  const fillers = Array.from({ length: 7 }, (_, index) => task(`reopen-filler-${index + 1}`, { pinned: false }));
  const offPageDone = task('off-page-done', { status: 'done', timerStatus: 'paused', pinned: false, remainingSec: 444 });
  const initial = stateWith([doneA, doneB, archived, ...fillers, offPageDone], [doneA.id, doneB.id, archived.id, offPageDone.id]);
  const eligibleIds = selectSelectedVisibleTasks(initial, 'done').map((current) => current.id);
  const reopened = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: eligibleIds, status: 'active', nowIso: at(10) },
  });
  const restored = taskReducer(reopened, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: receipt(initial, reopened, eligibleIds), generation: 0 },
  });

  assert.equal(initial.tasks.indexOf(offPageDone), 10, 'the untouched Done task is truly the eleventh matching row under the fixed ten-row page');
  assert.deepEqual(eligibleIds, [doneA.id, doneB.id], 'source filtering excludes the visible Archived row and the truly off-page Done row');
  assert.equal(reopened.tasks.find((current) => current.id === doneA.id).status, 'active');
  assert.equal(reopened.tasks.find((current) => current.id === doneB.id).status, 'active');
  assert.deepEqual(reopened.tasks.find((current) => current.id === archived.id), archived, 'Archived is not a Reopen target');
  assert.deepEqual(reopened.tasks.find((current) => current.id === offPageDone.id), offPageDone, 'off-page Done is not a Reopen target');
  assert.deepEqual([...reopened.selectedIds], [archived.id], 'the operation consumes its targets and reconciliation prunes the off-page selection');
  assert.deepEqual(restored.tasks.find((current) => current.id === doneA.id), doneA, 'Undo restores A exactly');
  assert.deepEqual(restored.tasks.find((current) => current.id === doneB.id), doneB, 'one receipt restores B exactly');
  assert.deepEqual(restored.tasks.find((current) => current.id === archived.id), archived, 'Undo leaves the non-target unchanged');
});

test('group Restore uses only selected visible Archived members and preserves a later B decision during Undo', () => {
  const archivedA = task('archived-a', { status: 'archived', timerStatus: 'paused', pinned: false, remainingSec: 311 });
  const archivedB = task('archived-b', { status: 'archived', timerStatus: 'paused', pinned: false, remainingSec: 322 });
  const done = task('done', { status: 'done', timerStatus: 'paused', pinned: false, remainingSec: 333 });
  const fillers = Array.from({ length: 7 }, (_, index) => task(`restore-filler-${index + 1}`, { pinned: false }));
  const offPageArchived = task('off-page-archived', { status: 'archived', timerStatus: 'paused', pinned: false, remainingSec: 344 });
  const initial = stateWith([archivedA, archivedB, done, ...fillers, offPageArchived], [archivedA.id, archivedB.id, done.id, offPageArchived.id]);
  const eligibleIds = selectSelectedVisibleTasks(initial, 'archived').map((current) => current.id);
  const restored = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: eligibleIds, status: 'active', nowIso: at(10) },
  });
  const laterB = taskReducer(restored, {
    type: 'SET_PINNED',
    payload: { id: archivedB.id, pinned: true },
  });
  const undone = taskReducer(laterB, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: receipt(initial, restored, eligibleIds), generation: 0 },
  });

  assert.equal(initial.tasks.indexOf(offPageArchived), 10, 'the untouched Archived task is truly the eleventh matching row under the fixed ten-row page');
  assert.deepEqual(eligibleIds, [archivedA.id, archivedB.id], 'source filtering excludes the visible Done row and the truly off-page Archived row');
  assert.equal(restored.tasks.find((current) => current.id === archivedA.id).status, 'active');
  assert.equal(restored.tasks.find((current) => current.id === archivedB.id).status, 'active');
  assert.deepEqual(restored.tasks.find((current) => current.id === done.id), done, 'Done is not a Restore target');
  assert.deepEqual(restored.tasks.find((current) => current.id === offPageArchived.id), offPageArchived, 'off-page Archived is not a Restore target');
  assert.deepEqual([...restored.selectedIds], [done.id], 'the operation consumes its targets and reconciliation prunes the off-page selection');
  assert.deepEqual(undone.tasks.find((current) => current.id === archivedA.id), archivedA, 'Undo restores unchanged A to Archived');
  assert.equal(undone.tasks.find((current) => current.id === archivedB.id).status, 'active', 'Undo keeps B active after its later decision');
  assert.equal(undone.tasks.find((current) => current.id === archivedB.id).pinned, true, 'Undo does not overwrite B pinning');
  assert.deepEqual(undone.tasks.find((current) => current.id === done.id), done, 'Undo leaves Done untouched');
});
