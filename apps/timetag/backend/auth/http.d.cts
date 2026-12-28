/** `service` is a trusted in-process test seam; the App Router passes no options. */
export function handleAccountRequest(request: Request, options?: { service?: unknown }): Promise<Response>;
/** Trusted process-lifecycle seam; it is not an HTTP endpoint. */
export function closeCachedAuthService(): void;
export function requireCurrentAccount(request: Request, options?: { mutation?: boolean }): Promise<{ accountId: string }>;
export function requireVerifiedAccount(request: Request, options?: { mutation?: boolean }): Promise<{ uid: string; accountId: string; verified: true }>;
