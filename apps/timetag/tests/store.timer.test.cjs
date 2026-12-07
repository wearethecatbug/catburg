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

const at = (second) => new Date(Date.UTC(2026, 10, 2, 12, 0, second)).toISOString();

function deadline(id, timerStatus) {
  return {
    id,
    title: `Deadline ${id}`,
    workspace: 'work',
    status: 'active',
    timerMode: 'deadline',
    targetAt: at(10),
    remainingSec: 99,
    originalDurationSec: 99,
    timerStatus,
    timerControls: {
      autoStart: false,
      autoPlay: false,
      autoReset: false,
      allowOverdue: false,
    },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(0),
  };
}

function workingTask(id, {
  workspace = 'work',
  timerMode = 'duration',
  timerStatus = 'idle',
  remainingSec = 100,
  lastTimerUpdateAt,
  pausedTimerRemainderMs,
} = {}) {
  return {
    id,
    title: `Working ${id}`,
    workspace,
    status: 'active',
    timerMode,
    remainingSec,
    originalDurationSec: remainingSec,
    timerStatus,
    lastTimerUpdateAt,
    pausedTimerRemainderMs,
    timerControls: {
      autoStart: false,
      autoPlay: false,
      autoReset: false,
      allowOverdue: false,
    },
    reminders: [],
    createdAt: at(0),
    updatedAt: at(0),
  };
}

function stateWith(task, selectedIds = []) {
  const tasks = Array.isArray(task) ? task : [task];
  return {
    tasks,
    workspace: 'all',
    filter: {
      status: 'active',
      urgency: { normal: true, warn: true, danger: true, overdue: true },
      approachingRed: { enabled: false, windowMinutes: 10 },
      mode: { duration: true, pomodoro: true, deadline: true },
      hasReminders: 'any',
    },
    sort: { field: 'createdAt', direction: 'desc' },
    searchQuery: '',
    selectedIds: new Set(selectedIds),
    undoStack: null,
  };
}

function byId(state, id) {
  return state.tasks.find((task) => task.id === id);
}

function expectExpiredFrozen(result, expectedStatus) {
  assert.deepEqual(
    {
      status: result.status,
      remainingSec: result.remainingSec,
      timerStatus: result.timerStatus,
      lastTimerUpdateAt: result.lastTimerUpdateAt,
      updatedAt: result.updatedAt,
    },
    {
      status: expectedStatus,
      remainingSec: 0,
      timerStatus: 'expired',
      lastTimerUpdateAt: undefined,
      updatedAt: at(11),
    },
  );
}

test('UPDATE_TASK reconciles an elapsed idle deadline before marking it done', () => {
  const before = stateWith(deadline('idle-update', 'idle'));
  const after = taskReducer(before, {
    type: 'UPDATE_TASK',
    payload: { id: 'idle-update', updates: { status: 'done' }, nowIso: at(11) },
  });

  expectExpiredFrozen(after.tasks[0], 'done');
});

test('MARK_DONE_SELECTED reconciles an elapsed paused deadline before closing it', () => {
  const before = stateWith(deadline('paused-done', 'paused'), ['paused-done']);
  const after = taskReducer(before, {
    type: 'MARK_DONE_SELECTED',
    payload: { nowIso: at(11) },
  });

  expectExpiredFrozen(after.tasks[0], 'done');
  assert.equal(after.selectedIds.size, 0, 'bulk completion clears the selection');
});

test('ARCHIVE_SELECTED reconciles an elapsed idle deadline before archiving it', () => {
  const before = stateWith(deadline('idle-archive', 'idle'), ['idle-archive']);
  const after = taskReducer(before, {
    type: 'ARCHIVE_SELECTED',
    payload: { nowIso: at(11) },
  });

  expectExpiredFrozen(after.tasks[0], 'archived');
  assert.equal(after.selectedIds.size, 0, 'bulk archive clears the selection');
});

test('Runtime defaults absent storage to Multiple and preserves peers across workspaces', () => {
  const running = workingTask('running-work', {
    workspace: 'work', timerStatus: 'running', lastTimerUpdateAt: at(0),
  });
  const target = workingTask('idle-home', { workspace: 'home' });
  const after = taskReducer(stateWith([running, target]), {
    type: 'TOGGLE_TIMER', payload: { id: target.id, nowIso: at(5) },
  });

  assert.notEqual(after.timerRuntime, 'one', 'missing persisted preference must not impose One-timer arbitration');
  assert.equal(byId(after, running.id).timerStatus, 'running');
  assert.equal(byId(after, target.id).timerStatus, 'running');
});

