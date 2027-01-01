const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const syncRoot = path.join(appRoot, 'src', 'features', 'sync');
const { createAccountSyncTransport, createSyncCoordinator, expiredRecordChoice } = loadTypeScriptModule(path.join(syncRoot, 'client.ts'));
const { readSyncState, withGuestTransferLock, writeSyncState } = loadTypeScriptModule(path.join(syncRoot, 'storage.ts'));
const AT = '2027-01-01T00:00:00.000Z';
const UID = 'account-order';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate, description, details = () => '') {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(`${description}\n${JSON.stringify(details())}`);
}

function task(id, attributes = {}) {
  return {
    id, title: `Task ${id}`, workspace: 'work', status: 'active', timerMode: 'duration',
    remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', createdAt: AT, updatedAt: AT,
    ...attributes,
  };
}

function live(id, revision = 1, attributes = {}, firstLiveRevision = 1) {
  return { entity: 'task', entityId: id, revision, deleted: false, firstLiveRevision, payload: task(id, attributes) };
}

function deleted(id, revision) {
  return { entity: 'task', entityId: id, revision, deleted: true };
}

function snapshot(ids) {
  return { formatVersion: 2, tasks: ids.map((id) => ({ ...task(id), reminders: [] })), todos: [], reminders: [], workspaceEntries: [] };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// A scripted HTTP peer advertises literal server orders. Merge, projection, queue,
// revision fences, and recovery are exercised in the real client and storage modules.
function harness(t) {
  const context = new AsyncLocalStorage();
  const accounts = new Map();
  const devices = new Map();
  const clients = [];
  const trace = [];
  const faults = [];
  let requestId = 0;
  const local = () => {
    const device = context.getStore();
    assert.ok(device, 'storage accessed outside its synthetic device');
    return device;
  };
  const install = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    return () => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    };
  };
  const restoreWindow = install('window', { localStorage: {
    getItem(key) { return local().storage.get(key) ?? null; },
    setItem(key, value) {
      const device = local();
      if (device.failSave) { device.failedSaves += 1; throw new DOMException('Synthetic quota failure', 'QuotaExceededError'); }
      device.beforeStorageWrite?.(key, value);
      device.storage.set(key, value);
    },
    removeItem(key) {
      const device = local();
      device.beforeStorageWrite?.(key, null);
      device.storage.delete(key);
    },
  } });
  const restoreNavigator = install('navigator', { locks: { request(name, callback) {
    const locks = local().locks;
    const next = (locks.get(name) ?? Promise.resolve()).then(callback);
    locks.set(name, next.catch(() => {}));
    return next;
  } } });
  t.after(async () => {
    try {
      for (const client of clients) client.coordinator.dispose();
      for (const device of devices.values()) await Promise.all(device.locks.values());
      assert.deepEqual(faults, [], 'all intercepted HTTP calls reached the intended synthetic boundary');
      assert.ok([...accounts.values()].every((account) => account.actions.length === 0), 'all expected writes reached the HTTP fixture');
    } finally {
      restoreNavigator();
      restoreWindow();
      context.disable();
    }
  });

  function addAccount(ids, { uid = UID, revision = 1, initialized = true, records = ids.map((id) => live(id)), orderOptIn = true } = {}) {
    const account = {
      uid, ids, revision, initialized, current: new Map(records.map((record) => [record.entityId, record])),
      changes: [], actions: [], supported: true, orderOptIn, intercept: undefined, allowedWrite: undefined,
      edit(nextIds, nextRevision, changes = []) {
        account.ids = nextIds;
        account.revision = nextRevision;
        account.initialized = true;
        for (const change of changes) {
          if (change.deleted) account.current.delete(change.entityId);
          else account.current.set(change.entityId, change);
          account.changes.push(change);
        }
      },
      expectOrder(device, expectedRevision, idsInOrder, answer) {
        account.actions.push({ device, type: 'order', expectedRevision, idsInOrder, answer });
      },
      expectEntity(device, kind, id, baseRevision, answer, entity = 'task', transferId) {
        account.actions.push({ device, type: 'entity', entity, kind, id, baseRevision, answer, transferId });
      },
    };
    accounts.set(uid, account);
    return account;
  }

  function checkpoint(device, uid) {
    return device.storage.get(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? null;
  }

  function ensureDevice(id) {
    if (!devices.has(id)) devices.set(id, { id, storage: new Map(), locks: new Map(), failSave: false, failedSaves: 0 });
    return devices.get(id);
  }

  function seedLegacy(deviceId, ids, uid = UID) {
    const device = ensureDevice(deviceId);
    device.storage.set(`timetag-sync-v1:${encodeURIComponent(uid)}`, JSON.stringify({
      version: 1, uid, generation: 1, deviceId, cursor: 'delta-0', snapshot: snapshot(ids),
      revisions: Object.fromEntries(ids.map((id) => [`task:${id}`, 1])), pending: [], conflicts: [],
    }));
    return device;
  }

  function makeResponse(account, request, write, acknowledgements = [], orderOptIn = account.orderOptIn) {
    let changes;
    let cursor;
    if (request.cursor === null || request.cursor.startsWith('boot-')) {
      const offset = request.cursor === null ? 0 : Number(request.cursor.slice(5));
      const rows = [...account.current.values()].sort((left, right) => left.entityId.localeCompare(right.entityId));
      changes = rows.slice(offset, offset + 1000);
      cursor = changes.length === 1000 ? `boot-${offset + 1000}` : `delta-${account.changes.length}`;
    } else {
      assert.match(request.cursor, /^delta-\d+$/);
      changes = account.changes.slice(Number(request.cursor.slice(6)));
      cursor = `delta-${account.changes.length}`;
    }
    const base = {
      protocolVersion: 1, requestId: request.requestId, expectedUid: account.uid, deviceId: request.deviceId,
      cursor, changes, acknowledgements, conflicts: [], rejected: [],
    };
    if (!account.supported || !orderOptIn) return base;
    const read = request.taskOrder?.read;
    const offset = read?.revision === account.revision ? read.offset : 0;
    const page = {
      revision: account.revision, initialized: account.initialized, ids: account.ids.slice(offset, offset + 500),
      nextOffset: offset + 500 < account.ids.length ? offset + 500 : null,
    };
    return { ...base, taskOrder: { version: 1, page, ...(write === undefined ? {} : { write }) } };
  }

  async function fetchFor(device, url, init) {
    const request = JSON.parse(init.body);
    const entry = { request, savedBefore: [...device.storage.values()] };
    trace.push(entry);
    let result;
    try {
      const account = accounts.get(request.expectedUid);
      assert.ok(account, 'HTTP UID identifies one of the synthetic accounts');
      const headers = new Headers(init.headers);
      const orderHeader = headers.get('x-timetag-task-order');
      const orderOptIn = account.orderOptIn && !(account.allowEntityOnlyPull && orderHeader === null);
      assert.deepEqual([
        url, init.method, init.credentials, headers.get('x-timetag-account'),
        headers.get('x-timetag-task-lifetime'), orderHeader, request.deviceId,
      ], ['/api/account/sync', 'POST', 'same-origin', encodeURIComponent(account.uid), '1', orderOptIn ? '1' : null, device.id]);
      assert.equal(request.protocolVersion, 1);
      const order = request.taskOrder?.write;
      if (!request.operations.length) assert.equal(request.transferId, undefined);
      if (request.taskOrder) assert.deepEqual(request.operations, [], 'order requests are isolated from entity mutations');
      if (!orderOptIn) assert.equal(request.taskOrder, undefined, 'entity-only pulls carry no order commands');
      if (order || request.operations.length) {
        const allowed = account.allowedWrite;
        const action = order && allowed?.device === device.id && allowed.expectedRevision === order.expectedRevision
          ? allowed : account.actions[0];
        assert.ok(action, `unexpected mutation from ${device.id}`);
        assert.equal(action.device, device.id);
        if (order) {
          assert.equal(action.type, 'order');
          assert.equal(order.expectedRevision, action.expectedRevision);
          if (Array.isArray(action.idsInOrder[0])) {
            assert.ok(action.idsInOrder.some((ids) => JSON.stringify(ids) === JSON.stringify(order.idsInOrder)),
              `choice operation ${JSON.stringify(order.idsInOrder)} must preserve the unaffected slots`);
          } else {
            assert.deepEqual(order.idsInOrder, action.idsInOrder);
          }
          assert.equal(typeof order.operationId, 'string');
          assert.ok(order.operationId.length > 0);
        } else {
          assert.equal(action.type, 'entity');
          assert.equal(request.transferId, action.transferId);
          assert.equal(request.operations.length, 1);
          const [operation] = request.operations;
          assert.deepEqual([operation.entity, operation.kind, operation.entityId, operation.baseRevision], [action.entity, action.kind, action.id, action.baseRevision]);
        }
        if (action === account.allowedWrite) account.allowedWrite = undefined;
        else account.actions.shift();
        result = await action.answer({ request, order, respond: (write, acknowledgements) => makeResponse(account, request, write, acknowledgements, orderOptIn) });
      } else {
        const body = makeResponse(account, request, undefined, [], orderOptIn);
        result = account.intercept ? await account.intercept(request, body) : body;
      }
      entry.result = result;
    } catch (error) {
      faults.push(error.stack ?? String(error));
      entry.error = String(error);
      return json({ code: 'UNAVAILABLE', retryable: false }, 502);
    }
    if (result?.disconnect) throw new TypeError('Synthetic response lost after server commit');
    return result instanceof Response ? result : json(result);
  }

  function open(id, uid = UID, generation = 1, { guestTransferLock = false } = {}) {
    const device = ensureDevice(id);
    const projections = [];
    const openedAt = trace.length;
    const coordinator = createSyncCoordinator({
      deviceId: id,
      load: readSyncState, save: writeSyncState,
      ...(guestTransferLock ? { withGuestTransferLock } : {}),
      transport: createAccountSyncTransport((url, init) => fetchFor(device, url, init)),
      applyRemote(value) { projections.push(structuredClone(value)); },
      clearRemote() { projections.push(null); },
      now: () => AT, requestId: () => `probe-${++requestId}`,
      scheduler: { setTimeout() { return () => {}; } },
    });
    const call = (name, ...args) => context.run(device, () => coordinator[name](...args));
    const client = {
      coordinator, projections, device, call,
      identify(nextUid, nextGeneration) { call('observeIdentity', { uid: nextUid, generation: nextGeneration, verified: nextUid !== null }); },
      network(online) { call('observeEnvironment', { visible: true, online }); },
      close() { coordinator.dispose(); },
      view: () => coordinator.getTaskOrder(),
      saved: (accountUid = uid) => checkpoint(device, accountUid),
      stored: () => [...device.storage.entries()],
      requests: () => trace.filter(({ request }) => request.deviceId === id),
      newRequests: () => trace.slice(openedAt).filter(({ request }) => request.deviceId === id),
    };
    clients.push(client);
    client.network(true);
    client.identify(uid, generation);
    return client;
  }

  return { addAccount, open, seedLegacy, trace, faults };
}

