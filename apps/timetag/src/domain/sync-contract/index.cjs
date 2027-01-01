"use strict";

/** Dependency-free wire contract shared by the browser bundle and Node services. */
const PROTOCOL_VERSION = 1;
const SYNC_POLICY = Object.freeze({
  historyDays: 30,
  tombstoneDays: 30,
  backupIntervalHours: 24,
  backupRetentionDays: 7,
  recoveryTimeHours: 4,
  recoveryPointHours: 24,
});
const MAX_ID = 160;
const MAX_CURSOR = 2048;
const MAX_OPERATIONS = 500;
const MAX_CHANGES = 1000;
const TASK_ORDER_PAGE_SIZE = 500;
const TASK_ORDER_WRITE_RESULTS = new Set(["ack", "stale", "staged"]);
const MAX_STRING = 10_000;
const MAX_WORKSPACE_LABEL = 256;

const ENTITY_VALUES = new Set(["task", "todo", "workspace", "reminder"]);
const OPERATION_VALUES = new Set(["upsert", "delete"]);
const ERROR_CODES = new Set([
  "INVALID_ENVELOPE",
  "UNSUPPORTED_PROTOCOL",
  "UNKNOWN_FIELD",
  "INVALID_FIELD",
  "DUPLICATE_OPERATION",
  "ACTOR_MISMATCH",
  "STALE_REVISION",
  "CONFLICT",
  "TOMBSTONED",
  "CURSOR_INVALID",
  "RESYNC_REQUIRED",
  "UNAVAILABLE",
]);
const RETRYABLE_CODES = new Set(["UNAVAILABLE"]);

function createSyncError(code) {
  if (!ERROR_CODES.has(code)) throw new TypeError("Unknown sync error code");
  return { code, retryable: RETRYABLE_CODES.has(code) };
}

function fail(code) {
  const details = createSyncError(code);
  const error = new Error(details.code);
  error.code = details.code;
  error.retryable = details.retryable;
  throw error;
}
function record(value, code = "INVALID_ENVELOPE") {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    fail(code);
  return value;
}
function onlyKeys(value, keys, code = "UNKNOWN_FIELD") {
  const source = record(value);
  for (const key of Object.keys(source)) if (!keys.includes(key)) fail(code);
  return source;
}
function hasField(source, key) {
  return Object.prototype.hasOwnProperty.call(source, key);
}
function required(source, key, code = "INVALID_FIELD") {
  if (!hasField(source, key)) fail(code);
  return source[key];
}
function string(value, max = MAX_STRING, code = "INVALID_FIELD") {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    fail(code);
  return value;
}
function optionalString(value, max = MAX_STRING) {
  return value === undefined ? undefined : string(value, max);
}
function id(value) {
  const text = string(value, MAX_ID);
  if (text.trim().length === 0) fail("INVALID_FIELD");
  return text;
}
function bool(value) {
  if (typeof value !== "boolean") fail("INVALID_FIELD");
  return value;
}
function safePositiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail("INVALID_FIELD");
  return value;
}
function nullableRevision(value) {
  return value === null ? null : safePositiveInteger(value);
}
function canonicalUtc(value) {
  const text = string(value, 40);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text) ||
    Number.isNaN(Date.parse(text)) ||
    new Date(text).toISOString() !== text
  )
    fail("INVALID_FIELD");
  return text;
}
function nullableCursor(value) {
  return value === null ? null : string(value, MAX_CURSOR);
}
function optionalTransferId(source) {
  return source.transferId === undefined ? undefined : id(source.transferId);
}
function enumValue(value, allowed) {
  if (typeof value !== "string" || !allowed.has(value)) fail("INVALID_FIELD");
  return value;
}
function plainClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function optionalUtc(source, key) {
  return source[key] === undefined ? undefined : canonicalUtc(source[key]);
}
function optionalBoolean(source, key) {
  return source[key] === undefined ? undefined : bool(source[key]);
}
function optionalNumber(source, key, min = 0) {
  if (source[key] === undefined) return undefined;
  if (
    typeof source[key] !== "number" ||
    !Number.isFinite(source[key]) ||
    source[key] < min
  )
    fail("INVALID_FIELD");
  return source[key];
}
function finiteNumber(value, min = Number.NEGATIVE_INFINITY) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min)
    fail("INVALID_FIELD");
  return value;
}
function checkedArray(value, max) {
  if (!Array.isArray(value) || value.length > max) fail("INVALID_FIELD");
  for (let index = 0; index < value.length; index += 1)
    if (!(index in value)) fail("INVALID_FIELD");
  return value;
}
function localDate(value) {
  const text = string(value, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) fail("INVALID_FIELD");
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() !== Number(match[2]) - 1 ||
    date.getUTCDate() !== Number(match[3])
  )
    fail("INVALID_FIELD");
  return text;
}
function localTime(value) {
  const text = string(value, 5);
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59)
    fail("INVALID_FIELD");
  return text;
}

