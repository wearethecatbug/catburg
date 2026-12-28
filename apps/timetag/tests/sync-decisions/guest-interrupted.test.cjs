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

function lockedHarness({ durable, transport }) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  let tail = Promise.resolve();
  return createSyncCoordinator({
    deviceId: 'locked-interrupted-device', transport,
    withGuestTransferLock: async (_uid, callback) => {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await callback(); } finally { release(); }
    },
    load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, incoming, base) => {
      const { reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
      const current = structuredClone(durable.get(uid) ?? incoming);
      const merged = reconcileSyncDurableState(base, current, incoming);
      durable.set(uid, structuredClone(merged));
      return structuredClone(merged);
    },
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

test('End serializes a stale peer Resume and prevents another batch from an abandoned root', async () => {
  const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  const requests = [];
  let phase = 'initial';
  let releaseEndSave;
  let signalEndSave;
  const endSaveStarted = new Promise((resolve) => { signalEndSave = resolve; });
  let lockTail = Promise.resolve();
  const withGuestTransferLock = async (_uid, callback) => {
    const previous = lockTail;
    let release;
    lockTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await callback(); }
    finally { release(); }
  };
  const transport = { async sync(request) {
    if (!request.transferId) return response(request);
    requests.push(request);
    if (phase === 'initial' && requests.length === 2) {
      phase = 'terminal';
      throw Object.assign(new Error('lost reply'), { code: 'UNAVAILABLE', retryable: true });
    }
    if (phase === 'terminal') throw Object.assign(new Error('expired history'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    return response(request);
  } };
  const make = () => createSyncCoordinator({
    deviceId: 'two-tab-interrupted-device', transport,
    // This is the production-facing serialization seam.  The coordinator must
    // acquire it before refreshing through `load`, not merely serialize saves.
    withGuestTransferLock,
    load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, incoming, base) => {
      if (incoming.abandonedTransferIds?.includes('shared-root')) {
        signalEndSave();
        await new Promise((resolve) => { releaseEndSave = resolve; });
      }
      const current = structuredClone(durable.get(uid) ?? incoming);
      const merged = reconcileSyncDurableState(base, current, incoming);
      durable.set(uid, structuredClone(merged));
      return structuredClone(merged);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  const consent = snapshot(Array.from({ length: 201 }, (_, index) => task(`task-${index}`, `Original ${index}`)));
  const endingTab = make();
  await bootstrap(endingTab);
  await assert.rejects(
    endingTab.transferGuestSnapshot(consent, { uid: 'account-a', generation: 1, transferId: 'shared-root' }),
    (error) => error?.code === 'UNAVAILABLE',
  );

  const staleTab = make();
  staleTab.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => staleTab.getStatus().kind === 'idle', 'the second tab retains the interrupted root before End');
  await assert.rejects(
    endingTab.resumeGuestTransfer(consent, { uid: 'account-a', generation: 1, transferId: 'shared-root' }),
    (error) => error?.code === 'RESYNC_REQUIRED',
  );

  const ending = endingTab.endGuestTransfer({ uid: 'account-a', generation: 1, transferId: 'shared-root' });
  await endSaveStarted;
  const callsBeforeStaleResume = requests.length;
  const staleResume = staleTab.resumeGuestTransfer(consent, { uid: 'account-a', generation: 1, transferId: 'shared-root' });
  releaseEndSave();
  await ending;
  await assert.rejects(staleResume, 'a terminally abandoned root cannot be resumed from a stale tab');
  assert.equal(requests.length, callsBeforeStaleResume, 'the stale tab never sends a further batch after End abandons this immutable root');
  assert.equal(durable.get('account-a')?.guestTransfer, undefined, 'the abandoned root is never restored by the queued stale tab');
  assert.ok(durable.get('account-a')?.abandonedTransferIds?.includes('shared-root'), 'the durable terminal marker remains authoritative across tabs');
  endingTab.dispose();
  staleTab.dispose();
});

test('End waits for a Resume-first peer batch, then retains its ACKs without cleaning the unacknowledged tail', async () => {
  const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  const requests = [];
  let phase = 'initial';
  let releasePeerResponse;
  let signalPeerRequest;
  let heldRequest;
  const peerRequestStarted = new Promise((resolve) => { signalPeerRequest = resolve; });
  const peerResponse = new Promise((resolve) => { releasePeerResponse = resolve; });
  let lockTail = Promise.resolve();
  const withGuestTransferLock = async (_uid, callback) => {
    const previous = lockTail;
    let release;
    lockTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await callback(); }
    finally { release(); }
  };
  const transport = { async sync(request) {
    if (!request.transferId) return response(request);
    requests.push(structuredClone(request));
    if (phase === 'initial' && request.transferId === 'resume-first-root-1') return response(request);
    if (phase === 'initial' && request.transferId === 'resume-first-root-2') {
      phase = 'terminal';
      throw Object.assign(new Error('lost second-batch reply'), { code: 'UNAVAILABLE', retryable: true });
    }
    if (phase === 'terminal') {
      phase = 'peer';
      throw Object.assign(new Error('expired history'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    }
    if (phase === 'peer' && request.transferId === 'resume-first-root-2') {
      signalPeerRequest(request);
      const heldResponse = await peerResponse;
      phase = 'after-peer-ack';
      return heldResponse;
    }
    if (phase === 'after-peer-ack' && request.transferId === 'resume-first-root-3') {
      throw Object.assign(new Error('expired later history'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    }
    throw new Error(`unexpected transfer request ${request.transferId} during ${phase}`);
  } };
  const make = () => createSyncCoordinator({
    deviceId: 'resume-first-interrupted-device', transport, withGuestTransferLock,
    load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, incoming, base) => {
      const current = structuredClone(durable.get(uid) ?? incoming);
      const merged = reconcileSyncDurableState(base, current, incoming);
      durable.set(uid, structuredClone(merged));
      return structuredClone(merged);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  const consent = snapshot(Array.from({ length: 201 }, (_, index) => task(`task-${index}`, `Original ${index}`)));
  const terminalTab = make();
  const peerTab = make();
  let peerResume;
  let ending;
  try {
    await bootstrap(terminalTab);
    await assert.rejects(
      terminalTab.transferGuestSnapshot(consent, { uid: 'account-a', generation: 1, transferId: 'resume-first-root' }),
      (error) => error?.code === 'UNAVAILABLE',
      'the first batch must be durably acknowledged before the continuing root is interrupted',
    );
    await assert.rejects(
      terminalTab.resumeGuestTransfer(consent, { uid: 'account-a', generation: 1, transferId: 'resume-first-root' }),
      (error) => error?.code === 'RESYNC_REQUIRED',
      'only a terminal Resume permits the explicit End action',
    );

    peerTab.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
    await eventually(() => peerTab.getStatus().kind === 'idle', 'the peer tab restores the continuing partial root');
    peerResume = peerTab.resumeGuestTransfer(consent, { uid: 'account-a', generation: 1, transferId: 'resume-first-root' });
    void peerResume.catch(() => {});
    heldRequest = await peerRequestStarted;
    let endOutcome = 'pending';
    ending = terminalTab.endGuestTransfer({ uid: 'account-a', generation: 1, transferId: 'resume-first-root' });
    void ending.then(() => { endOutcome = 'fulfilled'; }, () => { endOutcome = 'rejected'; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(endOutcome, 'pending', 'End must not return while the Resume-first peer transfer still has no durable ACK');

    releasePeerResponse(response(heldRequest));
    await assert.rejects(peerResume, (error) => error?.code === 'RESYNC_REQUIRED', 'the later incomplete batch leaves the peer root terminally unfinished');
    await ending;

    const receipt = durable.get('account-a')?.completedTransfers?.find((entry) => entry.rootTransferId === 'resume-first-root');
    assert.equal(receipt?.acknowledgements.length, 200, 'End folds the peer\'s newly durable second-batch ACKs into its receipt');
    assert.equal(durable.get('account-a')?.guestTransfer, undefined, 'the interrupted root is terminal after the queued End settles');
    const callsBeforeStaleResume = requests.length;
    await assert.rejects(
      terminalTab.resumeGuestTransfer(consent, { uid: 'account-a', generation: 1, transferId: 'resume-first-root' }),
      (error) => error?.code === 'RESYNC_REQUIRED',
      'the abandoned root cannot send another batch after End',
    );
    assert.equal(requests.length, callsBeforeStaleResume, 'no stale request follows the settled End');

    const reloaded = make();
    reloaded.observeIdentity({ uid: 'account-a', generation: 2, verified: true });
    await eventually(() => reloaded.getStatus().kind === 'idle', 'the terminal receipt reloads before evaluating cleanup');
    const cleanup = await reloaded.getGuestTransferCompletionForCurrent(consent, { uid: 'account-a', generation: 2, transferId: 'resume-first-root' });
    assert.equal(cleanup?.acknowledgements.length, 200, 'only the two durably acknowledged batches are eligible for cleanup');
    assert.equal(cleanup?.acknowledgements.some((acknowledgement) => acknowledgement.entityId === 'task-200'), false, 'the locally unacknowledged tail remains on the device');
    reloaded.dispose();
  } finally {
    if (heldRequest) releasePeerResponse?.(response(heldRequest));
    await Promise.allSettled([peerResume, ending].filter(Boolean));
    terminalTab.dispose();
    peerTab.dispose();
  }
});

test('a generation-rebound account may explicitly move unrelated guest work beside a retained non-task record', async () => {
  const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  const requests = [];
  const saves = [];
  const locks = [];
  const retainedTodo = { id: 'todo-a', title: 'Keep this old note', createdAt: AT, updatedAt: AT, completedAt: null };
  const blockedTodo = {
    operationId: 'refused-abc', entity: 'todo', kind: 'upsert', entityId: retainedTodo.id,
    baseRevision: null, occurredAt: AT, payload: retainedTodo,
  };
  // This is the persisted envelope written by an earlier tab.  Its generation
  // is deliberately stale, but the device and account are still the same.
  durable.set('account-a', {
    version: 1, uid: 'account-a', deviceId: 'production-locked-device', generation: 3, cursor: 'before-reload',
    snapshot: { ...snapshot([]), todos: [retainedTodo] },
    revisions: {}, pending: [blockedTodo], conflicts: [],
    blockedOperationIds: [blockedTodo.operationId],
  });
  let lockTail = Promise.resolve();
  const withGuestTransferLock = async (uid, callback) => {
    locks.push(uid);
    const previous = lockTail;
    let release;
    lockTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await callback(); } finally { release(); }
  };
  const transport = { async sync(request) {
    requests.push(structuredClone(request));
    return response(request);
  } };
  const make = (deviceId = 'production-locked-device') => createSyncCoordinator({
    deviceId, transport, withGuestTransferLock,
    load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, incoming, base) => {
      const current = structuredClone(durable.get(uid) ?? incoming);
      const merged = reconcileSyncDurableState(base, current, incoming);
      saves.push({ uid, base: structuredClone(base), incoming: structuredClone(incoming), merged: structuredClone(merged) });
      durable.set(uid, structuredClone(merged));
      return structuredClone(merged);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  const current = make();
  const guest = snapshot([task('unrelated-guest-task', 'Explicitly move me')]);
  try {
    current.observeIdentity({ uid: 'account-a', generation: 4, verified: true });
    await eventually(
      () => current.getStatus().kind !== 'bootstrapping' && current.getDurableState()?.generation === 4,
      'reload must rebind the persisted same-device account envelope while retaining the recordless non-task block',
    );
    assert.ok(current.getDurableState()?.blockedOperationIds?.includes(blockedTodo.operationId), 'the retention block remains durable after reconciliation');

    const requestsBeforeRejectedConsent = requests.length;
    await assert.rejects(
      current.transferGuestSnapshot(guest, { uid: 'account-a', generation: 3, transferId: 'stale-generation-root' }),
      (error) => error?.code === 'RESYNC_REQUIRED',
      'a consent captured by the earlier generation is never reused after reload',
    );
    await assert.rejects(
      current.transferGuestSnapshot(guest, { uid: 'account-b', generation: 4, transferId: 'wrong-account-root' }),
      (error) => error?.code === 'RESYNC_REQUIRED',
      'another account cannot spend this account’s guest consent',
    );
    assert.equal(requests.length, requestsBeforeRejectedConsent, 'stale or mismatched consent performs no guest transfer request');

    await current.transferGuestSnapshot(guest, { uid: 'account-a', generation: 4, transferId: 'current-consent-root' });
    const moved = requests.filter((request) => request.transferId === 'current-consent-root-1');
    assert.equal(moved.length, 1, 'the current explicit consent submits the unrelated guest record exactly once');
    assert.deepEqual(moved[0].operations.map((operation) => [operation.entity, operation.entityId]), [['task', 'unrelated-guest-task']], 'the retained non-task record is never replayed by the guest move');
    assert.ok(current.getDurableState()?.blockedOperationIds?.includes(blockedTodo.operationId), 'the unrelated retention block survives the guest transfer');
    assert.equal(saves.some((entry) => entry.merged.generation === 4), true, 'the production save/reconciliation path persists the current auth generation');

    const beforeForeignDevice = structuredClone(durable.get('account-a'));
    const foreignDevice = make('other-device');
    foreignDevice.observeIdentity({ uid: 'account-a', generation: 5, verified: true });
    await eventually(() => foreignDevice.getStatus().kind === 'paused', 'a mismatched device must not hydrate this device-bound envelope');
    const requestsBeforeForeignDevice = requests.length;
    await assert.rejects(
      foreignDevice.transferGuestSnapshot(guest, { uid: 'account-a', generation: 5, transferId: 'foreign-device-root' }),
      (error) => error?.code === 'RESYNC_REQUIRED',
      'a device mismatch cannot create a new guest transfer',
    );
    assert.equal(requests.length, requestsBeforeForeignDevice, 'the rejected device sends no transport request');
    assert.deepEqual(durable.get('account-a'), beforeForeignDevice, 'the rejected device performs no durable write');
    foreignDevice.dispose();
  } finally {
    current.dispose();
  }
  assert.ok(locks.includes('account-a') && locks.includes('account-b'), 'the test exercises the production guest-transfer lock for both accepted and rejected identities');
});

test('a lock-refreshed peer reset automatically pulls again after a failed Resume', async (t) => {
  const durable = new Map();
  const requests = [];
  let phase = 'bootstrap';
  const coordinator = lockedHarness({ durable, transport: { async sync(request) {
    requests.push(structuredClone(request));
    if (!request.transferId) return response(request);
    if (phase === 'bootstrap') {
      phase = 'interrupted';
      throw Object.assign(new Error('lost reply'), { code: 'UNAVAILABLE', retryable: true });
    }
    if (phase === 'resume') throw Object.assign(new Error('history expired'), { code: 'RESYNC_REQUIRED', status: 409, retryable: false });
    throw new Error(`unexpected transfer phase ${phase}`);
  } } });
  t.after(() => coordinator.dispose());
  await bootstrap(coordinator);

  const guest = snapshot([task('guest-a', 'Keep the explicit guest work')]);
  await assert.rejects(
    coordinator.transferGuestSnapshot(guest, { uid: 'account-a', generation: 1, transferId: 'locked-reset-root' }),
    (error) => error?.code === 'UNAVAILABLE',
    'the first explicitly consented batch is interrupted before its reply',
  );
  const interrupted = structuredClone(durable.get('account-a'));
  durable.set('account-a', {
    ...interrupted,
    cursor: null,
    snapshot: null,
    revisions: {},
    needsResync: true,
    cleanResync: { id: 'peer-clean-reset', phase: 'pending' },
  });
  const ordinaryBeforeResume = requests.filter((request) => !request.transferId).length;
  phase = 'resume';

  await assert.rejects(
    coordinator.resumeGuestTransfer(guest, { uid: 'account-a', generation: 1, transferId: 'locked-reset-root' }),
    (error) => error?.code === 'RESYNC_REQUIRED',
    'the explicit Resume observes the peer clean-reset gate instead of sending its stale batch',
  );
  await eventually(
    () => requests.filter((request) => !request.transferId && request.cursor === null).length > ordinaryBeforeResume,
    'after the lock sees a pending peer reset, its failed Resume starts the required fresh null-cursor pull without a second user action',
  );
  assert.equal(requests.filter((request) => request.transferId === 'locked-reset-root-1').length, 1, 'the stale root was not re-sent while the clean-reset gate was active');
});