const scope = ({ uid, generation }) => ({ uid, generation });
const orders = (client) => client.requests().filter(({ request }) => request.taskOrder?.write);
const mutations = (client) => client.requests().filter(({ request }) => request.operations.length > 0);

async function viewAt(client, kind, revision, ids) {
  await until(() => {
    const view = client.view();
    return view.kind === kind && view.revision === revision;
  }, `device ${client.device.id} reaches ${kind} at revision ${revision}`, () => ({
    view: { ...client.view(), ids: client.view().ids?.length }, sync: client.coordinator.getStatus(),
    transportErrors: client.newRequests().filter(({ error }) => error).map(({ error }) => error),
  }));
  const view = client.view();
  if (kind === 'choice') {
    assert.deepEqual([...view.ids].sort(), [...ids].sort(), 'the unresolved projection still contains every live task exactly once');
  } else {
    assert.deepEqual(view.ids, ids, `${kind} displays the exact live sequence`);
  }
  return view;
}

function assertTaskCards(client, ids) {
  const value = client.projections.at(-1);
  assert.ok(value, 'a real account projection was published');
  assert.deepEqual(value.tasks.map(({ id }) => id).sort(), [...ids].sort(), 'every live task remains present exactly once');
}

async function observedPull(client, revision) {
  await until(() => client.newRequests().some(({ request, result }) => !request.operations.length && !request.taskOrder?.write
      && result?.taskOrder?.page?.revision === revision), `device ${client.device.id} actually reads order revision ${revision}`);
  await tick();
}

function move(client, movedId, targetId, placement, eligibleIds) {
  const view = client.view();
  return client.call('moveTaskOrder', { ...scope(view), revision: view.revision, scopeIds: eligibleIds ?? view.ids, movedId, targetId, placement });
}

function choose(client, preview, choice) {
  return client.call('chooseTaskOrder', { ...scope(client.view()), token: preview.token, revision: preview.revision, choice });
}

function restore(client, preview) {
  return client.call('restorePreviousTaskOrder', { ...scope(client.view()), token: preview.token, revision: preview.revision });
}

function submit(action) {
  return Promise.resolve(action).then(() => null, (error) => error);
}

function accept(account, ids, revision) {
  return ({ order, respond }) => {
    account.edit(ids, revision);
    return respond({ kind: 'ack', operationId: order.operationId, acceptedRevision: revision });
  };
}

function stale({ order, respond }) {
  return respond({ kind: 'stale', operationId: order.operationId });
}

test('a page gesture changes only its slots and existing, new, and reloaded peers use the same order', async (t) => {
  const world = harness(t);
  const basis = ['a', 'pinned', 'b', 'other-workspace', 'c'];
  const final = ['c', 'pinned', 'a', 'other-workspace', 'b'];
  const account = world.addAccount(basis, { records: [
    live('a'), live('pinned', 1, { pinned: true }), live('b'), live('other-workspace', 1, { workspace: 'home' }), live('c'),
  ] });
  const a = world.open('writer');
  const b = world.open('existing-peer');
  const before = await viewAt(a, 'ready', 1, basis);
  await viewAt(b, 'ready', 1, basis);
  account.expectOrder('writer', 1, ['c', 'a', 'b'], accept(account, final, 2));
  const action = submit(move(a, 'c', 'a', 'before', ['a', 'b', 'c']));
  await viewAt(a, 'ready', 2, final);
  assert.equal(await action, null);
  assert.equal(orders(a).length, 1);
  const [sent] = orders(a);
  assert.ok(sent.savedBefore.some((value) => value.includes(sent.request.taskOrder.write.operationId)), 'order command was durable before sending');
  await submit(a.call('moveTaskOrder', { ...scope(before), revision: before.revision, scopeIds: ['a', 'b', 'c'], movedId: 'a', targetId: 'c', placement: 'before' }));
  assert.equal(orders(a).length, 1, 'stale gesture cannot replace the new order');

  const refresh = submit(b.call('retry'));
  const c = world.open('new-peer');
  await viewAt(b, 'ready', 2, final);
  assert.equal(await refresh, null);
  await viewAt(c, 'ready', 2, final);
  for (const client of [a, b, c]) {
    assertTaskCards(client, basis);
    assert.equal(mutations(client).length, 0, 'account order cannot change task records');
    assert.equal(client.projections.at(-1).tasks.find(({ id }) => id === 'pinned').pinned, true);
  }
  assert.equal(orders(b).length + orders(c).length, 0, 'receiving an authoritative sequence is read-only');
  c.close();
  const reload = world.open('new-peer', UID, 2);
  const view = await viewAt(reload, 'ready', 2, final);
  await observedPull(reload, 2);
  assert.equal(view.generation, 2);
  assert.equal(view.legacyPreview, undefined, 'reloading new-format state does not relabel server placement as legacy');
  assertTaskCards(reload, basis);
});

test('fresh multipage bootstrap publishes complete membership at the restarted order revision and catches up entity changes', async (t) => {
  const world = harness(t);
  const tiles = Array.from({ length: 1002 }, (_, index) => `row-${String(index).padStart(4, '0')}`);
  const initial = [...tiles].reverse();
  const next = ['late-task', ...initial.filter((id) => id !== 'row-0001')];
  const account = world.addAccount(initial);
  const reader = world.open('multipage');
  const held = Promise.withResolvers();
  t.after(() => held.resolve());
  let drifted = false;
  account.intercept = async (request, body) => {
    if (!drifted && request.taskOrder?.read?.revision === 1 && request.taskOrder.read.offset === 500) {
      drifted = true;
      account.edit(next, 2, [deleted('row-0001', 2), live('late-task', 2, {}, 2)]);
      return { ...body, taskOrder: { version: 1, page: { revision: 2, initialized: true, ids: next.slice(0, 500), nextOffset: 500 } } };
    }
    if (drifted && request.taskOrder?.read?.revision === 2 && request.taskOrder.read.offset === 1000) await held.promise;
    return body;
  };
  await until(() => reader.requests().some(({ request }) => request.taskOrder?.read?.revision === 2 && request.taskOrder.read.offset === 1000),
    'revision drift restarts order pagination and reaches the last page', () => reader.requests().map(({ request }) => [request.cursor, request.taskOrder]));
  assert.equal(reader.view().kind === 'ready', false, 'no partial order is reported as confirmed while the final page is held');
  held.resolve();
  const result = await viewAt(reader, 'ready', 2, next);
  assert.equal(result.legacyPreview, undefined);
  assertTaskCards(reader, next);
  assert.ok(reader.requests().some(({ result }) => result?.changes?.length === 1000), 'a full entity bootstrap page was reached');
  assert.ok(reader.requests().some(({ request }) => request.cursor === 'boot-1000'), 'a second entity page was explicitly fetched');
  assert.ok(reader.requests().some(({ request }) => request.cursor?.startsWith('delta-')), 'an incremental read followed paged entity bootstrap');
  assert.equal(orders(reader).length + mutations(reader).length, 0);
  reader.close();
  const reload = world.open('multipage', UID, 2);
  await viewAt(reload, 'ready', 2, next);
  await observedPull(reload, 2);
  assertTaskCards(reload, next);
});

