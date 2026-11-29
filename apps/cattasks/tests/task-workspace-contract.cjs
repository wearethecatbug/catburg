const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {loadTypeScript} = require("./helpers/load-typescript.cjs");

const workspace = loadTypeScript(path.join(__dirname, "..", "src", "app", "_components", "tasks", "context", "taskWorkspaceState.ts"));
const draftStorage = loadTypeScript(path.join(__dirname, "..", "src", "app", "_components", "tasks", "context", "taskDraftStorage.ts"));

const result = (requestId = "run") => ({requestId, status: "completed", message: "done", logs: []});

test("task workspaces restore drafts by stable identity and invalidate only the edited task result", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter A");
  state = workspace.setTaskDraft(state, "task-a", "draft A", "starter A");
  const started = workspace.beginTaskRun(state, "task-a", "starter A", "test");
  assert.ok(started);
  state = workspace.completeTaskRun(started.state, started.token, result("a"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "a");

  state = workspace.selectTask(state, "task-b", "starter B");
  state = workspace.setTaskDraft(state, "task-b", "draft B", "starter B");
  const bStarted = workspace.beginTaskRun(state, "task-b", "starter B", "run");
  assert.ok(bStarted);
  state = workspace.completeTaskRun(bStarted.state, bStarted.token, result("b"));

  state = workspace.selectTask(state, "task-a", "starter A");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "A draft survives A→B→A");
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "a", "A result remains while A is unchanged");
  assert.equal(state.workspaces.get("task-b").result.result.requestId, "b", "B workspace remains independent");

  state = workspace.setTaskDraft(state, "task-a", "edited A", "starter A");
  assert.equal(state.workspaces.get("task-a").result, undefined, "editing A invalidates A only");
  assert.equal(state.workspaces.get("task-b").result.result.requestId, "b", "editing A cannot clear B result");
});

test("stale task-run completions cannot survive switching, ABA edits, repeated runs, or clear selection", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter");
  const first = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(first);
  state = workspace.setTaskDraft(first.state, "task-a", "changed", "starter");
  state = workspace.setTaskDraft(state, "task-a", "starter", "starter");
  state = workspace.completeTaskRun(state, first.token, result("aba"));
  assert.equal(state.workspaces.get("task-a").result, undefined, "an A→B→A-equivalent draft sequence cannot revive an old result");

  const repeatedOne = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(repeatedOne);
  const repeatedTwo = workspace.beginTaskRun(repeatedOne.state, "task-a", "starter", "run");
  assert.ok(repeatedTwo);
  state = workspace.completeTaskRun(repeatedTwo.state, repeatedOne.token, result("old-repeat"));
  assert.equal(state.workspaces.get("task-a").result, undefined, "an earlier repeat cannot overwrite the current run");
  state = workspace.completeTaskRun(state, repeatedTwo.token, result("new-repeat"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "new-repeat");

  const beforeSwitch = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(beforeSwitch);
  state = workspace.selectTask(beforeSwitch.state, "task-b", "starter B");
  state = workspace.completeTaskRun(state, beforeSwitch.token, result("wrong-task"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "new-repeat", "a completion cannot be attributed after selection changes");
  state = workspace.clearTaskSelection(state);
  const afterClear = workspace.completeTaskRun(state, beforeSwitch.token, result("after-clear"));
  assert.equal(afterClear, state, "clear selection rejects a late completion without mutating state");
});

test("workspace state safely supports inherited-looking and URI-unsafe stable IDs", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "__proto__", "proto starter");
  state = workspace.setTaskDraft(state, "__proto__", "proto draft", "proto starter");
  state = workspace.selectTask(state, "../../task?x=1", "uri starter");
  state = workspace.setTaskDraft(state, "../../task?x=1", "uri draft", "uri starter");

  assert.equal(state.workspaces.get("__proto__").draft, "proto draft");
  assert.equal(state.workspaces.get("../../task?x=1").draft, "uri draft");
  assert.equal(Object.prototype.hasOwnProperty.call(Object.fromEntries(state.workspaces), "__proto__"), true);
});

test("same draft is a no-op and runs require the selected task", () => {
  let state = workspace.createTaskWorkspaceState();
  assert.equal(workspace.beginTaskRun(state, "missing", "starter", "test"), null);
  state = workspace.selectTask(state, "task-a", "starter");
  const unchanged = workspace.setTaskDraft(state, "task-a", "starter", "starter");
  assert.equal(unchanged, state, "same text must not discard a current result or advance generations");
  assert.equal(workspace.beginTaskRun(state, "task-b", "starter", "test"), null, "a non-selected task cannot start a visible run");
});

