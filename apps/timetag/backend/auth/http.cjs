const { AuthUnavailableError, createAuthServiceFromEnvironment } = require('./service.cjs');
const { createFirebaseDevAuthServiceFromEnvironment } = require('./firebase-dev-service.cjs');
const { createFirebaseProductionAuthServiceFromEnvironment } = require('./firebase-production-service.cjs');
const {
  ADMISSION_SCOPE_COOKIE, AdmissionUnavailableError, InvalidAdmissionScopeError, createAdmission, createBrowserAdmission,
  createPublication, isProtectedAdmissionCookie, resolveSelectedBrowserIdentity,
} = require('./admission.cjs');
const { hashAdmissionToken, isAdmissionToken, openAdmissionStores } = require('./admission-store.cjs');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const MAX_JSON_BYTES = 8 * 1024;
let cachedService;
let cachedEnvironmentKey;
let cachedAdmission;
const accountProofContext = new AsyncLocalStorage();

class RequestRejectedError extends Error {}
class UnauthenticatedError extends Error {}

function json(status, value, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

function admissionResponse({ status, body: value }, headers = {}) {
  return value === null
    ? new Response(null, { status, headers: { 'cache-control': 'no-store', ...headers } })
    : json(status, value, headers);
}

function readCookie(request, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`).exec(request.headers.get('cookie') ?? '');
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function cookieJar(request) {
  const values = new Map();
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 0) continue;
    const name = pair.slice(0, separator).trim();
    if (values.has(name)) {
      values.set(name, null);
      continue;
    }
    try { values.set(name, decodeURIComponent(pair.slice(separator + 1))); }
    catch { values.set(name, null); }
  }
  return values;
}

/** Request-local dependencies for isolated real-handler verification. */
function withAccountProofContext(context, callback) {
  return accountProofContext.run(context, callback);
}

function subscriptionAdmissionEnabled() {
  return accountProofContext.getStore()?.subscriptionAdmission === true;
}

function loopbackHttp(origin) {
  return origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
}

function runtimeMode(request, origin) {
  const mode = process.env.TIMETAG_PUSH_ADMISSION_MODE;
  if (mode === 'required') return mode;
  if (mode !== 'disabled' || !loopbackHttp(new URL(origin))) return null;
  const protectedCookies = [...cookieJar(request).keys()].some((name) => isProtectedAdmissionCookie(origin, name));
  const pushBindings = ['TIMETAG_SYNC_DATABASE_URL', 'TIMETAG_PUSH_DATA_DIR', 'TIMETAG_PUSH_VAPID_SUBJECT',
    'TIMETAG_PUSH_VAPID_PUBLIC_KEY', 'TIMETAG_PUSH_VAPID_PRIVATE_KEY', 'TIMETAG_PUSH_ADMISSION_AUTHORITY'];
  return protectedCookies || pushBindings.some((name) => Boolean(process.env[name])) ? null : 'disabled';
}

function openAccountAdmission() {
  const environment = process.env;
  const authority = environment.TIMETAG_PUSH_ADMISSION_AUTHORITY;
  const key = JSON.stringify([environment.TIMETAG_SYNC_DATABASE_URL, environment.TIMETAG_PUSH_DATA_DIR,
    environment.TIMETAG_AUTH_PROVIDER, authority]);
  if (cachedAdmission?.key === key) return cachedAdmission;
  closeCachedAdmission();
  try {
    const { store, publicationStore, close } = openAdmissionStores(environment);
    const trusted = isAdmissionToken(authority);
    cachedAdmission = {
      key, close, publicationStore, publication: createPublication({ store: publicationStore, runtime: true }),
      ...(trusted && {
        admission: createAdmission({ store, authority }),
        browserAdmission: createBrowserAdmission({ store, publicationStore, authority }),
      }),
    };
    return cachedAdmission;
  } catch {
    throw new AdmissionUnavailableError();
  }
}

function closeCachedAdmission() {
  const runtime = cachedAdmission;
  cachedAdmission = undefined;
  if (runtime) return Promise.resolve().then(runtime.close).catch(() => {});
}

function isolatedProof(proof) {
  return proof && ['admission', 'publication', 'browserAdmission', 'subscriptionAdmission'].some((key) => Object.hasOwn(proof, key));
}

function accountDependencies(request, service, proof, injected, allowUnavailable = false) {
  if (isolatedProof(proof) || injected) return { legacy: !proof?.runtime, ...proof };
  const origin = new URL(service.origin).origin;
  const mode = runtimeMode(request, origin);
  const hasProtected = [...cookieJar(request).keys()].some((name) => isProtectedAdmissionCookie(origin, name));
  if (mode === 'disabled') return { mode, legacy: true, runtime: true };
  if (mode === 'required' || hasProtected) {
    try { return { ...openAccountAdmission(), mode, runtime: true, legacy: false }; }
    catch (error) { if (hasProtected || !allowUnavailable) throw error; }
  }
  return { mode, runtime: true, legacy: false };
}

function pushRuntimeAllowed(request) {
  const proof = accountProofContext.getStore();
  const origin = proof?.service?.origin ?? process.env.TIMETAG_AUTH_ORIGIN;
  return Boolean(origin && runtimeMode(request, new URL(origin).origin) === 'required');
}

async function requestSessions(request, service, { publication, publicationStore, browserAdmission, needsAdmission = false, legacy = true } = {}) {
  const sessionName = service.sessionCookieName ?? 'timetag_auth_session';
  const origin = new URL(service.origin).origin;
  const cookies = publication ? cookieJar(request) : null;
  let identity = { origin, scope: cookies ? cookies.get(ADMISSION_SCOPE_COOKIE) : readCookie(request, ADMISSION_SCOPE_COOKIE) };
  if (browserAdmission) {
    if (!publication) throw new AdmissionUnavailableError();
    try {
      identity = await browserAdmission.resolve(origin, cookies, sessionName, { admission: needsAdmission });
    } catch (error) {
      if (needsAdmission || !(error instanceof InvalidAdmissionScopeError)) throw error;
      identity = publicationStore && !await browserAdmission.authorityAvailable(origin)
        ? await resolveSelectedBrowserIdentity(publicationStore, origin, cookies)
        : { origin, scope: null };
    }
    if (needsAdmission && !identity.scope) throw new InvalidAdmissionScopeError();
  } else if (publicationStore && publication) {
    identity = await resolveSelectedBrowserIdentity(publicationStore, origin, cookies);
  }
  const read = publication
    ? () => publication.sessions(identity, cookies)
    : () => ({ selected: legacy ? readCookie(request, sessionName) : null });
  return { identity, cookies, sessionName, read };
}

function sessionGeneration(value) {
  return crypto.createHash('sha256')
    .update('timetag-current-session-generation\0')
    .update(value)
    .digest('hex');
}

function isOpaqueSession(value) {
  return typeof value === 'string' && value.length >= 32 && value.length <= 128;
}

function validSessionGeneration(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function defaultService() {
  const key = `${process.env.TIMETAG_AUTH_PROVIDER ?? 'local'}\n${process.env.TIMETAG_AUTH_ORIGIN ?? ''}\n${process.env.TIMETAG_AUTH_DATA_DIR ?? ''}\n${process.env.TIMETAG_PROFILE_DATA_DIR ?? ''}\n${process.env.TIMETAG_SYNC_DATABASE_URL ?? ''}\n${process.env.TIMETAG_FIREBASE_PROJECT_ID ?? ''}\n${process.env.TIMETAG_FIREBASE_WEB_API_KEY ?? ''}\n${process.env.TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON ?? ''}\n${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? ''}`;
  if (!cachedService || cachedEnvironmentKey !== key) {
    cachedService?.close();
    const provider = process.env.TIMETAG_AUTH_PROVIDER ?? 'local';
    if (provider === 'firebase-dev') cachedService = createFirebaseDevAuthServiceFromEnvironment();
    else if (provider === 'firebase-production') cachedService = createFirebaseProductionAuthServiceFromEnvironment();
    else if (provider === 'local') cachedService = createAuthServiceFromEnvironment();
    else throw new AuthUnavailableError('TIMETAG_AUTH_PROVIDER is not supported');
    cachedEnvironmentKey = key;
  }
  return cachedService;
}

/** Trusted process-lifecycle seam; never route this through HTTP. */
function closeCachedAuthService() {
  cachedService?.close();
  cachedService = undefined;
  cachedEnvironmentKey = undefined;
  return closeCachedAdmission();
}

function requireLocalSameOrigin(request, service, needsOrigin) {
  const configured = new URL(service.origin);
  const host = request.headers.get('host');
  // Next may reconstruct Request.url from its bind host (for example localhost)
  // even when the browser supplied the configured 127.0.0.1 Host. Host is the
  // authoritative direct client header here; do not consult forwarded headers.
  if (!host || host.toLowerCase() !== configured.host.toLowerCase()) throw new RequestRejectedError();
  if (needsOrigin && request.headers.get('origin') !== configured.origin) throw new RequestRejectedError();
}

async function authenticatedAccount(service, selected) {
  const result = await service.current(selected);
  if (!result?.account?.id) throw new UnauthenticatedError('No current account');
  return result.account;
}

function subscriptionSelection(account, { selected, selectedId }) {
  if (!selected || !selectedId) throw new AdmissionUnavailableError();
  return { accountId: account.id, id: selectedId, tokenHash: hashAdmissionToken(selected) };
}

function requireSubscriptionDependencies({ admission, publication, browserAdmission }) {
  if (!admission || !publication || !browserAdmission) throw new AdmissionUnavailableError();
}

/**
 * Shared account boundary for sibling account-scoped handlers. Only an
 * opted-in subscription mutation gets a guard bound to its exact selection.
 */
async function currentAccount(request, { mutation = false, subscriptionWrite = false } = {}) {
  const proof = accountProofContext.getStore();
  const service = proof?.service ?? defaultService();
  requireLocalSameOrigin(request, service, mutation);
  const dependencies = accountDependencies(request, service, proof);
  const guarded = subscriptionWrite && (dependencies.runtime || proof?.subscriptionAdmission === true);
  if (guarded) {
    if (dependencies.runtime && dependencies.mode !== 'required') throw new AdmissionUnavailableError();
    requireSubscriptionDependencies(dependencies);
  }
  const { identity, read } = await requestSessions(request, service, { ...dependencies, needsAdmission: guarded }).catch((error) => {
    if (error instanceof InvalidAdmissionScopeError) throw new UnauthenticatedError('No current account');
    throw error;
  });
  const sessions = await read();
  const account = await authenticatedAccount(service, sessions.selected);
  if (!guarded) return { account };
  const selection = subscriptionSelection(account, sessions);
  const permit = request.headers.get('x-timetag-push-permit');
  if (dependencies.runtime && request.headers.get('x-timetag-session-generation') !== sessionGeneration(sessions.selected)) {
    return { account, authorizeSubscription: () => null };
  }
  const guard = dependencies.runtime ? dependencies.admission.effectWriteGuard : dependencies.admission.subscriptionWriteGuard;
  return { account, authorizeSubscription: guard(identity, selection, permit) };
}
async function requireCurrentAccount(request, options = {}) {
  const { account, ...authorization } = await currentAccount(request, options);
  return { accountId: account.id, ...authorization };
}

/**
 * Sync needs a verified identity, but must share the exact session read and
 * same-origin guard used by the rest of the account API.  This deliberately
 * returns no provider or cookie material.
 */
async function requireVerifiedAccount(request, options = {}) {
  const { account, ...authorization } = await currentAccount(request, options);
  if (account.emailVerified !== true) throw new RequestRejectedError('Email is not verified');
  return { uid: account.id, accountId: account.id, verified: true, ...authorization };
}

function requireSubscriptionWriteGuard(current) {
  if (typeof current.authorizeSubscription !== 'function') throw new AdmissionUnavailableError();
  return current.authorizeSubscription;
}

async function body(request) {
  const contentType = request.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().startsWith('application/json')) return null;
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isSafeInteger(contentLength) || contentLength > MAX_JSON_BYTES) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      received += next.value.byteLength;
      if (received > MAX_JSON_BYTES) { await reader.cancel(); return null; }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const text = new TextDecoder().decode(bytes);
  try { const parsed = JSON.parse(text); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; }
}

function sessionCookie(token, origin, name = 'timetag_auth_session', maxAge = 86400) {
  const secure = new URL(origin).protocol === 'https:' ? '; Secure' : '';
  // Cookies are host-scoped by the browser, not port-scoped. The configured origin and request checks above prevent this handler from accepting another port.
  return `${name}=${encodeURIComponent(token)}; Path=/api/account; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function normalizedOptionalText(value, maximum) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return Array.from(text).length <= maximum ? text || undefined : null;
}

function profilePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !['displayName', 'nickname', 'firstName', 'lastName', 'avatar'].includes(key))) return null;
  if (typeof value.displayName !== 'string') return null;
  const displayName = value.displayName.trim();
  if (!displayName || Array.from(displayName).length > 80) return null;
  const nickname = normalizedOptionalText(value.nickname, 32);
  const firstName = normalizedOptionalText(value.firstName, 80);
  const lastName = normalizedOptionalText(value.lastName, 80);
  if (nickname === null || firstName === null || lastName === null) return null;
  if (value.avatar === undefined) return { displayName, ...(nickname === undefined ? {} : { nickname }), ...(firstName === undefined ? {} : { firstName }), ...(lastName === undefined ? {} : { lastName }) };
  if (!value.avatar || typeof value.avatar !== 'object' || Array.isArray(value.avatar)) return null;
  const avatarKeys = Object.keys(value.avatar);
  let avatar;
  if (value.avatar.kind === 'initials' && avatarKeys.length === 1) avatar = { kind: 'initials' };
  else if (value.avatar.kind === 'preset' && avatarKeys.length === 2 && typeof value.avatar.id === 'string' && ['sun', 'moon', 'leaf', 'star'].includes(value.avatar.id)) avatar = { kind: 'preset', id: value.avatar.id };
  else return null;
  return { displayName, ...(nickname === undefined ? {} : { nickname }), ...(firstName === undefined ? {} : { firstName }), ...(lastName === undefined ? {} : { lastName }), avatar };
}