test('an unmarked former order is preserved before pull and is used only by explicit surviving-ID confirmation', async (t) => {
  const world = harness(t);
  const current = ['a', 'b', 'r'];
  const account = world.addAccount(current, { revision: 4 });
  account.edit(current, 4, [deleted('gone', 2), live('r', 2, {}, 2)]);
  world.seedLegacy('legacy-device', ['b', 'gone', 'a']);
  const old = world.open('legacy-device');
  const migrated = await viewAt(old, 'ready', 4, current);
  const [firstPull] = old.newRequests();
  assert.ok(firstPull && firstPull.savedBefore.some((value) => value.includes(JSON.stringify(['b', 'gone', 'a']))),
    'the former sequence was written durably before the first request could replace the old cache');
  assert.deepEqual(migrated.legacyPreview.accountIds, current);
  assert.deepEqual(migrated.legacyPreview.deviceIds.filter((id) => id === 'a' || id === 'b'), ['b', 'a']);
  assert.equal(migrated.legacyPreview.deviceIds.includes('gone'), false);
  assertTaskCards(old, current);
  assert.equal(orders(old).length + mutations(old).length, 0, 'unknown provenance cannot cause any automatic account write');
  old.close();

  const reloaded = world.open('legacy-device', UID, 2);
  const view = await viewAt(reloaded, 'ready', 4, current);
  await observedPull(reloaded, 4);
  assert.ok(view.legacyPreview, 'the previous-order preview survives after the original cache has been replaced');
  assert.deepEqual(view.legacyPreview.deviceIds.filter((id) => id === 'a' || id === 'b'), ['b', 'a']);
  const newer = ['later', ...current];
  account.edit(newer, 5, [live('later', 3, {}, 3)]);
  const refresh = submit(reloaded.call('retry'));
  const updated = await viewAt(reloaded, 'ready', 5, newer);
  assert.equal(await refresh, null);
  await submit(restore(reloaded, view.legacyPreview));
  assert.equal(orders(reloaded).length, 0, 'an obsolete previous-order preview cannot be applied');
  assert.deepEqual(reloaded.view().legacyPreview, updated.legacyPreview, 'the old candidate remains available at the new revision');

  const applied = ['later', 'b', 'a', 'r'];
  account.expectOrder('legacy-device', 5, ['b', 'a'], accept(account, applied, 6));
  const action = submit(restore(reloaded, updated.legacyPreview));
  await viewAt(reloaded, 'ready', 6, applied);
  assert.equal(await action, null);
  assert.equal(orders(reloaded).length, 1);
  assert.equal(mutations(reloaded).length, 0, 'applying the old arrangement cannot recreate a deleted task');
  assertTaskCards(reloaded, newer);
});

function storesValue(raw, expected) {
  if (raw === expected) return true;
  let value;
  try { value = JSON.parse(raw); } catch { return false; }
  function contains(part) {
    if (typeof expected === 'string' && part === expected) return true;
    if (Array.isArray(expected) && Array.isArray(part) && JSON.stringify(part) === JSON.stringify(expected)) return true;
    return part !== null && typeof part === 'object' && Object.values(part).some(contains);
  }
  return contains(value);
}

for (const resume of [false, true]) {
  test(`guest ${resume ? 'Resume' : 'transfer'} waits for the previous account order to be saved`, async (t) => {
    const world = harness(t);
    const former = ['b', 'gone', 'a'];
    const current = ['a', 'r', 'b'];
    const account = world.addAccount(current, { revision: 4 });
    account.allowEntityOnlyPull = true;
    account.edit(current, 4, [deleted('gone', 2), live('r', 2, {}, 2)]);

    const deviceId = 'guest-order-preservation';
    const stateKey = `timetag-sync-v1:${UID}`;
    const orderKey = `timetag-task-order-v1:${UID}`;
    const broken = '{"unreadableOrder":"exact original bytes",';
    const device = world.seedLegacy(deviceId, former);
    const heldTodo = { operationId: 'blocked-todo', entity: 'todo', kind: 'delete',
      entityId: 'unrelated-todo', baseRevision: 4, occurredAt: AT };
    const guest = snapshot(['guest-task']);
    const consent = { uid: UID, generation: 1, transferId: 'guest-order-consent' };
    const batchId = `${consent.transferId}-1`;
    const retainedOperation = { operationId: 'retained-guest-create', entity: 'task', kind: 'upsert',
      entityId: 'guest-task', baseRevision: null, occurredAt: AT, payload: task('guest-task') };
    const seed = { ...JSON.parse(device.storage.get(stateKey)), pending: [heldTodo],
      blockedOperationIds: [heldTodo.operationId] };
    if (resume) {
      seed.guestTransfer = { rootTransferId: consent.transferId, generation: 1, nextBatch: 0,
        batches: [{ transferId: batchId, operations: [retainedOperation] }] };
    }
    device.storage.set(stateKey, JSON.stringify(seed));
    device.storage.set(orderKey, broken);
    let refusedArchives = 0;
    device.beforeStorageWrite = (key) => {
      if (key === orderKey) {
        refusedArchives += 1;
        throw new DOMException('Synthetic order archive refusal', 'QuotaExceededError');
      }
    };

    const client = world.open(deviceId, UID, 1, { guestTransferLock: true });
    await until(() => client.view().captureError === 'account-sync-blocked' && client.coordinator.getStatus().kind === 'conflict',
      'a real archive refusal fences a loaded account with a held To-do', () => ({ view: client.view(), status: client.coordinator.getStatus() }));
    assert.ok(refusedArchives > 0, 'the test reached the refused archival write');
    assertTaskCards(client, former);
    const before = client.saved();
    const durable = JSON.parse(before);
    assert.deepEqual(durable.snapshot.tasks.map(({ id }) => id), former);
    assert.deepEqual(durable.snapshot.todos, [], 'the blocked To-do has no live record');
    assert.deepEqual(durable.pending, [heldTodo]);
    assert.deepEqual(durable.conflicts, [], 'the recordless To-do must not be confused with a conflicting guest operation');
    if (resume) assert.deepEqual(durable.guestTransfer, seed.guestTransfer, 'Resume has a real stored batch to send');
    await client.call('retry');
    assert.equal(client.requests().length, 0, 'ordinary sync is already fenced');

    const afterTransfer = [...current, 'guest-task'];
    account.expectEntity(deviceId, 'upsert', 'guest-task', null, ({ request, respond }) => {
      const [operation] = request.operations;
      if (resume) assert.deepEqual(operation, retainedOperation, 'Resume sends the original consented operation');
      assert.equal(operation.payload.title, guest.tasks[0].title);
      account.edit(afterTransfer, 5, [live('guest-task', 3, {}, 3)]);
      return { ...respond(undefined, [{ operationId: operation.operationId, entityId: operation.entityId, revision: 3 }]),
        transferId: batchId };
    }, 'task', batchId);
    const transfer = () => resume
      ? client.call('resumeGuestTransfer', guest, consent)
      : client.call('transferGuestSnapshot', guest, { ...consent, initialOnly: true });
    const blocked = await submit(transfer());
    await tick();
    assert.equal(client.requests().length, 0, 'explicit guest consent must not reach HTTP before preserving the previous account order');
    assert.equal(blocked?.code, 'UNAVAILABLE', 'archive refusal is transient and must not make Resume terminal');
    assert.equal(client.saved(), before, 'the consented action must not replace the account checkpoint or consume the saved batch');
    assert.equal(device.storage.get(orderKey), broken, 'the refused archive remains recoverable');

    delete device.beforeStorageWrite;
    assert.equal(await submit(client.call('retryTaskOrder', scope(client.view()))), null);
    await observedPull(client, 4);
    await viewAt(client, 'ready', 4, current);
    assert.ok(client.requests()[0].savedBefore.some((raw) => storesValue(raw, former)),
      'the genuine previous sequence is saved before the first request that can replace the old cache');
    assert.equal(mutations(client).length, 0, 'recovering storage cannot replay guest consent automatically');
    assert.equal(await submit(transfer()), null, 'the same explicit guest action succeeds after preservation');
    const [delivery, ...otherMutations] = mutations(client);
    assert.ok(delivery, 'an actual guest request reached the peer');
    assert.deepEqual(otherMutations, [], 'the guest action sends one batch and leaves the unrelated To-do held');
    assert.equal(delivery.result.transferId, batchId);
    assert.ok(delivery.savedBefore.some((raw) => storesValue(raw, former)));
    assertTaskCards(client, afterTransfer);
    assert.deepEqual(JSON.parse(client.saved()).pending, [heldTodo]);
    client.close();

    const reloaded = world.open(deviceId, UID, 2, { guestTransferLock: true });
    await observedPull(reloaded, 5);
    const view = await viewAt(reloaded, 'ready', 5, afterTransfer);
    assertTaskCards(reloaded, afterTransfer);
    assert.deepEqual(view.legacyPreview?.accountIds, afterTransfer);
    assert.deepEqual(view.legacyPreview?.deviceIds, ['b', 'r', 'a', 'guest-task'],
      'the earlier surviving relative order remains available for voluntary review after reload');
    assert.equal(mutations(reloaded).length, 1, 'reloading never uploads another guest operation');
    assert.equal(orders(reloaded).length, 0, 'saving and viewing previous order never changes account order');
  });
}

