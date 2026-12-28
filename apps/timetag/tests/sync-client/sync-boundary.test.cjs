"use strict";

// Independent boundary oracles: only the public coordinator/transport seam is used.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createAccountSyncTransport, createSyncCoordinator } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);
const AT = "2026-12-26T12:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}
function task(id, title = `Task ${id}`) {
  return { id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT };
}
function snapshot(tasks = []) { return { formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] }; }
function ok(request, extra = {}) {
  return { protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: null, changes: [], acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })), conflicts: [], rejected: [], ...extra };
}
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

test("verified identity during a blocked first pull never uploads the guest snapshot", async () => {
  const firstPull = deferred();
  const requests = [];
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary", transport: { sync(request) { requests.push(structuredClone(request)); return firstPull.promise; } },
    load: async () => null, save: async () => {}, applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  coordinator.observeLocalSnapshot(snapshot([task("guest-only")]), "local");
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.length === 1, "verified account must begin one account bootstrap pull");
  assert.deepEqual(requests[0].operations, [], "guest data needs confirmed transfer, never an implicit first-pull upload");
  coordinator.observeLocalSnapshot(snapshot([task("guest-only"), task("edited-while-pulling")]), "local");
  await tick(); await tick();
  assert.equal(requests.length, 1, "new guest edits cannot turn an outstanding pull into a guest upload");
  firstPull.resolve(ok(requests[0]));
  await tick(); await tick(); await tick();
  assert.equal(requests.length, 1, "completing the pull cannot schedule a later guest upload");
  assert.equal(coordinator.getDurableState()?.pending.length ?? 0, 0, "account durable state must not contain guest operations without confirmed transfer");
  coordinator.dispose();
});

test("A response received before its save settles cannot project state into B", async () => {
  const aPull = deferred();
  const aSave = deferred();
  const aSaveStarted = deferred();
  const applied = [];
  let aRequest;
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary", transport: { sync(request) { if (request.expectedUid === "account-a") { aRequest = request; return aPull.promise; } return Promise.resolve(ok(request, { changes: [{ entity: "task", entityId: "b-only", revision: 1, deleted: false, payload: task("b-only") }] })); } },
    load: async () => null,
    save: async (uid) => { if (uid === "account-a") { aSaveStarted.resolve(); await aSave.promise; } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await tick();
  aPull.resolve(ok(aRequest, { changes: [{ entity: "task", entityId: "a-only", revision: 1, deleted: false, payload: task("a-only") }] }));
  await aSaveStarted.promise;
  coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
  aSave.resolve();
  await eventually(() => coordinator.getStatus().uid === "account-b", "account B must remain current after A persistence unblocks");
  await eventually(() => applied.some((value) => value.tasks.some((entry) => entry.id === "b-only")), "B bootstrap must still apply after the stale A save releases");
  assert.equal(applied.some((value) => value.tasks.some((entry) => entry.id === "a-only")), false, "late A state must not be applied to B");
  coordinator.dispose();
});

test("a stale A 401 cannot revoke or clear the newer B session", async () => {
  const aReply = deferred();
  const requests = [];
  let clears = 0;
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary",
    transport: { sync(request) {
      requests.push(structuredClone(request));
      return request.expectedUid === "account-a" ? aReply.promise : Promise.resolve(ok(request));
    } },
    load: async () => null, save: async () => {}, applyRemote: () => {},
    clearRemote: () => { clears += 1; }, now: () => AT,
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.length === 1, "A bootstrap must be in flight before the account switch");
  coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
  await eventually(() => coordinator.getStatus().uid === "account-b", "B must become the current session");
  const clearsAfterB = clears;
  aReply.resolve(Promise.reject(Object.assign(new Error("expired A session"), { status: 401 })));
  await tick(); await tick(); await tick();
  assert.deepEqual(coordinator.getStatus(), { kind: "idle", uid: "account-b", generation: 2 }, "a late A denial must not replace B's current session");
  assert.equal(clears, clearsAfterB, "a late A denial must not clear B's remote projection");
  coordinator.dispose();
});

