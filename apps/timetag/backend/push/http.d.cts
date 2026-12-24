export interface CurrentAccount { accountId: string; }
export interface PushResult { status: number; body: unknown; }
export interface PushService {
  health?(): { healthy: boolean; heartbeatAt?: string | null; };
  getConfig(): { applicationServerKey: string; };
  getSubscription(accountId: string, installationId: string): unknown;
  putSubscription(accountId: string, installationId: string, payload: unknown, idempotencyKey: string): PushResult;
  deleteSubscription(accountId: string, installationId: string, idempotencyKey: string): PushResult;
  putFocus(accountId: string, installationId: string, quietUntil: string | null, idempotencyKey: string): PushResult;
  executeReminderCommand(accountId: string, command: unknown, idempotencyKey: string): PushResult;
}
export function createPushHttpHandler(options: { service: PushService; requireCurrentAccount?: (request: Request, options: { mutation: boolean; }) => Promise<CurrentAccount>; }): (request: Request) => Promise<Response>;
export function handlePushRequest(request: Request): Promise<Response>;