// Firebase custom UIDs are opaque provider identifiers (for example
// `customer:42`), so this is only a bounded transport precondition. The
// service must still compare it exactly with the authenticated account.
function validAccountId(value) { return typeof value === 'string' && value.length > 0 && value.length <= 128; }
function validRevision(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value); }

/**
 * The App Router adapter forwards the original Request unchanged. This module
 * intentionally does not create routes, expose the local outbox, or log data.
 */
async function handleAccountRequest(request, { service: injectedService, admission } = {}) {
  let runtimeHeaders = {};
  try {
    const proof = accountProofContext.getStore();
    const service = injectedService ?? proof?.service ?? defaultService();
    const pathname = new URL(request.url).pathname;
    const action = pathname.replace(/^.*\/api\/account/, '') || '/';
    const mutation = request.method === 'POST';
    requireLocalSameOrigin(request, service, mutation);
    const firebaseManaged = service.provider === 'firebase-dev' || service.provider === 'firebase-production';
    const configuredMode = proof?.runtime ? proof.mode :
      !isolatedProof(proof) && !injectedService && runtimeMode(request, new URL(service.origin).origin);
    if (configuredMode) {
      runtimeHeaders = {
        'x-timetag-push-admission': configuredMode,
        'x-timetag-registration-mode': firebaseManaged ? 'managed' : 'local',
      };
    }
    const dependencies = accountDependencies(request, service, proof, injectedService, true);
    admission ??= dependencies.admission;
    const { publication, browserAdmission } = dependencies;
    const credentialAction = mutation && (action === '/login' || (firebaseManaged && action === '/register'));
    const admissionAction = mutation && action.startsWith('/admission/');
    if (dependencies.mode === 'disabled' && mutation && action === '/admission/bootstrap') {
      if (request.body !== null) return json(400, { error: 'invalid-admission-request' });
      return admissionResponse({ status: 204, body: null }, runtimeHeaders);
    }
    if (dependencies.runtime && (credentialAction || admissionAction) && dependencies.mode !== 'disabled') {
      if (dependencies.mode !== 'required') throw new AdmissionUnavailableError();
      requireSubscriptionDependencies(dependencies);
    }
    if (browserAdmission && mutation && action === '/admission/bootstrap') {
      if (!admission || !publication) throw new AdmissionUnavailableError();
      const { origin, protocol, hostname } = new URL(service.origin);
      const loopback = loopbackHttp({ protocol, hostname });
      if (protocol !== 'https:' && !loopback) throw new RequestRejectedError();
      if (request.body !== null) return json(400, { error: 'invalid-admission-request' });
      const result = await browserAdmission.bootstrap(origin, cookieJar(request), service.sessionCookieName ?? 'timetag_auth_session');
      const { candidate } = result;
      return admissionResponse(result, { ...runtimeHeaders, ...(candidate && {
        'set-cookie': sessionCookie(candidate.value, origin, candidate.name, candidate.maxAge),
      }) });
    }
    const needsAdmission = mutation && (action.startsWith('/admission/') || action === '/login' || (firebaseManaged && action === '/register'));
    const subscriptionAction = proof?.subscriptionAdmission === true && mutation && action.startsWith('/admission/push/');
    if (subscriptionAction) requireSubscriptionDependencies({ admission, publication, browserAdmission });
    const { sessionName, identity, cookies, read } = await requestSessions(request, service, { ...dependencies, needsAdmission });

    if (dependencies.runtime && admission && admissionAction && action.startsWith('/admission/push/')) {
      const jsonAction = ['/admission/push/effect', '/admission/push/recover', '/admission/push/reconcile', '/admission/push/withdraw'].includes(action);
      const value = jsonAction ? await body(request) : null;
      if (jsonAction ? !value : request.body !== null) return json(400, { error: 'invalid-admission-request' });
      let selection;
      if (['/admission/push/arm', '/admission/push/authorize-write', '/admission/push/withdraw', '/admission/push/reconcile'].includes(action) ||
          action === '/admission/push/effect' && value.action === 'begin' && request.headers.has('x-timetag-session-generation')) {
        const sessions = await read();
        const account = await authenticatedAccount(service, sessions.selected);
        if (request.headers.get('x-timetag-session-generation') !== sessionGeneration(sessions.selected)) {
          return json(409, { error: 'invalid-push-permit' });
        }
        selection = subscriptionSelection(account, sessions);
      }
      return admissionResponse(await admission.handleEffectAction(action, identity, request, value, selection));
    }

    if (subscriptionAction) {
      if (request.body !== null) return json(400, { error: 'invalid-admission-request' });
      let selection;
      if (['/admission/push/arm', '/admission/push/start', '/admission/push/authorize-write'].includes(action)) {
        const sessions = await read();
        selection = subscriptionSelection(await authenticatedAccount(service, sessions.selected), sessions);
      }
      const decision = await admission.handleSubscriptionAction(action, identity, request, selection);
      if (decision) return admissionResponse(decision);
    }

    if (admission && mutation && action.startsWith('/admission/')) {
      const publicationDecision = await publication?.handle(action, identity, request, admission, cookies);
      const decision = publicationDecision ?? await admission.handle(action, identity, request, { usePublication: Boolean(publication) });
      if (decision) return admissionResponse(decision);
    }

    async function issue(purpose, payload) {
      if (!admission) throw new AdmissionUnavailableError();
      const ticket = request.headers.get('x-timetag-admission-ticket');
      const begin = await publication.begin(identity, admission, ticket, purpose);
      if (begin.status !== 204) return { response: admissionResponse(begin) };
      let result;
      try {
        result = await service[purpose](payload);
      } catch (error) {
        // This handler can no longer publish a cookie. An external provider
        // may still have acted, so return the failure without retrying it.
        await publication.finish(identity, admission, begin.receipt);
        throw error;
      }
      const willPublish = purpose === 'login'
        ? result?.state === 'authenticated'
        : result?.state === 'verification-requested' || result?.state === 'verification-unavailable';
      const name = await publication.finish(identity, admission, begin.receipt, willPublish ? result.token : null);
      if (willPublish && !name) throw new AuthUnavailableError('Session publication was not recorded');
      return { result, name };
    }

    if (request.method === 'POST' && action === '/register') {
      const payload = await body(request) ?? {};
      const issued = publication && firebaseManaged ? await issue('register', payload) : { result: await service.register(payload) };
      if (issued.response) return issued.response;
      const { result, name = sessionName } = issued;
      if (firebaseManaged) {
        if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
        if (result.state === 'duplicate') return json(202, { state: 'accepted' });
        if (!result.token || (publication && !issued.name)) return json(503, { error: 'auth-unavailable' });
        const headers = { 'set-cookie': sessionCookie(result.token, service.origin, name, 3600) };
        if (publication) headers['x-timetag-session-generation'] = sessionGeneration(result.token);
        return json(201, { state: result.state }, headers);
      }
      return result.state === 'invalid-request' ? json(400, { error: 'invalid-request' }) : json(202, result);
    }
    if (request.method === 'POST' && action === '/verification/request') {
      if (!firebaseManaged) return json(202, service.requestVerification(await body(request) ?? {}));
      const payload = await body(request) ?? {};
      const { selected } = await read();
      const result = await service.requestVerification(selected, payload.expectedAccountId);
      // Do not let a delayed invalid-session response delete a newer session
      // cookie that a different request has already established. The provider
      // token is still removed by the service and later login converges the
      // browser cookie normally.
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'quota') return json(429, { error: 'rate-limited' });
      if (result.state === 'verification-unavailable') return json(503, { error: 'auth-unavailable' });
      return json(202, { state: 'accepted' });
    }
    if (request.method === 'POST' && action === '/verify') {
      if (firebaseManaged) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
      const payload = await body(request) ?? {};
      const { selected } = await read();
      const current = await service.current(selected);
      // A session for another account must never redeem a link for this one.
      const result = current.account && current.account.email !== String(payload.email ?? '').trim().toLowerCase()
        ? { state: 'verification-unavailable' }
        : service.verify(payload);
      return result.state === 'verified' ? json(200, result) : json(400, result);
    }
    if (request.method === 'POST' && action === '/login') {
      const payload = await body(request) ?? {};
      let result;
      let name = sessionName;
      if (publication) {
        const issued = await issue('login', payload);
        if (issued.response) return issued.response;
        result = issued.result;
        name = issued.name;
      } else if (admission) {
        const ticket = request.headers.get('x-timetag-admission-ticket');
        const proof = await admission.beginLogin(identity, ticket);
        if (proof.status !== 204) return admissionResponse(proof);
        try {
          result = await service.login(payload);
        } finally {
          await admission.finishLogin(identity, ticket, result?.state === 'authenticated');
        }
      } else {
        result = await service.login(payload);
      }
      if (result.state !== 'authenticated') return json(401, { error: 'invalid-credentials' });
      const headers = {
        'cache-control': 'no-store',
        'set-cookie': sessionCookie(result.token, service.origin, name, firebaseManaged ? 3600 : 86400),
      };
      if (publication) headers['x-timetag-session-generation'] = sessionGeneration(result.token);
      return new Response(null, { status: 204, headers });
    }
    if (request.method === 'POST' && action === '/password/reset') {
      if (!firebaseManaged) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
      const result = await service.requestPasswordReset(await body(request) ?? {});
      if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
      if (result.state === 'quota') return json(429, { error: 'rate-limited' });
      if (result.state === 'unavailable') return json(503, { error: 'auth-unavailable' });
      return json(202, { state: 'accepted' });
    }
    if (request.method === 'POST' && action === '/profile') {
      const expectedRevision = request.headers.get('if-match');
      if (expectedRevision === null || expectedRevision === '') return json(428, { error: 'precondition-required' });
      const payload = await body(request);
      const profile = payload && profilePayload(payload.profile);
      if (!payload || Object.keys(payload).some((key) => !['expectedAccountId', 'profile'].includes(key)) || !validAccountId(payload.expectedAccountId) || !validRevision(expectedRevision) || !profile) return json(412, { error: 'precondition-failed' });
      const { selected } = await read();
      const result = await service.updateProfile(selected, payload.expectedAccountId, expectedRevision, profile);
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'precondition-failed') return json(412, { error: 'precondition-failed' });
      if (result.state === 'conflict') return json(409, { error: 'profile-conflict', profile: result.profile });
      if (result.state !== 'updated') return json(503, { error: 'auth-unavailable' });
      return json(200, { account: result.account, profile: result.profile });
    }
    if (request.method === 'POST' && action === '/logout') {
      const payload = await body(request);
      const allowedKeys = publication ? ['expectedAccountId', 'expectedSessionGeneration'] : ['expectedAccountId'];
      if (!payload || Object.keys(payload).some((key) => !allowedKeys.includes(key)) ||
          !validAccountId(payload.expectedAccountId) || (publication && !validSessionGeneration(payload.expectedSessionGeneration))) {
        return json(412, { error: 'precondition-failed' });
      }
      const { selected, selectedId } = await read();
      if (publication) {
        if (!selected) return json(401, { error: 'unauthenticated' });
        if (sessionGeneration(selected) !== payload.expectedSessionGeneration) return json(412, { error: 'precondition-failed' });
      }
      const result = await service.logout(selected, payload.expectedAccountId);
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'precondition-failed') return json(412, { error: 'precondition-failed' });
      if (result.state !== 'logged-out') return json(503, { error: 'auth-unavailable' });
      if (publication) await publication.clearSelected(identity, selectedId, selected, firebaseManaged ? 3600 : 86400);
      // Do not clear the cookie: fixed-name Firebase cookies may now name a
      // newer session, and local cookies need no browser mutation after revoke.
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    if (request.method === 'GET' && action === '/current') {
      const negotiated = request.headers.get('x-timetag-session-contract') === '1';
      let sessions = await read();
      const { pending, pendingId } = sessions;
      let session = sessions.selected;
      let result;
      if (negotiated && admission && pending) {
        try {
          // A pending credential needs strict scope proof before it can replace the selection.
          if (browserAdmission) {
            const admissionIdentity = await browserAdmission.resolve(identity.origin, cookies, sessionName, { admission: true });
            if (admissionIdentity.scope !== identity.scope) throw new InvalidAdmissionScopeError();
          }
          const candidate = await service.current(pending);
          const current = validAccountId(candidate.account?.id);
          if (!current && candidate.account !== null) throw new AuthUnavailableError('Invalid session readback');
          const settled = await publication.settleReadback(identity, admission, pendingId, pending, current);
          if (settled && current) {
            session = pending;
            result = candidate;
          }
        } catch (error) {
          // A failed readback must leave an exact selection usable.
          if (!session && !(error instanceof AdmissionUnavailableError) && !(error instanceof InvalidAdmissionScopeError)) throw error;
        }
        if (!result) {
          sessions = await read();
          session = sessions.selected;
        }
      }
      result ??= await service.current(session);
      const { clearSession, ...response } = result;
      // Existing local/firebase-dev clients retain their byte-for-byte current response until they explicitly negotiate the additive contract.
      if (negotiated && !response.capabilities?.sessionProof) {
        response.capabilities = { ...(response.capabilities ?? { passwordReset: firebaseManaged }), sessionProof: firebaseManaged ? 'firebase-dev-v1' : 'local-v1', sync: response.account?.emailVerified === true };
      }
      // Firebase's fixed cookie name means an old response cannot safely
      // delete it: the browser might already hold a newer opaque session.
      // This marker is intentionally derived from the opaque cookie with a
      // distinct domain label. It lets a negotiated client discard a delayed
      // response for a replaced same-account session without exposing either
      // the cookie or its server lookup digest.
      const headers = negotiated ? { ...runtimeHeaders } : {};
      if (negotiated && response.account && isOpaqueSession(session)) {
        headers['x-timetag-session-generation'] = sessionGeneration(session);
        if (publication) headers['x-timetag-logout-contract'] = 'generation';
      } else if (negotiated && sessions.selectedMissing) {
        headers['x-timetag-session-state'] = 'credential-lost';
      }
      return json(200, response, headers);
    }
    return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
  } catch (error) {
    if (error instanceof RequestRejectedError) return json(403, { error: 'forbidden' });
    if (error instanceof UnauthenticatedError) return json(401, { error: 'unauthenticated' });
    if (error instanceof InvalidAdmissionScopeError) return json(409, { error: 'invalid-admission-scope' });
    if (error instanceof AdmissionUnavailableError) return json(503, { error: 'admission-unavailable' }, runtimeHeaders);
    if (error instanceof AuthUnavailableError) return json(503, { error: 'auth-unavailable' });
    return json(503, { error: 'auth-unavailable' });
  }
}

module.exports = {
  handleAccountRequest, closeCachedAuthService, requireCurrentAccount, requireVerifiedAccount, subscriptionAdmissionEnabled,
  requireSubscriptionWriteGuard, withAccountProofContext, pushRuntimeAllowed, RequestRejectedError, UnauthenticatedError,
};