for (const status of [401, 403]) {
  for (const retryBeforeReauthentication of [false, true]) {
    test(`HTTP ${status} fences a denied unsaved A edit until the same UID can durably recover it${retryBeforeReauthentication ? " after a local-only retry" : " after fresh verification"}`, async () => {
    const durable = new Map();
    const requests = [];
    const deniedReply = deferred();
    const applied = [];
    let currentProjection = null;
    let clearCount = 0;
    let failLatestSave = false;
    const accountA = { uid: "account-a", generation: 1, verified: true };
    const coordinator = createSyncCoordinator({
      deviceId: "device-boundary",
      transport: {
        sync(request) {
          requests.push(structuredClone(request));
          if (request.expectedUid === "account-a" && request.operations.some((operation) => operation.payload?.title === "earlier-a")) return deniedReply.promise;
          if (request.expectedUid === "account-b") return Promise.resolve(ok(request, { changes: [{ entity: "task", entityId: "b-only", revision: 1, deleted: false, payload: task("b-only") }] }));
          return Promise.resolve(ok(request, { changes: request.operations.length === 0 && request.expectedUid === "account-a" ? [{ entity: "task", entityId: "private-a", revision: 1, deleted: false, payload: task("private-a", "remote-a") }] : [] }));
        },
      },
      load: async (uid) => durable.get(uid) ?? null,
      save: async (uid, state) => {
        if (uid === "account-a" && failLatestSave && state.snapshot?.tasks.some((entry) => entry.id === "private-a" && entry.title === "latest-a")) throw new Error("storage temporarily unavailable");
        durable.set(uid, structuredClone(state));
      },
      applyRemote: (value) => {
        currentProjection = structuredClone(value);
        applied.push(currentProjection);
      },
      clearRemote: () => {
        clearCount += 1;
        currentProjection = null;
      },
      now: () => AT,
    });
    coordinator.observeIdentity(accountA);
    await eventually(() => applied.some((value) => value.tasks.some((entry) => entry.id === "private-a" && entry.title === "remote-a")), "A bootstrap must publish its private projection before local edits");
    coordinator.observeLocalSnapshot(snapshot([task("private-a", "earlier-a")]), "local");
    await eventually(() => requests.some((request) => request.expectedUid === "account-a" && request.operations.some((operation) => operation.payload?.title === "earlier-a")), "the earlier A edit must be the only request held for denial");
    failLatestSave = true;
    coordinator.observeLocalSnapshot(snapshot([task("private-a", "latest-a")]), "local");
    await eventually(() => coordinator.getStatus().kind === "paused" && coordinator.getStatus().reason === "UNAVAILABLE", "the newer local edit must expose its failed durable save before the older denial arrives");
    const requestsAtDenial = requests.length;
    const clearsBeforeDenial = clearCount;
    deniedReply.resolve(Promise.reject(Object.assign(new Error("expired session"), { status })));
    await eventually(() => coordinator.getStatus().uid === null && coordinator.getStatus().reason === "ACTOR_MISMATCH", `HTTP ${status} must revoke the denied A scope`);
    assert.equal(clearCount, clearsBeforeDenial + 1, "denial instantly clears the denied projection exactly once");
    assert.equal(currentProjection, null, "the denied A projection is cleared before another identity may bind");
    assert.equal(applied.at(-1)?.tasks.some((entry) => entry.id === "private-a"), true, "the test observed a private A projection before its mandatory clear");
    await tick(); await tick();
    assert.equal(requests.length, requestsAtDenial, "the denied A request cannot resend while its verification is fenced");
    failLatestSave = false;
    if (retryBeforeReauthentication) {
      await coordinator.retry();
      await eventually(() => durable.get("account-a")?.snapshot?.tasks.some((entry) => entry.id === "private-a" && entry.title === "latest-a"), "a local-only retry after denial must recover the newest unsaved A edit before reauthentication");
      assert.equal(requests.length, requestsAtDenial, "local-only recovery after denial must not send an unauthorized A request");
      assert.equal(currentProjection, null, "recovering A durable storage after denial must not re-expose its private projection");
      assert.equal(durable.get("guest")?.snapshot?.tasks.some((entry) => entry.id === "private-a") ?? false, false, "local-only A recovery must not fall back into a guest envelope");
    }
    coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
    await eventually(() => coordinator.getStatus().uid === "account-b" && coordinator.getStatus().kind === "idle", "B must bootstrap independently after A denial");
    assert.equal(durable.get("account-b")?.snapshot?.tasks.some((entry) => entry.id === "private-a"), false, "B durable state must never receive denied A data");
    assert.equal(applied.at(-1)?.tasks.some((entry) => entry.id === "private-a"), false, "B projection must never receive denied A data");
    assert.equal(durable.get("guest")?.snapshot?.tasks.some((entry) => entry.id === "private-a") ?? false, false, "denied A data must never fall back into a guest envelope");
    coordinator.observeIdentity({ uid: "account-a", generation: 3, verified: true });
    await eventually(() => durable.get("account-a")?.snapshot?.tasks.some((entry) => entry.id === "private-a" && entry.title === "latest-a"), retryBeforeReauthentication ? "after same-UID re-verification, the locally recovered newest A edit remains durable" : "fresh same-UID verification without a prior storage retry must durably recover the latest unsaved A edit");
    assert.equal(durable.get("account-b")?.pending?.some((operation) => operation.entityId === "private-a") ?? false, false, "A recovery must not create a B outbox operation");
    coordinator.dispose();
    });
  }
}

