const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const { createSyncCoordinator } = loadTypeScriptModule(path.join(appRoot, 'src', 'features', 'sync', 'client.ts'));
const { buildReminderDraft } = loadTypeScriptModule(path.join(appRoot, 'src', 'features', 'reminders', 'reminder-editor.model.ts'));
const AT = '2026-12-26T12:00:00.000Z';
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}
function task(id, title = id) {
  return { id, title, workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', reminders: [], createdAt: AT, updatedAt: AT };
}
function snapshot(tasks = [], reminders = []) { return { formatVersion: 2, tasks, reminders, todos: [], workspaceEntries: [] }; }
function reply(request, extra = {}) {
  return { protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: 'cursor-1', changes: [], acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })), conflicts: [], rejected: [], ...extra };
}
function harness(transport) {
  const durable = new Map();
  const coordinator = createSyncCoordinator({ deviceId: 'delivery-device', transport, load: async (uid) => durable.get(uid) ?? null, save: async (uid, state) => durable.set(uid, structuredClone(state)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT });
  return { coordinator, durable };
}
function requestBytes(request) { return new TextEncoder().encode(JSON.stringify(request)).byteLength; }
function standaloneReminder(id, title) {
  const result = buildReminderDraft({ id, title, cadence: 'once', localDate: '2026-12-27', localTime: '12:00', timeZone: 'UTC', nowIso: AT, idempotencyKey: `${id}-create` });
  assert.equal(result.ok, true, 'fixture is a real standalone reminder draft');
  return result.reminder;
}

test('normal outbox serializes large multibyte edits into <=512 KiB requests without loss', async (t) => {
  const sent = [];
  const { coordinator } = harness({ sync: async (request) => { sent.push(structuredClone(request)); return reply(request); } });
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === 'idle', 'initial account baseline finishes');
  const tasks = Array.from({ length: 42 }, (_, index) => task(`normal-${index}`, `Задача ${index} ${'😺'.repeat(3500)}`));
  coordinator.observeLocalSnapshot(snapshot(tasks), 'local');
  await eventually(() => coordinator.getStatus().kind === 'idle' && sent.flatMap((request) => request.operations).filter((operation) => operation.entity === 'task').length === tasks.length, 'every large edit is acknowledged');
  const pushes = sent.filter((request) => request.operations.length);
  assert.ok(pushes.every((request) => requestBytes(request) <= 512 * 1024), 'each serialized normal request stays within 512 KiB');
  assert.deepEqual(new Set(pushes.flatMap((request) => request.operations.map((operation) => operation.entityId))), new Set(tasks.map((entry) => entry.id)), 'every edit is delivered exactly as an operation');
});

test('guest transfer batches large multibyte edits by bytes and resumes with immutable transfer ids', async (t) => {
  const sent = []; let failFirstTransfer = true;
  const { coordinator } = harness({ sync: async (request) => {
    sent.push(structuredClone(request));
    const transfer = request.transferId ? { transferId: request.transferId } : {};
    if (request.transferId && failFirstTransfer) { failFirstTransfer = false; return reply(request, { ...transfer, acknowledgements: request.operations.slice(0, 1).map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 1 })) }); }
    return reply(request, transfer);
  } });
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === 'idle', 'initial account baseline finishes');
  const guest = snapshot(Array.from({ length: 42 }, (_, index) => task(`guest-${index}`, `Гость ${index} ${'🦊'.repeat(3500)}`)));
  await assert.rejects(coordinator.transferGuestSnapshot(guest, { uid: 'account-a', generation: 1, transferId: 'consent-immutable' }), { code: 'UNAVAILABLE' });
  const firstTransfer = sent.find((request) => request.transferId);
  const sentBeforeResume = sent.length;
  await coordinator.resumeGuestTransfer(guest, { uid: 'account-a', generation: 1, transferId: 'consent-immutable' });
  const transfers = sent.filter((request) => request.transferId);
  assert.ok(transfers.every((request) => requestBytes(request) <= 512 * 1024), 'each serialized guest-transfer request stays within 512 KiB');
  assert.ok(transfers.length > 1, 'large guest transfer is split into delivery batches');
  const firstResumedTransfer = sent.slice(sentBeforeResume).find((request) => request.transferId);
  assert.equal(firstResumedTransfer.transferId, firstTransfer.transferId, 'the first resumed delivery preserves its transfer id');
  assert.deepEqual(firstResumedTransfer.operations, firstTransfer.operations, 'the first resumed delivery preserves its immutable operations');
  assert.equal(new Set(transfers.flatMap((request) => request.operations.map((operation) => operation.entityId))).size, guest.tasks.length, 'all guest edits are delivered');
});

