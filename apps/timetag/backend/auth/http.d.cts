export function handleAccountRequest(request: Request): Promise<Response>;
/** Trusted process-lifecycle seam; it is not an HTTP endpoint. */
export function closeCachedAuthService(): void;