test("a denied consented guest transfer stays recoverable, fences its rejected generation, and resumes only after fresh verification", async () => {
  const durable = new Map();
  const requests = [];
  let clears = 0;
  let denyTransfer = true;
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary",
    transport: { sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId && denyTransfer) {
        denyTransfer = false;
        return Promise.reject(Object.assign(new Error("forbidden transfer"), { status: 403 }));
      }
      return Promise.resolve(ok(request, request.transferId ? { transferId: request.transferId } : {}));
    } },
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => { clears += 1; }, now: () => AT,
  });
  const guest = snapshot([task("consented-guest")]);
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "the account baseline must finish before transfer consent");
  await coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: "consent-root" }).catch(() => {});
  assert.deepEqual(coordinator.getStatus(), { kind: "paused", uid: null, generation: 1, reason: "ACTOR_MISMATCH" }, "the 403 must revoke only its active identity scope");
  const retained = durable.get("account-a")?.guestTransfer;
  assert.equal(retained?.rootTransferId, "consent-root", "the consent root must remain durable after denial");
  assert.equal(retained?.nextBatch, 0, "the unacknowledged guest batch must remain retryable, not be cleaned up");
  assert.ok(retained?.batches?.[0]?.operations?.length > 0, "the recoverable batch must retain its immutable operations");
  const retainedBatch = retained.batches[0];
  const requestsAtDenial = requests.length;
  const clearsAtDenial = clears;
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await tick(); await tick();
  assert.equal(requests.length, requestsAtDenial, "rerendering the rejected generation must not retry its transfer");
  assert.equal(clears, clearsAtDenial, "rerendering the rejected generation must not clear the remote projection again");
  coordinator.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getStatus().uid === "account-a" && coordinator.getStatus().generation === 2, "fresh verification must finish its new baseline before resuming");
  await coordinator.resumeGuestTransfer(guest, { uid: "account-a", generation: 2, transferId: "consent-root" });
  await eventually(() => durable.get("account-a")?.completedTransferIds?.includes("consent-root"), "only fresh verification may finish the retained transfer");
  const transferAttempts = requests.filter((request) => request.transferId);
  assert.equal(transferAttempts.length, 2, "the transfer must send once when denied and once when explicitly resumed");
  assert.deepEqual(transferAttempts.map((request) => request.transferId), [retainedBatch.transferId, retainedBatch.transferId], "both attempts must use the immutable batch id, not the consent root");
  assert.deepEqual(transferAttempts.map((request) => request.operations.map((operation) => operation.operationId)), [retainedBatch.operations.map((operation) => operation.operationId), retainedBatch.operations.map((operation) => operation.operationId)], "both attempts must preserve exactly the retained guest operation");
  coordinator.dispose();
});