test('One timer pauses every running working peer at the same controlled instant without losing fractional elapsed time', () => {
  const runningDuration = workingTask('duration-work', {
    workspace: 'work', timerStatus: 'running', remainingSec: 100,
    lastTimerUpdateAt: '2026-11-02T12:00:00.250Z',
  });
  const runningPomodoro = workingTask('pomodoro-home', {
    workspace: 'home', timerMode: 'pomodoro', timerStatus: 'running', remainingSec: 80,
    lastTimerUpdateAt: '2026-11-02T12:00:00.250Z',
  });
  const target = workingTask('target', { workspace: 'home' });
  const configured = taskReducer(stateWith([runningDuration, runningPomodoro, target]), {
    type: 'SET_TIMER_RUNTIME', payload: 'one',
  });
  const after = taskReducer(configured, {
    type: 'TOGGLE_TIMER', payload: { id: target.id, nowIso: '2026-11-02T12:00:05.750Z' },
  });

  assert.equal(after.timerRuntime, 'one');
  for (const peerId of [runningDuration.id, runningPomodoro.id]) {
    assert.deepEqual(
      {
        timerStatus: byId(after, peerId).timerStatus,
        remainingSec: byId(after, peerId).remainingSec,
        pausedTimerRemainderMs: byId(after, peerId).pausedTimerRemainderMs,
        lastTimerUpdateAt: byId(after, peerId).lastTimerUpdateAt,
      },
      { timerStatus: 'paused', remainingSec: peerId === runningDuration.id ? 95 : 75, pausedTimerRemainderMs: 500, lastTimerUpdateAt: undefined },
      peerId,
    );
  }
  assert.equal(byId(after, target.id).timerStatus, 'running');
});

test('One timer rejects every multi-selection start but retains non-start bulk operations', () => {
  const running = workingTask('running', { timerStatus: 'running', lastTimerUpdateAt: at(0) });
  const idle = workingTask('idle');
  const absolute = deadline('deadline', 'idle');
  const state = {
    ...stateWith([running, idle, absolute], [idle.id, absolute.id]),
    timerRuntime: 'one',
  };
  const afterPlay = taskReducer(state, { type: 'PLAY_SELECTED', payload: { nowIso: at(5) } });
  const afterPause = taskReducer({ ...state, selectedIds: new Set([running.id, absolute.id]) }, {
    type: 'PAUSE_SELECTED', payload: { nowIso: at(5) },
  });

  assert.equal(byId(afterPlay, idle.id).timerStatus, 'idle', 'mixed multi-selection must not choose a working timer');
  assert.equal(byId(afterPlay, running.id).timerStatus, 'running', 'a blocked group start leaves other running work untouched');
  assert.equal(byId(afterPause, running.id).timerStatus, 'paused', 'the One-only Start guard cannot disable Pause');
});

test('Multiple timer bulk start starts selected working timers but never the selected Deadline', () => {
  const duration = workingTask('duration');
  const pomodoro = workingTask('pomodoro', { timerMode: 'pomodoro' });
  const absolute = deadline('deadline', 'idle');
  const after = taskReducer({
    ...stateWith([duration, pomodoro, absolute], [duration.id, pomodoro.id, absolute.id]),
    timerRuntime: 'multiple',
  }, { type: 'PLAY_SELECTED', payload: { nowIso: at(5) } });

  assert.equal(byId(after, duration.id).timerStatus, 'running');
  assert.equal(byId(after, pomodoro.id).timerStatus, 'running');
  assert.deepEqual(byId(after, absolute.id), absolute, 'Deadline is not a bulk-start candidate');
});

test('Deadline rejects direct and bulk timer controls and creation Auto Start without changing its absolute target', () => {
  const absolute = { ...deadline('deadline', 'idle'), timerControls: { ...deadline('deadline', 'idle').timerControls, autoStart: true } };
  const controls = ['TOGGLE_TIMER', 'RESET_TIMER'];
  for (const type of controls) {
    const after = taskReducer(stateWith(absolute), { type, payload: { id: absolute.id, nowIso: at(5) } });
    assert.deepEqual(after.tasks[0], absolute, type);
  }
  for (const type of ['PAUSE_SELECTED', 'PLAY_SELECTED', 'RESET_SELECTED']) {
    const after = taskReducer(stateWith(absolute, [absolute.id]), { type, payload: { nowIso: at(5) } });
    assert.deepEqual(after.tasks[0], absolute, type);
  }

  const created = taskReducer(stateWith([]), {
    type: 'ADD_TASK',
    payload: {
      title: 'Auto-start must not start Deadline', timerMode: 'deadline', targetAt: at(60),
      timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
    },
    nowIso: at(0),
  }).tasks[0];
  assert.equal(created.timerStatus, 'idle');
  assert.equal(created.targetAt, at(60));
  assert.equal(created.lastTimerUpdateAt, undefined);
});

