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
const atMs = (millisecond) => new Date(Date.UTC(2026, 11, 3, 12, 0, 0, millisecond)).toISOString();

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
    sort: { field: 'createdAt', direction: 'desc' },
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

test('sequential single Done receipts remain task-bound when Reopen invalidates only the older task', () => {
  const a = task('A', { pinned: true });
  const b = task('B', { timerStatus: 'paused', remainingSec: 444 });
  const initial = stateWith([a, b]);
  const doneA = taskReducer(initial, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id], status: 'done', nowIso: at(10) },
  });
  const [receiptA] = records(initial, doneA, [a.id]);
  const doneB = taskReducer(doneA, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [b.id], status: 'done', nowIso: at(11) },
  });
  const [receiptB] = records(doneA, doneB, [b.id]);
  const reopenedA = taskReducer(doneB, {
    type: 'TRANSITION_TASKS',
    payload: { ids: [a.id], status: 'active', nowIso: at(12) },
  });
  const staleAUndo = taskReducer(reopenedA, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: [receiptA], generation: 0 },
  });
  const restoredB = taskReducer(staleAUndo, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: [receiptB], generation: 0 },
  });

  assert.strictEqual(staleAUndo, reopenedA, 'Reopen invalidates only A’s older Done receipt');
  assert.equal(staleAUndo.tasks.find((item) => item.id === b.id).status, 'done', 'A’s stale receipt cannot consume B’s receipt');
  assert.deepEqual(restoredB.tasks.find((item) => item.id === b.id), b, 'the later B receipt restores only B’s predecessor');
  assert.deepEqual(restoredB.tasks.find((item) => item.id === a.id), reopenedA.tasks.find((item) => item.id === a.id), 'B Undo preserves the independent Reopen of A');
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

test('clearing a View Done target prunes its hidden selection before normal bulk actions', () => {
  const doneA = task('done-a', { status: 'done', timerStatus: 'paused' });
  const doneB = task('done-b', { status: 'done', timerStatus: 'paused' });
  const activeC = task('active-c', { status: 'active', timerStatus: 'paused' });
  const viewed = taskReducer(stateWith([doneA, doneB, activeC]), {
    type: 'SHOW_TARGET',
    payload: { id: doneA.id, status: 'done' },
  });
  const selectedTarget = taskReducer(viewed, { type: 'TOGGLE_SELECT', payload: doneA.id });
  const normal = taskReducer(selectedTarget, { type: 'SET_SEARCH', payload: 'Task done-b' });
  const unsafeDelete = taskReducer(normal, { type: 'DELETE_SELECTED' });
  const normalSelected = taskReducer(normal, { type: 'SELECT_ALL' });
  const normalDelete = taskReducer(normalSelected, { type: 'DELETE_SELECTED' });

  assert.equal(normal.viewTarget, null, 'changing the search returns to the normal rendered collection');
  assert.deepEqual([...normal.selectedIds], [], 'hidden View Done target is not retained as a bulk selection');
  assert.deepEqual(unsafeDelete.tasks.map((item) => item.id), [doneA.id, doneB.id, activeC.id], 'a bulk action without visible selection cannot delete hidden A');
  assert.deepEqual([...normalSelected.selectedIds], [doneB.id], 'normal Select all still selects the single normally visible task');
  assert.deepEqual(normalDelete.tasks.map((item) => item.id), [doneA.id, activeC.id], 'normal bulk delete affects the displayed B and preserves hidden A');
});

