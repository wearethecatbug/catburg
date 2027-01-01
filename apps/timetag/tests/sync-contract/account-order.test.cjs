const assert = require('node:assert/strict');
const test = require('node:test');
const {
  decodeSyncRequest, decodeSyncResponse, encodeSyncRequest, encodeSyncResponse, validateVerifiedActor,
} = require('../../src/domain/sync-contract/index.cjs');

const optedIn = { allowTaskOrder: true };
const actor = { uid: 'account-a', verified: true };
const request = {
  protocolVersion: 1, requestId: 'pull-1', expectedUid: actor.uid,
  deviceId: 'device-a', cursor: null, operations: [],
};
const response = {
  protocolVersion: 1, requestId: 'pull-1', expectedUid: actor.uid,
  deviceId: 'device-a', cursor: 'cursor-1', changes: [], acknowledgements: [], conflicts: [], rejected: [],
};
const task = {
  entity: 'task', entityId: 'a', revision: 2, deleted: false, firstLiveRevision: 1,
  payload: {
    id: 'a', title: 'One', workspace: 'work', status: 'active', timerMode: 'duration',
    remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle',
    createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
  },
};
const taskDelete = {
  operationId: 'delete-a', entity: 'task', kind: 'delete', entityId: 'a',
  baseRevision: 2, occurredAt: '2027-01-01T00:00:00.000Z',
};
const firstChunk = Array.from({ length: 500 }, (_, index) => `task-${index}`);
const page = { revision: 12, initialized: true, ids: ['b', 'a'], nextOffset: null };
const write = { operationId: 'move-1', expectedRevision: 10, idsInOrder: ['b', 'a'] };

function orderRequest(command) {
  return { ...request, taskOrder: { version: 1, ...command } };
}

function orderResponse(pageValue, result) {
  return {
    ...response,
    taskOrder: { version: 1, page: pageValue, ...(result === undefined ? {} : { write: result }) },
  };
}

function roundTrips(decoder, encoder, value, options) {
  const literal = structuredClone(value);
  assert.deepEqual(decoder(structuredClone(value), options), literal);
  assert.deepEqual(encoder(value, options), literal);
  assert.deepEqual(value, literal, 'encoding leaves the independent fixture intact');
}

function rejects(decoder, encoder, value, code, options = optedIn) {
  for (const convert of [decoder, encoder]) {
    assert.throws(() => convert(value, options), { code }, `${convert.name}: ${code}`);
  }
}

test('opt-in accepts literal order probes, continuations and single and staged writes', () => {
  for (const command of [
    { read: { offset: 0 } },
    { read: { revision: 0, offset: 0 } },
    { read: { revision: 12, offset: 500 } },
    { write },
    { write: { ...write, expectedRevision: 0, idsInOrder: ['a'] } },
    { write: { ...write, idsInOrder: firstChunk } },
    { write: { ...write, idsInOrder: firstChunk, part: 0, parts: 2 } },
    { write: { ...write, idsInOrder: ['last'], part: 1, parts: 2 } },
  ]) {
    const vector = orderRequest(command);
    roundTrips(decodeSyncRequest, encodeSyncRequest, vector, optedIn);
    assert.deepEqual(validateVerifiedActor(vector, actor, optedIn), vector);
    assert.throws(() => validateVerifiedActor(vector, { ...actor, uid: 'account-b' }, optedIn), { code: 'ACTOR_MISMATCH' });
    assert.throws(() => validateVerifiedActor(vector, { ...actor, verified: false }, optedIn), { code: 'ACTOR_MISMATCH' });
  }
});

test('order responses keep a historical ACK distinct from the current page and preserve task lifetime evidence', () => {
  for (const vector of [
    orderResponse({ revision: 0, initialized: false, ids: [], nextOffset: null }),
    orderResponse({ ...page, ids: firstChunk, nextOffset: 500 }),
    orderResponse(page, { kind: 'staged', operationId: 'move-1', part: 0 }),
    orderResponse(page, { kind: 'ack', operationId: 'move-1', acceptedRevision: 11 }),
    orderResponse(page, { kind: 'stale', operationId: 'move-1' }),
    { ...orderResponse(page), changes: [task] },
  ]) roundTrips(decodeSyncResponse, encodeSyncResponse, vector, optedIn);
});

test('default strict v1 rejects order fields and opt-in leaves ordinary v1 wire data intact', () => {
  rejects(decodeSyncRequest, encodeSyncRequest, orderRequest({ write }), 'UNKNOWN_FIELD', {});
  rejects(decodeSyncResponse, encodeSyncResponse, orderResponse(page), 'UNKNOWN_FIELD', {});
  assert.throws(() => validateVerifiedActor(orderRequest({ write }), actor), { code: 'UNKNOWN_FIELD' });
  for (const options of [undefined, optedIn]) {
    roundTrips(decodeSyncRequest, encodeSyncRequest, { ...request, operations: [taskDelete] }, options);
    roundTrips(decodeSyncResponse, encodeSyncResponse, { ...response, changes: [task] }, options);
    roundTrips(decodeSyncResponse, encodeSyncResponse, response, options);
  }
});

