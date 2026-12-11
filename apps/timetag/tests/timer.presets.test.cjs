const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const subjectPath = path.join(appRoot, 'src', 'domain', 'timer.presets.ts');
const subject = loadTypeScriptModule(subjectPath);

const {
  DURATION_PRESETS,
  POMODORO_PRESETS,
  DEADLINE_PRESETS,
  DEFAULT_TIMER_PRESET_SETTINGS,
  normalizeTimerPresetSettings,
  getVisibleDurationPresets,
  getVisiblePomodoroPresets,
  getVisibleDeadlinePresets,
  setPresetVisibility,
  setPomodoroDefaultPreset,
  setDeadlineDefaultPreset,
  formatDeadlineLocalDateTime,
} = subject;

function inZone(zone, expression) {
  const helperPath = path.join(appRoot, 'tests', 'helpers', 'load-typescript-module.cjs');
  const script = [
    `const { loadTypeScriptModule } = require(${JSON.stringify(helperPath)});`,
    `const subject = loadTypeScriptModule(${JSON.stringify(subjectPath)});`,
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

test('built-in catalogs retain the agreed historical and current preset union', () => {
  assert.deepEqual(DURATION_PRESETS.map(({ minutes }) => minutes), [5, 10, 15, 25, 30, 45, 60, 1440, 7200]);
  assert.deepEqual(POMODORO_PRESETS.map(({ id, cycles, workDurationMin, shortBreakMin, longBreakMin }) =>
    [id, cycles, workDurationMin, shortBreakMin, longBreakMin]), [
    ['classic', 1, 25, 5, 15],
    ['focus', 2, 25, 5, 15],
    ['extended', 4, 25, 5, 15],
    ['quick', 3, 15, 3, 10],
  ]);
  assert.deepEqual(DEADLINE_PRESETS.map(({ id, days }) => [id, days]), [['1d', 1], ['2d', 2], ['5d', 5], ['10d', 10]]);
});

test('normalization restores malformed values, deduplicates known entries, and retains the six-slot fresh-profile defaults', () => {
  const normalized = normalizeTimerPresetSettings({
    hiddenDurationMinutes: [5, 5, 999, '10'],
    pomodoro: { defaultId: 'invalid', hiddenIds: ['classic', 'classic', 'bad'] },
    deadline: { defaultId: 'invalid', hiddenIds: ['2d', '2d', 'bad'] },
  }, 25);

  assert.deepEqual(normalized, {
    hiddenDurationMinutes: [5],
    pomodoro: { defaultId: 'extended', hiddenIds: ['classic'] },
    deadline: { defaultId: '1d', hiddenIds: ['2d'] },
  });
  assert.deepEqual(DEFAULT_TIMER_PRESET_SETTINGS, {
    hiddenDurationMinutes: [10, 25, 45],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  });
});

test('fresh profiles expose six quick duration choices while explicit historical visibility keeps all nine', () => {
  assert.deepEqual(
    getVisibleDurationPresets(DEFAULT_TIMER_PRESET_SETTINGS, 30).map(({ minutes }) => minutes),
    [5, 15, 30, 60, 1440, 7200],
  );

  const historical = normalizeTimerPresetSettings({
    hiddenDurationMinutes: [],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  }, 30);
  assert.deepEqual(getVisibleDurationPresets(historical, 30).map(({ minutes }) => minutes), DURATION_PRESETS.map(({ minutes }) => minutes));
});

test('selecting a hidden historical duration restores its visibility without discarding the other fresh defaults', () => {
  const afterSelectingTenMinutes = normalizeTimerPresetSettings(DEFAULT_TIMER_PRESET_SETTINGS, 10);
  assert.deepEqual(afterSelectingTenMinutes.hiddenDurationMinutes, [25, 45]);
  assert.deepEqual(
    getVisibleDurationPresets(afterSelectingTenMinutes, 10).map(({ minutes }) => minutes),
    [5, 10, 15, 30, 60, 1440, 7200],
  );
});

test('the active Duration default is always visible, including after the active value changes', () => {
  const raw = {
    hiddenDurationMinutes: [5, 25],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  };

  assert.ok(getVisibleDurationPresets(raw, 5).some((preset) => preset.minutes === 5));
  assert.ok(getVisibleDurationPresets(raw, 25).some((preset) => preset.minutes === 25));
  const afterAttempt = setPresetVisibility(normalizeTimerPresetSettings(raw, 25), 'duration', 25, false, 25);
  assert.ok(getVisibleDurationPresets(afterAttempt, 25).some((preset) => preset.minutes === 25));
});

test('each mode keeps a visible current default and never permits hiding its final visible preset', () => {
  const durationOnly = {
    ...DEFAULT_TIMER_PRESET_SETTINGS,
    hiddenDurationMinutes: DURATION_PRESETS.map((preset) => preset.minutes).filter((minutes) => minutes !== 25),
  };
  const pomodoroOnly = {
    ...DEFAULT_TIMER_PRESET_SETTINGS,
    pomodoro: { defaultId: 'extended', hiddenIds: ['classic', 'focus', 'quick'] },
  };
  const deadlineOnly = {
    ...DEFAULT_TIMER_PRESET_SETTINGS,
    deadline: { defaultId: '1d', hiddenIds: ['2d', '5d', '10d'] },
  };

  assert.equal(getVisibleDurationPresets(durationOnly, 25).length, 1);
  assert.equal(getVisiblePomodoroPresets(pomodoroOnly).length, 1);
  assert.equal(getVisibleDeadlinePresets(deadlineOnly).length, 1);
  assert.deepEqual(setPresetVisibility(durationOnly, 'duration', 25, false, 25), normalizeTimerPresetSettings(durationOnly, 25));
  assert.deepEqual(setPresetVisibility(pomodoroOnly, 'pomodoro', 'extended', false, 25), normalizeTimerPresetSettings(pomodoroOnly, 25));
  assert.deepEqual(setPresetVisibility(deadlineOnly, 'deadline', '1d', false, 25), normalizeTimerPresetSettings(deadlineOnly, 25));
});

test('a newly selected named default is made visible, then permits hiding the former default', () => {
  const withHiddenFocus = {
    ...DEFAULT_TIMER_PRESET_SETTINGS,
    pomodoro: { defaultId: 'extended', hiddenIds: ['focus'] },
    deadline: { defaultId: '1d', hiddenIds: ['2d'] },
  };
  const pomodoroChanged = setPomodoroDefaultPreset(withHiddenFocus, 'focus');
  const deadlineChanged = setDeadlineDefaultPreset(pomodoroChanged, '2d');
  const afterHidingFormerDefaults = setPresetVisibility(
    setPresetVisibility(deadlineChanged, 'pomodoro', 'extended', false, 25),
    'deadline', '1d', false, 25,
  );

  assert.deepEqual(pomodoroChanged.pomodoro, { defaultId: 'focus', hiddenIds: [] });
  assert.deepEqual(deadlineChanged.deadline, { defaultId: '2d', hiddenIds: [] });
  assert.ok(!getVisiblePomodoroPresets(afterHidingFormerDefaults).some((preset) => preset.id === 'extended'));
  assert.ok(!getVisibleDeadlinePresets(afterHidingFormerDefaults).some((preset) => preset.id === '1d'));
});

test('changes are immutable and confined to the selected mode', () => {
  const original = normalizeTimerPresetSettings({
    hiddenDurationMinutes: [5],
    pomodoro: { defaultId: 'extended', hiddenIds: ['classic'] },
    deadline: { defaultId: '1d', hiddenIds: ['2d'] },
  }, 25);
  const changed = setPresetVisibility(original, 'deadline', '5d', false, 25);

  assert.notStrictEqual(changed, original);
  assert.deepEqual(original, {
    hiddenDurationMinutes: [5],
    pomodoro: { defaultId: 'extended', hiddenIds: ['classic'] },
    deadline: { defaultId: '1d', hiddenIds: ['2d'] },
  });
  assert.deepEqual(changed.hiddenDurationMinutes, [5]);
  assert.deepEqual(changed.pomodoro, original.pomodoro);
  assert.deepEqual(changed.deadline, { defaultId: '1d', hiddenIds: ['2d', '5d'] });
});

test('named default changes retain Duration visibility for the externally active shared default', () => {
  const durationDefaultIs45 = normalizeTimerPresetSettings({
    hiddenDurationMinutes: [25],
    pomodoro: { defaultId: 'extended', hiddenIds: [] },
    deadline: { defaultId: '1d', hiddenIds: [] },
  }, 45);
  const afterPomodoro = setPomodoroDefaultPreset(durationDefaultIs45, 'focus');
  const afterDeadline = setDeadlineDefaultPreset(afterPomodoro, '2d');

  assert.deepEqual(afterDeadline.hiddenDurationMinutes, [25]);
  assert.ok(!getVisibleDurationPresets(afterDeadline, 45).some((preset) => preset.minutes === 25));
  assert.ok(getVisibleDurationPresets(afterDeadline, 45).some((preset) => preset.minutes === 45));
});

test('malformed saved state cannot hide every preset in any mode', () => {
  const raw = {
    hiddenDurationMinutes: DURATION_PRESETS.map((preset) => preset.minutes),
    pomodoro: { defaultId: 'extended', hiddenIds: POMODORO_PRESETS.map((preset) => preset.id) },
    deadline: { defaultId: '1d', hiddenIds: DEADLINE_PRESETS.map((preset) => preset.id) },
  };
  const normalized = normalizeTimerPresetSettings(raw, 25);

  assert.ok(getVisibleDurationPresets(normalized, 25).length >= 1);
  assert.ok(getVisiblePomodoroPresets(normalized).length >= 1);
  assert.ok(getVisibleDeadlinePresets(normalized).length >= 1);
});

test('Deadline presets derive local calendar days rather than fixed 24-hour offsets across DST', () => {
  const values = inZone('America/New_York', `[
    subject.formatDeadlineLocalDateTime(1, new Date('2026-03-07T17:30:00.000Z')),
    subject.formatDeadlineLocalDateTime(2, new Date('2026-10-31T16:30:00.000Z')),
    subject.formatDeadlineLocalDateTime(10, new Date('2026-03-07T17:30:00.000Z'))
  ]`);

  assert.deepEqual(values, ['2026-03-08T12:30', '2026-11-02T12:30', '2026-03-17T12:30']);
});