test('Undo Done invalidates an explicit Done view and prunes its now-hidden selection before normal bulk actions', () => {
  const activeA = task('active-a', { pinned: true, timerStatus: 'paused' });
  const doneB = task('done-b', { status: 'done', timerStatus: 'paused' });
  const initial = { ...stateWith([activeA, doneB]), searchQuery: 'Task done-b' };
  const completed = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [activeA.id], status: 'done', nowIso: at(10) } });
  const [doneReceipt] = records(initial, completed, [activeA.id]);
  const viewed = taskReducer(completed, { type: 'SHOW_TARGET', payload: { id: activeA.id, status: 'done' } });
  const selected = taskReducer(viewed, { type: 'SELECT_ALL' });
  const undone = taskReducer(selected, { type: 'UNDO_LIFECYCLE', payload: { records: [doneReceipt], generation: 0 } });
  const fallbackSelected = taskReducer(undone, { type: 'SELECT_ALL' });
  const fallbackDelete = taskReducer(fallbackSelected, { type: 'DELETE_SELECTED' });

  assert.deepEqual([...selected.selectedIds], [activeA.id], 'the explicit Done view selects only A despite the retained B search');
  assert.equal(undone.viewTarget, null, 'Undo Done clears an explicit target whose status is no longer Done');
  assert.deepEqual([...undone.selectedIds], [], 'Undo Done prunes A after it becomes hidden from the fallback results');
  assert.deepEqual([...fallbackSelected.selectedIds], [doneB.id], 'normal fallback renders and selects retained-search B');
  assert.deepEqual(fallbackDelete.tasks.map((item) => item.id), [activeA.id], 'bulk delete affects visible B and never the restored hidden A');
});

test('deadline Restore Undo survives only its automatic active clock tick, not a later user decision', () => {
  const archivedDeadline = task('deadline', {
    status: 'archived', pinned: false, timerMode: 'deadline', targetAt: at(120), remainingSec: 120,
    timerStatus: 'paused', lastTimerUpdateAt: undefined,
  });
  const unaffected = task('unaffected', { timerStatus: 'paused', remainingSec: 444 });
  const initial = stateWith([archivedDeadline, unaffected]);
  const restored = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [archivedDeadline.id], status: 'active', nowIso: at(10) } });
  const [restoreReceipt] = records(initial, restored, [archivedDeadline.id]);
  const afterTick = taskReducer(restored, { type: 'TICK_TIMERS', payload: { nowIso: at(11) } });
  const undoneAfterTick = taskReducer(afterTick, { type: 'UNDO_LIFECYCLE', payload: { records: [restoreReceipt], generation: 0 } });
  const explicitPin = taskReducer(afterTick, { type: 'SET_PINNED', payload: { id: archivedDeadline.id, pinned: true } });
  const staleAfterPin = taskReducer(explicitPin, { type: 'UNDO_LIFECYCLE', payload: { records: [restoreReceipt], generation: 0 } });
  const prohibitedTimerCommand = taskReducer(afterTick, { type: 'TOGGLE_TIMER', payload: { id: archivedDeadline.id, nowIso: at(12) } });
  const undoAfterProhibitedTimerCommand = taskReducer(prohibitedTimerCommand, { type: 'UNDO_LIFECYCLE', payload: { records: [restoreReceipt], generation: 0 } });
  const explicitDeadlineEdit = taskReducer(afterTick, {
    type: 'UPDATE_TASK',
    payload: { id: archivedDeadline.id, updates: { targetAt: at(180) }, nowIso: at(12) },
  });
  const staleAfterDeadlineEdit = taskReducer(explicitDeadlineEdit, { type: 'UNDO_LIFECYCLE', payload: { records: [restoreReceipt], generation: 0 } });

  assert.notEqual(afterTick.tasks[0].remainingSec, restored.tasks[0].remainingSec, 'the active deadline clock changes remaining time even while it is paused');
  assert.deepEqual(undoneAfterTick.tasks[0], archivedDeadline, 'Undo remains available across the automatic tick and restores the exact archived snapshot');
  assert.deepEqual(undoneAfterTick.tasks[1], unaffected, 'Undo leaves unrelated tasks byte-for-byte intact');
  assert.strictEqual(staleAfterPin, explicitPin, 'a later explicit Pin decision invalidates the advertised Restore Undo');
  assert.strictEqual(prohibitedTimerCommand, afterTick, 'Deadline cannot receive a timer command');
  assert.deepEqual(undoAfterProhibitedTimerCommand.tasks[0], archivedDeadline, 'a prohibited Deadline timer command cannot consume Restore Undo');
  assert.equal(explicitDeadlineEdit.tasks[0].targetAt, at(180), 'a valid explicit Deadline edit changes only its canonical absolute target');
  assert.strictEqual(staleAfterDeadlineEdit, explicitDeadlineEdit, 'a later explicit Deadline edit invalidates the advertised Restore Undo');
});