test('malformed order storage preserves the prior arrangement while ordinary account sync recovers', async (t) => {
  const world = harness(t);
  const former = ['b', 'gone', 'a'];
  const current = ['a', 'r', 'b'];
  const account = world.addAccount(current, { revision: 4 });
  account.edit(current, 4, [deleted('gone', 2), live('r', 2, {}, 2)]);
  const otherUid = 'order-recovery-other';
  world.addAccount(['a', 'b'], { uid: otherUid, revision: 8, records: [
    live('a', 1, { title: 'Other a' }), live('b', 1, { title: 'Other b' }),
  ] });

  const deviceId = 'corrupt-order-returning';
  const device = world.seedLegacy(deviceId, former);
  const stateKey = `timetag-sync-v1:${UID}`;
  const orderKey = `timetag-task-order-v1:${UID}`;
  const broken = '{"orderRecoveryFixture":"exact unreadable bytes",';
  const seeded = JSON.parse(device.storage.get(stateKey));
  const edited = { ...seeded.snapshot.tasks.at(-1), title: 'Retained ordinary edit' };
  seeded.snapshot.tasks[seeded.snapshot.tasks.length - 1] = edited;
  const { reminders, ...payload } = edited;
  const pending = { operationId: 'saved-before-order-recovery', entity: 'task', kind: 'upsert',
    entityId: 'a', baseRevision: 1, occurredAt: AT, payload };
  seeded.pending.push(pending);
  device.storage.set(stateKey, JSON.stringify(seeded));
  device.storage.set(orderKey, broken);
  account.expectEntity(deviceId, 'upsert', 'a', 1, ({ request, respond }) => {
    assert.deepEqual(request.operations, [pending], 'the original durable entity operation is sent intact');
    account.edit(current, 4, [live('a', 3, { title: edited.title })]);
    return respond(undefined, [{ operationId: pending.operationId, entityId: 'a', revision: 3 }]);
  });

  const orderReplacements = [];
  const entityReplacements = [];
  device.beforeStorageWrite = (key, value) => {
    if (key === orderKey && device.storage.get(key) === broken && value !== broken) {
      orderReplacements.push([...device.storage].filter(([storedKey]) => storedKey !== orderKey).map(([, raw]) => raw).concat(value));
    }
    if (key === stateKey && JSON.stringify(JSON.parse(value)?.snapshot.tasks.map(({ id }) => id)) !== JSON.stringify(former)) {
      entityReplacements.push([...device.storage].filter(([storedKey]) => storedKey !== stateKey).map(([, raw]) => raw).concat(value));
    }
  };

  const first = world.open(deviceId);
  await until(() => first.coordinator.getDurableState()?.uid === UID,
    'the independently valid returning-account cache loads before recovery', first.coordinator.getStatus);
  await until(() => first.newRequests().some(({ result }) => result?.changes?.some(({ entityId }) => entityId === 'r')),
    'ordinary account sync receives a server-only task despite malformed order storage',
    () => ({ sync: first.coordinator.getStatus(), order: first.view().kind, requests: first.newRequests().length }));
  const recovered = await viewAt(first, 'ready', 4, current);
  await until(() => JSON.parse(first.saved()).pending.length === 0 && first.coordinator.getConfirmedTaskRevision(UID, 'a') === 3,
    'the original ordinary edit is acknowledged and cleared durably', first.coordinator.getStatus);
  assertTaskCards(first, current);
  assert.equal(first.projections.at(-1).tasks.find(({ id }) => id === 'a').title, edited.title);
  assert.equal(mutations(first).length, 1);
  assert.equal(orders(first).length, 0);
  assert.deepEqual(recovered.legacyPreview?.deviceIds, ['b', 'r', 'a']);
  assert.deepEqual(recovered.legacyPreview?.accountIds, current);
  assert.ok(entityReplacements.length > 0 && entityReplacements[0].some((raw) => storesValue(raw, former)),
    'the prior sequence is durable when sync first replaces the original task snapshot');
  if (orderReplacements.length) {
    assert.ok(orderReplacements[0].some((raw) => storesValue(raw, broken)),
      'replacing the unreadable key retains its exact original value');
  }
  const ownerStorage = first.stored();
  assert.ok(ownerStorage.some(([, raw]) => storesValue(raw, broken)), 'the exact unreadable bytes remain recoverable');
  first.close();

  const other = world.open(deviceId, otherUid, 2);
  const otherView = await viewAt(other, 'ready', 8, ['a', 'b']);
  await observedPull(other, 8);
  assert.equal(otherView.legacyPreview, undefined);
  assert.deepEqual(other.projections.at(-1).tasks.map(({ title }) => title).sort(), ['Other a', 'Other b']);
  assert.ok(other.newRequests().every(({ request }) => request.expectedUid === otherUid
    && !request.operations.length && !request.taskOrder?.write && !JSON.stringify(request).includes('exact unreadable bytes')));
  assert.deepEqual(other.stored().filter(([key]) => ownerStorage.some(([ownerKey]) => key === ownerKey)), ownerStorage,
    'syncing another UID preserves every existing owner storage entry');
  other.close();

  const reopened = world.open(deviceId, UID, 3);
  const restored = await viewAt(reopened, 'ready', 4, current);
  await observedPull(reopened, 4);
  assertTaskCards(reopened, current);
  assert.deepEqual(restored.legacyPreview?.deviceIds, ['b', 'r', 'a']);
  assert.deepEqual(restored.legacyPreview?.accountIds, current);
  assert.ok(reopened.stored().some(([, raw]) => storesValue(raw, broken)), 'reload preserves the unreadable preimage');
  assert.equal(mutations(reopened).length, 1, 'a matching ACK releases the original entity operation exactly once');
  assert.equal(orders(reopened).length, 0, 'viewing the previous order never turns it into an order write');
  assert.ok(world.trace.every(({ request }) => !JSON.stringify(request).includes('exact unreadable bytes')),
    'unreadable recovery data remains on the device');
});

for (const [description, hasBaseline] of [['an empty account cache', true], ['no account cache', false]]) {
  test(`malformed order recovery with ${description} never offers downloaded IDs as previous order`, async (t) => {
    const world = harness(t);
    const initial = hasBaseline ? [] : ['b', 'a'];
    const account = world.addAccount(initial);
    account.allowEntityOnlyPull = true;
    const deviceId = 'corrupt-order-without-prior';
    const stateKey = `timetag-sync-v1:${UID}`;
    const orderKey = `timetag-task-order-v1:${UID}`;
    const broken = '{"orderFixture":"unreadable order without prior IDs",';
    const device = world.seedLegacy(deviceId, []);
    if (!hasBaseline) device.storage.delete(stateKey);
    device.storage.set(orderKey, broken);
    device.beforeStorageWrite = (key, value) => {
      if (key === orderKey && device.storage.get(key) === broken && value !== broken) {
        assert.ok([...device.storage].some(([name, raw]) => name !== orderKey && storesValue(raw, broken))
          || (value !== null && storesValue(value, broken)), 'the exact damaged bytes are retained before replacing the primary key');
      }
    };

    async function assertRecovered(client, revision, ids) {
      await until(() => client.newRequests().some(({ result }) => result?.taskOrder?.page?.revision === revision),
        `an ordinary pull reaches the account at order revision ${revision}`,
        () => ({ sync: client.coordinator.getStatus(), order: client.view(), requests: client.newRequests().length,
          entityReplies: client.newRequests().filter(({ result }) => Array.isArray(result?.changes)).length }));
      const view = await viewAt(client, 'ready', revision, ids);
      assertTaskCards(client, ids);
      assert.equal(view.legacyPreview, undefined, 'downloaded task order cannot become a previous-order preview');
      assert.ok(client.stored().some(([, raw]) => storesValue(raw, broken)), 'the exact malformed preimage remains recoverable');
      assert.equal(orders(client).length + mutations(client).length, 0, 'recovery only reads the account');
    }

    const first = world.open(deviceId);
    if (hasBaseline) {
      await assertRecovered(first, 1, initial);
    } else {
      await until(() => first.projections.at(-1)?.tasks.length === initial.length && first.coordinator.getStatus().kind === 'idle',
        'ordinary bootstrap publishes the first account tasks', first.coordinator.getStatus);
      assertTaskCards(first, initial);
      const bootstrap = first.newRequests().find(({ request }) => request.cursor === null);
      assert.deepEqual(bootstrap?.result?.changes.map(({ entityId }) => entityId), ['a', 'b']);
      assert.equal(first.view().legacyPreview, undefined);
    }
    const current = ['c', 'b', 'a'];
    const additions = (hasBaseline ? ['a', 'b', 'c'] : ['c']).map((id) => live(id, 2, {}, 2));
    account.edit(current, 2, additions);
    const retryAt = first.requests().length;
    account.intercept = (request, response) => {
      if (request.cursor === null) return response;
      account.intercept = undefined;
      return json({ code: 'RESYNC_REQUIRED', retryable: false }, 409);
    };
    assert.equal(await submit(first.call('retryTaskOrder', scope(first.view()))), null);
    await observedPull(first, 2);
    const retried = first.requests().slice(retryAt);
    assert.ok(retried.some(({ result }) => result?.status === 409), 'Retry receives a resync requirement from the server');
    const resync = retried.find(({ request, result }) => request.cursor === null && result?.taskOrder?.page?.revision === 2);
    assert.ok(resync, 'Retry reaches a new full bootstrap');
    assert.deepEqual(resync.result.changes.map(({ entityId }) => entityId), ['a', 'b', 'c'], 'bootstrap delivers a different sequence from account order');
    await assertRecovered(first, 2, current);
    first.close();

    const reopened = world.open(deviceId, UID, 2);
    await assertRecovered(reopened, 2, current);
  });
}

for (const [description, binding] of [
  ['foreign account', { uid: 'unrelated-order-owner' }],
  ['future version', { version: 2 }],
]) {
  test(`preserving a ${description} order envelope allows ordinary sync while leaving its bytes intact`, async (t) => {
    const world = harness(t);
    const former = ['b', 'a'];
    const current = ['a', 'b', 'r'];
    const account = world.addAccount(current, { orderOptIn: false });
    account.edit(current, 2, [live('r', 2, {}, 2)]);
    const deviceId = 'protected-order-returning';
    const device = world.seedLegacy(deviceId, former);
    const key = `timetag-task-order-v1:${UID}`;
    const protectedRaw = JSON.stringify({ version: 1, uid: UID, deviceId, legacyCandidate: ['foreign-only'],
      account: { revision: 73, initialized: true, ids: ['foreign-only'] }, queue: [], ...binding });
    device.storage.set(key, protectedRaw);
    device.beforeStorageWrite = (name, value) => {
      if (name === key) assert.equal(value, protectedRaw, 'the incompatible envelope cannot be overwritten');
    };

    const client = world.open(deviceId);
    await until(() => client.coordinator.getDurableState()?.uid === UID, 'the returning cache loads', client.coordinator.getStatus);
    await until(() => client.newRequests().some(({ result }) => result?.changes?.some(({ entityId }) => entityId === 'r')),
      'the incompatible envelope does not prevent an ordinary entity response', client.coordinator.getStatus);
    await until(() => client.projections.at(-1)?.tasks.some(({ id }) => id === 'r')
      && client.coordinator.getStatus().kind === 'idle', 'the peer task is projected and ordinary sync settles', client.coordinator.getStatus);
    assertTaskCards(client, current);
    assert.equal(device.storage.get(key), protectedRaw);
    assert.ok(client.stored().some(([name, raw]) => name !== key && storesValue(raw, former)),
      'the actual prior arrangement is preserved independently of the incompatible envelope');
    assert.equal(client.view().legacyPreview, undefined, 'the incompatible order cannot become a recovery choice');
    assert.notEqual(client.view().revision, 73);
    assert.ok(client.newRequests().every(({ request }) => request.expectedUid === UID && request.taskOrder === undefined
      && request.operations.length === 0), 'these requests carry no order data or writes');
    client.close();

    const reopened = world.open(deviceId, UID, 2);
    await until(() => reopened.newRequests().some(({ result }) => result?.expectedUid === UID),
      'reload reopens ordinary sync for the same account', reopened.coordinator.getStatus);
    assertTaskCards(reopened, current);
    assert.equal(device.storage.get(key), protectedRaw);
    assert.notEqual(reopened.view().revision, 73);
    assert.equal(orders(reopened).length, 0);
  });
}

