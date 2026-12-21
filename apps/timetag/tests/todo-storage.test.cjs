const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const persistence = loadTypeScriptModule(path.join(appRoot, 'src', 'store', 'task.persistence.ts'));
const selectors = loadTypeScriptModule(path.join(appRoot, 'src', 'domain', 'todo.selectors.ts'));

const { canonicalTaskSnapshot, decodeTaskStorage } = persistence;
const { selectCompletedTodos, selectOpenTodos } = selectors;
const AT = '2026-12-20T12:00:00.000Z';

function task(id = 'task-1') {
  return {
    id,
    title: `Task ${id}`,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    remainingSec: 600,
    originalDurationSec: 900,
    timerStatus: 'idle',
    reminders: [],
    createdAt: AT,
    updatedAt: AT,
  };
}

function todo(id, overrides = {}) {
  return {
    id,
    title: `Todo ${id}`,
    createdAt: AT,
    updatedAt: AT,
    completedAt: null,
    ...overrides,
  };
}

test('v2 storage retains the independent TODO collection while valid v1 forms migrate with no invented TODOs', () => {
  const todos = [todo('open'), todo('completed', { completedAt: '2026-12-20T13:00:00.000Z' })];
  const canonical = canonicalTaskSnapshot([task()], [], todos);
  assert.deepEqual(canonical, { formatVersion: 2, tasks: [task()], reminders: [], todos });

  assert.deepEqual(decodeTaskStorage(JSON.stringify(canonical)), {
    tasks: [task()], reminders: [], todos, migrated: false,
  });

  for (const legacy of [
    JSON.stringify([task('array-v1')]),
    JSON.stringify({ formatVersion: 1, tasks: [task('envelope-v1')], reminders: [] }),
  ]) {
    const decoded = decodeTaskStorage(legacy);
    assert.ok(decoded, 'valid v1 input is readable before any v2 persistence write');
    assert.deepEqual(decoded.todos, [], 'migration never manufactures checklist entries');
    assert.equal(decoded.migrated, true, 'v1 input is explicitly marked for one safe v2 migration');
  }
});

test('a partial, malformed, or unknown storage envelope is rejected rather than silently becoming an empty v2 checklist', () => {
  const valid = canonicalTaskSnapshot([task()], [], [todo('keep')]);
  const invalid = [
    '{not-json',
    JSON.stringify({ formatVersion: 2, tasks: [task()], reminders: [] }),
    JSON.stringify({ formatVersion: 2, tasks: [task()], reminders: [], todos: [{ ...todo('broken'), completedAt: 'not-an-iso-time' }] }),
    JSON.stringify({ formatVersion: 3, tasks: [task()], reminders: [], todos: [] }),
    JSON.stringify({ ...valid, todos: [{ ...todo('extra'), unknown: true }] }),
  ];

  for (const raw of invalid)
    assert.equal(decodeTaskStorage(raw), null, `unsafe input remains rejected: ${raw}`);

  assert.deepEqual(decodeTaskStorage(JSON.stringify(valid)).todos, [todo('keep')], 'rejection of a peer value cannot erase a valid local checklist');
});

test('TODO selectors are pure and deterministically order open and completed history newest first', () => {
  const source = [
    todo('open-b', { createdAt: '2026-12-20T11:00:00.000Z' }),
    todo('open-a', { createdAt: '2026-12-20T11:00:00.000Z' }),
    todo('open-new', { createdAt: '2026-12-20T14:00:00.000Z' }),
    todo('done-b', { completedAt: '2026-12-20T15:00:00.000Z' }),
    todo('done-a', { completedAt: '2026-12-20T15:00:00.000Z' }),
    todo('done-old', { completedAt: '2026-12-20T13:00:00.000Z' }),
  ];
  const frozen = JSON.stringify(source);

  assert.deepEqual(selectOpenTodos(source).map((entry) => entry.id), ['open-new', 'open-a', 'open-b']);
  assert.deepEqual(selectCompletedTodos(source).map((entry) => entry.id), ['done-a', 'done-b', 'done-old']);
  assert.equal(JSON.stringify(source), frozen, 'selectors do not mutate the saved indefinite history');
});