test('explicit View target bypasses retained query constraints without rewriting the shared pipeline boundary', () => {
  const target = task('target', { status: 'done', timerStatus: 'paused' });
  const other = task('other', { status: 'done', timerStatus: 'paused' });
  const retainedFilter = { status: 'archived', urgency: { normal: false, warn: false, danger: false, overdue: false }, approachingRed: { enabled: true, windowMinutes: 1 }, mode: { duration: false, pomodoro: false, deadline: false }, hasReminders: 'yes' };
  const source = { ...stateWith([target, other]), workspace: 'work', searchQuery: 'Task other', filter: retainedFilter, sort: { field: 'title', direction: 'asc' } };
  const viewed = taskReducer(source, { type: 'SHOW_TARGET', payload: { id: target.id, status: 'done' } });
  const selected = taskReducer(viewed, { type: 'SELECT_ALL' });

  assert.deepEqual(viewed.filter, { ...retainedFilter, status: 'done' }, 'View changes only its destination status while retaining every other shared filter constraint');
  assert.equal(viewed.searchQuery, source.searchQuery, 'View retains the existing search query');
  assert.deepEqual(viewed.sort, source.sort, 'View retains the existing sort boundary');
  assert.deepEqual([...selected.selectedIds], [target.id], 'the exact target bypasses retained constraints for the shared rendered collection');
});

test('same task Done then Archive unwinds Archive before Done to recover its original pin and timer', () => {
  const original = task('same-id', { pinned: true, timerStatus: 'running', lastTimerUpdateAt: at(1) });
  const initial = stateWith([original]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'done', nowIso: at(10) } });
  const [doneRecord] = records(initial, done, [original.id]);
  const archived = taskReducer(done, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'archived', nowIso: at(11) } });
  const [archiveRecord] = records(done, archived, [original.id]);

  assert.equal(typeof doneRecord.token, 'number', 'Done receipt carries the reducer-generated lifecycle token');
  assert.equal(typeof archiveRecord.token, 'number', 'Archive receipt carries its successor lifecycle token');
  const afterArchiveUndo = taskReducer(archived, { type: 'UNDO_LIFECYCLE', payload: { records: [archiveRecord], generation: 0 } });
  const afterDoneUndo = taskReducer(afterArchiveUndo, { type: 'UNDO_LIFECYCLE', payload: { records: [doneRecord], generation: 0 } });

  assert.deepEqual(afterArchiveUndo.tasks[0], done.tasks[0], 'Undo Archive restores the exact Done predecessor before Undo Done is attempted');
  assert.deepEqual(afterDoneUndo.tasks[0], original, 'Undo Done then restores the original active pin and running timer');
  assert.equal(afterDoneUndo.lifecyclePointers.has(original.id), false, 'restoring the original predecessor removes its lifecycle pointer');
});

test('Done then Delete restores lifecycle lineage before the still-available Done receipt is undone', () => {
  const original = task('done-delete', { pinned: true, timerStatus: 'running', lastTimerUpdateAt: at(1) });
  const initial = stateWith([original]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'done', nowIso: at(10) } });
  const [doneRecord] = records(initial, done, [original.id]);
  const deleted = taskReducer(done, { type: 'DELETE_TASK', payload: original.id });
  const restoredDelete = taskReducer(deleted, {
    type: 'UNDO_DELETE',
    payload: { records: [{ task: done.tasks[0], order: 0, lifecyclePointer: doneRecord.token }], currentOrders: {}, generation: 0 },
  });
  const restoredOriginal = taskReducer(restoredDelete, { type: 'UNDO_LIFECYCLE', payload: { records: [doneRecord], generation: 0 } });

  assert.equal(deleted.lifecyclePointers.has(original.id), false, 'deleting the Done task removes its live pointer with the task');
  assert.equal(restoredDelete.lifecyclePointers.get(original.id), doneRecord.token, 'Undo Delete restores the captured Done lineage pointer');
  assert.deepEqual(restoredOriginal.tasks[0], original, 'the pre-existing Done receipt becomes valid again only after Delete is undone');
  assert.equal(restoredOriginal.lifecyclePointers.has(original.id), false, 'the final original predecessor has no stale pointer');
});