function taskPayload(value) {
  const v = onlyKeys(value, [
    "id",
    "title",
    "workspace",
    "status",
    "timerMode",
    "targetAt",
    "dueAt",
    "remainingSec",
    "originalDurationSec",
    "lastTimerUpdateAt",
    "pausedTimerRemainderMs",
    "timerStatus",
    "timerControls",
    "pomodoro",
    "pinned",
    "createdAt",
    "updatedAt",
  ]);
  const output = {
    id: id(required(v, "id")),
    title: string(required(v, "title")),
    workspace: id(required(v, "workspace")),
    status: enumValue(
      required(v, "status"),
      new Set(["active", "done", "archived"]),
    ),
    timerMode: enumValue(
      required(v, "timerMode"),
      new Set(["duration", "pomodoro", "deadline"]),
    ),
    remainingSec: finiteNumber(required(v, "remainingSec")),
    originalDurationSec: finiteNumber(required(v, "originalDurationSec")),
    timerStatus: enumValue(
      required(v, "timerStatus"),
      new Set(["running", "paused", "idle", "expired"]),
    ),
    createdAt: canonicalUtc(required(v, "createdAt")),
    updatedAt: canonicalUtc(required(v, "updatedAt")),
  };
  for (const key of ["targetAt", "dueAt", "lastTimerUpdateAt"]) {
    const x = optionalUtc(v, key);
    if (x !== undefined) output[key] = x;
  }
  if (output.timerMode === "deadline" && output.dueAt !== undefined)
    fail("INVALID_FIELD");
  if (v.pausedTimerRemainderMs !== undefined) {
    const remainder = optionalNumber(v, "pausedTimerRemainderMs");
    if (!Number.isInteger(remainder) || remainder > 999) fail("INVALID_FIELD");
    output.pausedTimerRemainderMs = remainder;
  }
  for (const key of ["pinned"]) {
    const x = optionalBoolean(v, key);
    if (x !== undefined) output[key] = x;
  }
  if (v.timerControls !== undefined) {
    const c = onlyKeys(v.timerControls, [
      "autoStart",
      "autoPlay",
      "autoReset",
      "allowOverdue",
    ]);
    output.timerControls = {
      autoStart: bool(required(c, "autoStart")),
      autoPlay: bool(required(c, "autoPlay")),
      autoReset: bool(required(c, "autoReset")),
      allowOverdue: bool(required(c, "allowOverdue")),
    };
  }
  if (v.pomodoro !== undefined) {
    const p = onlyKeys(v.pomodoro, [
      "cycles",
      "workDurationMin",
      "shortBreakMin",
      "longBreakMin",
      "currentCycle",
      "isBreak",
      "autoStart",
      "autoPlay",
      "autoStartBreakAfterFocus",
      "autoStartFocusAfterBreak",
    ]);
    const cycles = safePositiveInteger(required(p, "cycles"));
    const workDurationMin = safePositiveInteger(required(p, "workDurationMin"));
    const shortBreakMin = safePositiveInteger(required(p, "shortBreakMin"));
    const longBreakMin = safePositiveInteger(required(p, "longBreakMin"));
    if (
      cycles > 10 ||
      workDurationMin > 240 ||
      shortBreakMin > 120 ||
      longBreakMin > 240
    )
      fail("INVALID_FIELD");
    output.pomodoro = { cycles, workDurationMin, shortBreakMin, longBreakMin };
    if (p.currentCycle !== undefined) {
      if (
        !Number.isSafeInteger(p.currentCycle) ||
        p.currentCycle < 0 ||
        p.currentCycle > cycles
      )
        fail("INVALID_FIELD");
      output.pomodoro.currentCycle = p.currentCycle;
    }
    for (const key of [
      "isBreak",
      "autoStart",
      "autoPlay",
      "autoStartBreakAfterFocus",
      "autoStartFocusAfterBreak",
    ]) {
      const enabled = optionalBoolean(p, key);
      if (enabled !== undefined) output.pomodoro[key] = enabled;
    }
  }
  return output;
}
function todoPayload(value) {
  const v = onlyKeys(value, [
    "id",
    "title",
    "createdAt",
    "updatedAt",
    "completedAt",
  ]);
  return {
    id: id(required(v, "id")),
    title: string(required(v, "title")),
    createdAt: canonicalUtc(required(v, "createdAt")),
    updatedAt: canonicalUtc(required(v, "updatedAt")),
    completedAt:
      required(v, "completedAt") === null ? null : canonicalUtc(v.completedAt),
  };
}
function workspacePayload(value) {
  const v = onlyKeys(value, ["id", "label"]);
  const workspaceId = id(required(v, "id"));
  if (workspaceId === "all") fail("INVALID_FIELD");
  return { id: workspaceId, label: string(required(v, "label"), MAX_WORKSPACE_LABEL) };
}
function reminderPayload(value) {
  const v = onlyKeys(value, [
    "id",
    "title",
    "taskId",
    "detached",
    "enabled",
    "snoozedUntil",
    "lastFiredOccurrenceId",
    "lastFiredAt",
    "snoozedForOccurrenceId",
    "snoozeConsumedOccurrenceId",
    "deleted",
    "kind",
    "schedule",
    "markerId",
    "state",
  ]);
  const kind = enumValue(
    required(v, "kind"),
    new Set(["scheduled", "legacy-marker"]),
  );
  const out = {
    id: id(required(v, "id")),
    enabled: bool(required(v, "enabled")),
    kind,
    state: enumValue(
      required(v, "state"),
      new Set(["active", "cancelled", "failed", "already-delivered"]),
    ),
  };
  for (const key of [
    "title",
    "taskId",
    "lastFiredOccurrenceId",
    "snoozedForOccurrenceId",
    "snoozeConsumedOccurrenceId",
    "markerId",
  ]) {
    const x = optionalString(v[key], key === "title" ? MAX_STRING : MAX_ID);
    if (x !== undefined) out[key] = x;
  }
  for (const key of ["snoozedUntil", "lastFiredAt"]) {
    const x = optionalUtc(v, key);
    if (x !== undefined) out[key] = x;
  }
  for (const key of ["deleted", "detached"]) {
    const x = optionalBoolean(v, key);
    if (x !== undefined) out[key] = x;
  }
  if (kind === "scheduled") {
    const s = onlyKeys(required(v, "schedule"), [
      "cadence",
      "localDate",
      "localTime",
      "timeZone",
      "anchorDate",
      "missingDatePolicy",
      "nextOccurrenceAt",
    ]);
    const timeZone = string(required(s, "timeZone"), 128);
    try {
      new Intl.DateTimeFormat(undefined, { timeZone });
    } catch {
      fail("INVALID_FIELD");
    }
    const scheduleDate = localDate(required(s, "localDate"));
    const scheduleTime = localTime(required(s, "localTime"));
    const nextOccurrenceAt = canonicalUtc(required(s, "nextOccurrenceAt"));
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(nextOccurrenceAt));
    const part = (type) => parts.find((entry) => entry.type === type)?.value;
    if (
      `${part("year")}-${part("month")}-${part("day")}` !== scheduleDate ||
      `${part("hour")}:${part("minute")}` !== scheduleTime
    )
      fail("INVALID_FIELD");
    out.schedule = {
      cadence: enumValue(
        required(s, "cadence"),
        new Set([
          "once",
          "daily",
          "weekly",
          "monthly",
          "monthly-last-day",
          "yearly",
        ]),
      ),
      localDate: scheduleDate,
      localTime: scheduleTime,
      timeZone,
      nextOccurrenceAt,
    };
    if (s.anchorDate !== undefined)
      out.schedule.anchorDate = localDate(s.anchorDate);
    if (s.missingDatePolicy !== undefined)
      out.schedule.missingDatePolicy = enumValue(
        s.missingDatePolicy,
        new Set(["skip", "last-day"]),
      );
  } else if (
    v.schedule !== undefined ||
    v.markerId === undefined ||
    v.taskId === undefined ||
    out.state !== "cancelled"
  )
    fail("INVALID_FIELD");
  if (out.deleted === true && out.state === "active") fail("INVALID_FIELD");
  if (
    out.detached === true &&
    (out.taskId === undefined || out.state === "active")
  )
    fail("INVALID_FIELD");
  return out;
}
function payloadFor(entity, value) {
  if (value === undefined) return undefined;
  if (entity === "task") return taskPayload(value);
  if (entity === "todo") return todoPayload(value);
  if (entity === "workspace") return workspacePayload(value);
  return reminderPayload(value);
}

