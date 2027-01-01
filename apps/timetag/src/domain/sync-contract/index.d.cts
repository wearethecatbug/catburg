import type { Task } from "../task.types";
import type { TodoItem } from "../todo.types";
import type { WorkspaceEntry } from "../workspaces";

export const PROTOCOL_VERSION: 1;
export const MAX_STRING_LENGTH: 10000;
export const MAX_ID_LENGTH: 160;
export const TASK_ORDER_PAGE_SIZE: 500;
export const MAX_WORKSPACE_LABEL_LENGTH: 256;
export const SYNC_POLICY: {
  readonly historyDays: 30;
  readonly tombstoneDays: 30;
  readonly backupIntervalHours: 24;
  readonly backupRetentionDays: 7;
  readonly recoveryTimeHours: 4;
  readonly recoveryPointHours: 24;
};
export type SyncEntity = "task" | "todo" | "workspace" | "reminder";
export type SyncErrorCode =
  | "INVALID_ENVELOPE"
  | "UNSUPPORTED_PROTOCOL"
  | "UNKNOWN_FIELD"
  | "INVALID_FIELD"
  | "DUPLICATE_OPERATION"
  | "ACTOR_MISMATCH"
  | "STALE_REVISION"
  | "CONFLICT"
  | "TOMBSTONED"
  | "CURSOR_INVALID"
  | "RESYNC_REQUIRED"
  | "UNAVAILABLE";

export type TaskSyncPayload = Omit<Task, "reminders">;
export type TodoSyncPayload = TodoItem;
export type WorkspaceSyncPayload = WorkspaceEntry & {
  id: Exclude<WorkspaceEntry["id"], "all">;
};
export interface ReminderSyncPayload {
  id: string;
  title?: string;
  taskId?: string;
  detached?: boolean;
  enabled: boolean;
  snoozedUntil?: string;
  lastFiredOccurrenceId?: string;
  lastFiredAt?: string;
  snoozedForOccurrenceId?: string;
  snoozeConsumedOccurrenceId?: string;
  deleted?: boolean;
  kind: "scheduled" | "legacy-marker";
  markerId?: string;
  state: "active" | "cancelled" | "failed" | "already-delivered";
  schedule?: {
    cadence:
      | "once"
      | "daily"
      | "weekly"
      | "monthly"
      | "monthly-last-day"
      | "yearly";
    localDate: string;
    localTime: string;
    timeZone: string;
    anchorDate?: string;
    missingDatePolicy?: "skip" | "last-day";
    nextOccurrenceAt: string;
  };
}

export interface EntityPayloadMap {
  task: TaskSyncPayload;
  todo: TodoSyncPayload;
  workspace: WorkspaceSyncPayload;
  reminder: ReminderSyncPayload;
}

export type SyncUpsertOperation<E extends SyncEntity = SyncEntity> =
  E extends SyncEntity
    ? {
        operationId: string;
        entity: E;
        kind: "upsert";
        entityId: string;
        baseRevision: number | null;
        occurredAt: string;
        payload: EntityPayloadMap[E];
      }
    : never;
export type SyncDeleteOperation<E extends SyncEntity = SyncEntity> = {
  operationId: string;
  entity: E;
  kind: "delete";
  entityId: string;
  baseRevision: number;
  occurredAt: string;
};
export type SyncOperation = SyncUpsertOperation | SyncDeleteOperation;

export type LiveSyncChange<E extends SyncEntity = SyncEntity> =
  E extends SyncEntity
    ? {
        entity: E;
        entityId: string;
        revision: number;
        deleted: false;
        payload: EntityPayloadMap[E];
      } & (E extends 'task' ? { firstLiveRevision?: number } : { firstLiveRevision?: never })
    : never;
export type TombstoneSyncChange<E extends SyncEntity = SyncEntity> = {
  entity: E;
  entityId: string;
  revision: number;
  deleted: true;
  firstLiveRevision?: never;
};
export type SyncChange = LiveSyncChange | TombstoneSyncChange;

export interface TaskOrderRead {
  revision?: number;
  offset: number;
}

interface TaskOrderWriteBody {
  operationId: string;
  expectedRevision: number;
  idsInOrder: string[];
}

export type TaskOrderWrite = TaskOrderWriteBody & (
  | { part?: never; parts?: never }
  | { part: number; parts: number }
);

export type TaskOrderRequest = { version: 1 } & (
  | { read: TaskOrderRead; write?: never }
  | { write: TaskOrderWrite; read?: never }
);

export interface TaskOrderPage {
  revision: number;
  initialized: boolean;
  ids: string[];
  nextOffset: number | null;
}

export type TaskOrderWriteResult =
  | { kind: 'ack'; operationId: string; acceptedRevision: number }
  | { kind: 'stale'; operationId: string }
  | { kind: 'staged'; operationId: string; part: number };

/** A replayed write acknowledgement can refer to an earlier revision than the page returned alongside it. */
export interface TaskOrderReply {
  version: 1;
  page: TaskOrderPage;
  write?: TaskOrderWriteResult;
}

export interface SyncCodecOptions { allowTaskOrder?: boolean }

export interface SyncRequest {
  protocolVersion: 1;
  requestId: string;
  expectedUid: string;
  deviceId: string;
  cursor: string | null;
  operations: SyncOperation[];
  transferId?: string;
  taskOrder?: TaskOrderRequest;
}
export interface SyncAcknowledgement {
  operationId: string;
  entityId: string;
  revision: number;
}
export interface SyncConflict {
  operationId: string;
  entityId: string;
  baseRevision: number | null;
  serverRecord: SyncChange & { firstLiveRevision?: never };
}
export interface SyncRejection {
  operationId: string;
  code: SyncErrorCode;
  retryable: boolean;
}
export interface SyncResponse {
  protocolVersion: 1;
  requestId: string;
  expectedUid: string;
  deviceId: string;
  cursor: string | null;
  changes: SyncChange[];
  acknowledgements: SyncAcknowledgement[];
  conflicts: SyncConflict[];
  rejected: SyncRejection[];
  transferId?: string;
  taskOrder?: TaskOrderReply;
}
export interface VerifiedActor {
  uid: string;
  verified: true;
}
export interface SyncErrorDetails {
  code: SyncErrorCode;
  retryable: boolean;
}
export interface SyncContractError extends Error, SyncErrorDetails {}

export function createSyncError(code: SyncErrorCode): SyncErrorDetails;
export function decodeSyncRequest(value: unknown, options?: SyncCodecOptions): SyncRequest;
export function encodeSyncRequest(value: SyncRequest, options?: SyncCodecOptions): SyncRequest;
export function decodeSyncResponse(value: unknown, options?: SyncCodecOptions): SyncResponse;
export function encodeSyncResponse(value: SyncResponse, options?: SyncCodecOptions): SyncResponse;
export function validateVerifiedActor(
  request: unknown,
  actor: VerifiedActor,
  options?: SyncCodecOptions,
): SyncRequest;