test('a newer acknowledgement wins over an older same-page remote change', async (t) => {
  const applied = [];
  const { coordinator } = harness({ sync: async (request) => {
    if (!request.operations.length) return reply(request);
    const operation = request.operations[0];
    return reply(request, { acknowledgements: [{ operationId: operation.operationId, entityId: operation.entityId, revision: 9 }], changes: [{ entity: 'task', entityId: operation.entityId, revision: 8, deleted: false, payload: task(operation.entityId, 'older remote value') }] });
  } });
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === 'idle', 'initial account baseline finishes');
  coordinator.observeLocalSnapshot(snapshot([task('same-task', 'newer local value')]), 'local');
  await eventually(() => coordinator.getStatus().kind === 'idle' && coordinator.getDurableState()?.pending.length === 0, 'local edit is acknowledged');
  assert.equal(coordinator.getDurableState().snapshot.tasks.find((entry) => entry.id === 'same-task').title, 'newer local value');
  coordinator.dispose();
  void applied;
});

test('recordless positive-base CONFLICT retains a blocked expired edit and permits an untruncated 513-character reminder sync', async (t) => {
  const sent = []; let rejectNextTask = false;
  const { coordinator } = harness({ sync: async (request) => {
    sent.push(structuredClone(request));
    if (!request.operations.length) return reply(request);
    const rejected = request.operations.find((operation) => operation.entity === 'task');
    if (rejected && rejectNextTask) return reply(request, { acknowledgements: [], rejected: [{ operationId: rejected.operationId, code: 'CONFLICT', retryable: false }] });
    return reply(request);
  } });
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === 'idle', 'initial account baseline finishes');
  coordinator.observeLocalSnapshot(snapshot([task('recordless', 'baseline')]), 'local');
  await eventually(() => coordinator.getStatus().kind === 'idle' && coordinator.getDurableState()?.pending.length === 0, 'baseline receives a server revision');
  rejectNextTask = true;
  coordinator.observeLocalSnapshot(snapshot([task('recordless', 'retained')]), 'local');
  await eventually(() => coordinator.getStatus().kind === 'conflict', 'recordless conflict is made visible');
  const retained = coordinator.getDurableState();
  assert.ok(retained.blockedOperationIds?.includes(retained.pending[0].operationId), 'recordless positive-base conflict is retained as explicitly blocked recovery');
  const oldId = retained.pending[0].operationId;
  const reminderTitle = 'я'.repeat(513);
  coordinator.observeLocalSnapshot(snapshot([task('recordless', 'retained')], [standaloneReminder('r-513', reminderTitle)]), 'local');
  await eventually(() => sent.some((request) => request.operations.some((operation) => operation.entity === 'reminder')), 'independent reminder is delivered after retained recovery');
  const reminder = sent.flatMap((request) => request.operations).find((operation) => operation.entity === 'reminder');
  assert.equal(reminder.payload.title, reminderTitle, 'the valid 513-character reminder title is not truncated');
  await coordinator.resolveExpiredTask({ operationId: oldId, uid: 'account-a', generation: 1 });
  await eventually(() => sent.flatMap((request) => request.operations).some((operation) => operation.entity === 'task' && operation.operationId !== oldId), 'explicit recovery submits a fresh task id');
  const taskOperations = sent.flatMap((request) => request.operations).filter((operation) => operation.entity === 'task');
  assert.equal(taskOperations.filter((operation) => operation.operationId === oldId).length, 1, 'the old rejected id is never resubmitted after explicit recovery');
  assert.ok(taskOperations.some((operation) => operation.operationId !== oldId && operation.entityId !== 'recordless'), 'recovery creates a fresh id instead of replacing the old record');
});

test('public reminder draft boundary accepts 10,000 title characters and rejects 10,001', () => {
  assert.equal(standaloneReminder('title-10000', 'я'.repeat(10_000)).title.length, 10_000);
  const rejected = buildReminderDraft({ id: 'title-10001', title: 'я'.repeat(10_001), cadence: 'once', localDate: '2026-12-27', localTime: '12:00', timeZone: 'UTC', nowIso: AT, idempotencyKey: 'title-10001-create' });
  assert.equal(rejected.ok, false, 'the public draft contract rejects only the over-limit title');
});