test('an older same-ID lifecycle receipt cannot undo a newer branch or an externally replaced snapshot', () => {
  const original = task('same-id-guard', { pinned: true, timerStatus: 'running', lastTimerUpdateAt: at(1) });
  const initial = stateWith([original]);
  const done = taskReducer(initial, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'done', nowIso: at(10) } });
  const [doneRecord] = records(initial, done, [original.id]);
  const archived = taskReducer(done, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'archived', nowIso: at(11) } });
  const directOldUndo = taskReducer(archived, { type: 'UNDO_LIFECYCLE', payload: { records: [doneRecord], generation: 0 } });
  const restoredDone = taskReducer(archived, {
    type: 'UNDO_LIFECYCLE',
    payload: { records: records(done, archived, [original.id]), generation: 0 },
  });
  const newerBranch = taskReducer(restoredDone, { type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'archived', nowIso: at(12) } });
  const staleBranchUndo = taskReducer(newerBranch, { type: 'UNDO_LIFECYCLE', payload: { records: [doneRecord], generation: 0 } });
  const external = taskReducer(newerBranch, { type: 'REPLACE_PERSISTED_TASKS', payload: newerBranch.tasks, clearSelection: false });
  const staleExternalUndo = taskReducer(external, { type: 'UNDO_LIFECYCLE', payload: { records: [doneRecord], generation: 0 } });

  assert.strictEqual(directOldUndo, archived, 'Done receipt is unavailable until its Archive successor has been restored');
  assert.strictEqual(staleBranchUndo, newerBranch, 'a later same-ID branch invalidates the older Done receipt token');
  assert.strictEqual(staleExternalUndo, external, 'a persisted replacement invalidates the older same-ID receipt generation');
});

test('One-timer lifecycle Undo preserves a newer incumbent and restores the completed timer paused at the Undo instant', () => {
  const a = task('A', {
    title: 'Restored active task', pinned: true, remainingSec: 100,
    lastTimerUpdateAt: atMs(250),
  });
  const b = task('B', { title: 'Incumbent', timerStatus: 'idle', lastTimerUpdateAt: undefined });
  const initial = { ...stateWith([a, b]), timerRuntime: 'one' };
  const completed = taskReducer(initial, {
    type: 'TRANSITION_TASKS', payload: { ids: [a.id], status: 'done', nowIso: atMs(5750) },
  });
  const [receipt] = records(initial, completed, [a.id]);
  const withIncumbent = taskReducer(completed, {
    type: 'TOGGLE_TIMER', payload: { id: b.id, nowIso: atMs(6250) },
  });
  const incumbentBeforeUndo = withIncumbent.tasks.find((item) => item.id === b.id);
  const restored = taskReducer(withIncumbent, {
    type: 'UNDO_LIFECYCLE', payload: { records: [receipt], generation: 0, nowIso: atMs(8750) },
  });
  const restoredA = restored.tasks.find((item) => item.id === a.id);
  const restoredB = restored.tasks.find((item) => item.id === b.id);

  assert.deepEqual(restoredB, incumbentBeforeUndo, 'Undo does not mutate the independently running incumbent');
  assert.deepEqual(
    {
      id: restoredA.id, title: restoredA.title, status: restoredA.status, pinned: restoredA.pinned,
      timerStatus: restoredA.timerStatus, remainingSec: restoredA.remainingSec,
      pausedTimerRemainderMs: restoredA.pausedTimerRemainderMs, lastTimerUpdateAt: restoredA.lastTimerUpdateAt,
    },
    {
      id: a.id, title: a.title, status: 'active', pinned: true,
      timerStatus: 'paused', remainingSec: 92, pausedTimerRemainderMs: 500, lastTimerUpdateAt: undefined,
    },
    'the restored task retains its identity and active pin, but cannot revive a second working clock',
  );
  assert.equal(restored.lifecyclePointers.has(a.id), false, 'Undo restores A’s pre-completion lineage without retaining its consumed pointer');
});

