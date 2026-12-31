const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const contract = require(path.resolve(__dirname, '..', '..', 'src', 'domain', 'sync-contract', 'index.cjs'));

const AT = '2026-12-26T16:00:00.000Z';

const TASK_PAYLOAD = {
  id: 'task-001',
  title: 'Prepare release notes',
  workspace: 'work',
  status: 'active',
  timerMode: 'duration',
  remainingSec: 1800,
  originalDurationSec: 3600,
  lastTimerUpdateAt: AT,
  pausedTimerRemainderMs: 250,
  timerStatus: 'paused',
  timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  createdAt: AT,
  updatedAt: AT,
};

const POMODORO_TASK_PAYLOAD = {
  ...TASK_PAYLOAD,
  id: 'task-pomodoro-001',
  timerMode: 'pomodoro',
  remainingSec: 1500,
  originalDurationSec: 1500,
  pomodoro: {
    cycles: 4,
    workDurationMin: 25,
    shortBreakMin: 5,
    longBreakMin: 15,
    currentCycle: 1,
    isBreak: false,
    autoStart: false,
    autoPlay: false,
    autoStartBreakAfterFocus: false,
    autoStartFocusAfterBreak: false,
  },
};

const TODO_PAYLOAD = {
  id: 'todo-001',
  title: 'Send changelog',
  createdAt: AT,
  updatedAt: AT,
  completedAt: null,
};

const WORKSPACE_PAYLOAD = { id: 'work', label: 'Work' };

const REMINDER_PAYLOAD = {
  id: 'reminder-001',
  taskId: 'task-001',
  title: 'Release reminder',
  enabled: true,
  kind: 'scheduled',
  schedule: {
    cadence: 'once',
    localDate: '2026-12-27',
    localTime: '09:00',
    timeZone: 'UTC',
    nextOccurrenceAt: '2026-12-27T09:00:00.000Z',
  },
  state: 'active',
};

const REQUEST_VECTOR = {
  protocolVersion: 1,
  requestId: 'request-001',
  expectedUid: 'uid-alice',
  deviceId: 'device-laptop',
  cursor: null,
  transferId: 'transfer-guest-device-laptop',
  operations: [
    { operationId: 'operation-001', entity: 'task', kind: 'upsert', entityId: 'task-001', baseRevision: null, occurredAt: AT, payload: TASK_PAYLOAD },
    { operationId: 'operation-002', entity: 'todo', kind: 'upsert', entityId: 'todo-001', baseRevision: null, occurredAt: AT, payload: TODO_PAYLOAD },
    { operationId: 'operation-003', entity: 'workspace', kind: 'upsert', entityId: 'work', baseRevision: null, occurredAt: AT, payload: WORKSPACE_PAYLOAD },
    { operationId: 'operation-004', entity: 'reminder', kind: 'upsert', entityId: 'reminder-001', baseRevision: null, occurredAt: AT, payload: REMINDER_PAYLOAD },
    { operationId: 'operation-005', entity: 'task', kind: 'upsert', entityId: 'task-pomodoro-001', baseRevision: null, occurredAt: AT, payload: POMODORO_TASK_PAYLOAD },
  ],
};

const RESPONSE_VECTOR = {
  protocolVersion: 1,
  requestId: 'request-001',
  expectedUid: 'uid-alice',
  deviceId: 'device-laptop',
  cursor: 'cursor-002',
  transferId: 'transfer-guest-device-laptop',
  changes: [
    { entity: 'task', entityId: 'task-001', revision: 1, deleted: false, payload: TASK_PAYLOAD },
    { entity: 'todo', entityId: 'todo-001', revision: 1, deleted: false, payload: TODO_PAYLOAD },
    { entity: 'workspace', entityId: 'work', revision: 1, deleted: false, payload: WORKSPACE_PAYLOAD },
    { entity: 'reminder', entityId: 'reminder-001', revision: 1, deleted: false, payload: REMINDER_PAYLOAD },
    { entity: 'task', entityId: 'task-deleted', revision: 2, deleted: true },
  ],
  acknowledgements: [
    { operationId: 'operation-001', entityId: 'task-001', revision: 1 },
    { operationId: 'operation-002', entityId: 'todo-001', revision: 1 },
    { operationId: 'operation-003', entityId: 'work', revision: 1 },
    { operationId: 'operation-004', entityId: 'reminder-001', revision: 1 },
    { operationId: 'operation-005', entityId: 'task-pomodoro-001', revision: 1 },
  ],
  conflicts: [],
  rejected: [],
};