for (const status of [401, 403]) {
  test(`HTTP ${status} pauses and retains a pending tombstone`, async () => {
    const durable = new Map(); let call = 0;
    const fetcher = async (_input, init) => {
      const request = JSON.parse(init.body); call += 1;
      if (call <= 2) return new Response(JSON.stringify(ok(request)), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ code: "ACTOR_MISMATCH", retryable: false }), { status, headers: { "content-type": "application/json; charset=utf-8" } });
    };
    const coordinator = createSyncCoordinator({
      deviceId: "device-boundary", transport: createAccountSyncTransport(fetcher), load: async (uid) => durable.get(uid) ?? null,
      save: async (uid, state) => durable.set(uid, structuredClone(state)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    });
    coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => coordinator.getStatus().kind === "idle", "baseline pull must finish before the local deletion");
    coordinator.observeLocalSnapshot(snapshot([task("gone")]), "local");
    await eventually(() => durable.get("account-a")?.revisions?.["task:gone"] === 1, "the created task needs a known revision before deletion");
    coordinator.observeLocalSnapshot(snapshot(), "local");
    await eventually(() => coordinator.getStatus().kind === "paused", `HTTP ${status} must pause unsafe sending`);
    const pending = durable.get("account-a").pending;
    assert.equal(pending.length, 1, "authorization failure cannot discard the deletion");
    assert.deepEqual({ kind: pending[0].kind, entity: pending[0].entity, entityId: pending[0].entityId, baseRevision: pending[0].baseRevision }, { kind: "delete", entity: "task", entityId: "gone", baseRevision: 1 });
    const callsAtPause = call; await tick(); await tick();
    assert.equal(call, callsAtPause, "paused authorization must not spin retries");
    coordinator.dispose();
  });
}

test("a complete HTTP 409 conflict envelope preserves a tombstone and server record without retry spin", async () => {
  const durable = new Map(); let call = 0;
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body); call += 1;
    if (call === 1) return new Response(JSON.stringify(ok(request)), { status: 200, headers: { "content-type": "application/json" } });
    if (call === 2) return new Response(JSON.stringify(ok(request)), { status: 200, headers: { "content-type": "application/json" } });
    const operation = request.operations[0];
    const envelope = ok(request, { acknowledgements: [], conflicts: [{ operationId: operation.operationId, entityId: operation.entityId, baseRevision: operation.baseRevision, serverRecord: { entity: "task", entityId: "gone", revision: 2, deleted: true } }] });
    return new Response(JSON.stringify(envelope), { status: 409, headers: { "content-type": "application/json" } });
  };
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary", transport: createAccountSyncTransport(fetcher), load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "baseline pull must finish");
  coordinator.observeLocalSnapshot(snapshot([task("gone")] ), "local");
  await eventually(() => durable.get("account-a")?.revisions?.["task:gone"] === 1, "creation acknowledgement gives deletion a base revision");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "semantic 409 must stay explicit");
  const state = durable.get("account-a");
  assert.equal(state.pending.length, 1, "409 cannot silently drop the local tombstone");
  assert.equal(state.pending[0].kind, "delete");
  assert.equal(state.pending[0].baseRevision, 1);
  assert.deepEqual(state.conflicts[0].serverRecord, { entity: "task", entityId: "gone", revision: 2, deleted: true }, "full server tombstone remains available for an explicit user choice rather than choosing a winner");
  const callsAtConflict = call; await tick(); await tick();
  assert.equal(call, callsAtConflict, "conflict state must not spin retries");
  coordinator.dispose();
});

test("deleting a locally created task during its pending ACK queues a revisioned delete and never resurrects it", async () => {
  const durable = new Map();
  const createAck = deferred();
  const requests = [];
  const coordinator = createSyncCoordinator({
    deviceId: "device-boundary",
    transport: { sync(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) return Promise.resolve(ok(request));
      if (request.operations.some((operation) => operation.kind === "upsert")) return createAck.promise;
      return Promise.resolve(ok(request));
    } },
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "baseline pull must finish");
  coordinator.observeLocalSnapshot(snapshot([task("ephemeral")]), "local");
  await eventually(() => requests.length === 2, "creation must be sent once");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  createAck.resolve(ok(requests[1], { acknowledgements: [{ operationId: requests[1].operations[0].operationId, entityId: "ephemeral", revision: 7 }] }));
  await eventually(() => requests.some((request) => request.operations.some((operation) => operation.kind === "delete" && operation.entityId === "ephemeral" && operation.baseRevision === 7)), "ACK must not resurrect a locally deleted creation; its delete needs the acknowledged revision");
  await eventually(() => durable.get("account-a")?.snapshot?.tasks?.some((entry) => entry.id === "ephemeral") === false, "the durable account projection must retain the local deletion");
  coordinator.dispose();
});
