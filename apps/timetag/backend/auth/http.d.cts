export function handleAccountRequest(request: Request): Promise<Response>;
/** Trusted process-lifecycle seam; it is not an HTTP endpoint. */
export function closeCachedAuthService(): void;
export function requireCurrentAccount(request: Request, options?: { mutation?: boolean }): Promise<{ accountId: string }>;
export function requireVerifiedAccount(request: Request, options?: { mutation?: boolean }): Promise<{ uid: string; accountId: string; verified: true }>;
