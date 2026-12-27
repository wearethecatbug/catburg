// Independent behavioral oracle for terminal, user-approved guest-transfer
// interruption.  It uses only the coordinator's public surface and a local
// in-memory transport; no service, browser, account, or user storage is used.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const clientPath = path.join(appRoot, 'src', 'features', 'sync', 'client.ts');
const contractPath = path.join(appRoot, 'src', 'domain', 'sync-contract', 'index.cjs');
const AT = '2026-12-27T00:00:00.000Z';

const eventually = async (predicate, message) => {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
};

const task = (id, title) => ({
  id, title, workspace: 'work', status: 'active', timerMode: 'duration',
  remainingSec: 60, originalDurationSec: 60, timerStatus: 'paused',
  timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  reminders: [], createdAt: AT, updatedAt: AT,
});
const snapshot = (tasks) => ({ formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] });
const response = (request) => loadTypeScriptModule(contractPath).decodeSyncResponse({
  protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
  deviceId: request.deviceId, cursor: 'cursor-after-transfer', changes: [],
  acknowledgements: request.operations.map((entry, index) => ({ operationId: entry.operationId, entityId: entry.entityId, revision: index + 10 })),
  conflicts: [], rejected: [], ...(request.transferId ? { transferId: request.transferId } : {}),
});

function createHarness({ durable, transport }) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  return createSyncCoordinator({
    deviceId: 'interrupted-device', transport,
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
}

async function bootstrap(coordinator) {
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().uid === 'account-a' && coordinator.getStatus().kind === 'idle', 'account bootstrap must settle before the user chooses Resume');
}