test('a damaged saved comparison order does not block ordinary sync after reopening', async (t) => {
  const world = harness(t);
  const former = ['b', 'a'];
  const current = ['a', 'b', 'r'];
  const account = world.addAccount(current, { orderOptIn: false });
  account.edit(current, 2, [live('r', 2, {}, 2)]);
  const deviceId = 'damaged-comparison-order';
  const device = world.seedLegacy(deviceId, former);
  const orderKey = `timetag-task-order-v1:${UID}`;
  const foreign = JSON.stringify({ version: 1, uid: 'unrelated-order-owner', deviceId, legacyCandidate: ['foreign-only'],
    account: { revision: 73, initialized: true, ids: ['foreign-only'] }, queue: [] });
  device.storage.set(orderKey, foreign);
  device.beforeStorageWrite = (key, value) => {
    if (key === orderKey) assert.equal(value, foreign, 'the foreign order stays untouched');
  };

  const first = world.open(deviceId);
  await until(() => first.projections.at(-1)?.tasks.some(({ id }) => id === 'r')
    && first.coordinator.getStatus().kind === 'idle', 'the initial entity pull settles', first.coordinator.getStatus);
  assertTaskCards(first, current);
  const savedComparison = first.stored().find(([key, raw]) => key !== orderKey && storesValue(raw, former));
  assert.ok(savedComparison, 'the client saves its previous sequence separately from the foreign order');
  first.close();

  const damaged = '{"savedComparison":"unreadable text",';
  device.storage.set(savedComparison[0], damaged);
  account.edit([...current, 'later'], 3, [live('later', 3, {}, 3)]);

  const reopened = world.open(deviceId, UID, 2);
  await until(() => reopened.coordinator.getDurableState()?.uid === UID,
    'the returning entity cache loads', reopened.coordinator.getStatus);
  await until(() => reopened.newRequests().some(({ request, result }) => request.taskOrder === undefined
    && request.operations.length === 0 && result?.changes?.some(({ entityId }) => entityId === 'later')),
    'an ordinary pull receives a task created after the saved comparison was damaged',
    () => ({ sync: reopened.coordinator.getStatus(), order: reopened.view().kind, requests: reopened.newRequests().length }));
  await until(() => reopened.projections.at(-1)?.tasks.some(({ id }) => id === 'later')
    && reopened.coordinator.getStatus().kind === 'idle', 'the new peer task is projected and sync settles', reopened.coordinator.getStatus);
  assertTaskCards(reopened, [...current, 'later']);
  assert.equal(device.storage.get(orderKey), foreign);
  assert.ok(reopened.stored().some(([, raw]) => storesValue(raw, damaged)), 'the exact damaged text remains recoverable');
  assert.equal(orders(reopened).length, 0, 'the unreadable comparison never implies an order write');
  reopened.close();

  const accountOrder = ['later', 'r', 'a', 'b'];
  account.edit(accountOrder, 4);
  account.orderOptIn = true;
  delete device.beforeStorageWrite;
  device.storage.delete(orderKey);
  const lifted = world.open(deviceId, UID, 3);
  await observedPull(lifted, 4);
  const liftedView = await viewAt(lifted, 'ready', 4, accountOrder);
  assertTaskCards(lifted, accountOrder);
  assert.equal(liftedView.legacyPreview, undefined, 'lifting isolation cannot invent a replacement for a lost prior sequence');
  assert.ok(lifted.stored().some(([, raw]) => storesValue(raw, damaged)), 'lifting isolation retains the exact damaged text');
  assert.equal(orders(lifted).length + mutations(lifted).length, 0, 'lifting isolation only reads the account');
});

test('a large explicitly approved previous order replays from part zero and applies only the complete command', async (t) => {
  const world = harness(t);
  const current = Array.from({ length: 502 }, (_, index) => `restore-${String(index).padStart(3, '0')}`);
  const previous = [...current].reverse();
  const account = world.addAccount(current, { revision: 7 });
  world.seedLegacy('large-restore', previous);
  const client = world.open('large-restore');
  const view = await viewAt(client, 'ready', 7, current);
  assert.deepEqual(view.legacyPreview.deviceIds, previous);
  assert.equal(orders(client).length, 0);

  let first;
  account.expectOrder('large-restore', 7, previous.slice(0, 500), ({ order }) => {
    assert.deepEqual([order.part, order.parts], [0, 2]);
    first = order;
    return { disconnect: true };
  });
  const attempt = submit(restore(client, view.legacyPreview));
  await until(() => orders(client).at(-1)?.result?.disconnect === true, 'the first multipart acknowledgement is ambiguous');
  await until(() => ['offline', 'pending', 'unavailable'].includes(client.view().kind), 'the incomplete command remains recoverable', client.view);
  await attempt;
  client.close();

  account.expectOrder('large-restore', 7, previous.slice(0, 500), ({ order, respond }) => {
    assert.deepEqual(order, first, 'recovery restarts at the identical staged part zero');
    return respond({ kind: 'staged', operationId: order.operationId, part: 0 });
  });
  const heldLast = Promise.withResolvers();
  t.after(() => heldLast.resolve());
  account.expectOrder('large-restore', 7, previous.slice(500), async ({ order, respond }) => {
    assert.deepEqual([order.operationId, order.part, order.parts], [first.operationId, 1, 2]);
    await heldLast.promise;
    return accept(account, previous, 8)({ order, respond });
  });
  const reload = world.open('large-restore', UID, 2);
  await until(() => reload.newRequests().some(({ request }) => request.taskOrder?.write?.part === 1),
    'the final multipart command reaches transport',
    () => ({ kind: reload.view().kind, wire: reload.newRequests().map(({ request, result, error }) => ({
      read: request.taskOrder?.read, part: request.taskOrder?.write?.part, receipt: result?.taskOrder?.write, error,
    })) }));
  assert.equal(reload.view().revision, 7, 'staged receipt cannot establish a new committed revision');
  assert.notEqual(reload.view().kind, 'ready', 'the client does not report a staged write as settled');
  heldLast.resolve();
  await viewAt(reload, 'ready', 8, previous);
  assertTaskCards(reload, current);
  assert.equal(orders(reload).length, 3);
  assert.equal(mutations(reload).length, 0);
});

for (const equal of [true, false]) {
  test(`concurrent first initialization preserves a durable gesture when common IDs ${equal ? 'agree' : 'differ'}`, async (t) => {
    const world = harness(t);
    const initial = ['a', 'b', 'l'];
    const account = world.addAccount(initial, { revision: 0, initialized: false });
    const local = world.open('initial-local');
    const seed = world.open('initial-peer');
    const base = (await viewAt(local, 'ready', 0, initial)).revision;
    await viewAt(seed, 'ready', 0, initial);
    local.network(false);
    const savedGesture = submit(move(local, 'b', 'a', 'before'));
    await until(() => local.view().ids?.join() === 'b,a,l', 'a real explicit gesture updates the offline projection', local.view);
    assert.equal(await savedGesture, null);
    local.close();

    const acceptedIds = equal ? ['b', 'a', 'l'] : ['l', 'a', 'b'];
    account.expectOrder('initial-peer', base, acceptedIds, accept(account, acceptedIds, 1));
    const peerAction = submit(equal ? move(seed, 'b', 'a', 'before') : move(seed, 'l', 'a', 'before'));
    await viewAt(seed, 'ready', 1, acceptedIds);
    assert.equal(await peerAction, null);
    const remote = equal ? ['b', 'a', 'r'] : ['a', 'b', 'r'];
    account.edit(remote, 2, [deleted('l', 2), live('r', 2, {}, 2)]);

    // The resumed old CAS may be sent before a fresh pull. Its stale reply
    // presents exactly the initialized server order. An equality result must
    // not create a new write or a choice in either transport sequence.
    account.allowedWrite = { device: 'initial-local', type: 'order', expectedRevision: 0, idsInOrder: ['b', 'a', 'l'], answer: stale };
    const reload = world.open('initial-local', UID, 2);
    if (equal) {
      await viewAt(reload, 'ready', 2, remote);
      assertTaskCards(reload, remote);
      assert.ok(orders(reload).every(({ request }) => request.taskOrder.write.expectedRevision === 0));
      return;
    }

    const pending = await viewAt(reload, 'choice', 2, remote);
    assert.deepEqual(pending.choice.accountIds, remote);
    assert.deepEqual(pending.choice.deviceIds, ['b', 'a', 'r']);
    assertTaskCards(reload, remote);
    assert.equal(mutations(reload).length, 0);
    reload.close();
    const revisit = world.open('initial-local', UID, 3);
    const again = await viewAt(revisit, 'choice', 2, remote);
    assert.deepEqual(again.choice.accountIds, pending.choice.accountIds);
    assert.deepEqual(again.choice.deviceIds, pending.choice.deviceIds);
    account.allowedWrite = { device: 'initial-local', type: 'order', expectedRevision: 2, idsInOrder: ['a', 'b'], answer: accept(account, remote, 2) };
    const chosen = await submit(choose(revisit, again.choice, 'account'));
    assert.equal(chosen, null);
    await viewAt(revisit, 'ready', 2, remote);
    revisit.close();
    const settledReload = world.open('initial-local', UID, 4);
    await viewAt(settledReload, 'ready', 2, remote);
    await observedPull(settledReload, 2);
    assertTaskCards(settledReload, remote);
  });
}

