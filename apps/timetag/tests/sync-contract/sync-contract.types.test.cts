import type {
  LiveSyncChange,
  SyncChange,
  SyncOperation,
  SyncUpsertOperation,
  TaskSyncPayload,
  TodoSyncPayload,
} from '../../src/domain/sync-contract/index.cjs';
import { SYNC_POLICY } from '../../src/domain/sync-contract/index.cjs';

declare const taskPayload: TaskSyncPayload;
declare const todoPayload: TodoSyncPayload;

const frozenPolicy: typeof SYNC_POLICY = {
  historyDays: 30,
  tombstoneDays: 30,
  backupIntervalHours: 24,
  backupRetentionDays: 7,
  recoveryTimeHours: 4,
  recoveryPointHours: 24,
};
// @ts-expect-error policy fields are immutable to consumers
frozenPolicy.historyDays = 7;

const taskUpsert: SyncUpsertOperation = {
  operationId: 'operation-task',
  entity: 'task',
  kind: 'upsert',
  entityId: 'task-1',
  baseRevision: null,
  occurredAt: '2026-12-26T16:00:00.000Z',
  payload: taskPayload,
};

const todoOperation: SyncOperation = {
  operationId: 'operation-todo',
  entity: 'todo',
  kind: 'upsert',
  entityId: 'todo-1',
  baseRevision: 1,
  occurredAt: '2026-12-26T16:00:00.000Z',
  payload: todoPayload,
};

const taskChange: LiveSyncChange = {
  entity: 'task',
  entityId: 'task-1',
  revision: 2,
  deleted: false,
  payload: taskPayload,
};

const todoChange: SyncChange = {
  entity: 'todo',
  entityId: 'todo-1',
  revision: 2,
  deleted: false,
  payload: todoPayload,
};

function narrowedPayloads(operation: SyncOperation, change: SyncChange) {
  if (operation.kind === 'upsert' && operation.entity === 'task') {
    const payload: TaskSyncPayload = operation.payload;
    void payload;
  }
  if (!change.deleted && change.entity === 'todo') {
    const payload: TodoSyncPayload = change.payload;
    void payload;
  }
}

// @ts-expect-error a task operation cannot carry a todo payload
const invalidUpsert: SyncUpsertOperation = { ...taskUpsert, payload: todoPayload };
// @ts-expect-error a task SyncOperation cannot carry a todo payload
const invalidOperation: SyncOperation = { ...taskUpsert, payload: todoPayload };
// @ts-expect-error a task LiveSyncChange cannot carry a todo payload
const invalidLiveChange: LiveSyncChange = { ...taskChange, payload: todoPayload };
// @ts-expect-error a task SyncChange cannot carry a todo payload
const invalidChange: SyncChange = { ...taskChange, payload: todoPayload };

void todoOperation;
void todoChange;
void narrowedPayloads;
void frozenPolicy;
void invalidUpsert;
void invalidOperation;
void invalidLiveChange;
void invalidChange;