test('a thrown HTTP 409 RESYNC_REQUIRED on explicit Resume can be terminally ended without another request', async () => {
  const durable = new Map();
  const requests = [];
  let loseInitialReply = true;
  const coordinator = createHarness({ durable, transport: { async sync(request) {
    requests.push(structuredClone(request));
    if (request.transferId && loseInitialReply) { loseInitialReply = false; throw Object.assign(new Error('lost reply'), { code: 'UNAVAILABLE', retryable: true }); }
    if (request.transferId) throw Object.assign(new Error('history expired'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    return response(request);
  } } });
  await bootstrap(coordinator);
  const guestOnDevice = snapshot([task('acknowledged-task', 'edited after consent'), task('unacknowledged-task', 'must remain')]);
  await assert.rejects(coordinator.transferGuestSnapshot(guestOnDevice, { uid: 'account-a', generation: 1, transferId: 'interrupted-root' }), (error) => error?.code === 'UNAVAILABLE');

  await assert.rejects(
    coordinator.resumeGuestTransfer(guestOnDevice, { uid: 'account-a', generation: 1, transferId: 'interrupted-root' }),
    (error) => error?.code === 'RESYNC_REQUIRED' && error?.status === 409,
    'the terminal path is a transport-thrown HTTP 409, not a response.rejected fixture',
  );
  const callsAtFailure = requests.length;
  await coordinator.endGuestTransfer({ uid: 'account-a', generation: 1, transferId: 'interrupted-root' });

  assert.equal(requests.length, callsAtFailure, 'ending a failed resume is strictly local and sends zero network requests');
  assert.deepEqual(guestOnDevice.tasks.map((entry) => [entry.id, entry.title]), [
    ['acknowledged-task', 'edited after consent'], ['unacknowledged-task', 'must remain'],
  ], 'ending must neither delete nor overwrite acknowledged, edited, or unacknowledged guest data on the device');
  assert.equal(coordinator.getDurableState()?.guestTransfer, undefined, 'the failed root is terminal only after the explicit matching end action');
  const receipt = coordinator.getDurableState()?.completedTransfers?.find((entry) => entry.rootTransferId === 'interrupted-root');
  assert.equal(receipt, undefined, 'zero acknowledgements create no ghost cleanup receipt after ending the interrupted root');
  coordinator.dispose();
});

test('end rejects stale identity or root and a new consent never replays a terminal root', async () => {
  const durable = new Map();
  const requests = [];
  let loseInitialReply = true;
  let allowFreshConsent = false;
  const coordinator = createHarness({ durable, transport: { async sync(request) {
    requests.push(structuredClone(request));
    if (request.transferId && loseInitialReply) { loseInitialReply = false; throw Object.assign(new Error('lost reply'), { code: 'UNAVAILABLE', retryable: true }); }
    if (request.transferId && !allowFreshConsent) throw Object.assign(new Error('history expired'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    return response(request);
  } } });
  await bootstrap(coordinator);
  const originalGuest = snapshot([task('acknowledged-task', 'original'), task('unacknowledged-task', 'original')]);
  await assert.rejects(coordinator.transferGuestSnapshot(originalGuest, { uid: 'account-a', generation: 1, transferId: 'old-root' }), (error) => error?.code === 'UNAVAILABLE');
  await assert.rejects(coordinator.resumeGuestTransfer(originalGuest, { uid: 'account-a', generation: 1, transferId: 'old-root' }), (error) => error?.code === 'RESYNC_REQUIRED');
  const callsAtFailure = requests.length;

  for (const input of [
    { uid: 'other-account', generation: 1, transferId: 'old-root' },
    { uid: 'account-a', generation: 2, transferId: 'old-root' },
    { uid: 'account-a', generation: 1, transferId: 'wrong-root' },
  ]) await assert.rejects(coordinator.endGuestTransfer(input), (error) => error?.code === 'RESYNC_REQUIRED', 'only the current identity, generation, and root may end an interrupted transfer');
  assert.equal(requests.length, callsAtFailure, 'rejected end attempts do not contact the transport');
  assert.equal(coordinator.getDurableState()?.guestTransfer?.rootTransferId, 'old-root', 'an unqualified end cannot clear the retained root');

  await coordinator.endGuestTransfer({ uid: 'account-a', generation: 1, transferId: 'old-root' });
  allowFreshConsent = true;
  await coordinator.transferGuestSnapshot(originalGuest, { uid: 'account-a', generation: 1, transferId: 'new-root' });
  const freshTransfer = requests.filter((request) => request.transferId && request.transferId !== 'old-root');
  assert.ok(freshTransfer.length > 0, 'a fresh explicit consent remains possible after ending the old root');
  assert.ok(freshTransfer.every((request) => request.transferId !== 'old-root'), 'the new consent uses a fresh root and never resurrects the terminal one');
  coordinator.dispose();
});

test('ending a multi-batch terminal resume retains only unchanged prior ACK cleanup evidence and never revives the old root', async () => {
  const durable = new Map();
  const requests = [];
  let phase = 'initial';
  const transport = { async sync(request) {
    requests.push(structuredClone(request));
    if (!request.transferId) return response(request);
    if (request.transferId === 'multi-root-2' && phase === 'initial') {
      phase = 'resume';
      throw Object.assign(new Error('lost later batch reply'), { code: 'UNAVAILABLE', retryable: true });
    }
    if (request.transferId === 'multi-root-2' && phase === 'resume') {
      throw Object.assign(new Error('history expired'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    }
    return response(request);
  } };
  const consentSnapshot = snapshot(Array.from({ length: 101 }, (_, index) => task(`task-${index}`, `Original ${index}`)));
  const first = createHarness({ durable, transport });
  await bootstrap(first);
  await assert.rejects(
    first.transferGuestSnapshot(consentSnapshot, { uid: 'account-a', generation: 1, transferId: 'multi-root' }),
    (error) => error?.code === 'UNAVAILABLE',
    'the later unacknowledged batch must leave the transfer resumable after the first batch has durably acknowledged',
  );
  assert.equal(requests.filter((request) => request.transferId === 'multi-root-1').length, 1, 'the first batch is sent exactly once before interruption');
  assert.equal(requests.filter((request) => request.transferId === 'multi-root-2').length, 1, 'a distinct later batch reaches the interruption boundary');
  assert.equal(first.getDurableState()?.guestTransfer?.nextBatch, 1, 'only the fully acknowledged first batch advances durable progress');
  first.dispose();

  const resumed = createHarness({ durable, transport });
  resumed.observeIdentity({ uid: 'account-a', generation: 2, verified: true });
  await eventually(() => resumed.getStatus().kind === 'idle' && resumed.getStatus().uid === 'account-a', 'reloaded account must settle before explicit Resume');
  await assert.rejects(
    resumed.resumeGuestTransfer(consentSnapshot, { uid: 'account-a', generation: 2, transferId: 'multi-root' }),
    (error) => error?.code === 'RESYNC_REQUIRED' && error?.status === 409,
    'the explicit Resume must surface the thrown HTTP 409 from the later unacknowledged batch',
  );
  const callsAtTerminalFailure = requests.length;
  await resumed.endGuestTransfer({ uid: 'account-a', generation: 2, transferId: 'multi-root' });
  assert.equal(requests.length, callsAtTerminalFailure, 'ending the terminal resume makes no automatic network replay');
  assert.equal(resumed.getDurableState()?.guestTransfer, undefined, 'matching end retires the interrupted in-flight root');
  const terminalReceipt = resumed.getDurableState()?.completedTransfers?.find((entry) => entry.rootTransferId === 'multi-root');
  assert.ok(terminalReceipt, 'previously acknowledged batches retain a durable cleanup receipt after ending');
  assert.equal(terminalReceipt.acknowledgements.length, 100, 'only the complete earlier batch contributes cleanup evidence');
  assert.ok(terminalReceipt.acknowledgements.every((acknowledgement) => acknowledgement.entityId !== 'task-100'), 'the failed later-batch task never gains an ACK receipt');
  resumed.dispose();

  const changedAfterConsent = snapshot([
    task('task-0', 'Edited after consent'),
    ...Array.from({ length: 99 }, (_, index) => task(`task-${index + 1}`, `Original ${index + 1}`)),
    task('task-100', 'Unconfirmed later batch'),
    task('new-after-consent', 'New after consent'),
  ]);
  const reloaded = createHarness({ durable, transport });
  reloaded.observeIdentity({ uid: 'account-a', generation: 3, verified: true });
  await eventually(() => reloaded.getStatus().kind === 'idle' && reloaded.getStatus().uid === 'account-a', 'the terminal receipt must survive a second reload');
  const cleanup = await reloaded.getGuestTransferCompletionForCurrent(changedAfterConsent, { uid: 'account-a', generation: 3, transferId: 'multi-root' });
  assert.ok(cleanup, 'the public completion query exposes retained cleanup evidence after reload');
  assert.deepEqual(cleanup.acknowledgements.map((acknowledgement) => acknowledgement.entityId).sort(), Array.from({ length: 99 }, (_, index) => `task-${index + 1}`).sort(), 'cleanup remains fail-closed: edited ACKed and all unconfirmed/new values stay on device');
  const callsBeforeStaleResume = requests.length;
  await assert.rejects(reloaded.resumeGuestTransfer(changedAfterConsent, { uid: 'account-a', generation: 3, transferId: 'multi-root' }), (error) => error?.code === 'RESYNC_REQUIRED', 'an abandoned root cannot be resumed after reload');
  assert.equal(requests.length, callsBeforeStaleResume, 'the stale root cannot silently return to the network after reload');

  phase = 'fresh';
  await reloaded.transferGuestSnapshot(changedAfterConsent, { uid: 'account-a', generation: 3, transferId: 'fresh-root' });
  assert.ok(requests.some((request) => request.transferId === 'fresh-root-1'), 'a distinct, explicit later consent may start a new transfer');
  assert.equal(requests.filter((request) => request.transferId === 'multi-root-2').length, 2, 'only the explicit Resume retried the failing old batch; ending never did');
  reloaded.dispose();
});

test('ending a terminal transfer folds newer peer ACKs into its receipt but leaves the peer-unacknowledged guest item intact', async () => {
  const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  let peerInjected = false;
  let phase = 'initial';
  const transport = { async sync(request) {
    if (!request.transferId) return response(request);
    if (request.transferId === 'peer-root-2' && phase === 'initial') {
      phase = 'resume';
      throw Object.assign(new Error('lost reply'), { code: 'UNAVAILABLE', retryable: true });
    }
    if (request.transferId === 'peer-root-2' && phase === 'resume') throw Object.assign(new Error('expired history'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    return response(request);
  } };
  const make = () => createSyncCoordinator({
    deviceId: 'interrupted-device', transport,
    load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, incoming, base) => {
      let current = structuredClone(durable.get(uid) ?? incoming);
      if (!peerInjected && incoming.abandonedTransferIds?.includes('peer-root') && current.guestTransfer?.rootTransferId === 'peer-root') {
        peerInjected = true;
        const peer = structuredClone(current);
        const peerBatches = peer.guestTransfer.batches.slice(0, 3);
        peer.guestTransfer.acknowledgements = peerBatches.flatMap((batch, batchIndex) => batch.operations.map((operation, operationIndex) => ({ entity: operation.entity, entityId: operation.entityId, operationId: operation.operationId, revision: 1000 + (batchIndex * 100) + operationIndex })));
        peer.guestTransfer.nextBatch = 3;
        current = peer;
      }
      const merged = reconcileSyncDurableState(base, current, incoming);
      durable.set(uid, structuredClone(merged));
      return structuredClone(merged);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  const consent = snapshot(Array.from({ length: 401 }, (_, index) => task(`task-${index}`, `Original ${index}`)));
  const first = make();
  await bootstrap(first);
  await assert.rejects(first.transferGuestSnapshot(consent, { uid: 'account-a', generation: 1, transferId: 'peer-root' }), (error) => error?.code === 'UNAVAILABLE');
  first.dispose();

  const resumed = make();
  resumed.observeIdentity({ uid: 'account-a', generation: 2, verified: true });
  await eventually(() => resumed.getStatus().kind === 'idle', 'the restored account settles before the explicit terminal resume');
  await assert.rejects(resumed.resumeGuestTransfer(consent, { uid: 'account-a', generation: 2, transferId: 'peer-root' }), (error) => error?.code === 'RESYNC_REQUIRED');
  await resumed.endGuestTransfer({ uid: 'account-a', generation: 2, transferId: 'peer-root' });
  const receipt = durable.get('account-a')?.completedTransfers?.find((entry) => entry.rootTransferId === 'peer-root');
  assert.equal(receipt?.acknowledgements.length, 300, 'the terminal receipt folds all three durably proven peer batches, not only the stale tab view');
  assert.equal(receipt?.acknowledgements.some((acknowledgement) => acknowledgement.entityId === 'task-300'), false, 'the fourth, peer-unacknowledged batch is excluded from cleanup proof');
  resumed.dispose();

  const reloaded = make();
  reloaded.observeIdentity({ uid: 'account-a', generation: 3, verified: true });
  await eventually(() => reloaded.getStatus().kind === 'idle', 'the merged terminal receipt survives reload');
  const changed = snapshot([task('task-0', 'Changed after consent'), ...Array.from({ length: 400 }, (_, index) => task(`task-${index + 1}`, `Original ${index + 1}`))]);
  const cleanup = await reloaded.getGuestTransferCompletionForCurrent(changed, { uid: 'account-a', generation: 3, transferId: 'peer-root' });
  assert.ok(cleanup, 'the public cleanup query can use the merged receipt');
  assert.equal(cleanup.acknowledgements.some((acknowledgement) => acknowledgement.entityId === 'task-0'), false, 'a changed guest value is never eligible for deletion');
  assert.equal(cleanup.acknowledgements.some((acknowledgement) => acknowledgement.entityId === 'task-300'), false, 'a peer-unacknowledged guest value is never eligible for deletion');
  assert.equal(cleanup.acknowledgements.length, 299, 'only unchanged, durably acknowledged guest values are returned for cleanup');
  reloaded.dispose();
});