test('matching common order does not discard a separately saved local creation or a new peer task', async (t) => {
  const world = harness(t);
  const account = world.addAccount(['a', 'b'], { revision: 0, initialized: false });
  const device = world.open('local-member');
  const initial = await viewAt(device, 'ready', 0, ['a', 'b']);
  device.network(false);
  const before = device.projections.at(-1);
  device.call('observeLocalSnapshot', { ...before, tasks: [...before.tasks, task('l')] }, 'local', { previous: before });
  await until(() => device.saved()?.includes('"entityId":"l"'), 'the device-only task creation reaches the durable entity outbox');
  const gesture = submit(device.call('moveTaskOrder', {
    ...scope(initial), revision: initial.revision, scopeIds: ['a', 'b', 'l'], movedId: 'b', targetId: 'a', placement: 'before',
  }));
  assert.equal(await gesture, null);
  assert.deepEqual(device.view().ids, ['b', 'a', 'l']);
  device.close();

  account.edit(['b', 'a', 'r'], 1, [live('r', 2, {}, 2)]);
  account.expectEntity('local-member', 'upsert', 'l', null, ({ request, respond }) => {
    account.edit(['l', 'b', 'a', 'r'], 2, [live('l', 2, {}, 2)]);
    return respond(undefined, [{ operationId: request.operations[0].operationId, entityId: 'l', revision: 2 }]);
  });
  const stored = world.open('local-member', UID, 2);
  const transitions = [];
  t.after(stored.coordinator.subscribe(() => transitions.push(stored.view().kind)));
  await viewAt(stored, 'ready', 2, ['l', 'b', 'a', 'r']);
  assertTaskCards(stored, ['a', 'b', 'l', 'r']);
  assert.ok(transitions.includes('ready'));
  assert.equal(transitions.includes('choice'), false);
  assert.equal(mutations(stored).length, 1);
  assert.equal(orders(stored).length, 0, 'a membership difference alone cannot turn equivalent common order into another reorder');
});

for (const peerIds of [['b', 'a'], ['b', 'c', 'a']]) {
  const needsChoice = peerIds.includes('c');
  test(`a move across a new local task survives first account initialization ${needsChoice ? 'through an explicit choice' : 'when common order agrees'}`, async (t) => {
    const world = harness(t);
    const original = needsChoice ? ['a', 'b', 'c'] : ['a', 'b'];
    const desired = ['b', 'l', ...original.filter((id) => id !== 'b')];
    const account = world.addAccount(original, { revision: 0, initialized: false });
    const writer = world.open('new-task-device');
    const peer = world.open('initializing-peer');
    const initial = await viewAt(writer, 'ready', 0, original);
    await viewAt(peer, 'ready', 0, original);
    writer.network(false);
    const before = writer.projections.at(-1);
    writer.call('observeLocalSnapshot', { ...before, tasks: [task('l'), ...before.tasks] }, 'local', { previous: before });
    await until(() => JSON.parse(writer.saved()).pending.some(({ entityId }) => entityId === 'l'), 'the local creation is durable');
    assert.equal(await submit(writer.call('moveTaskOrder', {
      ...scope(initial), revision: initial.revision, scopeIds: ['l', ...original], movedId: 'b', targetId: 'l', placement: 'before',
    })), null);
    assert.deepEqual(writer.view().ids, desired, 'the offline gesture explicitly crosses the new task');
    assert.equal(orders(writer).length + mutations(writer).length, 0);
    writer.close();

    account.expectOrder('initializing-peer', 0, peerIds, accept(account, peerIds, 1));
    assert.equal(await submit(needsChoice ? move(peer, 'a', 'c', 'after') : move(peer, 'b', 'a', 'before')), null);
    await viewAt(peer, 'ready', 1, peerIds);

    const afterCreation = ['l', ...peerIds];
    account.expectEntity('new-task-device', 'upsert', 'l', null, ({ request, respond }) => {
      account.edit(afterCreation, 2, [live('l', 2, {}, 2)]);
      return respond(undefined, [{ operationId: request.operations[0].operationId, entityId: 'l', revision: 2 }]);
    });
    if (!needsChoice) {
      account.expectOrder('new-task-device', 2, [desired, ['b', 'l']], accept(account, desired, 3));
    }
    const resumed = world.open('new-task-device', UID, 2);
    const transitions = [];
    t.after(resumed.coordinator.subscribe(() => transitions.push(resumed.view().kind)));
    await until(() => mutations(resumed).some(({ result }) => result?.acknowledgements?.some(({ entityId }) => entityId === 'l')),
      'the peer-confirmed creation is inserted at its default account position');
    if (needsChoice) {
      const { choice } = await viewAt(resumed, 'choice', 2, afterCreation);
      assert.deepEqual(choice.accountIds, afterCreation);
      assert.deepEqual(choice.deviceIds, desired, 'choosing the device must still honor the move across the newly acknowledged task');
      assertTaskCards(resumed, desired);
      assert.equal(orders(resumed).length, 0, 'the divergent common IDs require explicit selection');
      account.expectOrder('new-task-device', 2, desired, accept(account, desired, 3));
      assert.equal(await submit(choose(resumed, choice, 'device')), null);
    }
    await viewAt(resumed, 'ready', 3, desired);
    if (!needsChoice) assert.equal(transitions.includes('choice'), false, 'the default insertion cannot create a conflict');
    assert.equal(orders(resumed).length, 1);
    assert.deepEqual(mutations(resumed).flatMap(({ request }) => request.operations.map(({ entity, entityId }) => [entity, entityId])), [['task', 'l']]);
    await peer.call('retry');
    await viewAt(peer, 'ready', 3, desired);
    assertTaskCards(resumed, desired);
    assertTaskCards(peer, desired);
  });
}

test('first initialization detects a different relative order even when the pair crossed by the local gesture agrees', async (t) => {
  const world = harness(t);
  const original = ['a', 'b', 'c'];
  const account = world.addAccount(original, { revision: 0, initialized: false });
  const local = world.open('local-first-choice');
  const peer = world.open('peer-first-choice');
  await viewAt(local, 'ready', 0, original);
  await viewAt(peer, 'ready', 0, original);
  local.network(false);
  assert.equal(await submit(move(local, 'b', 'a', 'before')), null);
  assert.deepEqual(local.view().ids, ['b', 'a', 'c']);
  local.close();

  const peerIds = ['b', 'c', 'a'];
  account.expectOrder('peer-first-choice', 0, peerIds, accept(account, peerIds, 1));
  assert.equal(await submit(move(peer, 'a', 'c', 'after')), null);
  await viewAt(peer, 'ready', 1, peerIds);
  const resumed = world.open('local-first-choice', UID, 2);
  const view = await viewAt(resumed, 'choice', 1, peerIds);
  assert.deepEqual(view.choice.accountIds, ['b', 'c', 'a']);
  assert.deepEqual(view.choice.deviceIds, ['b', 'a', 'c']);
  assertTaskCards(resumed, original);
  assert.equal(orders(resumed).length + mutations(resumed).length, 0, 'genuine first-order divergence requires an explicit choice');

  account.expectOrder('local-first-choice', 1, [['a', 'c'], ['b', 'a', 'c']], accept(account, ['b', 'a', 'c'], 2));
  assert.equal(await submit(choose(resumed, view.choice, 'device')), null);
  await viewAt(resumed, 'ready', 2, ['b', 'a', 'c']);
  assertTaskCards(resumed, original);
});

test('disjoint offline gestures converge to B,A,D,C without a choice and keep whole membership', async (t) => {
  const world = harness(t);
  const original = ['a', 'b', 'c', 'd'];
  const first = ['b', 'a', 'c', 'd'];
  const final = ['b', 'a', 'd', 'c'];
  const account = world.addAccount(original);
  const a = world.open('move-b');
  const b = world.open('move-d');
  await viewAt(a, 'ready', 1, original);
  await viewAt(b, 'ready', 1, original);
  a.network(false);
  b.network(false);
  assert.equal(await submit(move(a, 'b', 'a', 'before', ['a', 'b'])), null);
  assert.equal(await submit(move(b, 'd', 'c', 'before', ['c', 'd'])), null);
  assert.deepEqual(a.view().ids, first);
  assert.deepEqual(b.view().ids, ['a', 'b', 'd', 'c']);
  assert.equal(orders(a).length + orders(b).length, 0);

  account.expectOrder('move-b', 1, ['b', 'a'], accept(account, first, 2));
  a.network(true);
  await viewAt(a, 'ready', 2, first);
  account.allowedWrite = { device: 'move-d', type: 'order', expectedRevision: 1, idsInOrder: ['d', 'c'], answer: stale };
  account.expectOrder('move-d', 2, ['d', 'c'], accept(account, final, 3));
  const states = [];
  t.after(b.coordinator.subscribe(() => states.push(b.view().kind)));
  b.network(true);
  await viewAt(b, 'ready', 3, final);
  const sent = orders(b);
  assert.ok(sent.length >= 1, 'the second independent gesture reaches the wire');
  assert.equal(sent.at(-1).request.taskOrder.write.expectedRevision, 2);
  if (sent.length === 2) {
    assert.notEqual(sent[0].request.taskOrder.write.operationId, sent[1].request.taskOrder.write.operationId, 'a factual stale reply permits a replacement CAS, not mutation of the old command');
  }
  assert.ok(states.includes('ready'));
  assert.equal(states.includes('choice'), false);
  const refresh = submit(a.call('retry'));
  await viewAt(a, 'ready', 3, final);
  assert.equal(await refresh, null);
  assertTaskCards(a, original);
  assertTaskCards(b, original);
  assert.equal(mutations(a).length + mutations(b).length, 0);
});