function decodeOperation(value) {
  const v = onlyKeys(value, [
    "operationId",
    "entity",
    "kind",
    "entityId",
    "baseRevision",
    "occurredAt",
    "payload",
  ]);
  const entity = enumValue(required(v, "entity"), ENTITY_VALUES);
  const kind = enumValue(required(v, "kind"), OPERATION_VALUES);
  const entityId = id(required(v, "entityId"));
  if (entity === "workspace" && entityId === "all") fail("INVALID_FIELD");
  const out = {
    operationId: id(required(v, "operationId")),
    entity,
    kind,
    entityId,
    baseRevision: nullableRevision(required(v, "baseRevision")),
    occurredAt: canonicalUtc(required(v, "occurredAt")),
  };
  if (kind === "delete") {
    if (out.baseRevision === null || v.payload !== undefined)
      fail("INVALID_FIELD");
  } else {
    if (v.payload === undefined) fail("INVALID_FIELD");
    out.payload = payloadFor(entity, v.payload);
    if (out.payload.id !== out.entityId) fail("INVALID_FIELD");
  }
  return out;
}
function taskOrderNumber(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("INVALID_FIELD");
  return value;
}

function taskOrderOffset(value) {
  const offset = taskOrderNumber(value);
  if (offset % TASK_ORDER_PAGE_SIZE !== 0) fail("INVALID_FIELD");
  return offset;
}

