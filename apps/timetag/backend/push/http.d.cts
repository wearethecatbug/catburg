export interface CurrentAccount { accountId: string; }
export interface PushResult { status: number; body: unknown; }
export type PushResultOrPromise = PushResult | Promise<PushResult>;
export type ValueOrPromise<T> = T | Promise<T>;
export interface PushService {
  health?(): ValueOrPromise<{ healthy: boolean; heartbeatAt?: string | null; oldestQueuedAgeMs?: number | null; unknownCount?: number; lastError?: string | null; }>;
  getConfig(): ValueOrPromise<{ applicationServerKey: string | null; }>;
  getSubscription(accountId: string, installationId: string): ValueOrPromise<unknown>;
  putSubscription(accountId: string, installationId: string, payload: unknown, idempotencyKey: string, expectedVersion?: number): PushResultOrPromise;
  deleteSubscription(accountId: string, installationId: string, idempotencyKey: string, pendingCreate?: boolean): PushResultOrPromise;
  putFocus(accountId: string, installationId: string, quietUntil: string | null, idempotencyKey: string): PushResultOrPromise;
  executeReminderCommand(accountId: string, command: unknown, idempotencyKey: string): PushResultOrPromise;
  fallbackForLocalDelivery?(accountId: string, input: unknown, taskProof?: { taskId: string; taskRevision: number }): PushResultOrPromise;
}
export function createPushHttpHandler(options: { service: PushService; requireCurrentAccount?: (request: Request, options: { mutation: boolean; }) => Promise<CurrentAccount>; }): (request: Request) => Promise<Response>;
export function handlePushRequest(request: Request): Promise<Response>;
export function closeCachedPushRuntime(): Promise<void>;