const CREATE_CONFLICT_RESPONSE = {
  protocolVersion: 1,
  requestId: 'request-003',
  expectedUid: 'uid-alice',
  deviceId: 'device-laptop',
  cursor: 'cursor-004',
  changes: [],
  acknowledgements: [],
  conflicts: [{
    operationId: 'operation-008',
    entityId: 'task-created-elsewhere',
    baseRevision: null,
    serverRecord: { entity: 'task', entityId: 'task-created-elsewhere', revision: 1, deleted: false, payload: { ...TASK_PAYLOAD, id: 'task-created-elsewhere' } },
  }],
  rejected: [],
};

const REJECTED_RESPONSE_VECTOR = {
  protocolVersion: 1,
  requestId: 'request-002',
  expectedUid: 'uid-alice',
  deviceId: 'device-laptop',
  cursor: 'cursor-003',
  changes: [],
  acknowledgements: [],
  conflicts: [{
    operationId: 'operation-005',
    entityId: 'task-001',
    baseRevision: 1,
    serverRecord: { entity: 'task', entityId: 'task-001', revision: 2, deleted: false, payload: TASK_PAYLOAD },
  }],
  rejected: [
    { operationId: 'operation-006', code: 'STALE_REVISION', retryable: false },
    { operationId: 'operation-007', code: 'RESYNC_REQUIRED', retryable: false },
  ],
};