test("selection and clear reset the content pane to its description baseline without touching per-task work", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter A");
  state = workspace.setTaskDraft(state, "task-a", "draft A", "starter A");
  state = {...state, activeContentTab: "hint"};
  state = workspace.selectTask(state, "task-b", "starter B");
  assert.equal(state.activeContentTab, "description", "a selected task starts with the task description rather than leaked Hint state");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "tab reset does not discard the prior task draft");

  state = {...state, activeContentTab: "solution"};
  state = workspace.clearTaskSelection(state);
  assert.equal(state.activeContentTab, "description", "clear selection cannot retain a hint or solution panel");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "clearing selection leaves inert workspace data intact");
});

test("per-task draft storage validates envelopes without aliasing unsafe task identities", () => {
  const values = new Map();
  const storage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, value); },
  };
  const firstId = "foo/../../first";
  const secondId = "__proto__";
  const previousWindow = global.window;
  global.window = {localStorage: storage};
  try {
    assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an absent draft falls back to the selected task starter without creating storage");
    assert.deepEqual(draftStorage.writeTaskDraft(firstId, "latest first draft"), {kind: "saved"}, "a selected task draft receives a durable per-task envelope");
    assert.equal(draftStorage.readTaskDraft(firstId).draft, "latest first draft", "the saved task receives its exact latest draft");
    assert.equal(draftStorage.readTaskDraft(secondId).kind, "missing", "an unsafe key never aliases another task draft");

    const [firstKey] = values.keys();
    const invalidRecords = [
      "not-json",
      JSON.stringify({version: 2, taskId: firstId, draft: "wrong version", updatedAt: 1}),
      JSON.stringify({version: 1, taskId: secondId, draft: "wrong identity", updatedAt: 1}),
      JSON.stringify({version: 1, taskId: firstId, draft: "wrong timestamp", updatedAt: Number.MAX_SAFE_INTEGER + 1}),
    ];
    for (const raw of invalidRecords) {
      values.set(firstKey, raw);
      const rejected = draftStorage.readTaskDraft(firstId);
      assert.equal(rejected.kind, "missing", "invalid storage cannot hydrate the selected task");
      assert.equal(rejected.storage.kind, "ready", "invalid storage is treated as absent rather than as an outage");
      assert.equal(values.get(firstKey), raw, "reading an invalid record never rewrites it");
    }

    const oversizedDraft = "x".repeat(200_001);
    const oversizedDraftRecord = JSON.stringify({version: 1, taskId: firstId, draft: oversizedDraft, updatedAt: 1});
    values.set(firstKey, oversizedDraftRecord);
    assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an oversized draft cannot hydrate the selected task");
    assert.equal(values.get(firstKey), oversizedDraftRecord, "reading an oversized draft never rewrites it");
    assert.equal(draftStorage.writeTaskDraft(firstId, oversizedDraft).kind, "session", "an oversized live draft remains available only in the current tab");
    assert.equal(values.get(firstKey), oversizedDraftRecord, "an oversized live draft does not replace the prior browser record");

    const oversizedRecord = "x".repeat(1_201_001);
    values.set(firstKey, oversizedRecord);
    assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an oversized serialized record cannot hydrate the selected task");
    assert.equal(values.get(firstKey), oversizedRecord, "reading an oversized serialized record never rewrites it");

    assert.deepEqual(draftStorage.writeTaskDraft(firstId, "deliberate replacement"), {kind: "saved"}, "an explicit user edit can replace an invalid prior record");
    assert.equal(draftStorage.readTaskDraft(firstId).draft, "deliberate replacement", "the replacement round-trips through storage");
  } finally {
    global.window = previousWindow;
  }
});

test("draft storage reports session-only persistence when browser storage is unavailable", () => {
  const blockedStorage = {
    getItem() { throw new Error("blocked read"); },
    setItem() { throw new Error("blocked write"); },
  };
  const previousWindow = global.window;
  global.window = {localStorage: blockedStorage};
  try {
    const read = draftStorage.readTaskDraft("task-a");
    assert.equal(read.kind, "missing", "a blocked read leaves the caller's live workspace available");
    assert.equal(read.storage.kind, "session", "a blocked read reports session-only persistence");
    assert.equal(draftStorage.writeTaskDraft("task-a", "still in memory").kind, "session", "a blocked write never claims durable persistence");
  } finally {
    global.window = previousWindow;
  }
});
