"use strict";

// Independent durable-state oracle: the public reconciliation seam only.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { reconcileSyncDurableState } = loadTypeScriptModule(path.join(appRoot, "src", "features", "sync", "client.ts"));
const AT = "2026-12-28T00:00:00.000Z";

const task = (id, title) => ({ id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT });
const todo = (id, title, completed) => ({ id, title, completed });
const reminder = (id, title) => ({ id, title });
const workspace = (id, label) => ({ id, label });
const snapshot = ({ tasks = [], todos = [], reminders = [], workspaceEntries = [] } = {}) => ({ formatVersion: 2, tasks, todos, reminders, workspaceEntries });
const state = (overrides = {}) => ({ uid: "account-a", deviceId: "device-a", generation: 1, cursor: "c1", snapshot: snapshot(), revisions: {}, pending: [], conflicts: [], ...overrides });
const toggle = (id, payload, baseRevision) => ({ operationId: `toggle-${id}`, entity: "todo", kind: "upsert", entityId: id, baseRevision, occurredAt: AT, payload });

function record(value, id) { return value.find((entry) => entry.id === id); }

test("a delayed pull cannot replace newer per-record state while a peer toggle stays pending", () => {
  const base = state({
    snapshot: snapshot({
      tasks: [task("shared", "Server title r1"), task("gone", "Present at r1")],
      todos: [todo("toggle", "Toggle at r1", false)], reminders: [reminder("alert", "Reminder r1")], workspaceEntries: [workspace("team", "Team r1")],
    }),
    revisions: { "task:shared": 1, "task:gone": 1, "todo:toggle": 1, "reminder:alert": 1, "workspace:team": 1 },
  });
  const peerToggle = toggle("toggle", todo("toggle", "User toggle", true), 3);
  const current = state({
    cursor: "c3",
    snapshot: snapshot({
      tasks: [task("shared", "Newest server title r3"), task("new-at-r3", "New server row r3")],
      todos: [peerToggle.payload], reminders: [reminder("alert", "Reminder r3")], workspaceEntries: [workspace("team", "Team r3")],
    }),
    revisions: { "task:shared": 3, "task:gone": 3, "task:new-at-r3": 3, "todo:toggle": 3, "reminder:alert": 3, "workspace:team": 3 },
    pending: [peerToggle],
  });
  const delayedPull = state({
    cursor: "c2",
    snapshot: snapshot({
      tasks: [task("shared", "Stale server title r2"), task("gone", "Stale resurrection r2")],
      todos: [todo("toggle", "Toggle at r2", false)], reminders: [reminder("alert", "Reminder r2")], workspaceEntries: [workspace("team", "Team r2")],
    }),
    revisions: { "task:shared": 2, "task:gone": 2, "todo:toggle": 2, "reminder:alert": 2, "workspace:team": 2 },
  });

  const merged = reconcileSyncDurableState(base, current, delayedPull);

  assert.equal(record(merged.snapshot.tasks, "shared")?.title, "Newest server title r3", "a delayed cursor must not publish its older task payload over the latest server title");
  assert.equal(record(merged.snapshot.tasks, "gone"), undefined, "a delayed pull must not resurrect a record whose newer revision is a tombstone");
  assert.equal(record(merged.snapshot.tasks, "new-at-r3")?.title, "New server row r3", "a delayed pull must retain a disjoint server row added after its cursor");
  assert.equal(record(merged.snapshot.reminders, "alert")?.title, "Reminder r3", "newest reminder payload survives independently of task state");
  assert.equal(record(merged.snapshot.workspaceEntries, "team")?.label, "Team r3", "newest workspace payload survives independently of task state");
  assert.deepEqual(record(merged.snapshot.todos, "toggle"), peerToggle.payload, "a real peer toggle remains visible while its acknowledgement is still outstanding");
  assert.deepEqual(merged.pending.map((entry) => entry.operationId), [peerToggle.operationId], "the unacknowledged peer edit remains deliverable");
  assert.deepEqual(merged.revisions, { "task:shared": 3, "task:gone": 3, "task:new-at-r3": 3, "todo:toggle": 3, "reminder:alert": 3, "workspace:team": 3 }, "every entity retains its newest known server revision");
});

test("a newer incoming pull wins per record without discarding an unacknowledged peer toggle", () => {
  const base = state({
    snapshot: snapshot({ tasks: [task("shared", "Server title r1"), task("gone", "Present at r1")], todos: [todo("toggle", "Toggle at r1", false)] }),
    revisions: { "task:shared": 1, "task:gone": 1, "todo:toggle": 1 },
  });
  const peerToggle = toggle("toggle", todo("toggle", "User toggle", true), 2);
  const current = state({
    cursor: "c2", snapshot: snapshot({ tasks: [task("shared", "Server title r2")], todos: [peerToggle.payload] }),
    revisions: { "task:shared": 2, "task:gone": 2, "todo:toggle": 2 }, pending: [peerToggle],
  });
  const newerPull = state({
    cursor: "c3",
    snapshot: snapshot({ tasks: [task("shared", "Newest server title r3"), task("new-at-r3", "New server row r3")], todos: [todo("toggle", "Toggle on server r3", false)] }),
    revisions: { "task:shared": 3, "task:gone": 3, "task:new-at-r3": 3, "todo:toggle": 3 },
  });

  const merged = reconcileSyncDurableState(base, current, newerPull);

  assert.equal(record(merged.snapshot.tasks, "shared")?.title, "Newest server title r3", "the newer incoming title and revision remain authoritative");
  assert.equal(record(merged.snapshot.tasks, "gone"), undefined, "the newer incoming tombstone remains effective");
  assert.equal(record(merged.snapshot.tasks, "new-at-r3")?.title, "New server row r3", "the newer incoming row remains visible");
  assert.deepEqual(record(merged.snapshot.todos, "toggle"), peerToggle.payload, "the independent local toggle remains visible until it is acknowledged");
  assert.equal(merged.revisions["task:shared"], 3, "the task keeps the newest server revision");
  assert.equal(merged.revisions["todo:toggle"], 3, "the user toggle is rebased against the newest server revision");
  assert.deepEqual(merged.pending.map((entry) => entry.operationId), [peerToggle.operationId], "the peer operation remains queued exactly once");
});