test('ADD_TASK renders a valid already-elapsed Deadline from its absolute target immediately', () => {
  const targetAt = at(-30);
  for (const [allowOverdue, remainingSec] of [[false, 0], [true, -30]]) {
    const created = taskReducer(stateWith([]), {
      type: 'ADD_TASK',
      payload: {
        title: `Elapsed Deadline ${allowOverdue}`,
        timerMode: 'deadline',
        targetAt,
        timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue },
      },
      nowIso: at(0),
    }).tasks[0];

    assert.deepEqual(
      {
        status: created.status,
        remainingSec: created.remainingSec,
        targetAt: created.targetAt,
        lastTimerUpdateAt: created.lastTimerUpdateAt,
      },
      { status: 'active', remainingSec, targetAt, lastTimerUpdateAt: undefined },
      `allowOverdue=${allowOverdue}`,
    );
    assert.notEqual(created.timerStatus, 'running', 'a Deadline never occupies a working timer slot');
  }
});

test('an ADD_TASK refreshes the running-query clock so an already elapsed Deadline is not rendered as running', () => {
  const futureLegacy = {
    ...deadline('future-legacy', 'expired'),
    targetAt: at(20),
    remainingSec: 0,
  };
  const before = {
    ...stateWith(futureLegacy),
    queryNowMs: new Date(at(0)).getTime(),
    filter: { ...stateWith(futureLegacy).filter, runningOnly: true },
  };
  const after = taskReducer(before, {
    type: 'ADD_TASK',
    payload: {
      title: 'Created after its absolute Deadline',
      timerMode: 'deadline',
      targetAt: at(5),
      timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    },
    nowIso: at(10),
  });

  assert.equal(after.queryNowMs, new Date(at(10)).getTime());
  assert.deepEqual(
    selectRenderedTasks(after).map((task) => task.id),
    [futureLegacy.id],
    'a future legacy Deadline remains a running result, while the newly elapsed absolute target is excluded',
  );
});

test('a Deadline target UPDATE refreshes the running-query clock and excludes the newly elapsed target', () => {
  const edited = { ...deadline('edited', 'idle'), targetAt: at(20), remainingSec: 20 };
  const futureLegacy = { ...deadline('future-legacy-update', 'paused'), targetAt: at(30), remainingSec: 0 };
  const before = {
    ...stateWith([edited, futureLegacy]),
    queryNowMs: new Date(at(0)).getTime(),
    filter: { ...stateWith([edited, futureLegacy]).filter, runningOnly: true },
  };
  const after = taskReducer(before, {
    type: 'UPDATE_TASK',
    payload: { id: edited.id, updates: { targetAt: at(5) }, nowIso: at(10) },
  });

  assert.deepEqual(
    { targetAt: byId(after, edited.id).targetAt, remainingSec: byId(after, edited.id).remainingSec },
    { targetAt: at(5), remainingSec: 0 },
  );
  assert.equal(after.queryNowMs, new Date(at(10)).getTime());
  assert.deepEqual(selectRenderedTasks(after).map((task) => task.id), [futureLegacy.id]);
});

test('an expired legacy Deadline resumes its absolute future target through a validated update without dueAt', () => {
  const before = {
    ...deadline('expired-to-future', 'expired'),
    targetAt: at(-10),
    dueAt: at(20),
    remainingSec: 0,
  };
  const targetAt = at(60);
  const updated = taskReducer(stateWith(before), {
    type: 'UPDATE_TASK',
    payload: { id: before.id, updates: { targetAt }, nowIso: at(0) },
  });
  const afterTick = taskReducer(updated, { type: 'TICK_TIMERS', payload: { nowIso: at(1) } });

  assert.deepEqual(
    { targetAt: byId(updated, before.id).targetAt, dueAt: byId(updated, before.id).dueAt },
    { targetAt, dueAt: undefined },
  );
  assert.deepEqual(
    { timerStatus: byId(afterTick, before.id).timerStatus, remainingSec: byId(afterTick, before.id).remainingSec },
    { timerStatus: 'idle', remainingSec: 59 },
    'a future absolute target cannot remain terminal merely because a legacy record said expired',
  );
});

test('manual Done preserves either approved Deadline expiry representation while leaving the fixed target intact', () => {
  for (const [allowOverdue, remainingSec] of [[false, 0], [true, -1]]) {
    const before = {
      ...deadline(`expiry-${allowOverdue}`, 'idle'),
      targetAt: at(10),
      timerControls: { ...deadline('controls', 'idle').timerControls, allowOverdue },
    };
    const after = taskReducer(stateWith(before), {
      type: 'UPDATE_TASK', payload: { id: before.id, updates: { status: 'done' }, nowIso: at(11) },
    });
    assert.deepEqual(
      { status: after.tasks[0].status, timerStatus: after.tasks[0].timerStatus, remainingSec: after.tasks[0].remainingSec, targetAt: after.tasks[0].targetAt },
      { status: 'done', timerStatus: 'expired', remainingSec, targetAt: at(10) },
      `allowOverdue=${allowOverdue}`,
    );
  }
});