test('One-timer delete Undo applies the same elapsed pause while preserving a running incumbent', () => {
  const a = task('deleted-A', {
    title: 'Deleted active task', pinned: true, remainingSec: 100,
    lastTimerUpdateAt: atMs(250),
  });
  const b = task('B', { title: 'Incumbent', timerStatus: 'idle', lastTimerUpdateAt: undefined });
  const initial = { ...stateWith([a, b]), timerRuntime: 'one' };
  const deleted = taskReducer(initial, { type: 'DELETE_TASK', payload: a.id });
  const withIncumbent = taskReducer(deleted, {
    type: 'TOGGLE_TIMER', payload: { id: b.id, nowIso: atMs(6250) },
  });
  const incumbentBeforeUndo = withIncumbent.tasks.find((item) => item.id === b.id);
  const restored = taskReducer(withIncumbent, {
    type: 'UNDO_DELETE',
    payload: {
      records: [{ task: a, order: 0, lifecyclePointer: null }], currentOrders: { [b.id]: 1 }, generation: 0, nowIso: atMs(8750),
    },
  });
  const restoredA = restored.tasks.find((item) => item.id === a.id);

  assert.deepEqual(restored.tasks.find((item) => item.id === b.id), incumbentBeforeUndo, 'Delete Undo does not mutate the incumbent');
  assert.deepEqual(
    {
      id: restoredA.id, title: restoredA.title, status: restoredA.status, pinned: restoredA.pinned,
      timerStatus: restoredA.timerStatus, remainingSec: restoredA.remainingSec,
      pausedTimerRemainderMs: restoredA.pausedTimerRemainderMs, lastTimerUpdateAt: restoredA.lastTimerUpdateAt,
    },
    {
      id: a.id, title: a.title, status: 'active', pinned: true,
      timerStatus: 'paused', remainingSec: 92, pausedTimerRemainderMs: 500, lastTimerUpdateAt: undefined,
    },
  );
});

test('an unopposed One restore and every Multiple restore retain their exact running snapshots', () => {
  for (const { name, timerRuntime, peers } of [
    { name: 'unopposed One', timerRuntime: 'one', peers: [] },
    { name: 'Multiple with a running peer', timerRuntime: 'multiple', peers: [task('peer', { lastTimerUpdateAt: atMs(6250) })] },
  ]) {
    const original = task(`original-${timerRuntime}`, { pinned: true, remainingSec: 100, lastTimerUpdateAt: atMs(250) });
    const initial = { ...stateWith([original, ...peers]), timerRuntime };
    const completed = taskReducer(initial, {
      type: 'TRANSITION_TASKS', payload: { ids: [original.id], status: 'done', nowIso: atMs(5750) },
    });
    const restored = taskReducer(completed, {
      type: 'UNDO_LIFECYCLE', payload: { records: records(initial, completed, [original.id]), generation: 0, nowIso: atMs(8750) },
    });

    assert.deepEqual(restored.tasks.find((item) => item.id === original.id), original, name);
    if (peers.length) assert.deepEqual(restored.tasks.find((item) => item.id === peers[0].id), peers[0], `${name} leaves peers untouched`);
  }
});

