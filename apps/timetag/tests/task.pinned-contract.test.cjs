const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const persistencePath = path.join(appRoot, 'src', 'store', 'task.persistence.ts');
const storePath = path.join(appRoot, 'src', 'store', 'task.store.tsx');
const { decodeTaskStorage } = loadTypeScriptModule(persistencePath);
const { taskReducer } = loadTypeScriptModule(storePath, {
  transformSource(source, filePath) {
    return filePath === storePath ? `${source}\nexport { taskReducer };\n` : source;
  },
});

const at = (second) => new Date(Date.UTC(2026, 11, 3, 10, 0, second)).toISOString();
const makeTask = (id, overrides = {}) => ({
  id, title: `Task ${id}`, workspace: 'work', status: 'active', timerMode: 'duration',
  remainingSec: 1234, originalDurationSec: 1800, timerStatus: 'paused',
  timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  reminders: [], createdAt: at(1), updatedAt: at(2), ...overrides,
});
const stateWith = (tasks) => ({
  tasks, workspace: 'all', searchQuery: '', selectedIds: new Set(['other']), undoGeneration: 0,
  filter: { status: 'active', urgency: { normal: true, warn: true, danger: true, overdue: true }, approachingRed: { enabled: false, windowMinutes: 10 }, mode: { duration: true, pomodoro: true, deadline: true }, hasReminders: 'any' },
  sort: { field: 'updatedAt', direction: 'desc' },
});

test('storage accepts legacy records without pinned, preserves boolean pin membership, and rejects other flag types', () => {
  const legacy = makeTask('legacy');
  const pinned = makeTask('pinned', { pinned: true });
  const decoded = decodeTaskStorage(JSON.stringify([legacy, pinned]));
  assert.ok(decoded, 'valid legacy and current records decode');
  assert.equal(decoded.migrated, true, 'raw Task[] is upgraded to the versioned reminder envelope');
  assert.equal(decoded.tasks[0].pinned, undefined, 'missing legacy field is unpinned');
  assert.equal(decoded.tasks[1].pinned, true, 'boolean field is retained exactly');
  assert.equal(decodeTaskStorage(JSON.stringify([makeTask('bad', { pinned: 'true' })])), null, 'string pin flag is rejected');
  assert.equal(decodeTaskStorage(JSON.stringify([makeTask('bad-number', { pinned: 1 })])), null, 'numeric pin flag is rejected');
});

test('SET_PINNED changes only its named membership and preserves order, timer data, selection, and timestamps', () => {
  const pinnedTarget = makeTask('target');
  const other = makeTask('other', { pinned: true, remainingSec: 19, timerStatus: 'running', lastTimerUpdateAt: at(3) });
  const before = stateWith([other, pinnedTarget]);
  const after = taskReducer(before, { type: 'SET_PINNED', payload: { id: 'target', pinned: true } });
  assert.deepEqual(after.tasks.map((task) => task.id), ['other', 'target'], 'pin transition must not reorder tasks');
  assert.deepEqual(after.tasks[0], other, 'unrelated running timer is byte-for-byte unchanged');
  assert.deepEqual(after.tasks[1], { ...pinnedTarget, pinned: true }, 'target gains only membership');
  assert.strictEqual(after.selectedIds, before.selectedIds, 'pinning does not change list selection');
  assert.equal(after.tasks[1].updatedAt, at(2), 'pinning does not turn into a task edit');
});