test('opposing offline moves wait for selection and reject an old choice after account advancement', async (t) => {
  const world = harness(t);
  const original = ['a', 'b', 'c'];
  const remote = ['b', 'a', 'c'];
  const account = world.addAccount(original);
  const one = world.open('first-move');
  const two = world.open('opposing-move');
  await viewAt(one, 'ready', 1, original);
  await viewAt(two, 'ready', 1, original);
  two.network(false);
  assert.equal(await submit(move(two, 'b', 'c', 'after')), null);
  assert.deepEqual(two.view().ids, ['a', 'c', 'b']);
  account.expectOrder('first-move', 1, remote, accept(account, remote, 2));
  assert.equal(await submit(move(one, 'b', 'a', 'before')), null);
  await viewAt(one, 'ready', 2, remote);
  account.allowedWrite = { device: 'opposing-move', type: 'order', expectedRevision: 1, idsInOrder: ['a', 'c', 'b'], answer: stale };
  two.network(true);
  const conflict = await viewAt(two, 'choice', 2, remote);
  assert.deepEqual(conflict.choice.accountIds, remote);
  assert.deepEqual(conflict.choice.deviceIds, ['a', 'c', 'b']);
  assertTaskCards(two, original);
  two.close();

  const reopened = world.open('opposing-move', UID, 2);
  const prior = await viewAt(reopened, 'choice', 2, remote);
  assert.deepEqual(prior.choice.deviceIds, ['a', 'c', 'b'], 'the competing intention survived real storage and rehydration');
  const advanced = ['new', ...remote];
  account.edit(advanced, 3, [live('new', 2, {}, 2)]);
  const refresh = submit(reopened.call('retry'));
  const current = await viewAt(reopened, 'choice', 3, advanced);
  assert.equal(await refresh, null);
  assert.deepEqual(current.choice.accountIds, advanced);
  assert.deepEqual(current.choice.deviceIds, ['new', 'a', 'c', 'b']);
  const count = orders(reopened).length;
  await submit(choose(reopened, prior.choice, 'device'));
  await tick();
  assert.equal(orders(reopened).length, count, 'a decision drawn against the older revision cannot be delivered');
  await viewAt(reopened, 'choice', 3, advanced);
  account.expectOrder('opposing-move', 3, [['a', 'c', 'b'], ['new', 'a', 'c', 'b']], accept(account, ['new', 'a', 'c', 'b'], 4));
  assert.equal(await submit(choose(reopened, current.choice, 'device')), null);
  await viewAt(reopened, 'ready', 4, ['new', 'a', 'c', 'b']);
  const convergence = submit(one.call('retry'));
  await viewAt(one, 'ready', 4, ['new', 'a', 'c', 'b']);
  assert.equal(await convergence, null);
  assertTaskCards(one, advanced);
  assertTaskCards(reopened, advanced);
  assert.equal(mutations(reopened).length, 0);
});

test('a lost order ACK replays the identical durable command after account switch and reload', async (t) => {
  const world = harness(t);
  const account = world.addAccount(['a', 'b', 'c']);
  const otherUid = 'separate-account';
  world.addAccount(['private-other'], { uid: otherUid });
  const client = world.open('portable');
  const originalView = await viewAt(client, 'ready', 1, ['a', 'b', 'c']);
  const moved = ['b', 'a', 'c'];
  account.expectOrder('portable', 1, moved, () => {
    account.edit(moved, 2);
    return { disconnect: true };
  });
  const action = submit(move(client, 'b', 'a', 'before'));
  await until(() => orders(client).at(-1)?.result?.disconnect === true, 'the server applied the order and the response was lost');
  const [first] = orders(client);
  const command = first.request.taskOrder.write;
  assert.ok(first.savedBefore.some((value) => value.includes(command.operationId)), 'a transport-attempted command already existed in durable storage');
  await until(() => ['offline', 'pending', 'unavailable'].includes(client.view().kind) && client.view().revision === 1,
    'no ACK means revision 2 is unconfirmed on the writer', client.view);
  await action;

  client.identify(otherUid, 2);
  const other = await viewAt(client, 'ready', 1, ['private-other']);
  assert.equal(other.uid, otherUid);
  assertTaskCards(client, ['private-other']);
  await submit(client.call('moveTaskOrder', {
    ...scope(originalView), revision: originalView.revision, scopeIds: originalView.ids, movedId: 'b', targetId: 'a', placement: 'before',
  }));
  await viewAt(client, 'ready', 1, ['private-other']);
  const otherTraffic = client.requests().filter(({ request }) => request.expectedUid === otherUid);
  assert.ok(otherTraffic.length > 0);
  assert.ok(otherTraffic.every(({ request }) => !request.taskOrder?.write && !request.operations.length));
  client.close();

  const later = ['c', 'b', 'a'];
  account.edit(later, 3);
  account.expectOrder('portable', 1, moved, ({ order, respond }) => {
    assert.deepEqual(order, command, 'an uncertain operation must replay its original immutable ID and bytes');
    return respond({ kind: 'ack', operationId: order.operationId, acceptedRevision: 2 });
  });
  const reload = world.open('portable', UID, 3);
  const final = await viewAt(reload, 'ready', 3, later);
  assert.equal(final.uid, UID);
  assert.equal(final.generation, 3);
  assertTaskCards(reload, later);
  assert.equal(orders(reload).length, 2);
  assert.equal(mutations(reload).length, 0);
  const refresh = submit(reload.call('retry'));
  await until(() => reload.requests().at(-1)?.result?.taskOrder?.page?.revision === 3, 'the current server page is observed on refresh');
  assert.equal(await refresh, null);
  assert.equal(orders(reload).length, 2, 'a settled historical command never comes back');
});

test('an ACK for a different operation cannot settle the actual durable order command', async (t) => {
  const world = harness(t);
  const base = ['a', 'b', 'c'];
  const wanted = ['b', 'a', 'c'];
  const account = world.addAccount(base);
  const client = world.open('receipt-check');
  await viewAt(client, 'ready', 1, base);
  account.expectOrder('receipt-check', 1, wanted, ({ respond }) => {
    account.edit(wanted, 2);
    return respond({ kind: 'ack', operationId: 'unrelated-receipt', acceptedRevision: 2 });
  });
  assert.equal(await submit(move(client, 'b', 'a', 'before')), null);
  await until(() => client.view().kind === 'unavailable' && client.view().revision === 1, 'unrelated receipt did not confirm the client command', client.view);
  const [first] = orders(client);
  assert.equal(first.result.taskOrder.write.operationId, 'unrelated-receipt');
  const original = first.request.taskOrder.write;
  account.expectOrder('receipt-check', 1, wanted, ({ order, respond }) => {
    assert.deepEqual(order, original, 'the actual durable operation remains retryable');
    return respond({ kind: 'ack', operationId: order.operationId, acceptedRevision: 2 });
  });
  assert.equal(await submit(client.call('retryTaskOrder', scope(client.view()))), null);
  await viewAt(client, 'ready', 2, wanted);
  assert.equal(orders(client).length, 2);
  assertTaskCards(client, base);
});

test('own entity ACKs and peer deletion preserve placement, and valid Undo restores before the next survivor', async (t) => {
  const world = harness(t);
  const account = world.addAccount(['a', 'b', 'c', 'd']);
  const client = world.open('crud');
  await viewAt(client, 'ready', 1, ['a', 'b', 'c', 'd']);
  const bRevision = client.coordinator.getConfirmedTaskRevision(UID, 'b');
  assert.equal(bRevision, 1);

  const entityAck = (ids, revision, change) => ({ request, respond }) => {
    const [operation] = request.operations;
    account.edit(ids, revision, [change]);
    return respond(undefined, [{ operationId: operation.operationId, entityId: operation.entityId, revision: change.revision }]);
  };
  function observe(next) {
    const previous = client.projections.at(-1);
    client.call('observeLocalSnapshot', { ...previous, tasks: next(previous.tasks) }, 'local', { previous });
  }

  account.expectEntity('crud', 'upsert', 'new', null, entityAck(['new', 'a', 'b', 'c', 'd'], 2, live('new', 2, {}, 2)));
  observe((tasks) => [...tasks, task('new')]);
  await viewAt(client, 'ready', 2, ['new', 'a', 'b', 'c', 'd']);
  assert.equal(client.coordinator.getConfirmedTaskRevision(UID, 'new'), 2);
  assertTaskCards(client, ['new', 'a', 'b', 'c', 'd']);

  account.expectEntity('crud', 'delete', 'b', bRevision, entityAck(['new', 'a', 'c', 'd'], 3, deleted('b', 2)));
  const beforeDelete = client.projections.at(-1).tasks.find(({ id }) => id === 'b');
  observe((tasks) => tasks.filter(({ id }) => id !== 'b'));
  await viewAt(client, 'ready', 3, ['new', 'a', 'c', 'd']);
  assert.equal(client.coordinator.getConfirmedTaskRevision(UID, 'b'), undefined);
  assert.equal(client.coordinator.isTaskRevisionSuperseded(UID, 'b', bRevision), true, 'the old live revision cannot authorize a stale action');

  account.edit(['new', 'a', 'd'], 4, [deleted('c', 2)]);
  const peer = submit(client.call('retry'));
  await viewAt(client, 'ready', 4, ['new', 'a', 'd']);
  assert.equal(await peer, null);
  assertTaskCards(client, ['new', 'a', 'd']);

  account.expectEntity('crud', 'upsert', 'b', 2, entityAck(['new', 'a', 'b', 'd'], 5, live('b', 3, {}, 3)));
  observe((tasks) => [...tasks, beforeDelete]);
  await viewAt(client, 'ready', 5, ['new', 'a', 'b', 'd']);
  assert.equal(client.coordinator.getConfirmedTaskRevision(UID, 'b'), 3);
  assert.equal(client.coordinator.isTaskRevisionSuperseded(UID, 'b', bRevision), true, 'Undo opens a new lifetime; it never makes the pre-delete receipt valid again');
  assertTaskCards(client, ['new', 'a', 'b', 'd']);
  assert.deepEqual(mutations(client).map(({ request }) => request.operations[0].entityId), ['new', 'b', 'b']);
  assert.equal(orders(client).length, 0, 'ordinary entity operations do not synthesize reorder intents');
});