test('strict order requests reject unknown fields, mixed commands, malformed pagination and invalid chunk shapes', () => {
  const validRead = { offset: 0 };
  const validChunk = { ...write, idsInOrder: firstChunk, part: 0, parts: 2 };
  const invalid = [
    orderRequest({}),
    orderRequest({ read: validRead, write }),
    orderRequest({ read: { revision: 1, offset: 1 } }),
    orderRequest({ read: { offset: 500 } }),
    orderRequest({ read: { revision: -1, offset: 0 } }),
    orderRequest({ read: { revision: 1, offset: Number.MAX_SAFE_INTEGER + 1 } }),
    orderRequest({ read: { revision: '1', offset: 500 } }),
    orderRequest({ write: { ...write, expectedRevision: 0.5 } }),
    orderRequest({ write: { ...write, operationId: ' ' } }),
    orderRequest({ write: { ...write, idsInOrder: [] } }),
    orderRequest({ write: { ...write, idsInOrder: ['a', 'a'] } }),
    orderRequest({ write: { ...write, idsInOrder: ['a', ''] } }),
    orderRequest({ write: { ...write, idsInOrder: [...firstChunk, 'last'] } }),
    orderRequest({ write: { ...write, part: 0 } }),
    orderRequest({ write: { ...write, parts: 2 } }),
    orderRequest({ write: { ...validChunk, parts: 1 } }),
    orderRequest({ write: { ...validChunk, part: 2 } }),
    orderRequest({ write: { ...validChunk, part: -1 } }),
    orderRequest({ write: { ...validChunk, idsInOrder: ['short-nonfinal'] } }),
    { ...orderRequest({ read: validRead }), operations: [taskDelete] },
    { ...orderRequest({ write }), transferId: 'guest-import' },
  ];
  for (const vector of invalid) rejects(decodeSyncRequest, encodeSyncRequest, vector, 'INVALID_FIELD');
  for (const vector of [
    orderRequest({ read: validRead, ignored: true }),
    orderRequest({ read: { ...validRead, ignored: true } }),
    orderRequest({ write: { ...write, ignored: true } }),
  ]) rejects(decodeSyncRequest, encodeSyncRequest, vector, 'UNKNOWN_FIELD');
});

test('strict order responses reject invalid pages and malformed receipts', () => {
  for (const vector of [
    orderResponse({ ...page, revision: -1 }),
    orderResponse({ ...page, initialized: 1 }),
    orderResponse({ ...page, ids: ['a', 'a'] }),
    orderResponse({ ...page, ids: [...firstChunk, 'last'] }),
    orderResponse({ ...page, nextOffset: 0 }),
    orderResponse({ ...page, nextOffset: 501 }),
    orderResponse(page, { kind: 'ack', operationId: 'move-1' }),
    orderResponse(page, { kind: 'ack', operationId: 'move-1', acceptedRevision: -1 }),
    orderResponse(page, { kind: 'staged', operationId: 'move-1', part: -1 }),
    orderResponse(page, { kind: 'stale', operationId: '' }),
    orderResponse(page, { kind: 'success', operationId: 'move-1' }),
  ]) rejects(decodeSyncResponse, encodeSyncResponse, vector, 'INVALID_FIELD');
  for (const vector of [
    orderResponse({ ...page, ignored: true }),
    orderResponse(page, { kind: 'stale', operationId: 'move-1', acceptedRevision: 12 }),
  ]) rejects(decodeSyncResponse, encodeSyncResponse, vector, 'UNKNOWN_FIELD');
});

test('well-formed Unicode order operation IDs round-trip without alteration', () => {
  const operationId = 'déplacer-猫-\u{1F680}';
  for (const command of [
    { ...write, operationId },
    { ...write, operationId, idsInOrder: firstChunk, part: 0, parts: 2 },
  ]) roundTrips(decodeSyncRequest, encodeSyncRequest, orderRequest({ write: command }), optedIn);
  for (const receipt of [
    { kind: 'ack', operationId, acceptedRevision: 11 },
    { kind: 'staged', operationId, part: 0 },
    { kind: 'stale', operationId },
  ]) roundTrips(decodeSyncResponse, encodeSyncResponse, orderResponse(page, receipt), optedIn);
});

for (const [label, operationId] of [
  ['NUL', 'move\u0000one'],
  ['unpaired high surrogate', 'move\uD83Done'],
  ['unpaired low surrogate', 'move\uDE80one'],
]) {
  test(`negotiated order commands reject a ${label} in the operation ID`, () => {
    for (const command of [
      { ...write, operationId },
      { ...write, operationId, idsInOrder: firstChunk, part: 0, parts: 2 },
    ]) {
      const vector = orderRequest({ write: command });
      rejects(decodeSyncRequest, encodeSyncRequest, vector, 'INVALID_FIELD');
      assert.throws(() => validateVerifiedActor(vector, actor, optedIn), { code: 'INVALID_FIELD' });
    }
  });

  test(`negotiated order receipts reject a ${label} in the operation ID`, () => {
    for (const receipt of [
      { kind: 'ack', operationId, acceptedRevision: 11 },
      { kind: 'staged', operationId, part: 0 },
      { kind: 'stale', operationId },
    ]) rejects(decodeSyncResponse, encodeSyncResponse, orderResponse(page, receipt), 'INVALID_FIELD');
  });
}