function taskOrderIds(value) {
  const ids = checkedArray(value, TASK_ORDER_PAGE_SIZE).map(id);
  if (new Set(ids).size !== ids.length) fail("INVALID_FIELD");
  return ids;
}

function taskOrderOperationId(value) {
  const operationId = id(value);
  // PostgreSQL text cannot keep NUL or an unpaired UTF-16 surrogate as the
  // exact receipt key. The Unicode flag keeps valid supplementary characters.
  if (/\u0000|[\uD800-\uDFFF]/u.test(operationId)) fail("INVALID_FIELD");
  return operationId;
}

function decodeTaskOrderRequest(value) {
  const v = onlyKeys(value, ["version", "read", "write"]);
  if (required(v, "version") !== 1) fail("UNSUPPORTED_PROTOCOL");
  if (hasField(v, "read") === hasField(v, "write")) fail("INVALID_FIELD");
  if (hasField(v, "read")) {
    const r = onlyKeys(v.read, ["revision", "offset"]);
    const offset = taskOrderOffset(required(r, "offset"));
    const revision = hasField(r, "revision") ? taskOrderNumber(r.revision) : undefined;
    if (offset > 0 && revision === undefined) fail("INVALID_FIELD");
    return { version: 1, read: { offset, ...(revision === undefined ? {} : { revision }) } };
  }

  const w = onlyKeys(v.write, ["operationId", "expectedRevision", "idsInOrder", "part", "parts"]);
  const idsInOrder = taskOrderIds(required(w, "idsInOrder"));
  if (!idsInOrder.length) fail("INVALID_FIELD");
  const write = {
    operationId: taskOrderOperationId(required(w, "operationId")),
    expectedRevision: taskOrderNumber(required(w, "expectedRevision")),
    idsInOrder,
  };
  if (hasField(w, "part") || hasField(w, "parts")) {
    const part = taskOrderNumber(required(w, "part"));
    const parts = taskOrderNumber(required(w, "parts"));
    if (parts < 2 || part >= parts || (part < parts - 1 && idsInOrder.length !== TASK_ORDER_PAGE_SIZE)) fail("INVALID_FIELD");
    return { version: 1, write: { ...write, part, parts } };
  }
  return { version: 1, write };
}