function errorCode(fn, expected) {
  assert.throws(fn, (error) => error instanceof Error && error.code === expected);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('sync v1 accepts independent literal request and response vectors without changing their wire meaning', () => {
  assert.equal(contract.PROTOCOL_VERSION, 1);
  const requestBefore = JSON.stringify(REQUEST_VECTOR);
  const responseBefore = JSON.stringify(RESPONSE_VECTOR);
  assert.deepEqual(contract.decodeSyncRequest(clone(REQUEST_VECTOR)), REQUEST_VECTOR);
  assert.deepEqual(contract.encodeSyncRequest(REQUEST_VECTOR), REQUEST_VECTOR);
  assert.deepEqual(contract.decodeSyncResponse(clone(RESPONSE_VECTOR)), RESPONSE_VECTOR);
  assert.deepEqual(contract.encodeSyncResponse(RESPONSE_VECTOR), RESPONSE_VECTOR);
  assert.deepEqual(contract.decodeSyncResponse(clone(REJECTED_RESPONSE_VECTOR)), REJECTED_RESPONSE_VECTOR);
  assert.deepEqual(contract.decodeSyncResponse(clone(CREATE_CONFLICT_RESPONSE)), CREATE_CONFLICT_RESPONSE);
  assert.equal(JSON.stringify(REQUEST_VECTOR), requestBefore, 'subject must not mutate expected request literals');
  assert.equal(JSON.stringify(RESPONSE_VECTOR), responseBefore, 'subject must not mutate expected response literals');
});

test('sync v1 preserves valid optional lifetime evidence only on live task changes', () => {
  const bootstrap = {
    ...RESPONSE_VECTOR,
    changes: [{ ...RESPONSE_VECTOR.changes[0], revision: 5 }],
    acknowledgements: [],
  };
  delete bootstrap.transferId;
  assert.deepEqual(contract.decodeSyncResponse(clone(bootstrap)), bootstrap, 'a legacy bootstrap has no implicit lifetime');

  const withLifetime = (change, firstLiveRevision) => ({
    ...bootstrap,
    changes: [{ ...change, firstLiveRevision }],
  });
  const [liveTask] = bootstrap.changes;
  for (const firstLiveRevision of [1, 4, 5]) {
    const candidate = withLifetime(liveTask, firstLiveRevision);
    assert.deepEqual(contract.decodeSyncResponse(clone(candidate)), candidate);
    assert.deepEqual(contract.encodeSyncResponse(candidate), candidate);
  }

  for (const invalid of [0, -1, 1.5, 6, Number.MAX_SAFE_INTEGER + 1, '4', null]) {
    errorCode(() => contract.decodeSyncResponse(withLifetime(liveTask, invalid)), 'INVALID_FIELD');
  }
  for (const change of RESPONSE_VECTOR.changes.filter((entry) => entry.entity !== 'task' || entry.deleted)) {
    const withoutLifetime = { ...bootstrap, changes: [change] };
    assert.deepEqual(contract.decodeSyncResponse(clone(withoutLifetime)), withoutLifetime);
    assert.throws(() => contract.decodeSyncResponse(withLifetime(change, 1)),
      (error) => error instanceof Error && ['INVALID_FIELD', 'UNKNOWN_FIELD'].includes(error.code),
      `lifetime evidence must be rejected for ${change.deleted ? 'deleted' : 'live'} ${change.entity}`);
  }
});

test('sync v1 keeps verified actor authority outside the DTO while binding every request to its UID', () => {
  assert.doesNotThrow(() => contract.validateVerifiedActor(REQUEST_VECTOR, { uid: 'uid-alice', verified: true }));
  errorCode(() => contract.validateVerifiedActor(REQUEST_VECTOR, { uid: 'uid-bob', verified: true }), 'ACTOR_MISMATCH');
  errorCode(() => contract.validateVerifiedActor(REQUEST_VECTOR, { uid: 'uid-alice', verified: false }), 'ACTOR_MISMATCH');
  errorCode(() => contract.validateVerifiedActor(REQUEST_VECTOR, { uid: ' ', verified: true }), 'ACTOR_MISMATCH');
  errorCode(() => contract.validateVerifiedActor(REQUEST_VECTOR, undefined), 'ACTOR_MISMATCH');
});

test('sync v1 rejects unknown, credential, transport, consent, preview, and custom-audio fields', () => {
  for (const [field, value] of [
    ['vapidPrivateKey', 'secret'],
    ['subscription', { endpoint: 'https://push.example.invalid', keys: { auth: 'secret' } }],
    ['notificationConsent', true],
    ['previewText', 'private task title'],
    ['customAudio', { assetId: 'sound-001' }],
  ]) {
    const candidate = clone(REQUEST_VECTOR);
    candidate.operations[0].payload[field] = value;
    errorCode(() => contract.decodeSyncRequest(candidate), 'UNKNOWN_FIELD');
  }

  const projectedReminder = clone(REQUEST_VECTOR);
  projectedReminder.operations[0].payload.reminders = [];
  errorCode(() => contract.decodeSyncRequest(projectedReminder), 'UNKNOWN_FIELD');

  const nestedEndpoint = clone(REQUEST_VECTOR);
  nestedEndpoint.operations[3].payload.schedule.endpoint = 'https://push.example.invalid';
  errorCode(() => contract.decodeSyncRequest(nestedEndpoint), 'UNKNOWN_FIELD');

  const pomodoroSecret = clone(REQUEST_VECTOR);
  pomodoroSecret.operations[4].payload.pomodoro.vapidPrivateKey = 'secret';
  errorCode(() => contract.decodeSyncRequest(pomodoroSecret), 'UNKNOWN_FIELD');

  const malformedPomodoro = clone(REQUEST_VECTOR);
  malformedPomodoro.operations[4].payload.pomodoro.workDurationMin = 0;
  errorCode(() => contract.decodeSyncRequest(malformedPomodoro), 'INVALID_FIELD');
});

test('sync v1 rejects unsafe request identities, revisions, duplicate operations, and delete payloads', () => {
  const blankUid = clone(REQUEST_VECTOR);
  blankUid.expectedUid = '  ';
  errorCode(() => contract.decodeSyncRequest(blankUid), 'INVALID_FIELD');

  const zeroRevision = clone(REQUEST_VECTOR);
  zeroRevision.operations[0].baseRevision = 0;
  errorCode(() => contract.decodeSyncRequest(zeroRevision), 'INVALID_FIELD');

  const unsupportedProtocol = clone(REQUEST_VECTOR);
  unsupportedProtocol.protocolVersion = 2;
  errorCode(() => contract.decodeSyncRequest(unsupportedProtocol), 'UNSUPPORTED_PROTOCOL');

  const duplicateOperation = clone(REQUEST_VECTOR);
  duplicateOperation.operations.push(clone(REQUEST_VECTOR.operations[0]));
  errorCode(() => contract.decodeSyncRequest(duplicateOperation), 'DUPLICATE_OPERATION');

  const divergentDuplicate = clone(REQUEST_VECTOR);
  divergentDuplicate.operations.push({ ...clone(REQUEST_VECTOR.operations[0]), payload: { ...TASK_PAYLOAD, title: 'Different task' } });
  errorCode(() => contract.decodeSyncRequest(divergentDuplicate), 'DUPLICATE_OPERATION');

  const wrongEntityId = clone(REQUEST_VECTOR);
  wrongEntityId.operations[1].entityId = 'todo-other';
  errorCode(() => contract.decodeSyncRequest(wrongEntityId), 'INVALID_FIELD');

  const deleteWithPayload = clone(REQUEST_VECTOR);
  delete deleteWithPayload.transferId;
  deleteWithPayload.operations[0] = {
    ...deleteWithPayload.operations[0],
    kind: 'delete',
    baseRevision: 1,
  };
  errorCode(() => contract.decodeSyncRequest(deleteWithPayload), 'INVALID_FIELD');

  const validDelete = clone(REQUEST_VECTOR);
  delete validDelete.transferId;
  validDelete.operations = [{
    operationId: 'operation-delete-001', entity: 'task', kind: 'delete', entityId: 'task-001', baseRevision: 1, occurredAt: AT,
  }];
  assert.doesNotThrow(() => contract.decodeSyncRequest(validDelete));
});

test('sync v1 rejects tombstones with payloads and has only UNAVAILABLE as a retryable typed error', () => {
  const tombstoneWithPayload = clone(RESPONSE_VECTOR);
  tombstoneWithPayload.changes[4] = { ...tombstoneWithPayload.changes[4], payload: TASK_PAYLOAD };
  errorCode(() => contract.decodeSyncResponse(tombstoneWithPayload), 'INVALID_FIELD');

  const conflictingReceipts = clone(RESPONSE_VECTOR);
  delete conflictingReceipts.transferId;
  conflictingReceipts.rejected = [{ operationId: 'operation-001', code: 'CONFLICT', retryable: false }];
  errorCode(() => contract.decodeSyncResponse(conflictingReceipts), 'INVALID_FIELD');

  const duplicateReceipt = clone(RESPONSE_VECTOR);
  delete duplicateReceipt.transferId;
  duplicateReceipt.acknowledgements.push(clone(duplicateReceipt.acknowledgements[0]));
  errorCode(() => contract.decodeSyncResponse(duplicateReceipt), 'INVALID_FIELD');

  const nonAtomicTransfer = clone(RESPONSE_VECTOR);
  nonAtomicTransfer.acknowledgements = [];
  errorCode(() => contract.decodeSyncResponse(nonAtomicTransfer), 'INVALID_FIELD');

  const rejectedTransfer = clone(REJECTED_RESPONSE_VECTOR);
  rejectedTransfer.transferId = 'transfer-not-accepted';
  errorCode(() => contract.decodeSyncResponse(rejectedTransfer), 'INVALID_FIELD');

  const mismatchedServerRecord = clone(CREATE_CONFLICT_RESPONSE);
  mismatchedServerRecord.conflicts[0].serverRecord.entityId = 'other-task';
  errorCode(() => contract.decodeSyncResponse(mismatchedServerRecord), 'INVALID_FIELD');

  assert.deepEqual(contract.createSyncError('UNAVAILABLE'), { code: 'UNAVAILABLE', retryable: true });
  assert.deepEqual(contract.createSyncError('CONFLICT'), { code: 'CONFLICT', retryable: false });
  assert.deepEqual(contract.createSyncError('RESYNC_REQUIRED'), { code: 'RESYNC_REQUIRED', retryable: false });
  assert.deepEqual(contract.createSyncError('STALE_REVISION'), { code: 'STALE_REVISION', retryable: false });
  assert.deepEqual(contract.createSyncError('CURSOR_INVALID'), { code: 'CURSOR_INVALID', retryable: false });
});

test('sync v1 exports the frozen accepted retention and recovery policy', () => {
  assert.deepEqual(contract.SYNC_POLICY, {
    historyDays: 30,
    tombstoneDays: 30,
    backupIntervalHours: 24,
    backupRetentionDays: 7,
    recoveryTimeHours: 4,
    recoveryPointHours: 24,
  });
  assert.equal(Object.isFrozen(contract.SYNC_POLICY), true);
});
