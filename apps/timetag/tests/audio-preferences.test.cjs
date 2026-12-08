const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('./helpers/load-typescript-module.cjs');

const subjectPath = path.join(appRoot, 'src', 'features', 'audio', 'audio-preferences.ts');
const { parseAudioPreferences } = loadTypeScriptModule(subjectPath);

const DEFAULTS = {
  version: 1,
  muted: false,
  volume: 65,
  selections: {
    'timer-ended': { kind: 'builtin', id: 'chime' },
    'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
    'reminder-due': { kind: 'builtin', id: 'tap' },
  },
  localSounds: [],
};

test('absent, malformed, and non-object persisted roots recover the complete Audio v1 defaults', () => {
  for (const raw of [null, '{', 'null', '[]', '"not preferences"']) {
    assert.deepEqual(parseAudioPreferences(raw), DEFAULTS, `must recover defaults for ${String(raw)}`);
  }
});

test('a complete v1 preference preserves every independent selection and stable local sound id', () => {
  const raw = JSON.stringify({
    version: 1,
    muted: true,
    volume: 0,
    selections: {
      'timer-ended': { kind: 'none' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
      'reminder-due': { kind: 'local', id: 'local-8f3a' },
    },
    localSounds: [{ id: 'local-8f3a', name: 'My reminder.mp3' }],
  });

  assert.deepEqual(parseAudioPreferences(raw), {
    version: 1,
    muted: true,
    volume: 0,
    selections: {
      'timer-ended': { kind: 'none' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
      'reminder-due': { kind: 'local', id: 'local-8f3a' },
    },
    localSounds: [{ id: 'local-8f3a', name: 'My reminder.mp3' }],
  });
});

test('the inclusive upper volume boundary and disabled sound preserve muted state and other choices', () => {
  const parsed = parseAudioPreferences(JSON.stringify({
    version: 1,
    muted: true,
    volume: 100,
    selections: {
      'timer-ended': { kind: 'builtin', id: 'chime' },
      'pomodoro-break-ended': { kind: 'none' },
      'reminder-due': { kind: 'builtin', id: 'tap' },
    },
    localSounds: [],
  }));

  assert.equal(parsed.muted, true);
  assert.equal(parsed.volume, 100);
  assert.deepEqual(parsed.selections, {
    'timer-ended': { kind: 'builtin', id: 'chime' },
    'pomodoro-break-ended': { kind: 'none' },
    'reminder-due': { kind: 'builtin', id: 'tap' },
  });
});

test('a malformed event member falls back only for that event and preserves valid sibling preferences', () => {
  const parsed = parseAudioPreferences(JSON.stringify({
    version: 1,
    muted: true,
    volume: 41,
    selections: {
      'timer-ended': { kind: 'builtin', id: 'chime' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'not-a-signal' },
      'reminder-due': { kind: 'none' },
    },
    localSounds: [{ id: 'local-keep', name: 'Keep me.mp3' }],
  }));

  assert.deepEqual(parsed, {
    version: 1,
    muted: true,
    volume: 41,
    selections: {
      'timer-ended': { kind: 'builtin', id: 'chime' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
      'reminder-due': { kind: 'none' },
    },
    localSounds: [{ id: 'local-keep', name: 'Keep me.mp3' }],
  });
});

test('a local selection remains addressable when its separately persisted local-sound list is malformed', () => {
  const parsed = parseAudioPreferences(JSON.stringify({
    version: 1,
    muted: false,
    volume: 65,
    selections: {
      'timer-ended': { kind: 'local', id: 'local-file-currently-unavailable' },
      'pomodoro-break-ended': { kind: 'builtin', id: 'rise' },
      'reminder-due': { kind: 'builtin', id: 'tap' },
    },
    localSounds: 'corrupted metadata',
  }));

  assert.deepEqual(parsed.selections['timer-ended'], { kind: 'local', id: 'local-file-currently-unavailable' });
  assert.deepEqual(parsed.localSounds, []);
  assert.equal(parsed.muted, false);
  assert.equal(parsed.volume, 65);
});