function decodeTaskOrderReply(value) {
  const v = onlyKeys(value, ["version", "page", "write"]);
  if (required(v, "version") !== 1) fail("UNSUPPORTED_PROTOCOL");
  const p = onlyKeys(required(v, "page"), ["revision", "initialized", "ids", "nextOffset"]);
  const ids = taskOrderIds(required(p, "ids"));
  const offsetValue = required(p, "nextOffset");
  const nextOffset = offsetValue === null ? null : taskOrderOffset(offsetValue);
  if (nextOffset !== null && (nextOffset === 0 || ids.length !== TASK_ORDER_PAGE_SIZE)) fail("INVALID_FIELD");
  const page = {
    revision: taskOrderNumber(required(p, "revision")),
    initialized: bool(required(p, "initialized")),
    ids,
    nextOffset,
  };
  if (!hasField(v, "write")) return { version: 1, page };
  const kind = enumValue(required(record(v.write), "kind"), TASK_ORDER_WRITE_RESULTS);
  const extra = kind === "ack" ? ["acceptedRevision"] : kind === "staged" ? ["part"] : [];
  const w = onlyKeys(v.write, ["kind", "operationId", ...extra]);
  const operationId = taskOrderOperationId(required(w, "operationId"));
  if (kind === "ack") {
    const acceptedRevision = taskOrderNumber(required(w, "acceptedRevision"));
    if (acceptedRevision > page.revision) fail("INVALID_FIELD");
    return { version: 1, page, write: { kind, operationId, acceptedRevision } };
  }
  if (kind === "staged") {
    const part = taskOrderNumber(required(w, "part"));
    return { version: 1, page, write: { kind, operationId, part } };
  }
  return { version: 1, page, write: { kind, operationId } };
}