test('One-timer pauses a legacy reopen without spending time while it was inactive', () => {
  const legacy = task('legacy', {
    status: 'archived', pinned: false, remainingSec: 100, lastTimerUpdateAt: atMs(250),
  });
  const incumbent = task('incumbent', { timerStatus: 'running', lastTimerUpdateAt: atMs(6250) });
  const reopened = taskReducer({ ...stateWith([legacy, incumbent]), timerRuntime: 'one' }, {
    type: 'TRANSITION_TASKS', payload: { ids: [legacy.id], status: 'active', nowIso: atMs(8750) },
  });
  const reopenedLegacy = reopened.tasks.find((item) => item.id === legacy.id);

  assert.deepEqual(
    {
      status: reopenedLegacy.status, timerStatus: reopenedLegacy.timerStatus, remainingSec: reopenedLegacy.remainingSec,
      pausedTimerRemainderMs: reopenedLegacy.pausedTimerRemainderMs, lastTimerUpdateAt: reopenedLegacy.lastTimerUpdateAt,
    },
    { status: 'active', timerStatus: 'paused', remainingSec: 100, pausedTimerRemainderMs: 0, lastTimerUpdateAt: undefined },
    'an archived timer keeps its saved duration when One timer pauses it beside current work',
  );
  assert.deepEqual(reopened.tasks.find((item) => item.id === incumbent.id), incumbent, 'legacy reopen preserves the incumbent exactly');
});

test('explicit legacy reopens rebase their running anchor before resuming', () => {
  for (const { name, timerRuntime, peers } of [
    { name: 'unopposed One', timerRuntime: 'one', peers: [] },
    { name: 'Multiple with a running peer', timerRuntime: 'multiple', peers: [task('peer', { lastTimerUpdateAt: atMs(6250) })] },
  ]) {
    const legacy = task(`legacy-${timerRuntime}`, {
      status: 'archived', pinned: false, remainingSec: 100, lastTimerUpdateAt: atMs(250),
    });
    const nowIso = atMs(8750);
    const reopened = taskReducer({ ...stateWith([legacy, ...peers]), timerRuntime }, {
      type: 'TRANSITION_TASKS', payload: { ids: [legacy.id], status: 'active', nowIso },
    });
    const reopenedLegacy = reopened.tasks.find((item) => item.id === legacy.id);

    assert.deepEqual(
      {
        status: reopenedLegacy.status, timerStatus: reopenedLegacy.timerStatus, remainingSec: reopenedLegacy.remainingSec,
        lastTimerUpdateAt: reopenedLegacy.lastTimerUpdateAt,
      },
      { status: 'active', timerStatus: 'running', remainingSec: 100, lastTimerUpdateAt: nowIso },
      `${name} restarts wall-clock accounting at explicit reopen`,
    );
    if (peers.length) assert.deepEqual(reopened.tasks.find((item) => item.id === peers[0].id), peers[0], `${name} leaves the existing timer untouched`);
  }
});

test('grouped Undo restorations pause when no single unopposed running timer exists', () => {

  const first = task('first', { remainingSec: 100, lastTimerUpdateAt: atMs(250) });
  const second = task('second', { remainingSec: 100, lastTimerUpdateAt: atMs(500) });
  const groupedInitial = { ...stateWith([first, second]), timerRuntime: 'one' };
  const completed = taskReducer(groupedInitial, {
    type: 'TRANSITION_TASKS', payload: { ids: [first.id, second.id], status: 'done', nowIso: atMs(5750) },
  });
  const restored = taskReducer(completed, {
    type: 'UNDO_LIFECYCLE', payload: { records: records(groupedInitial, completed, [first.id, second.id]), generation: 0, nowIso: atMs(8750) },
  });

  for (const [id, pausedTimerRemainderMs] of [[first.id, 500], [second.id, 250]]) {
    assert.deepEqual(
      {
        status: restored.tasks.find((item) => item.id === id).status,
        timerStatus: restored.tasks.find((item) => item.id === id).timerStatus,
        remainingSec: restored.tasks.find((item) => item.id === id).remainingSec,
        pausedTimerRemainderMs: restored.tasks.find((item) => item.id === id).pausedTimerRemainderMs,
      },
      { status: 'active', timerStatus: 'paused', remainingSec: 92, pausedTimerRemainderMs },
      `${id} returns paused rather than becoming an arbitrary grouped winner`,
    );
  }
});
