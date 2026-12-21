const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const { taskReducer, initialState } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer, initialState };\n` : source;
  },
});

const at = (second) => new Date(Date.UTC(2035, 0, 1, 9, 0, second)).toISOString();

function todo(id, title, overrides = {}) {
  return {
    id,
    title,
    createdAt: at(0),
    updatedAt: at(0),
    completedAt: null,
    ...overrides,
  };
}

function stateWithTodos(todos, overrides = {}) {
  return {
    ...initialState,
    tasks: [],
    reminders: [],
    todos,
    selectedIds: new Set(),
    lifecyclePointers: new Map(),
    ...overrides,
  };
}

test('TODO reducer accepts one trimmed valid item and rejects blank or duplicate commands without affecting task state', () => {
  const state = stateWithTodos([]);
  const created = taskReducer(state, {
    type: 'ADD_TODO',
    payload: { id: 'todo-one', title: '  Prepare review  ', nowIso: at(1) },
  });

  assert.deepEqual(created.todos, [todo('todo-one', 'Prepare review', { createdAt: at(1), updatedAt: at(1) })]);
  assert.deepEqual(created.tasks, [], 'a checklist command cannot invent a task');
  assert.equal(created.selectedIds.size, 0, 'a checklist command does not affect task selection');

  const blank = taskReducer(created, {
    type: 'ADD_TODO',
    payload: { id: 'todo-blank', title: ' \n ', nowIso: at(2) },
  });
  const duplicate = taskReducer(created, {
    type: 'ADD_TODO',
    payload: { id: 'todo-one', title: 'Another title', nowIso: at(2) },
  });
  assert.strictEqual(blank, created, 'blank input is a no-op, not an empty checklist record');
  assert.strictEqual(duplicate, created, 'a duplicate command is applied at most once');
});

test('TODO rename and completion require the visible version and preserve independent task data', () => {
  const original = todo('todo-one', 'Draft brief');
  const task = { id: 'task-unaffected', title: 'Timer task', status: 'active' };
  const state = stateWithTodos([original], { tasks: [task] });
  const renamed = taskReducer(state, {
    type: 'UPDATE_TODO',
    payload: { id: original.id, title: '  Updated brief ', expectedUpdatedAt: original.updatedAt, nowIso: at(1) },
  });
  assert.equal(renamed.todos[0].title, 'Updated brief');
  assert.equal(renamed.todos[0].completedAt, null, 'renaming does not complete an item');
  assert.deepEqual(renamed.tasks, [task], 'renaming a checklist item does not mutate task timers or lists');

  const staleRename = taskReducer(renamed, {
    type: 'UPDATE_TODO',
    payload: { id: original.id, title: 'Stale write', expectedUpdatedAt: original.updatedAt, nowIso: at(2) },
  });
  assert.strictEqual(staleRename, renamed, 'a stale rename cannot overwrite a newer edit');

  const completed = taskReducer(renamed, {
    type: 'SET_TODO_COMPLETED',
    payload: { id: original.id, completed: true, expectedUpdatedAt: at(1), nowIso: at(2) },
  });
  assert.equal(completed.todos[0].completedAt, at(2));
  assert.equal(completed.todos[0].title, 'Updated brief');

  const staleToggle = taskReducer(completed, {
    type: 'SET_TODO_COMPLETED',
    payload: { id: original.id, completed: false, expectedUpdatedAt: at(1), nowIso: at(3) },
  });
  assert.strictEqual(staleToggle, completed, 'a stale checkbox command cannot reopen a newer completion');
});

test('TODO undo restores only its exact receipt and remains unavailable after a peer replacement', () => {
  const original = todo('todo-one', 'Keep original');
  const state = stateWithTodos([original]);
  const completed = taskReducer(state, {
    type: 'SET_TODO_COMPLETED',
    payload: { id: original.id, completed: true, expectedUpdatedAt: original.updatedAt, nowIso: at(1) },
  });
  const receipt = { before: original, after: completed.todos[0], generation: state.undoGeneration };

  const restored = taskReducer(completed, { type: 'UNDO_TODO', payload: receipt });
  assert.deepEqual(restored.todos, [original], 'Undo restores the exact pre-completion item');
  const secondUndo = taskReducer(restored, { type: 'UNDO_TODO', payload: receipt });
  assert.strictEqual(secondUndo, restored, 'the same completion receipt cannot be applied twice');

  const peerSnapshot = taskReducer(completed, {
    type: 'REPLACE_PERSISTED_TASKS',
    payload: [], reminders: [], todos: [todo('todo-one', 'Peer title', { updatedAt: at(2) })], clearSelection: true,
  });
  const staleUndo = taskReducer(peerSnapshot, { type: 'UNDO_TODO', payload: receipt });
  assert.strictEqual(staleUndo, peerSnapshot, 'a reload or peer replacement invalidates an earlier receipt');
});

test('TODO deletion undo restores the original record once while a newer same-id record remains protected', () => {
  const original = todo('todo-one', 'Restore me');
  const state = stateWithTodos([original]);
  const deleted = taskReducer(state, {
    type: 'DELETE_TODO',
    payload: { id: original.id, expectedUpdatedAt: original.updatedAt },
  });
  assert.deepEqual(deleted.todos, []);

  const receipt = { before: original, after: null, generation: state.undoGeneration };
  const restored = taskReducer(deleted, { type: 'UNDO_TODO', payload: receipt });
  assert.deepEqual(restored.todos, [original]);
  assert.strictEqual(taskReducer(restored, { type: 'UNDO_TODO', payload: receipt }), restored, 'a deletion undo is single-use after the item is restored');

  const peer = taskReducer(deleted, {
    type: 'REPLACE_PERSISTED_TASKS',
    payload: [], reminders: [], todos: [todo('todo-one', 'Peer replacement', { updatedAt: at(3) })], clearSelection: true,
  });
  assert.strictEqual(taskReducer(peer, { type: 'UNDO_TODO', payload: receipt }), peer, 'undo never replaces a newer peer item with the same id');
});