test('storage rejection fences delivery and server rejection stays unconfirmed until explicit retry', async (t) => {
  const world = harness(t);
  const base = ['a', 'b', 'c'];
  const wanted = ['b', 'a', 'c'];
  const account = world.addAccount(base);
  const client = world.open('retry-device');
  await viewAt(client, 'ready', 1, base);
  const durableBefore = client.stored();
  client.device.failSave = true;
  const attempt = submit(move(client, 'b', 'a', 'before'));
  await until(() => client.device.failedSaves > 0 && client.view().kind === 'storage-error', 'a real browser persistence failure is reported', client.view);
  await attempt;
  assert.deepEqual(client.stored(), durableBefore);
  assert.equal(orders(client).length, 0, 'the failed checkpoint must never be delivered or mistaken for an ACK');
  assert.equal(client.view().revision, 1);

  client.device.failSave = false;
  account.expectOrder('retry-device', 1, wanted, () => json({ code: 'UNAVAILABLE', retryable: true }, 503));
  const rejected = submit(client.call('retryTaskOrder', scope(client.view())));
  await until(() => orders(client).length === 1 && orders(client)[0].result?.status === 503, 'the retry reaches a typed server refusal');
  await until(() => ['offline', 'unavailable'].includes(client.view().kind) && client.view().revision === 1,
    'a server refusal does not advance the confirmed revision', client.view);
  await rejected;
  const first = orders(client)[0];
  const command = first.request.taskOrder.write;
  assert.ok(first.savedBefore.some((value) => value.includes(command.operationId)));
  account.expectOrder('retry-device', 1, wanted, ({ order, respond }) => {
    assert.deepEqual(order, command);
    return accept(account, wanted, 2)({ order, respond });
  });
  const retry = submit(client.call('retryTaskOrder', scope(client.view())));
  await viewAt(client, 'ready', 2, wanted);
  assert.equal(await retry, null);
  assertTaskCards(client, base);
  assert.equal(orders(client).length, 2);
  client.close();
  const reopened = world.open('retry-device', UID, 2);
  await viewAt(reopened, 'ready', 2, wanted);
  assert.equal(orders(reopened).length, 2);
});

test('a v1 server without order support still syncs task changes and never acknowledges an order', async (t) => {
  const world = harness(t);
  const account = world.addAccount(['b', 'a']);
  account.supported = false;
  const client = world.open('old-server');
  await until(() => client.view().kind === 'unavailable' && client.projections.at(-1)?.tasks.length === 2,
    'old v1 returns real task data without an order capability', client.view);
  assert.ok(client.requests().some(({ request, result }) => request.taskOrder === undefined && !Object.hasOwn(result, 'taskOrder')));
  assertTaskCards(client, ['a', 'b']);
  assert.equal(orders(client).length, 0);
  assert.equal(client.view().revision, null);

  account.edit(['peer', 'b', 'a'], 2, [live('peer', 2, {}, 2)]);
  assert.equal(await submit(client.call('retry')), null);
  await until(() => client.projections.at(-1)?.tasks.length === 3, 'entity synchronization continues after capability absence', client.view);
  assertTaskCards(client, ['peer', 'a', 'b']);
  assert.equal(client.view().kind, 'unavailable');
  assert.equal(orders(client).length + mutations(client).length, 0);

  account.supported = true;
  const upgrade = submit(client.call('retryTaskOrder', scope(client.view())));
  await viewAt(client, 'ready', 2, ['peer', 'b', 'a']);
  assert.equal(await upgrade, null);
  assertTaskCards(client, ['peer', 'a', 'b']);
  client.identify(null, 2);
  assert.deepEqual(client.view(), { kind: 'inactive' });
  const requests = client.requests().length;
  client.call('observeLocalSnapshot', snapshot(['guest-only']), 'local');
  await tick();
  assert.equal(client.requests().length, requests, 'a signed-out local snapshot never becomes an account order write');
});

for (const reload of [false, true]) {
  test(`account order sync advances after deferring an expired To-do ${reload ? 'and reloading offline work' : 'on the same device'}`, async (t) => {
    const world = harness(t);
    const original = ['a', 'b', 'c'];
    const desired = ['b', 'a', 'c'];
    const account = world.addAccount(original);
    const device = world.open('held-todo-device');
    const peer = world.open('held-todo-peer');
    await viewAt(device, 'ready', 1, original);
    await viewAt(peer, 'ready', 1, original);
    if (reload) {
      device.network(false);
      assert.equal(await submit(move(device, 'b', 'a', 'before')), null);
      assert.deepEqual(device.view().ids, desired, 'the offline gesture is queued before the historical recovery');
      assert.equal(orders(device).length, 0);
    }
    const todo = { id: 'expired-todo', title: 'Keep this edit on the device', createdAt: AT, updatedAt: AT, completedAt: null };
    const refusal = () => json({ code: 'RESYNC_REQUIRED', retryable: false }, 409);
    account.expectEntity('held-todo-device', 'upsert', todo.id, null, refusal, 'todo');
    account.expectEntity('held-todo-device', 'upsert', todo.id, null, () => {
      // Deliver the final refusal while preventing the old coordinator from starting another request.
      if (reload) device.network(false);
      return refusal();
    }, 'todo');
    const before = device.projections.at(-1);
    device.call('observeLocalSnapshot', { ...before, todos: [...before.todos, todo] }, 'local', { previous: before });
    if (reload) {
      await until(() => JSON.parse(device.saved()).pending.some(({ entityId }) => entityId === todo.id), 'the offline To-do is durably queued');
      device.network(true);
    }
    await until(() => device.coordinator.getStatus().kind === 'conflict', 'the To-do reaches the actionable history-expired state');
    const deliveries = mutations(device);
    assert.equal(deliveries.length, 2, 'the original attempt and its sole historical retry must reach the peer');
    assert.ok(deliveries.every(({ result }) => result?.status === 409));
    const [operation] = deliveries[0].request.operations;
    assert.deepEqual(deliveries[1].request.operations, [operation]);
    const requests = device.requests();
    assert.ok(requests.slice(requests.indexOf(deliveries[0]) + 1, requests.indexOf(deliveries[1]))
      .some(({ request }) => request.cursor === null && request.operations.length === 0), 'an intervening clean pull precedes the retry');

    function assertHeld(client) {
      const persisted = JSON.parse(client.saved());
      assert.deepEqual(persisted.pending, [operation], 'the same To-do operation remains durably pending');
      assert.ok(persisted.blockedOperationIds.includes(operation.operationId));
      assert.deepEqual(expiredRecordChoice(persisted, operation)?.payload, todo, 'the device still offers recovery for the held To-do');
      assert.equal(client.coordinator.getStatus().kind, 'conflict');
    }

    assertHeld(device);
    // Later closes the recovery UI without sending or resolving the blocked operation.
    const deferredAt = requests.length;
    account.expectOrder('held-todo-device', 1, desired, accept(account, desired, 2));
    if (reload) {
      assert.equal(orders(device).length, 0, 'the queued order still awaits delivery when the held device closes');
      assert.equal(device.view().revision, 1, 'the original device never confirms the queued order');
      assert.deepEqual(device.view().ids, desired, 'the outstanding move remains visible before closure');
      device.close();
    } else {
      await until(() => device.view().canMove, 'a held To-do must not prevent moving the complete task list', device.view);
      assert.equal(await submit(move(device, 'b', 'a', 'before')), null);
    }
    const writer = reload ? world.open('held-todo-device', UID, 2) : device;
    await viewAt(writer, 'ready', 2, desired);
    await until(() => writer.coordinator.getStatus().kind === 'conflict', 'the To-do hold survives the order acknowledgement');
    assertHeld(writer);
    const afterDeferral = writer.requests().slice(deferredAt);
    const orderWrites = afterDeferral.filter(({ request }) => request.taskOrder?.write);
    assert.equal(orderWrites.length, 1, 'the deferred To-do permits one real order write');
    assert.deepEqual(orderWrites[0].result.taskOrder.write, {
      kind: 'ack', operationId: orderWrites[0].request.taskOrder.write.operationId, acceptedRevision: 2,
    });
    assert.ok(afterDeferral.every(({ request }) => request.operations.length === 0), 'sharing order never retries or copies the held To-do');
    await peer.call('retry');
    await viewAt(peer, 'ready', 2, desired);
    await observedPull(peer, 2);
    assertTaskCards(writer, original);
    assertTaskCards(peer, original);
    assert.deepEqual(peer.projections.at(-1).todos, [], 'the other device never receives the held To-do');
  });
}