function decodeSyncRequest(value, { allowTaskOrder = false } = {}) {
  const v = onlyKeys(value, [
    "protocolVersion",
    "requestId",
    "expectedUid",
    "deviceId",
    "cursor",
    "operations",
    "transferId",
    ...(allowTaskOrder === true ? ["taskOrder"] : []),
  ]);
  if (required(v, "protocolVersion") !== PROTOCOL_VERSION)
    fail("UNSUPPORTED_PROTOCOL");
  const operations = checkedArray(required(v, "operations"), MAX_OPERATIONS);
  const out = {
    protocolVersion: PROTOCOL_VERSION,
    requestId: id(required(v, "requestId")),
    expectedUid: id(required(v, "expectedUid")),
    deviceId: id(required(v, "deviceId")),
    cursor: nullableCursor(required(v, "cursor")),
    operations: operations.map(decodeOperation),
  };
  const seen = new Set();
  for (const operation of out.operations) {
    if (seen.has(operation.operationId)) fail("DUPLICATE_OPERATION");
    seen.add(operation.operationId);
  }
  const transferId = optionalTransferId(v);
  if (transferId !== undefined) {
    if (
      out.operations.length === 0 ||
      out.operations.some(
        (operation) =>
          operation.kind !== "upsert" || operation.baseRevision !== null,
      )
    )
      fail("INVALID_FIELD");
    out.transferId = transferId;
  }
  if (hasField(v, "taskOrder")) {
    if (out.operations.length || transferId !== undefined) fail("INVALID_FIELD");
    out.taskOrder = decodeTaskOrderRequest(v.taskOrder);
  }
  return out;
}
function decodeChange(value, { allowTaskLifetime = false } = {}) {
  const v = onlyKeys(value, [
    "entity",
    "entityId",
    "revision",
    "deleted",
    "payload",
    ...(allowTaskLifetime ? ["firstLiveRevision"] : []),
  ]);
  const entity = enumValue(required(v, "entity"), ENTITY_VALUES);
  const deleted = bool(required(v, "deleted"));
  const entityId = id(required(v, "entityId"));
  if (entity === "workspace" && entityId === "all") fail("INVALID_FIELD");
  const out = {
    entity,
    entityId,
    revision: safePositiveInteger(required(v, "revision")),
    deleted,
  };
  if (hasField(v, "firstLiveRevision")) {
    if (!allowTaskLifetime || entity !== "task" || deleted) fail("UNKNOWN_FIELD");
    const firstLiveRevision = safePositiveInteger(v.firstLiveRevision);
    if (firstLiveRevision > out.revision) fail("INVALID_FIELD");
    out.firstLiveRevision = firstLiveRevision;
  }
  if (deleted) {
    if (v.payload !== undefined) fail("INVALID_FIELD");
  } else {
    out.payload = payloadFor(entity, required(v, "payload"));
    if (out.payload.id !== out.entityId) fail("INVALID_FIELD");
  }
  return out;
}
function decodeSyncResponse(value, { allowTaskOrder = false } = {}) {
  const v = onlyKeys(value, [
    "protocolVersion",
    "requestId",
    "expectedUid",
    "deviceId",
    "cursor",
    "changes",
    "acknowledgements",
    "conflicts",
    "rejected",
    "transferId",
    ...(allowTaskOrder === true ? ["taskOrder"] : []),
  ]);
  if (required(v, "protocolVersion") !== PROTOCOL_VERSION)
    fail("UNSUPPORTED_PROTOCOL");
  for (const key of ["changes", "acknowledgements", "conflicts", "rejected"])
    checkedArray(required(v, key), MAX_CHANGES);
  const out = {
    protocolVersion: PROTOCOL_VERSION,
    requestId: id(required(v, "requestId")),
    expectedUid: id(required(v, "expectedUid")),
    deviceId: id(required(v, "deviceId")),
    cursor: nullableCursor(required(v, "cursor")),
    changes: v.changes.map((change) => decodeChange(change, { allowTaskLifetime: true })),
    acknowledgements: v.acknowledgements.map((x) => {
      const a = onlyKeys(x, ["operationId", "entityId", "revision"]);
      return {
        operationId: id(required(a, "operationId")),
        entityId: id(required(a, "entityId")),
        revision: safePositiveInteger(required(a, "revision")),
      };
    }),
    conflicts: v.conflicts.map((x) => {
      const c = onlyKeys(x, [
        "operationId",
        "entityId",
        "baseRevision",
        "serverRecord",
      ]);
      return {
        operationId: id(required(c, "operationId")),
        entityId: id(required(c, "entityId")),
        baseRevision: nullableRevision(required(c, "baseRevision")),
        serverRecord: decodeChange(required(c, "serverRecord")),
      };
    }),
    rejected: v.rejected.map((x) => {
      const r = onlyKeys(x, ["operationId", "code", "retryable"]);
      const code = enumValue(required(r, "code"), ERROR_CODES);
      const retryable = bool(required(r, "retryable"));
      if (retryable !== RETRYABLE_CODES.has(code)) fail("INVALID_FIELD");
      return { operationId: id(required(r, "operationId")), code, retryable };
    }),
  };
  const transferId = optionalTransferId(v);
  if (transferId !== undefined) {
    if (out.rejected.length || out.conflicts.length) fail("INVALID_FIELD");
    out.transferId = transferId;
  }
  const receipts = new Set();
  for (const receipt of [
    ...out.acknowledgements,
    ...out.conflicts,
    ...out.rejected,
  ]) {
    if (receipts.has(receipt.operationId)) fail("INVALID_FIELD");
    receipts.add(receipt.operationId);
  }
  for (const conflict of out.conflicts)
    if (conflict.serverRecord.entityId !== conflict.entityId)
      fail("INVALID_FIELD");
  if (transferId !== undefined && out.acknowledgements.length === 0)
    fail("INVALID_FIELD");
  if (hasField(v, "taskOrder")) out.taskOrder = decodeTaskOrderReply(v.taskOrder);
  return out;
}
function encodeSyncRequest(value, options) {
  return plainClone(decodeSyncRequest(value, options));
}
function encodeSyncResponse(value, options) {
  return plainClone(decodeSyncResponse(value, options));
}
function validateVerifiedActor(request, actor, options) {
  if (
    !actor ||
    actor.verified !== true ||
    typeof actor.uid !== "string" ||
    actor.uid.trim().length === 0
  )
    fail("ACTOR_MISMATCH");
  const envelope = record(request);
  if (
    typeof envelope.expectedUid !== "string" ||
    envelope.expectedUid !== actor.uid
  )
    fail("ACTOR_MISMATCH");
  return decodeSyncRequest(envelope, options);
}

module.exports = {
  PROTOCOL_VERSION,
  SYNC_POLICY,
  MAX_STRING_LENGTH: MAX_STRING,
  MAX_ID_LENGTH: MAX_ID,
  TASK_ORDER_PAGE_SIZE,
  MAX_WORKSPACE_LABEL_LENGTH: MAX_WORKSPACE_LABEL,
  createSyncError,
  decodeSyncRequest,
  encodeSyncRequest,
  decodeSyncResponse,
  encodeSyncResponse,
  validateVerifiedActor,
};
