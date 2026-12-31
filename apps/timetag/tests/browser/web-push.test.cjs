const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable TimeTag browser target.');

const target = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || target.port === '3003' || target.username || target.password || target.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and cannot target :3003.');
}

const account = {
  id: '0fcb36e9-b2f4-4e61-9c4c-d20e8acdf5f9',
  name: 'Push test account',
  email: 'push-account@example.test',
  emailVerified: true,
};
const subscription = {
  endpoint: 'https://push.invalid/subscription/device-0001',
  expirationTime: null,
  keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
};
const priorSubscription = {
  endpoint: 'https://push.invalid/subscription/previous-account-device',
  expirationTime: null,
  keys: { p256dh: 'previous-p256dh', auth: 'previous-auth' },
};
const applicationServerKey = `BA${'A'.repeat(85)}`;
const priorSubscriptionFingerprint = createHash('sha256').update(priorSubscription.endpoint, 'utf8').digest('hex');
const fixtureAdmission = new WeakMap();
const fixtureAdmissionConflicts = new WeakSet();
const fixtureGeneration = (owner) => createHash('sha256').update(`TimeTag browser fixture: ${owner.id}`).digest('hex');

function fixtureAccountHeaders(headers = {}) {
  return { 'x-timetag-push-admission': 'required', 'x-timetag-registration-mode': 'local', ...headers };
}

function routeFixtureCurrent(page, matcher, handler) {
  return page.route(matcher, (route) => handler({
    request: () => route.request(),
    fallback: () => route.fallback(),
    fulfill(options) {
      const profile = options.json ?? (options.body ? JSON.parse(options.body) : null);
      const headers = fixtureAccountHeaders(profile?.account ? {
        'x-timetag-session-generation': fixtureGeneration(profile.account),
      } : {});
      return route.fulfill({ ...options, headers: { ...headers, ...options.headers } });
    },
  }));
}

function routeFixtureLogin(page, matcher, generation, handler) {
  return page.route(matcher, async (route) => {
    const request = route.request();
    const state = fixtureAdmission.get(page.context());
    assert.ok(state, 'each synthetic credential route has a fixture admission boundary');
    const ticket = await request.headerValue('x-timetag-admission-ticket');
    assert.equal(state.tickets.get(page)?.delete(ticket), true, 'each UI credential POST uses its own freshly prepared fixture ticket once');
    state.logins.add(page);
    try {
      await handler({
        request: () => request,
        fulfill(options) {
          return route.fulfill(options.status === 204 ? {
            ...options, headers: { ...fixtureAccountHeaders(), ...options.headers, 'x-timetag-session-generation': generation() },
          } : options);
        },
      });
    } finally {
      state.logins.delete(page);
    }
  });
}

// These responses stand in for collaborators in the older UI scenarios.
// The integrated-admission cases below use real handlers for all admission and subscription operations.
async function installFixtureAdmissionRoutes(page, options = {}) {
  let state = fixtureAdmission.get(page.context());
  if (!state) {
    state = { sequence: 0, tickets: new WeakMap(), logins: new Set(), permits: new Map(),
      withdrawals: new Map(), writes: new Map(), events: [] };
    fixtureAdmission.set(page.context(), state);
  }
  const opaque = (label) => `fixture-${label}-${++state.sequence}`;
  const pageTickets = new Set();
  state.tickets.set(page, pageTickets);
  page.on('close', () => {
    state.logins.delete(page);
    for (const permit of state.permits.values()) if (permit.page === page) permit.segment = null;
  });
  await page.route('**/api/account/admission/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const action = path.slice('/api/account/admission/'.length);
    const headers = await request.allHeaders();
    const body = request.postDataJSON();
    const complete = () => route.fulfill({ status: 204 });
    const blocked = (error) => {
      fixtureAdmissionConflicts.add(request);
      return route.fulfill({ status: 409, json: { error } });
    };
    assert.equal(request.method(), 'POST');
    assert.equal(headers.origin, target.origin);
    const permit = state.permits.get(headers['x-timetag-push-permit']);
    const nativeHeld = [...state.permits.values()].some((grant) => grant.segment?.kind !== undefined && grant.segment.kind !== 'local');
    const event = { page, action, headers, body };
    state.events.push(event);
    const grant = (role = 'owner', details = {}, provenance = {}) => {
      const token = opaque('permit');
      const owner = opaque('owner');
      Object.assign(event, { grant: { token, role } });
      state.permits.set(token, { page, owner, role, generation: headers['x-timetag-session-generation'], segment: null, ...provenance });
      return route.fulfill({ json: { permit: token, owner, role, ...details } });
    };
    if (action === 'bootstrap') {
      assert.equal(body, null);
      return route.fulfill({ status: 204, headers: fixtureAccountHeaders() });
    }
    if (action === 'sign-in' || action === 'register') {
      assert.equal(body, null);
      if (options.waitForNative && nativeHeld) return blocked('push-held');
      const ticket = opaque(action);
      pageTickets.add(ticket);
      return route.fulfill({ json: { ticket } });
    }
    if (action === 'publication/status') return route.fulfill({ json: { publication: null } });
    if (action === 'push/status') return route.fulfill({ json: { state: 'idle' } });
    const needsSelection = action === 'push/arm' || action === 'push/authorize-write' || action === 'push/withdraw'
      || (action === 'push/effect' && body?.action === 'begin' && headers['x-timetag-session-generation'] !== undefined);
    if (needsSelection && options.selectedGeneration) {
      const generation = options.selectedGeneration();
      if (generation === null) return route.fulfill({ status: 401, json: { error: 'unauthenticated' } });
      if (headers['x-timetag-session-generation'] !== generation) return blocked('invalid-push-permit');
    }
    if (action === 'push/arm') {
      assert.equal(body, null);
      assert.match(headers['x-timetag-session-generation'] ?? '', /^[a-f0-9]{64}$/);
      assert.match(headers['x-timetag-push-purpose'] ?? '', /^(enable|maintenance|retry)$/);
      if (state.logins.size > 0 || options.preventPush?.()) return blocked('sign-in-pending');
      const departing = headers['x-timetag-push-fingerprint'];
      return grant('owner', departing ? { departure: state.compensated === departing ? 'compensated' : 'superseded' } : {});
    }
    if (action === 'push/withdraw') {
      assert.match(body?.installationId ?? '', /^[a-f0-9-]{36}$/);
      assert.equal(typeof body.pendingCreate, 'boolean');
      assert.match(headers['x-timetag-session-generation'] ?? '', /^[a-f0-9]{64}$/);
      const key = headers['idempotency-key'];
      assert.ok(key);
      await options.beforeWithdrawal?.({ installationId: body.installationId, key, pendingCreate: body.pendingCreate });
      if (state.logins.size > 0 || options.preventPush?.()) return blocked('sign-in-pending');
      const tuple = JSON.stringify([body.installationId, key, body.pendingCreate]);
      const previous = state.withdrawals.get(tuple);
      state.withdrawals.set(tuple, page);
      const prior = state.writes.get(body.installationId);
      if (prior?.method === 'PUT') prior.fencedBy = tuple;
      return grant(previous && previous !== page ? 'remote-only' : 'owner');
    }
    if (action === 'push/effect' && body?.action === 'compensate') {
      assert.match(body.fingerprint, /^[a-f0-9]{64}$/);
      if (state.logins.size > 0) return blocked('sign-in-pending');
      if (options.retired && !options.retired()) return blocked('invalid-push-permit');
      if (options.preservePeerEndpoint) return blocked('invalid-push-permit');
      return grant('owner', {}, { compensation: body.fingerprint });
    }
    assert.ok(permit && permit.page === page, `known fixture permit required for ${action}`);
    if (action === 'push/authorize-write') {
      assert.equal(body, null);
      const method = headers['x-timetag-push-method'];
      const installation = headers['x-timetag-push-installation'];
      assert.match(method ?? '', /^(PUT|DELETE)$/);
      assert.match(installation ?? '', /^[a-f0-9-]{36}$/);
      const key = headers['idempotency-key'];
      assert.ok(key);
      assert.equal(headers['x-timetag-session-generation'], permit.generation);
      if (permit.role === 'remote-only') assert.equal(method, 'DELETE');
      state.writes.set(installation, { method, key, page });
      return complete();
    }
    if (action === 'push/settle' || action === 'push/cancel') {
      assert.equal(body, null);
      return complete();
    }
    assert.equal(action, 'push/effect');
    assert.equal(permit.role, 'owner', 'receipt-only continuation cannot obtain native or local grant');
    assert.match(body?.segment ?? '', /^[a-f0-9-]{36}$/);
    if (body.action === 'begin') {
      assert.equal(permit.segment, null);
      assert.match(body.kind, /^(permission|worker-register|subscribe|unsubscribe|local)$/);
      if (permit.compensation) assert.equal(body.kind, 'unsubscribe', 'departure grants native unsubscribe only');
      permit.segment = { id: body.segment, kind: body.kind };
      return route.fulfill({ json: { segment: body.segment } });
    }
    if (body.action === 'pulse' && !permit.segment && permit.lastSegment?.id === body.segment) {
      assert.equal(body.ack, permit.lastSegment.ack);
      return complete();
    }
    assert.equal(body.segment, permit.segment?.id);
    if (body.action === 'started') {
      permit.segment.ack = opaque('ack');
      return route.fulfill({ json: { ack: permit.segment.ack } });
    }
    if (body.action === 'pulse') {
      assert.equal(body.ack, permit.segment.ack);
      return complete();
    }
    assert.ok(body.action === 'terminal' || body.action === 'cancel');
    if (body.action === 'terminal') assert.match(body.outcome, /^(applied|unchanged)$/);
    if (permit.compensation && body.action === 'terminal' && body.outcome === 'applied' && body.observation?.fingerprint === null) {
      state.compensated = permit.compensation;
    }
    permit.lastSegment = permit.segment;
    permit.segment = null;
    return complete();
  });
}

async function installFixtureDeparture(page, identity, onRetired) {
  await page.route('**/api/account/logout', (route) => {
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), {
      expectedAccountId: identity.id, expectedSessionGeneration: fixtureGeneration(identity),
    });
    onRetired();
    return route.fulfill({ status: 204 });
  });
}

async function retireFixtureSession(page, identity) {
  assert.deepEqual(await browserAccountRequest(page, '/logout', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedAccountId: identity.id, expectedSessionGeneration: fixtureGeneration(identity) }),
  }), { status: 204, body: null });
}

function expectedFixtureAdmissionConsole(message) {
  return message.text() === 'Failed to load resource: the server responded with a status of 409 (Conflict)'
    && message.location().url.startsWith(target.origin + '/api/account/admission/');
}

function waitForFixtureSignal(signal, label, timeoutMs = 5_000) {
  let timeout;
  return Promise.race([
    signal,
    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`fixture signal timed out: ${label}`)), timeoutMs); }),
  ]).finally(() => clearTimeout(timeout));
}

async function blockUninterceptedRequests(page) {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin !== target.origin || url.pathname.startsWith('/api/') ? route.abort() : route.fallback();
  });
}

function installPushBrowserFixture({ permission = 'default', requestResult = 'granted', supported = true, priorAccountSubscription = false, priorFingerprint = null, priorConsent, controlledPriorUnsubscribe = false, unsubscribeSucceeds = true, cleanupStorageFails = false, withoutWebLocks = false, replacementEndpoint, subscriptionValue } = {}) {
  if (withoutWebLocks) Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  // This is the same decoded 65-byte VAPID key returned by the config route,
  // rather than a string stand-in. A real PushSubscription exposes a
  // BufferSource here, so equal-key detection must see the prior subscription.
  const fixtureApplicationServerKey = Uint8Array.from(
    atob(`BA${'A'.repeat(85)}=`),
    (character) => character.charCodeAt(0),
  ).buffer;
  const previousSubscription = {
    endpoint: 'https://push.invalid/subscription/previous-account-device',
    expirationTime: null,
    keys: { p256dh: 'previous-p256dh', auth: 'previous-auth' },
  };
  const fixtureStateKey = 'timetag-test-push-browser-fixture';
  let cleanupStorageFailureEnabled = cleanupStorageFails;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function setFixtureStorageItem(key, value) {
    if (cleanupStorageFailureEnabled && key === 'timetag-web-push-cleanup') throw new DOMException('fixture cleanup storage failure', 'QuotaExceededError');
    return setItem.call(this, key, value);
  };
  let persisted = null;
  try { persisted = JSON.parse(sessionStorage.getItem(fixtureStateKey) ?? 'null'); } catch { /* fixture starts clean */ }
  let currentPermission = persisted?.permission ?? permission;
  let permissionRequests = persisted?.permissionRequests ?? 0;
  let registrations = persisted?.registrations ?? 0;
  let subscriptions = persisted?.subscriptions ?? 0;
  let unsubscriptions = persisted?.unsubscriptions ?? 0;
  let unsubscribeAllowed = persisted?.unsubscribeAllowed ?? unsubscribeSucceeds;
  const systemNotifications = [];
  let currentSubscription = null;
  const persist = () => sessionStorage.setItem(fixtureStateKey, JSON.stringify({
    permission: currentPermission,
    permissionRequests,
    registrations,
    subscriptions,
    unsubscriptions,
    unsubscribeAllowed,
    subscription: currentSubscription?.toJSON?.() ?? null,
  }));
  function NotificationFixture(title, options) {
    systemNotifications.push({ title, ...options });
  }
  const makeSubscription = (value, unsubscribe = () => true) => ({
    ...value,
    options: { applicationServerKey: fixtureApplicationServerKey },
    async unsubscribe() {
      unsubscriptions += 1;
      const result = unsubscribe();
      persist();
      return result;
    },
    toJSON() { return { endpoint: this.endpoint, expirationTime: this.expirationTime, keys: this.keys }; },
  });
  if (priorAccountSubscription) {
    localStorage.setItem('timetag-web-push-installation', JSON.stringify(priorConsent ?? {
      accountId: 'different',
      installationId: '2a6a0d20-e2b7-48dd-96a7-6d2129602dcc',
      consent: true,
      expiresAt: null,
      fingerprint: priorFingerprint,
    }));
    const prior = makeSubscription(previousSubscription, () => {
      if (!controlledPriorUnsubscribe || !unsubscribeAllowed) return false;
      currentSubscription = null;
      return true;
    });
    if (controlledPriorUnsubscribe) {
      const unsubscribe = prior.unsubscribe;
      prior.unsubscribe = async () => {
        await window.holdColdForeignPushUnsubscribe?.();
        return unsubscribe.call(prior);
      };
    }
    currentSubscription = prior;
    registrations = 1;
  } else if (persisted?.subscription) {
    currentSubscription = makeSubscription(persisted.subscription, () => {
      if (!unsubscribeAllowed) return false;
      currentSubscription = null;
      return true;
    });
  }
  const registered = {
    scope: `${location.origin}/`,
    pushManager: {
      async getSubscription() { return currentSubscription; },
      async subscribe(options) {
        if (replacementEndpoint && currentSubscription) return currentSubscription;
        subscriptions += 1;
        currentSubscription = makeSubscription(subscriptionValue ?? {
          endpoint: subscriptions > 1 && replacementEndpoint ? replacementEndpoint : 'https://push.invalid/subscription/device-0001',
          expirationTime: null,
          keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
        }, () => {
          if (!unsubscribeAllowed) return false;
          currentSubscription = null;
          return true;
        });
        persist();
        return currentSubscription;
      },
    },
    active: { state: 'activated', scriptURL: `${location.origin}/timetag-push-sw.js` },
  };
  if (supported) {
    Object.defineProperties(NotificationFixture, {
      permission: { get() { return currentPermission; } },
      requestPermission: { value: async () => {
        permissionRequests += 1;
        currentPermission = requestResult;
        persist();
        return currentPermission;
      } },
    });
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: NotificationFixture,
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        async register(url) { registrations += 1; registered.scriptURL = String(url); return registered; },
        async getRegistration() { return registrations > 0 ? registered : undefined; },
        get ready() { return Promise.resolve(registered); },
      },
    });
  } else {
    delete Window.prototype.Notification;
    delete Navigator.prototype.serviceWorker;
  }
  window.__timetagPushBrowserFixture = {
    permissionRequests: () => permissionRequests,
    registrations: () => registrations,
    subscriptions: () => subscriptions,
    unsubscriptions: () => unsubscriptions,
    systemNotifications: () => systemNotifications.slice(),
    setUnsubscribeAllowed: (value) => { unsubscribeAllowed = Boolean(value); persist(); },
    dropSubscription: () => { currentSubscription = null; persist(); },
    setCleanupStorageFails: (value) => { cleanupStorageFailureEnabled = Boolean(value); },
  };
}

async function withPage(run, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const requests = [];
  const pageErrors = [];
  const consoleErrors = [];
  const expectedHttpErrors = [];
  const expectedRequestFailures = [];
  const requestFailures = [];
  const unexpectedResponses = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !expectedFixtureAdmissionConsole(message)
      && !options.allowConsoleError?.(message.text())) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    const failureLabel = `${request.method()} ${new URL(request.url()).pathname}: ${failure?.errorText ?? 'unknown failure'}`;
    if (options.allowRequestFailure?.({ request, failure, failureLabel })) expectedRequestFailures.push(failureLabel);
    else requestFailures.push(failureLabel);
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== target.origin) requests.push(`${request.method()} ${url.href}`);
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    const responseLabel = `${response.request().method()} ${url.pathname} ${response.status()}`;
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') {
      if (response.status() === 409 && fixtureAdmissionConflicts.has(response.request())) return;
      if (options.allowHttpError?.({ responseLabel, url: url.href })) return;
      if (options.expectedErrors?.includes(responseLabel)) expectedHttpErrors.push({ responseLabel, url: url.href });
      else unexpectedResponses.push(responseLabel);
    }
  });
  try {
    if (options.onlyFixtureRequests) await blockUninterceptedRequests(page);
    await page.addInitScript(installPushBrowserFixture, options.browser ?? {});
    if (options.iphoneStandalone) await page.addInitScript(() => {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1' });
      Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
      const originalMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => query === '(display-mode: standalone)'
        ? { ...originalMatchMedia(query), matches: true, media: query, addEventListener() {}, removeEventListener() {} }
        : originalMatchMedia(query);
    });
    await installAccountAndPushRoutes(page, options);
    if (options.clockTime !== undefined) await page.clock.install({ time: new Date(options.clockTime) });
    await options.beforeNavigation?.(page);
    await page.goto(baseUrl, { waitUntil: options.waitUntil ?? 'networkidle' });
    await run(page, requests);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, options.expectedConsoleErrors ?? [], `unexpected browser console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(requestFailures, [], `unexpected browser request failures: ${requestFailures.join('\n')}`);
    assert.equal(expectedRequestFailures.length, options.expectedRequestFailureCount ?? 0, 'expected transport failures must occur exactly the declared number of times');
    assert.deepEqual(unexpectedResponses, [], `unexpected HTTP responses: ${unexpectedResponses.join('\n')}`);
    assert.deepEqual(expectedHttpErrors.map(({ responseLabel }) => responseLabel), options.expectedErrors ?? [], 'expected HTTP failures must occur exactly once each');
    assert.deepEqual(expectedHttpErrors.map(({ url }) => url), options.expectedErrorUrls ?? [], 'expected HTTP failures must target only their declared URLs');
    assert.deepEqual(requests, [], `no request may leave the disposable test origin: ${requests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function createSyncServer() {
  return { acknowledgements: new Map(), revisions: new Map(), remoteChanges: new Map() };
}

function publishRemoteReminder(syncServer, reminder, revision) {
  syncServer.revisions.set(`reminder:${reminder.id}`, revision);
  const { remote: _remote, ...payload } = reminder;
  syncServer.remoteChanges.set(`reminder:${reminder.id}`, {
    entity: 'reminder', entityId: reminder.id, revision, deleted: false,
    payload: { ...payload, state: reminder.remote?.state ?? 'active' },
  });
}

function removeRemoteReminder(syncServer, id, revision) {
  syncServer.revisions.set(`reminder:${id}`, revision);
  syncServer.remoteChanges.set(`reminder:${id}`, { entity: 'reminder', entityId: id, revision, deleted: true });
}

async function installAccountAndPushRoutes(page, { signedIn = true, currentStatus = 200, sessionGeneration, configStatus = 200, initialState = 'missing', captures = [], syncCaptures, reminderCommandResponse, fallbackResponse, focusStatus = 200, subscriptionStatus = 200, subscriptionError = 'push-unavailable', subscriptionStoreRestored = () => false, subscriptionRecords = new Map(), syncStatus = 200, syncServer = createSyncServer(), beforeSyncResponse, orchestration } = {}) {
  await installFixtureAdmissionRoutes(page, orchestration);
  // Commands that retire an existing reminder deliberately omit the schedule.
  // Keep the last server schedule per reminder so a cancellation response
  // has the same complete shape as the real API.
  const scheduleByReminderId = new Map();
  // A verified account now creates its sync projection before the Settings
  // push controls load. Model that account-scoped baseline here instead of
  // allowing the production route to fall through to an unconfigured server.
  // Echoing each accepted operation is deliberately enough for this browser
  // suite: the client applies its acknowledged local record, as it does after
  // a successful server write, while an empty first pull establishes the
  // current account projection without inventing remote data.
  let syncCursor = 0;
  await page.route('**/api/account/sync', async (route) => {
    const request = route.request();
    const body = request.postDataJSON?.() ?? null;
    const accountHeader = await request.headerValue('X-TimeTag-Account');
    if (request.method() !== 'POST' || !signedIn || accountHeader !== encodeURIComponent(account.id)
      || body?.expectedUid !== account.id || !body?.requestId || !body?.deviceId || !Array.isArray(body?.operations)) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'UNAUTHENTICATED' }) });
      return;
    }
    syncCaptures?.push({ accountHeader, operations: body.operations });
    const status = typeof syncStatus === 'function' ? syncStatus() : syncStatus;
    if (status !== 200) {
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: 'UNAVAILABLE' }) });
      return;
    }
    const acknowledgements = body.operations.map((operation) => {
      const replay = syncServer.acknowledgements.get(operation.operationId);
      if (replay) return replay;
      const entityKey = `${operation.entity}:${operation.entityId}`;
      const revision = (syncServer.revisions.get(entityKey) ?? 0) + 1;
      syncServer.revisions.set(entityKey, revision);
      const acknowledgement = { operationId: operation.operationId, entityId: operation.entityId, revision };
      syncServer.acknowledgements.set(operation.operationId, acknowledgement);
      return acknowledgement;
    });
    const changes = [...syncServer.remoteChanges.values()];
    syncServer.remoteChanges.clear();
    syncCursor += 1;
    await beforeSyncResponse?.({ body, acknowledgements });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        protocolVersion: 1,
        requestId: body.requestId,
        expectedUid: account.id,
        deviceId: body.deviceId,
        cursor: `browser-sync-${syncCursor}`,
        changes,
        acknowledgements,
        conflicts: [],
        rejected: [],
        ...(body.transferId === undefined ? {} : { transferId: body.transferId }),
      }),
    });
  });
  await routeFixtureCurrent(page, '**/api/account/current', (route) => {
    const status = typeof currentStatus === 'function' ? currentStatus() : currentStatus;
    return route.fulfill({
      status,
      contentType: 'application/json',
      ...(signedIn && sessionGeneration ? { headers: { 'x-timetag-session-generation': sessionGeneration } } : {}),
      body: JSON.stringify(status === 200 ? {
        account: signedIn ? account : null,
        // The browser client now explicitly negotiates session capabilities;
        // this existing local fixture remains an allowed verified dev mode.
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: signedIn && account.emailVerified === true },
      } : { error: 'unavailable' }),
    });
  });
  await page.route('**/api/account/push/config', (route) => {
    const status = typeof configStatus === 'function' ? configStatus() : configStatus;
    return route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? { applicationServerKey } : { error: 'unavailable' }),
    });
  });
  await page.route('**/api/account/push/subscriptions/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ifMatch = await request.headerValue('If-Match');
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, ifMatch, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (subscriptionStoreRestored()) subscriptionRecords.clear();
    const record = subscriptionRecords.get(path) ?? { state: initialState, version: initialState === 'missing' ? null : 7 };
    const status = typeof subscriptionStatus === 'function' ? await subscriptionStatus(request) : subscriptionStatus;
    if (request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: record.state, subscriptionVersion: record.version, expiresAt: record.state === 'active' ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null }) });
    } else if (request.method() === 'PUT') {
      if (status === 200) subscriptionRecords.set(path, { state: 'active', version: (record.version ?? 0) + 1 });
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status === 200 ? { state: 'active', subscriptionVersion: (record.version ?? 0) + 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null } : { error: subscriptionError }) });
    } else if (request.method() === 'DELETE') {
      if (status === 204) subscriptionRecords.set(path, { state: 'inactive', version: (record.version ?? 0) + 1 });
      await route.fulfill(status === 204 ? { status: 204 } : { status, contentType: 'application/json', body: JSON.stringify({ error: status === 404 ? 'subscription-not-found' : 'push-unavailable' }) });
    } else {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
    }
  });
  await page.route('**/api/account/push/focus/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (request.method() !== 'PUT') {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
      return;
    }
    const status = typeof focusStatus === 'function' ? focusStatus(request.postDataJSON?.() ?? null) : focusStatus;
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? { quietUntil: request.postDataJSON?.()?.quietUntil ?? null } : { error: 'push-unavailable' }),
    });
  });
  await page.route('**/api/account/push/reminders/fallback', async (route) => {
    const request = route.request();
    const body = request.postDataJSON?.() ?? null;
    const pendingTask = await request.headerValue('X-TimeTag-Pending-Task');
    const taskRevision = await request.headerValue('X-TimeTag-Task-Revision');
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account'), pendingTask, taskRevision });
    if (request.method() !== 'POST' || !body?.installationId || !body?.reminderId || typeof body?.occurredAt !== 'string') {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-fallback' }) });
      return;
    }
    const result = (await fallbackResponse?.(body, { pendingTask, taskRevision })) ?? { state: 'remote' };
    if (result?.transportError) {
      await route.abort(result.transportError);
      return;
    }
    const status = typeof result?.status === 'number' ? result.status : 200;
    const response = status === 200 ? (result?.body ?? result) : (result?.body ?? { error: 'push-unavailable' });
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
  });
  await page.route('**/api/account/push/reminders/commands', async (route) => {
    const request = route.request();
    const command = request.postDataJSON?.() ?? null;
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body: command, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    const needsSchedule = command?.operation === 'create' || command?.operation === 'update';
    if (request.method() !== 'POST' || !command?.installationId || !command?.reminderId || (needsSchedule && !command?.schedule)) {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-command' }) });
      return;
    }
    if (command.schedule) scheduleByReminderId.set(command.reminderId, command.schedule);
    const schedule = command.schedule ?? scheduleByReminderId.get(command.reminderId);
    const response = (await reminderCommandResponse?.(command, request)) ?? {
      kind: 'success',
      reminder: {
        id: command.reminderId,
        ...(command.taskId === undefined ? {} : { taskId: command.taskId }),
        kind: 'scheduled',
        enabled: true,
        deleted: false,
        schedule,
        remote: {
          state: 'active',
          scheduleId: 'browser-test-schedule',
          version: 1,
          occurrenceId: `browser-test-schedule:${schedule.nextOccurrenceAt}`,
          ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
          issuedAt: new Date().toISOString(),
        },
      },
    };
    if (response?.transportError) {
      await route.abort(response.transportError);
      return;
    }
    const status = typeof response?.status === 'number' ? response.status : 200;
    const body = status === 200 ? response : (response?.body ?? response);
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: response.rawBody ?? JSON.stringify(body),
    });
  });
}

async function createConfirmedRemoteReminder(page, { title, time = '09:01', cadence = 'once', confirmed = true }) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = page.getByRole('form', { name: 'New reminder', exact: true });
  await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
  await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
  await editor.getByLabel('Time', { exact: true }).fill(time);
  await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
  await editor.getByRole('option', { name: 'UTC', exact: true }).click();
  if (cadence === 'daily') {
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
  }
  const createRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
    && request.postDataJSON()?.operation === 'create');
  await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
  await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).waitFor();
  const createCommand = (await createRequest).postDataJSON();
  assert.equal(createCommand?.operation, 'create', 'the account reminder must post its create command');
  assert.ok(createCommand?.reminderId, 'the account reminder create command has a concrete identity');
  if (!confirmed) {
    await page.getByText('Waiting for server confirmation.', { exact: true }).waitFor();
    return {
      id: createCommand.reminderId,
      schedule: createCommand.schedule,
      remote: { state: 'pending', intentSequence: createCommand.intentSequence },
    };
  }
  const reminder = await page.waitForFunction(([expectedTitle, reminderId, accountId]) => {
    const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
    const snapshotReminder = sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId && candidate.title === expectedTitle);
    const visible = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].some((heading) => heading.textContent === expectedTitle);
    if (!visible || !snapshotReminder || snapshotReminder.remote?.state !== 'active') return false;
    const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
    const installation = ledger?.accountId === accountId && ledger?.reminders?.find((candidate) => candidate.id === reminderId && candidate.active === true);
    return installation?.scheduleId && installation.version ? snapshotReminder : false;
  }, [title, createCommand.reminderId, account.id]);
  return reminder.jsonValue();
}

async function removeAccountReminderAndPull(page, syncServer, reminderId) {
  removeRemoteReminder(syncServer, reminderId, (syncServer.revisions.get(`reminder:${reminderId}`) ?? 0) + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(([accountId, id]) => {
    const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
    return !sync?.snapshot?.reminders?.some((reminder) => reminder.id === id);
  }, [account.id, reminderId]);
}

async function replacePersistedReminderWithPortableState(page, syncServer, { reminder, enabled, localTime, nextOccurrenceAt }) {
  assert.ok(reminder?.id, 'the fixture must publish a concrete account reminder through the sync feed');
  publishRemoteReminder(syncServer, {
    ...reminder,
    enabled,
    schedule: { ...reminder.schedule, localTime, nextOccurrenceAt },
    remote: { state: 'active' },
  }, (syncServer.revisions.get(`reminder:${reminder.id}`) ?? 0) + 1);
  await page.reload({ waitUntil: 'networkidle' });
}

async function deletePlannerDataFromSettings(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Data & backup', exact: true }).click();
  const dangerZone = settings.locator('details').first();
  if (!await dangerZone.evaluate((element) => element.open)) await dangerZone.locator('summary').click();
  await settings.getByRole('button', { name: 'Delete TimeTag data from this device', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete TimeTag data from this device?', exact: true });
  await confirmation.getByRole('button', { name: 'Delete data', exact: true }).click();
  await confirmation.waitFor({ state: 'hidden' });
}

async function openNotificationSettings(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Notifications', exact: true }).click();
  return settings;
}

async function assertGenericReminderNotification(page, reminderId, occurredAt, body = 'Reminder due') {
  const notifications = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
  assert.deepEqual(notifications.map(({ title, body, tag }) => ({ title, body, tag })),
    [{ title: 'TimeTag', body, tag: `reminder:${reminderId}:${occurredAt}` }],
    'exactly one linked reminder system notification uses generic copy and the due occurrence tag');
}

function assertMutationsBoundTo(accountId, captures, message) {
  const mutations = captures.filter((entry) => ['PUT', 'POST', 'DELETE'].includes(entry.method));
  assert.ok(mutations.length > 0, `${message}: expected at least one push mutation`);
  assert.deepEqual(
    mutations.map((entry) => entry.accountHeader),
    mutations.map(() => encodeURIComponent(accountId)),
    `${message}: every push mutation is bound to the account that started it`,
  );
}

test('deleting a synced reminder retains its local tombstone after a successful remote cancellation', async () => {
  const captures = [];
  const title = 'Delete without resurrection';
  let schedule;
  let version = 0;

  const remoteReminder = (command, { enabled, deleted, state }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'delete-tombstone-schedule',
        version,
        occurrenceId: `delete-tombstone-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === reminder.id
      && response.status() === 200);
    await card.getByRole('button', { name: `Delete reminder: ${title}`, exact: true }).click();
    await cancellation;
    await card.waitFor({ state: 'detached' });

    await page.waitForFunction(([reminderId, accountId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const record = sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId);
      return record?.deleted === true && record.remote?.pendingOperation === undefined;
    }, [reminder.id, account.id]);
    const cancellationCommand = captures.findLast((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.equal(cancellationCommand.body.operation, 'cancel', 'manual Delete uses reminder cancellation rather than task lifecycle commands');
    assert.equal(cancellationCommand.body.schedule, undefined, 'manual Delete never uploads an unchanged schedule');
    assert.equal(cancellationCommand.body.title, undefined, 'manual Delete never uploads the reminder title');

    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    const remindersHeading = page.getByRole('heading', { name: 'Reminders', exact: true });
    if (await remindersHeading.count() === 0) await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await remindersHeading.waitFor();
    assert.equal(await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).count(), 0, 'the successfully cancelled reminder stays hidden after reload');
    const tombstone = await page.evaluate(([reminderId, accountId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      return sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId) ?? null;
    }, [reminder.id, account.id]);
    assert.equal(tombstone?.deleted, true, 'a successful cancellation response cannot replace the local deletion tombstone');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the tombstone does not replay cancellation on reload');
    assertMutationsBoundTo(account.id, captures, 'synced reminder deletion');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, { enabled: true, deleted: false, state: 'active' });
      }
      assert.equal(command.operation, 'cancel', 'only the explicit Delete action may cancel this reminder');
      assert.equal(command.expectedVersion, 1, 'Delete targets the acknowledged remote version');
      assert.equal(command.intentSequence, 2, 'Delete advances the reminder intent once');
      version = 2;
      // This is the real cancellation contract. The server does not know the
      // device-local tombstone, so its successful response is disabled but not deleted.
      return remoteReminder(command, { enabled: false, deleted: false, state: 'cancelled' });
    },
  });
});

test('a confirmed schedule can be explicitly cancelled without a sync baseline, but absent ledger entries are not retired', async () => {
  const captures = [];
  const title = 'Cancel while account sync is unavailable';
  let syncStatus = 200;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();

    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    const known = await page.evaluate((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((entry) => entry.id === reminderId) ?? null;
    }, reminder.id);
    assert.ok(known?.active && known.scheduleId && Number.isInteger(known.version), 'the browser-created account/installation ledger contains the acknowledged active schedule');

    await page.evaluate(([accountId, localReminder, unknown]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      ledger.reminders.push({ ...unknown, id: 'unknown-absent-ledger-reminder', scheduleId: 'unknown-absent-ledger-schedule', version: unknown.version + 10 });
      localStorage.setItem('timetag-push-synced-reminders', JSON.stringify(ledger));
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: [],
        reminders: [{
          ...localReminder,
          remote: {
            ...localReminder.remote,
            state: 'pending',
            pendingOperation: 'cancel',
            idempotencyKey: 'baseline-free-explicit-cancel',
            scheduleId: unknown.scheduleId,
            version: unknown.version,
            occurrenceId: unknown.occurrenceId,
            intentSequence: (unknown.intentSequence ?? 0) + 1,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        }],
        todos: [],
      }));
      localStorage.removeItem(`timetag-sync-v1:${accountId}`);
    }, [account.id, reminder, known]);
    syncStatus = 503;
    const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === reminder.id
      && response.status() === 200);
    await page.reload({ waitUntil: 'networkidle' });

    await cancellation;
    const cancellations = captures.filter((entry) => entry.body?.operation === 'cancel');
    assert.equal(cancellations.length, 1, 'only the user-requested cancellation leaves the device while account sync has no baseline');
    assert.equal(cancellations[0].body.scheduleId, known.scheduleId, 'the cancellation keeps the acknowledged schedule identity');
    assert.equal(cancellations[0].body.expectedVersion, known.version, 'the cancellation keeps the acknowledged schedule version');
    assert.equal(cancellations.some((entry) => entry.body?.reminderId === 'unknown-absent-ledger-reminder'), false, 'an absent ledger entry never infers a retirement cancellation');
    assertMutationsBoundTo(account.id, captures, 'baseline-free explicit reminder cancellation');
  }, {
    captures,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/sync 503'],
    expectedErrorUrls: [`${target.origin}/api/account/sync`],
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

async function assertPendingTaskDoneRebase({ projectBeforeRetry, operation = 'task-done', changedTargetConflict = false }) {
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  const taskTitle = 'Complete before account projection';
  const reminderTitle = 'Cancel the confirmed linked schedule';
  const guestTaskId = 'guest-never-imported-task';
  const guestReminderId = 'guest-retained-reminder';
  const commandFaults = [];
  let syncStatus = 200;
  let taskId;
  let schedule;
  let version = 0;
  let confirmedVersion;
  let savedReminderId;
  let confirmedLedger;
  let pushAvailable = false;
  let returnConflictOnce = true;
  const conflictCommands = [];

  const remoteReminder = (command, enabled, state, deleted = false) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'projection-linked-schedule',
        version,
        occurrenceId: `projection-linked-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    const create = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
      && response.status() === 200);
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const createCommand = (await create).request().postDataJSON();

    const linked = await page.waitForFunction(({ taskTitle, reminderTitle, accountId, command }) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const task = sync?.snapshot?.tasks?.find(({ id, title }) => id === command.taskId && title === taskTitle);
      const reminder = sync?.snapshot?.reminders?.find(({ id, title }) => id === command.reminderId && title === reminderTitle);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const known = ledger?.accountId === accountId && ledger.installationId === command.installationId
        && ledger.reminders?.find(({ id, taskId }) => id === command.reminderId && taskId === command.taskId);
      return task?.status === 'active' && reminder?.taskId === task.id && reminder.remote?.state === 'active'
        && known?.active === true && known.confirmed === true && known.scheduleId && Number.isInteger(known.version)
        && known.intentSequence === command.intentSequence && sync.pending?.length === 0
        && sync.revisions?.[`task:${task.id}`] > 0 && sync.revisions?.[`reminder:${reminder.id}`] > 0
        ? { task, reminder, known } : false;
    }, { taskTitle, reminderTitle, accountId: account.id, command: createCommand });
    const saved = await linked.jsonValue();
    savedReminderId = saved.reminder.id;
    const { known } = saved;
    assert.ok(known?.active && known.scheduleId && Number.isInteger(known.version), 'the opted-in account installation has a confirmed linked schedule before the projection gap');
    confirmedLedger = known;
    confirmedVersion = known.version;

    // End the setup document so its acknowledged Sync state cannot overwrite the offline fixture.
    const seedUrl = new URL('/__timetag_test_projection_seed', baseUrl).href;
    await page.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TimeTag projection seed</title>' }), { times: 1 });
    await page.goto(seedUrl);
    assert.equal(await page.title(), 'TimeTag projection seed');

    const persisted = await page.evaluate(([accountId, localTask, localReminder, knownReminder, unimportedGuestTaskId, unimportedGuestReminderId, pendingOperation]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      ledger.reminders.push({
        ...knownReminder,
        id: unimportedGuestReminderId,
        taskId: unimportedGuestTaskId,
        scheduleId: 'guest-retained-schedule',
        occurrenceId: 'guest-retained-schedule:2035-01-02T09:01:00.000Z',
      });
      localStorage.setItem('timetag-push-synced-reminders', JSON.stringify(ledger));
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: [
          { ...localTask, status: 'done' },
          { ...localTask, id: unimportedGuestTaskId, title: 'Guest task must remain local', status: 'active' },
        ],
        reminders: [{
          ...localReminder,
          remote: {
            ...localReminder.remote,
            state: 'pending',
            pendingOperation,
            scheduleId: knownReminder.scheduleId,
            version: knownReminder.version,
            occurrenceId: knownReminder.occurrenceId,
            intentSequence: (knownReminder.intentSequence ?? 0) + 1,
            idempotencyKey: `${pendingOperation}:${localReminder.id}:${knownReminder.scheduleId}:${(knownReminder.intentSequence ?? 0) + 1}`,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        }, {
          ...localReminder,
          id: unimportedGuestReminderId,
          taskId: unimportedGuestTaskId,
          title: 'Guest reminder must remain local',
          enabled: true,
          remote: {
            ...localReminder.remote,
            state: 'active',
            scheduleId: 'guest-retained-schedule',
            version: knownReminder.version,
            occurrenceId: 'guest-retained-schedule:2035-01-02T09:01:00.000Z',
            intentSequence: knownReminder.intentSequence,
            idempotencyKey: undefined,
          },
        }],
        todos: [],
      }));
      const syncKey = `timetag-sync-v1:${accountId}`;
      localStorage.removeItem(syncKey);
      const { tasks, reminders } = JSON.parse(localStorage.getItem(taskKey));
      return {
        sync: localStorage.getItem(syncKey),
        completedTask: tasks.find(({ id }) => id === localTask.id)?.status,
        pendingOperation: reminders.find(({ id }) => id === localReminder.id)?.remote?.pendingOperation,
      };
    }, [account.id, saved.task, saved.reminder, known, guestTaskId, guestReminderId, operation]);
    assert.deepEqual(persisted, { sync: null, completedTask: 'done', pendingOperation: operation }, 'the offline fixture is persisted before the application starts again');

    syncServer.remoteChanges.clear();
    assert.equal(syncServer.remoteChanges.size, 0, 'the first authoritative account pull is deliberately empty');
    syncStatus = 503;
    const unavailableCompletion = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === operation
      && response.request().postDataJSON()?.reminderId === saved.reminder.id
      && response.status() === 503);
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await unavailableCompletion;
    if (operation === 'task-done') {
      assert.equal(captures.some((entry) => ['cancel', 'task-delete'].includes(entry.body?.operation)), false, 'a verified task lifecycle choice is never downgraded to a generic manual cancellation before account projection');
    }
    assert.equal(syncCaptures.flatMap((entry) => entry.operations).some((operation) => operation.entityId === guestTaskId), false, 'the retained guest task is not included in the unavailable pre-projection sync request');

    if (projectBeforeRetry) {
      syncStatus = 200;
      const firstProjection = page.waitForResponse((response) => response.url().endsWith('/api/account/sync') && response.status() === 200);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
      });
      await firstProjection;
    } else {
      assert.equal(syncStatus, 503, 'the account projection remains unavailable throughout the task-done conflict retry');
    }

    pushAvailable = true;
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === operation
      && response.request().postDataJSON()?.reminderId === saved.reminder.id
      && response.status() === 409);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await conflict;
    if (changedTargetConflict) {
      await page.waitForFunction((reminderId) => {
        const entry = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.retired?.find((candidate) => candidate.id === reminderId);
        return entry?.retired === true && entry.pendingRetirement === false;
      }, savedReminderId);
    } else {
      const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === operation
        && response.request().postDataJSON()?.reminderId === saved.reminder.id
        && response.status() === 200);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
      });
      await cancellation;
    }
    await page.waitForFunction((guestId) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.reminders
      ?.some((entry) => entry.id === guestId) === true, guestReminderId);

    const cancellations = captures.filter((entry) => entry.body?.operation === operation);
    assert.equal(cancellations.length, changedTargetConflict ? 2 : 3, changedTargetConflict ? 'the changed target conflict retires the local cancellation without a third retargeted command' : 'the unavailable send, one same-target conflict, and one valid retry are the complete task-done command history');
    assert.equal(conflictCommands.length, 1, 'the synthetic Push service observed one concrete lifecycle conflict after account projection');
    assert.equal(conflictCommands[0].taskId, taskId, 'the lifecycle conflict stays bound to the original eligible task');
    assert.equal(conflictCommands[0].scheduleId, confirmedLedger.scheduleId, 'the lifecycle conflict stays bound to the original active schedule');
    assert.equal(conflictCommands[0].expectedVersion, confirmedVersion, 'the lifecycle conflict starts from the confirmed ledger version');
    assert.equal(conflictCommands[0].schedule, undefined, 'the lifecycle conflict is a retirement command, not a schedule update');
    if (!changedTargetConflict) {
      assert.equal(cancellations[2].body.expectedVersion, version, 'the sole valid retry uses the server-provided version after the same-target conflict');
      assert.equal(cancellations[2].body.intentSequence, (confirmedLedger.intentSequence ?? 0) + (projectBeforeRetry ? 1 : 2), projectBeforeRetry ? 'the projected same-target retry retains the already-recorded user intent sequence' : 'the continuous-outage retry advances the retained known intent once after the conflict');
      assert.notEqual(cancellations[2].idempotencyKey, cancellations[1].idempotencyKey, 'the valid retry uses a fresh idempotency key rather than replaying the conflicted request');
      assert.equal(cancellations.every((entry) => entry.body.scheduleId === confirmedLedger.scheduleId), true, 'every retry keeps the confirmed device schedule identity');
      assert.equal(cancellations.every((entry) => entry.body.taskId === taskId), true, 'every task-done retry keeps the schedule owner identity');
    } else {
      assert.equal(cancellations.every((entry) => entry.body.expectedVersion === confirmedVersion), true, 'the changed-target manual cancellation never switches to the conflicting version');
      assert.equal(cancellations.every((entry) => entry.body.scheduleId === confirmedLedger.scheduleId), true, 'the changed-target manual cancellation never switches schedule identity');
    }
    assert.equal(cancellations.every((entry) => entry.body.schedule === undefined), true, 'every retry remains a lifecycle retirement rather than uploading a schedule body');
    assert.equal(captures.some((entry) => ['cancel', 'task-done', 'task-delete'].includes(entry.body?.operation) && entry.body?.reminderId === guestReminderId), false, 'the active retained guest schedule is never cancelled without an explicit local action');
    assert.equal(syncCaptures.flatMap((entry) => entry.operations).some((operation) => operation.entityId === guestTaskId), false, 'the retained guest task is not uploaded automatically while the account projection reconnects');
    assert.deepEqual(commandFaults, [], 'the synthetic command endpoint observed only the literal confirmed task-done contract');
    assertMutationsBoundTo(account.id, captures, 'reconnected pending task completion');
  }, {
    captures,
    syncCaptures,
    syncServer,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    allowHttpError: ({ responseLabel }) => responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('409 (Conflict)'),
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        taskId = command.taskId;
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, true, 'active');
      }
      if (!pushAvailable) return { status: 503, body: { error: 'push-unavailable' } };
      if (returnConflictOnce) {
        conflictCommands.push(command);
        returnConflictOnce = false;
        version = confirmedVersion + 1;
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: command.reminderId,
              taskId,
              kind: 'scheduled',
              enabled: true,
              deleted: false,
              schedule,
              remote: {
                state: 'active', scheduleId: changedTargetConflict ? `${confirmedLedger.scheduleId}-different-schedule` : confirmedLedger.scheduleId, version,
                // The version changed independently, while this active schedule
                // still precedes the locally chosen retirement intent.
                occurrenceId: confirmedLedger.occurrenceId, intentSequence: Math.max(0, (command.intentSequence ?? 1) - 1),
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      if (command.operation !== operation || command.reminderId !== savedReminderId || command.taskId !== taskId || command.expectedVersion !== version || command.schedule !== undefined) {
        commandFaults.push({ operation: command.operation, reminderId: command.reminderId, taskId: command.taskId, expectedVersion: command.expectedVersion, schedule: command.schedule });
      }
      version = 2;
      return remoteReminder(command, false, 'cancelled', true);
    },
  });
}

test('a verified task completion waits out a temporary Push outage before first account projection without touching an active retained guest schedule', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: true });
});

test('a pending task-done rebases one same-target conflict while account projection remains unavailable', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: false });
});

test('a retained manual cancellation does not retarget after an empty account projection returns a changed schedule', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: true, operation: 'cancel', changedTargetConflict: true });
});

test('a delayed accepted update cannot override a same-schedule task completion rebase', async () => {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let updateReleaseRequested = false;
  const releaseHeldUpdate = () => {
    if (updateReleaseRequested) return;
    updateReleaseRequested = true;
    releaseUpdate();
  };
  let updateWasHeld = false;
  let taskId;
  let reminderId;
  let schedule;
  let updatedSchedule;
  let taskDoneAttempts = 0;
  const scheduleId = 'held-update-schedule';

  const remoteReminder = (command, { state, enabled, version, currentSchedule }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted: false,
      schedule: currentSchedule,
      remote: {
        state,
        scheduleId,
        version,
        occurrenceId: `${scheduleId}:${currentSchedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskTitle = 'Complete during a held reminder update';
    const reminderTitle = 'Held update linked schedule';
    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' ? { task, reminder } : false;
    }, [taskTitle, reminderTitle, account.id]);
    const saved = await linked.jsonValue();
    reminderId = saved.reminder.id;
    const initialLedger = await page.waitForFunction(([accountId, id]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.accountId === accountId
        ? ledger.reminders?.find((candidate) => candidate.id === id && candidate.active === true) ?? false
        : false;
    }, [account.id, reminderId]);
    const initialRemote = await initialLedger.jsonValue();
    assert.equal(initialRemote.scheduleId, scheduleId, 'the projected account reminder starts with the fixture schedule identity');
    assert.equal(initialRemote.version, 1, 'the projected account reminder starts at the acknowledged version');

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: reminderTitle, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
    const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await edit.getByLabel('Time', { exact: true }).fill('09:12');
    const heldUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await heldUpdate;

    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 409);
    const retry = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200).catch((error) => error);
    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await row.waitFor();
    const delayedUpdateResponse = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    try {
      await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
      await conflict;
      const retryResponse = await retry;
      if (retryResponse instanceof Error) throw retryResponse;
      releaseHeldUpdate();
      await delayedUpdateResponse;
    } finally {
      releaseHeldUpdate();
    }

    await page.waitForFunction(([accountId, id]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const reminder = snapshot?.reminders?.find((candidate) => candidate.id === id);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return reminder?.remote?.state === 'cancelled'
        && ledger?.reminders?.some((candidate) => candidate.id === id
          && candidate.active === false
          && candidate.confirmed === true
          && candidate.version === 3)
        && !ledger?.retired?.some((candidate) => candidate.id === id);
    }, [account.id, reminderId]);

    const update = captures.filter((entry) => entry.body?.operation === 'update' && entry.body?.reminderId === reminderId);
    const cancellations = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
    assert.equal(update.length, 1, 'the fixture held one server-accepted reminder update');
    assert.equal(updateWasHeld, true, 'the update response stayed delayed until task completion was requested');
    assert.equal(cancellations.length, 2, 'one same-target conflict produces exactly one cancellation retry');
    assert.deepEqual(cancellations.map((entry) => entry.body.expectedVersion), [1, 2], 'the retry cancels the server-updated version, not the stale acknowledged version');
    assert.equal(cancellations.every((entry) => entry.body.scheduleId === scheduleId), true, 'both cancellations remain bound to the same active schedule identity');
    assert.equal(cancellations.every((entry) => entry.body.taskId === taskId && entry.body.schedule === undefined), true, 'the lifecycle retry retains task ownership and never turns into an update');
    assertMutationsBoundTo(account.id, captures, 'held update then task completion rebase');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    allowConsoleError: (message) => message.includes('409 (Conflict)'),
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        taskId = command.taskId;
        schedule = command.schedule;
        return remoteReminder(command, { state: 'active', enabled: true, version: 1, currentSchedule: schedule });
      }
      if (command.operation === 'update') {
        updatedSchedule = command.schedule;
        updateWasHeld = true;
        await updateReleased;
        return remoteReminder(command, { state: 'active', enabled: true, version: 2, currentSchedule: updatedSchedule });
      }
      assert.equal(command.operation, 'task-done', 'only task completion may follow the held update');
      assert.equal(command.reminderId, reminderId, 'task completion targets the updated reminder');
      if (taskDoneAttempts++ === 0) {
        assert.equal(command.expectedVersion, 1, 'the first cancellation uses the version known before the held update reply');
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: reminderId,
              taskId,
              kind: 'scheduled',
              enabled: true,
              deleted: false,
              schedule: updatedSchedule,
              remote: {
                state: 'active', scheduleId, version: 2,
                occurrenceId: `${scheduleId}:${updatedSchedule.nextOccurrenceAt}`,
                intentSequence: Math.max(0, (command.intentSequence ?? 1) - 1),
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      assert.equal(command.expectedVersion, 2, 'the valid retry must use the newer active version supplied by the conflict');
      return remoteReminder(command, { state: 'cancelled', enabled: false, version: 3, currentSchedule: updatedSchedule });
    },
  });
});

async function assertPreProjectionTaskCompletion({ replayedUpdateUnavailable = false } = {}) {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let taskId;
  let reminderId;
  let initialSchedule;
  let updatedSchedule;
  let knownReminder;
  let syncStatus = 200;
  const scheduleId = 'pre-projection-held-update-schedule';
  let cancellationAttempts = 0;
  let updateAttempts = 0;

  const remoteReminder = (command, { state, enabled, version, schedule }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted: false,
      schedule,
      remote: {
        state,
        scheduleId,
        version,
        occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskTitle = 'Complete before projection during held update';
    const reminderTitle = 'Pre-projection held update schedule';
    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId, expectedScheduleId]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const confirmed = ledger?.accountId === accountId && ledger.reminders?.find((candidate) => candidate.id === reminder?.id
        && candidate.active === true && candidate.confirmed === true && candidate.scheduleId === expectedScheduleId
        && Number.isInteger(candidate.version) && candidate.occurrenceId);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' && confirmed
        ? { task, reminder, confirmed }
        : false;
    }, [taskTitle, reminderTitle, account.id, scheduleId]);
    const saved = await linked.jsonValue();
    taskId = saved.task.id;
    reminderId = saved.reminder.id;
    knownReminder = saved.confirmed;
    assert.ok(knownReminder?.active && knownReminder.scheduleId && Number.isInteger(knownReminder.version) && knownReminder.occurrenceId,
      'the opted-in account installation has a confirmed linked schedule before the projection gap');
    syncStatus = 503;

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: reminderTitle, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
    const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await edit.getByLabel('Time', { exact: true }).fill('09:12');
    const heldUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await heldUpdate;

    // The update is durable locally, but its response is still in flight. Reload
    // while sync is unavailable so the completion is genuinely pre-projection.
    const replayedUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await page.evaluate(([accountId, id, known]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: snapshot.tasks,
        reminders: snapshot.reminders.map((reminder) => reminder.id === id ? {
          ...reminder,
          remote: {
            ...reminder.remote,
            state: 'pending',
            pendingOperation: 'update',
            scheduleId: known.scheduleId,
            version: known.version,
            occurrenceId: known.occurrenceId,
            intentSequence: (known.intentSequence ?? 0) + 1,
            idempotencyKey: `update:${reminder.id}:${known.scheduleId}:${(known.intentSequence ?? 0) + 1}`,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        } : reminder),
        todos: [],
      }));
      localStorage.removeItem(`timetag-sync-v1:${accountId}`);
    }, [account.id, reminderId, knownReminder]);
    const replayedUpdateFailure = replayedUpdateUnavailable && page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update' && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 503);
    await page.reload();
    await replayedUpdate;
    if (replayedUpdateFailure) await replayedUpdateFailure;
    await page.getByText(taskTitle, { exact: true }).waitFor();
    const persistedUpdate = await page.waitForFunction(([accountId, id]) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      const planner = JSON.parse(localStorage.getItem(taskKey) ?? '{}');
      const reminder = planner?.reminders?.find((candidate) => candidate.id === id);
      return reminder?.schedule?.localTime === '09:12' ? reminder : false;
    }, [account.id, reminderId]);
    assert.ok(await persistedUpdate.jsonValue(), 'the locally persisted update survives the reload without a sync projection');

    const assertPersistedCancellation = async (version) => {
      await page.waitForFunction(([id, expectedVersion]) => {
        const generation = localStorage.getItem('timetag-planner-active-generation');
        const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
        const planner = JSON.parse(localStorage.getItem(taskKey) ?? '{}');
        const reminder = planner?.reminders?.find((candidate) => candidate.id === id);
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return reminder?.remote?.state === 'cancelled'
          && ledger?.reminders?.some((candidate) => candidate.id === id && candidate.active === false && candidate.version === expectedVersion);
      }, [reminderId, version]);
    };

    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await row.waitFor();
    if (replayedUpdateFailure) {
      const acknowledgedCompletion = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === 'task-done' && response.request().postDataJSON()?.reminderId === reminderId
        && response.status() === 200);
      await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
      const completionResponse = await acknowledgedCompletion;
      assert.equal(await completionResponse.finished(), null, 'task completion is acknowledged while the sync projection remains unavailable');
      const completions = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
      assert.equal(completions.length, 1, 'exactly one task completion is sent after the replayed schedule update fails');
      assert.deepEqual(completions[0].body, {
        installationId: captures.find((entry) => entry.body?.operation === 'create' && entry.body?.reminderId === reminderId)?.body.installationId,
        operation: 'task-done', reminderId, taskId, scheduleId, expectedVersion: 1, occurrenceId: knownReminder.occurrenceId,
        intentSequence: (knownReminder.intentSequence ?? 0) + 2,
      }, 'the acknowledged completion retains the confirmed schedule identity without an update payload');
      assert.match(completions[0].idempotencyKey ?? '', /\S/, 'the acknowledged completion carries a nonempty Idempotency-Key header');
      await assertPersistedCancellation(2);
      assertMutationsBoundTo(account.id, captures, 'pre-projection unavailable update then acknowledged task completion');
      releaseUpdate();
      return;
    }
    const retryableFailure = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done' && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 503);
    await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await retryableFailure;
    const acceptedUpdate = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    releaseUpdate();
    const acceptedUpdateResponse = await acceptedUpdate;
    assert.equal(await acceptedUpdateResponse.finished(), null, 'the replayed update finishes before the cancellation retry is activated');
    const retainedFloor = await page.waitForFunction((id) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.some((candidate) => candidate.id === id && candidate.active === true && candidate.version === 1);
    }, reminderId);
    assert.equal(await retainedFloor.jsonValue(), true, 'the missing sync projection must not adopt the accepted stale update');

    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 409);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await conflict;

    const rebased = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await rebased;

    await assertPersistedCancellation(3);

    const cancellations = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
    assert.equal(cancellations.length, 3, 'the unavailable cancellation retries once before the stale server update can rebase it');
    assert.deepEqual(cancellations.map((entry) => entry.body.expectedVersion), [1, 1, 2], 'a retryable result never advances the cancellation version; only the conflict may rebase it');
    assert.equal(cancellations[0].idempotencyKey, cancellations[1].idempotencyKey, 'the unavailable cancellation retries with its exact original idempotency key');
    assert.equal(cancellations.every((entry) => entry.body.scheduleId === scheduleId && entry.body.taskId === taskId && entry.body.schedule === undefined), true, 'all cancellations retain the exact linked schedule identity and never upload a schedule body');
    assertMutationsBoundTo(account.id, captures, 'pre-projection held update cancellation retry');
  }, {
    captures,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    allowHttpError: ({ responseLabel }) => responseLabel.endsWith(' 503') || responseLabel.endsWith(' 409'),
    allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED' || message.includes('503 (Service Unavailable)') || message.includes('409 (Conflict)'),
    allowRequestFailure: ({ request }) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update',
    expectedRequestFailureCount: 1,
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        initialSchedule = command.schedule;
        return remoteReminder(command, { state: 'active', enabled: true, version: 1, schedule: initialSchedule });
      }
      if (command.operation === 'update') {
        updatedSchedule = command.schedule;
        updateAttempts += 1;
        if (replayedUpdateUnavailable && updateAttempts === 2) {
          return { status: 503, body: { error: 'push-unavailable' } };
        }
        await updateReleased;
        return remoteReminder(command, { state: 'active', enabled: true, version: 2, schedule: updatedSchedule });
      }
      assert.equal(command.operation, 'task-done', 'only task completion may replace the held update');
      assert.equal(command.reminderId, reminderId, 'the lifecycle command keeps the edited reminder identity');
      if (replayedUpdateUnavailable) {
        assert.equal(command.expectedVersion, 1, 'the acknowledged completion starts from the confirmed schedule despite the unavailable replay');
        return remoteReminder(command, { state: 'cancelled', enabled: false, version: 2, schedule: initialSchedule });
      }
      if (cancellationAttempts++ === 0) {
        assert.equal(command.expectedVersion, 1, 'the first cancellation begins from the last confirmed schedule version');
        return { status: 503, body: { error: 'push-unavailable' } };
      }
      if (cancellationAttempts === 2) {
        assert.equal(command.expectedVersion, 1, 'the first retry must retain the original cancellation version while projection is unavailable');
        return { status: 409, body: { current: remoteReminder(command, { state: 'active', enabled: true, version: 2, schedule: updatedSchedule }).reminder } };
      }
      assert.equal(command.expectedVersion, 2, 'the post-conflict retry advances to the server-supplied version');
      return remoteReminder(command, { state: 'cancelled', enabled: false, version: 3, schedule: updatedSchedule });
    },
  });
}

test('a pre-projection task completion preserves its cancellation identity across a retryable failure before rebasing a stale update', async () => {
  await assertPreProjectionTaskCompletion();
});

test('a pre-projection task completion is acknowledged after its replayed schedule update is unavailable', async () => {
  await assertPreProjectionTaskCompletion({ replayedUpdateUnavailable: true });
});

test('archiving a linked task suspends its remote schedule and unarchiving resumes it without duplicate commands', async () => {
  const captures = [];
  const taskTitle = 'Archive a linked remote reminder';
  const reminderTitle = 'Follow up after archive';
  let taskId;
  let schedule;
  let version = 0;

  const remoteReminder = (command, enabled, state, deleted = false) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'archive-linked-schedule',
        version,
        occurrenceId: `archive-linked-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();

    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' ? { task, reminder } : false;
    }, [taskTitle, reminderTitle, account.id]);
    const saved = await linked.jsonValue();
    assert.equal(saved.reminder.enabled, true, 'an archive suspension preserves the linked reminder preference');

    const archiveSuspension = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-delete' && response.status() === 200);
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByText('Archive', { exact: true }).first().click();
    await archiveSuspension;
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task?.status === 'archived' && reminder?.enabled === true && reminder.remote?.pendingOperation === undefined;
    }, [taskTitle, reminderTitle, account.id]);

    const archiveCommand = captures.findLast((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.equal(archiveCommand.body.operation, 'task-delete', 'archive suspends delivery without treating the task as completed');
    assert.equal(archiveCommand.body.taskId, saved.task.id, 'archive lifecycle command remains bound to its linked task');
    assert.equal(archiveCommand.body.schedule, undefined, 'archive suspension never uploads an unchanged schedule');
    assert.equal(archiveCommand.body.title, undefined, 'archive suspension never uploads the reminder title');

    await page.getByRole('button', { name: /^Archived 1$/ }).click();
    const archivedRow = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await archivedRow.getByRole('button', { name: 'Task options', exact: true }).click();
    const resume = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-undo-delete' && response.status() === 200);
    await page.getByText('Unarchive', { exact: true }).first().click();
    await resume;
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task?.status === 'active' && reminder?.enabled === true && reminder.remote?.state === 'active';
    }, [taskTitle, reminderTitle, account.id]);

    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      return snapshot?.tasks?.some((candidate) => candidate.title === expectedTask && candidate.status === 'active')
        && snapshot?.reminders?.some((candidate) => candidate.title === expectedReminder && candidate.remote?.state === 'active');
    }, [taskTitle, reminderTitle, account.id]);
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the acknowledged unarchive never replays a remote command after reload');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').every((entry) => entry.body?.title === undefined), true, 'the remote archive lifecycle never exposes the reminder title');
    assertMutationsBoundTo(account.id, captures, 'archive and unarchive linked reminder lifecycle');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        assert.equal(typeof command.taskId, 'string', 'the initial linked Create carries its owning task identity');
        taskId = command.taskId;
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, true, 'active');
      }
      if (command.operation === 'task-delete') {
        assert.equal(command.taskId, taskId, 'archive suspension remains linked to its original task');
        assert.equal(command.expectedVersion, 1, 'archive suspension keeps the known remote version');
        assert.equal(command.intentSequence, 2, 'archive suspension advances reminder ordering once');
        assert.equal(command.schedule, undefined, 'archive suspension keeps the existing server schedule private');
        version = 2;
        return remoteReminder(command, false, 'cancelled', true);
      }
      assert.equal(command.operation, 'task-undo-delete', 'unarchive restores the temporary archive suspension instead of reopening a completed task');
      assert.equal(command.taskId, taskId, 'unarchive preserves the original task association');
      assert.equal(command.expectedVersion, 2, 'unarchive targets the archived schedule version');
      assert.equal(command.intentSequence, 3, 'unarchive advances the archive cancellation fence');
      assert.equal(command.schedule, undefined, 'unarchive restores the retained future recurring schedule without uploading it again');
      version = 3;
      return remoteReminder(command, true, 'active');
    },
  });
});

test('Web Push is user-only: a signed-out Settings page does not register or request permission', async () => {
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0);
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0);
    assert.equal(await settings.getByText('Sign in to enable Web Push for this account and this device.', { exact: true }).count(), 1);
  }, { signedIn: false });
});

test('a guest save remains local across reload in English and Russian without requesting Web Push', async () => {
  const captures = [];
  const title = 'Guest local reminder';
  await withPage(async (page) => {
    const pushRequests = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/account/push/')) pushRequests.push(`${request.method()} ${path}`);
    });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const englishStatus = 'Saved on this device. Keep this tab open.';
    await page.getByText(englishStatus, { exact: true }).waitFor();
    assert.equal(await page.getByText(/waiting for server confirmation/i).count(), 0, 'a guest save never promises remote confirmation');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'saving locally never asks a guest for notification permission');
    assert.equal(captures.length, 0, 'saving locally never sends a Web Push request for a guest');
    assert.deepEqual(pushRequests, [], 'saving locally never starts a Web Push request for a guest');

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByText(englishStatus, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'reload does not request notification permission for a guest');
    assert.equal(captures.length, 0, 'reload does not create a deferred Web Push request for a guest');
    assert.deepEqual(pushRequests, [], 'reload does not start a deferred Web Push request for a guest');

    await page.evaluate(() => localStorage.setItem('timetag-language', 'ru'));
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Напоминания', exact: true }).click();
    await page.getByRole('heading', { name: 'Напоминания', exact: true }).waitFor();
    await page.getByText('Сохранено на этом устройстве. Оставьте вкладку открытой.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'Russian guest status does not request notification permission');
    assert.equal(captures.length, 0, 'Russian guest status does not create a Web Push request');
    assert.deepEqual(pushRequests, [], 'Russian guest status does not start a Web Push request');
  }, { signedIn: false, captures });
});

test('a confirmed installation shows pending confirmation only while its create request is in flight', async () => {
  let releaseCreate;
  const createHeld = new Promise((resolve) => { releaseCreate = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    await createConfirmedRemoteReminder(page, { title: 'Confirmed pending reminder', time: '09:01', confirmed: false });
    await page.getByText('Waiting for server confirmation.', { exact: true }).waitFor();
    releaseCreate();
  }, {
    async reminderCommandResponse(command) {
      if (command.operation === 'create') await createHeld;
      return undefined;
    },
  });
});

async function assertLinkedReminderWaitsForTaskAck({ dueBeforeAck, dueDuringCreate = false, createNotAdmitted = false, rejectionBeforeTick = false }) {
  const taskTitle = 'Task awaiting account acknowledgement';
  const reminderTitle = createNotAdmitted && !rejectionBeforeTick ? taskTitle : 'Reminder awaiting its task';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const captures = [];
  let releaseAck;
  const ackGate = new Promise((resolve) => { releaseAck = resolve; });
  let releaseLaterSync;
  const laterSyncGate = new Promise((resolve) => { releaseLaterSync = resolve; });
  let reportHeld;
  const heldRequest = new Promise((resolve) => { reportHeld = resolve; });
  let held = false;
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  let reportCommit;
  const createCommitted = new Promise((resolve) => { reportCommit = resolve; });
  let committedCommand;
  let fixturePage;
  let expectedAck;
  let fallbackGranted = false;
  let reportFallback;
  const fallbackRequested = new Promise((resolve) => { reportFallback = resolve; });
  let releaseFallback;
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });

  await withPage(async (page) => {
    fixturePage = page;
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.waitFor();
      const receipt = await waitForFixtureSignal(heldRequest, 'task acknowledgement held');
      const taskOperation = receipt.body.operations.find((operation) => operation.entity === 'task' && operation.kind === 'upsert');
      assert.ok(taskOperation?.entityId && taskOperation.operationId, 'a concrete task upsert reached the sync boundary');
      const ack = receipt.acknowledgements.find((entry) => entry.operationId === taskOperation.operationId && entry.entityId === taskOperation.entityId);
      assert.ok(ack && Number.isInteger(ack.revision) && ack.revision > 0, 'the held response contains the matching positive task revision');
      expectedAck = ack;

      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const local = await page.waitForFunction(({ uid, taskId, operationId, title }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        const reminder = state?.snapshot?.reminders?.find((candidate) => candidate.title === title && candidate.taskId === taskId);
        return reminder && state.pending?.some((entry) => entry.operationId === operationId)
          && !state.revisions?.[`task:${taskId}`] ? reminder : false;
      }, { uid: account.id, taskId: taskOperation.entityId, operationId: taskOperation.operationId, title: reminderTitle }).then((handle) => handle.jsonValue());
      assert.ok(local.id, 'the linked reminder exists in the account projection while its task operation remains pending');
      await page.clock.fastForward(3_000);
      const scheduleCommands = () => captures.filter((entry) => entry.path === '/api/account/push/reminders/commands' && entry.body?.schedule);
      assert.equal(scheduleCommands().length, 0, 'no active schedule is uploaded before this task is acknowledged');
      if (dueBeforeAck) {
        await page.clock.fastForward(60_000);
        await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
        await assertGenericReminderNotification(page, local.id, occurredAt);
        assert.equal(scheduleCommands().length, 0, 'the already due occurrence was not uploaded while acknowledgement was held');
      }

      releaseAck();
      await page.waitForFunction(({ uid, taskId, operationId, revision }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        return state?.revisions?.[`task:${taskId}`] === revision && !state.pending?.some((entry) => entry.operationId === operationId);
      }, { uid: account.id, taskId: taskOperation.entityId, operationId: taskOperation.operationId, revision: ack.revision });
      releaseLaterSync();
      if (dueDuringCreate) {
        const command = await waitForFixtureSignal(createCommitted, createNotAdmitted ? 'linked create held before admission' : 'linked create committed before its response');
        const enabledInstallation = captures.find((entry) => entry.method === 'PUT'
          && entry.path.startsWith('/api/account/push/subscriptions/'));
        assert.ok(enabledInstallation, 'the browser enabled a concrete installation before scheduling');
        assert.equal(enabledInstallation.path, `/api/account/push/subscriptions/${command.installationId}`);
        assert.equal(command.reminderId, local.id);
        assert.equal(command.taskId, taskOperation.entityId);
        assert.equal(command.taskRevision, ack.revision);
        assert.equal(command.schedule.nextOccurrenceAt, occurredAt);
        assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the create reaches the server while the occurrence is still in the future');

        const fallbackPath = '/api/account/push/reminders/fallback';
        const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
        const receiveCreateResponse = async () => {
          const createResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/push/reminders/commands'
            && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
            && response.request().postDataJSON()?.reminderId === local.id);
          releaseCreate();
          const created = await createResponse;
          assert.equal(created.status(), createNotAdmitted ? 422 : 200);
          if (createNotAdmitted) assert.deepEqual(await created.json(), { kind: 'rejected', code: 'invalid-schedule' });
          assert.equal(await created.finished(), null);
        };
        if (rejectionBeforeTick) {
          assert.equal(command.schedule.cadence, 'once');
          // The server clock has reached the due instant when it rejects Create.
          // The browser is still 50 ms behind and has not run its due tick.
          const beforeDue = Date.parse(occurredAt) - 50;
          await page.clock.pauseAt(new Date(beforeDue));
          await receiveCreateResponse();
          await page.clock.runFor(25);
          assert.equal(await page.evaluate(() => Date.now()), beforeDue + 25);
          assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 0, 'the rejected Create cannot request fallback before the occurrence is due');
          assert.deepEqual(await notifications(), [], 'the rejected Create cannot notify before the occurrence is due');
          await page.clock.fastForward(3_500);
          await waitForFixtureSignal(fallbackRequested, 'linked Once fallback after pre-tick Create rejection');
          assert.deepEqual(await notifications(), [], 'the due occurrence must wait for the account-bound local grant');
        }
        const fallbackResponse = page.waitForResponse((response) => new URL(response.url()).pathname === fallbackPath
          && response.request().method() === 'POST');
        if (rejectionBeforeTick) releaseFallback();
        else await page.clock.fastForward(60_000);
        const fallback = await fallbackResponse;
        assert.equal(fallback.status(), 200);
        assert.deepEqual(await fallback.json(), { state: createNotAdmitted ? 'local' : 'remote' });
        assert.equal(await fallback.finished(), null);
        const fallbacks = captures.filter((entry) => entry.path === fallbackPath);
        assert.equal(fallbacks.length, 1, 'the due occurrence asks the server once');
        assert.equal(fallbacks[0].accountHeader, encodeURIComponent(account.id));
        assert.deepEqual(fallbacks[0].body, { installationId: command.installationId, reminderId: local.id, occurredAt });
        if (createNotAdmitted) {
          assert.equal(fallbacks[0].pendingTask, encodeURIComponent(taskOperation.entityId));
          assert.equal(fallbacks[0].taskRevision, String(ack.revision));
          assert.equal(fallbackGranted, true, 'the server grants local ownership only for the due, unadmitted create');
          if (rejectionBeforeTick) await page.clock.runFor(1_000);
          await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
          await page.locator('.timetag-toast-card').getByText(`Reminder: ${reminderTitle}`, { exact: true }).waitFor();
          await assertGenericReminderNotification(page, local.id, occurredAt);
        }
        await page.clock.fastForward(3_000);
        assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), createNotAdmitted ? 1 : 0,
          'the fallback decision determines local delivery while create is in flight');

        if (!rejectionBeforeTick) await receiveCreateResponse();
      } else if (!dueBeforeAck) {
        await page.waitForFunction((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.reminders
          ?.some((entry) => entry.id === id && entry.active && entry.scheduleId), local.id);
      }
      await page.clock.fastForward(3_000);
      const commands = scheduleCommands();
      if (dueBeforeAck) {
        assert.equal(commands.length, 0, 'acknowledgement cannot upload the expired one-off occurrence');
        assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 1, 'acknowledgement cannot duplicate the local delivery');
      } else {
        assert.equal(commands.length, 1, 'the eligible reminder is scheduled exactly once after acknowledgement');
        assert.equal(commands[0].body.reminderId, local.id);
        assert.equal(commands[0].body.taskId, taskOperation.entityId);
        assert.equal(commands[0].body.taskRevision, ack.revision, 'the linked schedule is fenced by the verified task sync revision');
        if (dueDuringCreate) {
          assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), createNotAdmitted ? 1 : 0,
            'subsequent ticks and the create response cannot duplicate the fallback decision');
          if (rejectionBeforeTick) {
            assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback').length, 1,
              'subsequent ticks do not request another decision for the delivered occurrence');
          }
        }
      }
      assertMutationsBoundTo(account.id, captures, 'acknowledged linked reminder');
    } finally {
      releaseAck();
      releaseLaterSync();
      releaseCreate();
      releaseFallback();
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    async reminderCommandResponse(command) {
      if (!dueDuringCreate || command.operation !== 'create') return;
      committedCommand = command;
      reportCommit(command);
      await waitForFixtureSignal(createGate, 'release held linked create', 15_000);
      if (createNotAdmitted) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
    },
    async fallbackResponse(body, headers) {
      if (!dueDuringCreate) return;
      if (rejectionBeforeTick) {
        reportFallback();
        await waitForFixtureSignal(fallbackGate, 'release the Once fallback grant', 15_000);
        const request = captures.find((entry) => entry.body === body);
        if (request?.accountHeader !== encodeURIComponent(account.id)) return { status: 409 };
      }
      if (body.installationId === committedCommand?.installationId
        && body.reminderId === committedCommand?.reminderId
        && body.occurredAt === committedCommand?.schedule.nextOccurrenceAt) {
        if (!createNotAdmitted) return { state: 'remote' };
        if (headers.pendingTask === encodeURIComponent(committedCommand.taskId)
          && headers.taskRevision === String(expectedAck?.revision)
          && await fixturePage.evaluate((instant) => Date.now() >= Date.parse(instant), body.occurredAt)) {
          fallbackGranted = true;
          return { state: 'local' };
        }
      }
      return { status: 409 };
    },
    ...(createNotAdmitted ? {
      expectedErrors: ['POST /api/account/push/reminders/commands 422'],
      expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
      allowConsoleError: (message) => message.includes('422'),
    } : {}),
    async beforeSyncResponse(receipt) {
      if (!held && receipt.body.operations.some((operation) => operation.entity === 'task' && operation.kind === 'upsert')) {
        held = true;
        reportHeld(receipt);
        await ackGate;
      } else if (held && dueBeforeAck) {
        await laterSyncGate;
      }
    },
  });
}

test('a linked reminder stays local until its task is acknowledged, then schedules once with consent', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false });
});

test('a linked one-off due before task acknowledgement delivers locally once without a stale upload', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: true });
});

test('a committed linked create owns its due occurrence while its response is held', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true });
});

test('a due linked create held before admission transfers once to local delivery', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true, createNotAdmitted: true });
});

test('a linked one-off still arbitrates its due occurrence after Create is rejected before the first due tick', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true, createNotAdmitted: true, rejectionBeforeTick: true });
});

async function assertLateLinkedOnceCreate({ peerRestoresTask = false, paginatedPeerRestore = false } = {}) {
  const taskTitle = 'Task with a linked Once Create in flight';
  const originalTitle = 'Original linked Once title';
  const peerTitle = 'Linked Once title from another device';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const scheduleId = 'linked-once-portable-edit-schedule';
  const occurrenceId = `${scheduleId}:${occurredAt}`;
  const commandPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let releaseCreate;
  const heldCreate = new Promise((resolve) => { releaseCreate = resolve; });
  let releaseRestoredActivation;
  const heldRestoredActivation = new Promise((resolve) => { releaseRestoredActivation = resolve; });
  let originalCommand;
  let queueRestoredPage;

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      const addTask = input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      await input.fill(taskTitle);
      await addTask.click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(originalTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === commandPath
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const create = await createRequest;
      const { installationId, reminderId, taskId, taskRevision, schedule } = create.postDataJSON();
      assert.ok(installationId && reminderId && taskId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(taskRevision, syncServer.revisions.get(`task:${taskId}`));
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, occurredAt);

      let panelButton = row.getByRole('button', { name: `Inspect reminders for ${taskTitle}`, exact: true });
      await panelButton.click();
      let panel = page.getByRole('group', { name: `Reminders for ${taskTitle}`, exact: true });
      await panel.getByText(/Waiting for server confirmation\./).waitFor();
      const originalRevision = await page.waitForFunction(({ key, id }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        return !state?.pending?.some((entry) => entry.entity === 'reminder' && entry.entityId === id)
          && state?.revisions?.[`reminder:${id}`];
      }, { key: syncKey, id: reminderId }).then((handle) => handle.jsonValue());

      const restoredTaskTitle = 'Restored task from another device';
      const restoredTaskRevision = taskRevision + 2;
      const peerRevision = originalRevision + (paginatedPeerRestore ? 2 : 1);
      // The portable reminder retains the same intent and carries no installation receipt.
      const peerReminder = {
        id: reminderId, taskId, title: peerTitle, kind: 'scheduled', enabled: true, deleted: false,
        schedule, remote: { state: 'active' },
      };
      let peerPull;
      let restoredPull;
      if (peerRestoresTask) {
        const originalTask = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalTask?.payload?.title, taskTitle, 'the restoration uses the acknowledged task wire payload');
        const tombstone = { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true };
        const restored = { entity: 'task', entityId: taskId, revision: restoredTaskRevision, deleted: false, payload: { ...originalTask.payload, title: restoredTaskTitle } };
        syncServer.revisions.set(`task:${taskId}`, restoredTaskRevision);
        if (paginatedPeerRestore) {
          for (let index = 0; index < 998; index += 1) {
            const entityId = `f1a8a3ed-be00-4d18-a000-${String(index).padStart(12, '0')}`;
            syncServer.remoteChanges.set(`task:${entityId}`, { entity: 'task', entityId, revision: 2, deleted: true });
          }
          syncServer.remoteChanges.set(`deleted-task:${taskId}`, tombstone);
          removeRemoteReminder(syncServer, reminderId, originalRevision + 1);
          queueRestoredPage = () => {
            syncServer.remoteChanges.set(`task:${taskId}`, restored);
            publishRemoteReminder(syncServer, peerReminder, peerRevision);
          };
          restoredPull = page.waitForResponse(async (candidate) => new URL(candidate.url()).pathname === '/api/account/sync'
            && candidate.status() === 200 && (await candidate.json()).changes.some((change) => change.entityId === taskId && !change.deleted));
        } else {
          // Two peer commits for the same entity can also arrive in one incremental response.
          syncServer.remoteChanges.set(`deleted-task:${taskId}`, tombstone);
          syncServer.remoteChanges.set(`task:${taskId}`, restored);
        }
        peerPull = page.waitForResponse(async (candidate) => new URL(candidate.url()).pathname === '/api/account/sync'
          && candidate.status() === 200 && (await candidate.json()).changes.some((change) => change.entityId === taskId && change.deleted === true));
      }
      if (!paginatedPeerRestore) publishRemoteReminder(syncServer, peerReminder, peerRevision);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      if (peerPull) {
        const pull = await peerPull;
        const firstPage = await pull.json();
        if (restoredPull) {
          const secondPull = await restoredPull;
          const secondPage = await secondPull.json();
          assert.equal(firstPage.changes.length, 1000, 'deletion lands on the full page boundary');
          assert.deepEqual(firstPage.changes.slice(-2), [
            { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true },
            { entity: 'reminder', entityId: reminderId, revision: originalRevision + 1, deleted: true },
          ]);
          assert.equal(secondPull.request().postDataJSON().cursor, firstPage.cursor, 'restoration uses the continuation cursor');
          assert.deepEqual(secondPage.changes.map(({ entity, entityId, revision, deleted }) => [entity, entityId, revision, deleted]), [
            ['task', taskId, restoredTaskRevision, false], ['reminder', reminderId, peerRevision, false],
          ]);
        } else {
          assert.deepEqual(firstPage.changes.filter((change) => change.entity === 'task' && change.entityId === taskId)
            .map(({ deleted, revision }) => [deleted, revision]), [[true, taskRevision + 1], [false, restoredTaskRevision]]);
        }
        const restoredRow = page.getByText(restoredTaskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
        await restoredRow.waitFor();
        assert.equal(await row.count(), 0, 'the old task title is replaced by the peer restoration');
        panelButton = restoredRow.getByRole('button', { name: `Inspect reminders for ${restoredTaskTitle}`, exact: true });
        panel = page.getByRole('group', { name: `Reminders for ${restoredTaskTitle}`, exact: true });
        if (!(await panel.isVisible())) await panelButton.click();
        assert.equal(await panel.getByText(/ · Confirmed$/).count(), 0, 'the restored task starts without a confirmed schedule');
      }
      const projected = await page.waitForFunction(({ key, id, revision, title }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminder = state?.snapshot?.reminders?.find((entry) => entry.id === id);
        return state?.revisions?.[`reminder:${id}`] === revision && reminder?.title === title && reminder;
      }, { key: syncKey, id: reminderId, revision: peerRevision, title: peerTitle }).then((handle) => handle.jsonValue());
      assert.equal(projected.taskId, taskId);
      assert.equal(projected.enabled, true);
      assert.deepEqual(projected.schedule, schedule);
      assert.equal(projected.remote?.scheduleId, undefined, 'the live projection has no confirmed installation receipt');
      await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
      const commands = () => captures.filter(({ path, body }) => path === commandPath && body?.reminderId === reminderId);
      if (!peerRestoresTask) assert.equal(commands().length, 1, 'the portable edit must not start another command while Create is held');

      const response = page.waitForResponse((candidate) => candidate.request() === create);
      releaseCreate();
      const accepted = await response;
      assert.equal(accepted.status(), 200);
      const receipt = await accepted.json();
      assert.deepEqual(receipt.reminder.schedule, schedule);
      assert.equal(receipt.reminder.remote.version, 1);
      assert.equal(receipt.reminder.remote.scheduleId, scheduleId);
      assert.equal(await accepted.finished(), null);

      // Exercise the reconciler again before the due tick.
      const unrelatedTitle = 'Unrelated task added after Create acknowledgement';
      await input.fill(unrelatedTitle);
      await addTask.click();
      await page.getByText(unrelatedTitle, { exact: true }).waitFor();
      if (peerRestoresTask) {
        // Keep any fresh activation response pending while checking the outcome of the old receipt.
        await page.clock.fastForward(5_000);
        if (!(await panel.isVisible())) await panelButton.click();
        await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
        assert.equal(await panel.getByText(/ · Confirmed$/).count(), 0, 'the old receipt cannot confirm the restored task’s reminder');
        const ledger = await page.evaluate((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id) ?? [], reminderId);
        assert.ok(ledger.every((entry) => entry.scheduleId !== scheduleId || entry.version !== 1 || entry.active !== true || entry.confirmed !== true),
          'the old receipt cannot become the active confirmed remote schedule for the restored task');
        const laterActivations = commands().slice(1).filter(({ body }) => body.schedule);
        const priorKey = await create.headerValue('Idempotency-Key');
        assert.ok(priorKey, 'the original remote activation uses an idempotency key');
        assert.ok(laterActivations.every(({ body, idempotencyKey }) => body.taskId === taskId && body.taskRevision === restoredTaskRevision
          && idempotencyKey && idempotencyKey !== priorKey), 'any replacement activation uses the restored task revision and a distinct idempotency key');
        assertMutationsBoundTo(account.id, captures, 'late linked Once Create after peer task restoration');
        return;
      }
      await page.waitForFunction(({ uid, iid, id, tid, sid, oid, due }) => {
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const reminder = ledger?.reminders?.find((entry) => entry.id === id);
        return ledger?.accountId === uid && ledger.installationId === iid
          && reminder?.taskId === tid && reminder.active === true && reminder.confirmed === true
          && reminder.version === 1 && reminder.scheduleId === sid && reminder.occurrenceId === oid
          && reminder.schedule?.cadence === 'once' && reminder.schedule?.nextOccurrenceAt === due;
      }, { uid: account.id, iid: installationId, id: reminderId, tid: taskId, sid: scheduleId, oid: occurrenceId, due: occurredAt });
      if (!(await panel.isVisible())) await panelButton.click();
      await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
      await panel.getByText(/ · Confirmed$/).waitFor();
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the confirmation and unrelated render both occur before the due tick');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 0);

      const fallbackResponse = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === fallbackPath
        && candidate.request().method() === 'POST');
      await page.clock.fastForward(60_000);
      const fallback = await fallbackResponse;
      assert.equal(fallback.status(), 200);
      assert.deepEqual(fallback.request().postDataJSON(), { installationId, reminderId, occurredAt });
      assert.deepEqual(await fallback.json(), { state: 'remote' });
      assert.equal(await fallback.finished(), null);
      await page.clock.fastForward(5_000);
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), [],
        'remote ownership of the due occurrence prevents a local system notification');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 1, 'the occurrence is arbitrated once');
      assert.equal(commands().length, 1, 'the original Create remains the only command for this reminder');
      assertMutationsBoundTo(account.id, captures, 'late linked Once Create after portable title edit');
    } finally {
      releaseCreate();
      releaseRestoredActivation();
    }
  }, {
    captures,
    syncCaptures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    beforeSyncResponse() {
      queueRestoredPage?.();
      queueRestoredPage = undefined;
    },
    async reminderCommandResponse(command) {
      if (peerRestoresTask && originalCommand && command.reminderId === originalCommand.reminderId) {
        if (command.schedule) await waitForFixtureSignal(heldRestoredActivation, 'release replacement activation after checking the old receipt', 15_000);
        return {
          kind: 'success',
          reminder: {
            id: command.reminderId, taskId: originalCommand.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
            schedule: command.schedule ?? originalCommand.schedule,
            remote: {
              state: command.schedule ? 'active' : 'cancelled', scheduleId,
              version: 2, occurrenceId,
              intentSequence: command.intentSequence, issuedAt: '2035-01-01T09:00:40.000Z',
            },
          },
        };
      }
      if (command.operation !== 'create' || originalCommand) return;
      originalCommand = command;
      await waitForFixtureSignal(heldCreate, 'release linked Once Create after the portable title edit', 15_000);
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, deleted: false,
          schedule: command.schedule,
          remote: {
            state: 'active', scheduleId, version: 1, occurrenceId,
            intentSequence: command.intentSequence, issuedAt: '2035-01-01T09:00:30.000Z',
          },
        },
      };
    },
    fallbackResponse(body) {
      const matches = originalCommand?.installationId === body.installationId && originalCommand.reminderId === body.reminderId
        && originalCommand.schedule.nextOccurrenceAt === body.occurredAt;
      return { state: matches ? 'remote' : 'pending' };
    },
  });
}

test('a late linked Once Create confirms the unchanged schedule after a live portable title edit', async () => {
  await assertLateLinkedOnceCreate();
});

test('a late linked Once Create cannot confirm a peer-restored task lifetime', async () => {
  await assertLateLinkedOnceCreate({ peerRestoresTask: true });
});

test('a late linked Once Create cannot confirm across a paginated peer restore', async () => {
  await assertLateLinkedOnceCreate({ peerRestoresTask: true, paginatedPeerRestore: true });
});

async function editLinkedTaskInSyncConflict(page, row, { syncKey, taskOperation, getTaskRevision }) {
  const taskId = taskOperation.entityId;
  const syncPath = '/api/account/sync';
  const newDeadline = '2035-01-02T10:30';
  const editedTargetAt = `${newDeadline}:00.000Z`;
  const isTaskEdit = (operation) => operation.entity === 'task' && operation.entityId === taskId
    && operation.kind === 'upsert' && operation.payload?.targetAt === editedTargetAt;
  let expectedConflict;
  let cursor;

  await page.route(`**${syncPath}`, async (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    const operation = body?.operations?.find(isTaskEdit);
    if (!operation || request.method() !== 'POST' || body.expectedUid !== account.id
      || await request.headerValue('X-TimeTag-Account') !== encodeURIComponent(account.id)) return route.fallback();
    const taskRevision = getTaskRevision();
    cursor = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null')?.cursor, syncKey);
    assert.ok(cursor, 'the linked task and edited reminder already have an incremental Sync checkpoint');
    const serverRecord = { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true };
    expectedConflict = { operationId: operation.operationId, entityId: taskId, baseRevision: taskRevision, serverRecord };
    return route.fulfill({ status: 409, json: {
      protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
      cursor: body.cursor, changes: [], acknowledgements: [], rejected: [],
      conflicts: [expectedConflict],
    } });
  });

  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
  const deadline = editor.getByLabel('Deadline date and time', { exact: true });
  assert.notEqual((await deadline.inputValue()).slice(0, 16), newDeadline);
  await deadline.fill(newDeadline);
  const conflictResponse = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath
    && response.status() === 409 && response.request().postDataJSON()?.operations?.some(isTaskEdit));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  const response = await conflictResponse;
  const request = response.request().postDataJSON();
  assert.equal(request.operations.length, 1, 'only the local task edit is awaiting Sync');
  const [operation] = request.operations;
  assert.ok(operation.operationId && request.requestId && request.deviceId);
  assert.equal(operation.baseRevision, expectedConflict.baseRevision, 'the edit uses the last acknowledged task revision');
  assert.equal(operation.payload.title, taskOperation.payload.title);
  assert.notDeepEqual(operation.payload, taskOperation.payload, 'the UI deadline edit changes the portable task');
  assert.equal(request.cursor, cursor);
  assert.deepEqual(await response.json(), {
    protocolVersion: 1, requestId: request.requestId, expectedUid: account.id, deviceId: request.deviceId,
    cursor, changes: [], acknowledgements: [], rejected: [], conflicts: [expectedConflict],
  }, 'the deletion arrives only as the authoritative record of the matching write conflict');

  const readConflict = ({ key, operationId }) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    const stored = state?.conflicts?.find((entry) => entry.operation.operationId === operationId);
    return stored && { cursor: state.cursor, conflict: stored, pending: state.pending?.find((entry) => entry.operationId === operationId) };
  };
  const lookup = { key: syncKey, operationId: operation.operationId };
  const expected = { cursor, conflict: { operation, serverRecord: expectedConflict.serverRecord }, pending: operation };
  const observed = await page.waitForFunction(readConflict, lookup).then((handle) => handle.jsonValue());
  assert.deepEqual(observed, expected, 'the unresolved conflict is durably observed before the held Update is released');
  const conflictDialog = page.locator('dialog[aria-labelledby="timetag-sync-conflicts-title"]');
  await conflictDialog.waitFor();
  await page.keyboard.press('Escape');
  await conflictDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(readConflict, lookup), expected, 'dismissing the dialog leaves the conflict unresolved');
  return async () => assert.deepEqual(await page.evaluate(readConflict, lookup), expected,
    'the late Push receipt leaves the task edit and its unresolved Sync conflict intact');
}

async function assertLateLinkedOnceUpdate({ peerRestoresTask = false, peerDeletesTaskInConflict = false }) {
  const taskTitle = 'Task with a linked Once Update in flight';
  const peerTitle = 'Same task after a peer change';
  const reminderTitle = 'Linked Once with an edited time';
  const initialDue = '2035-01-01T09:10:00.000Z';
  const updatedDue = '2035-01-01T09:25:00.000Z';
  const scheduleId = 'held-linked-once-update-schedule';
  const commandPath = '/api/account/push/reminders/commands';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let releaseUpdate;
  let releaseActivation;
  let signalActivation;
  const heldUpdate = new Promise((resolve) => { releaseUpdate = resolve; });
  const heldActivation = new Promise((resolve) => { releaseActivation = resolve; });
  const activationStarted = new Promise((resolve) => { signalActivation = resolve; });
  let initialCommand;
  let updateCommand;

  const isCommand = (request) => request.method() === 'POST' && new URL(request.url()).pathname === commandPath;
  const taskRow = (page, title) => page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
  const waitForReceipt = (page, { reminderId, taskId, installationId, version, due }) => page.waitForFunction((expected) => {
    const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
    return ledger?.accountId === expected.accountId && ledger.installationId === expected.installationId
      && ledger.reminders?.some((entry) => entry.id === expected.reminderId && entry.taskId === expected.taskId
        && entry.scheduleId === expected.scheduleId && entry.active === true && entry.confirmed === true
        && entry.version === expected.version && entry.schedule?.nextOccurrenceAt === expected.due);
  }, { accountId: account.id, scheduleId, reminderId, taskId, installationId, version, due });
  const settledReminder = (page, reminderId, due) => page.waitForFunction(({ key, id, due }) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    const reminder = state?.snapshot?.reminders?.find((entry) => entry.id === id);
    const revision = state?.revisions?.[`reminder:${id}`];
    return Number.isInteger(revision) && !state.pending?.some((entry) => entry.entity === 'reminder' && entry.entityId === id)
      && reminder?.schedule?.nextOccurrenceAt === due
      ? { revision, schedule: reminder.schedule, title: reminder.title, taskId: reminder.taskId, enabled: reminder.enabled }
      : false;
  }, { key: syncKey, id: reminderId, due }).then((handle) => handle.jsonValue());

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
      const addTask = taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      if (peerDeletesTaskInConflict) {
        await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
      }
      await taskInput.fill(taskTitle);
      await addTask.click();
      const row = taskRow(page, taskTitle);
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:10');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createResponse = page.waitForResponse((response) => isCommand(response.request())
        && response.request().postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const created = await createResponse;
      assert.equal(created.status(), 200);
      const { installationId, reminderId, taskId, taskRevision, schedule } = created.request().postDataJSON();
      assert.ok(installationId && reminderId && taskId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, initialDue);
      const identity = { installationId, reminderId, taskId };
      await waitForReceipt(page, { ...identity, version: 1, due: initialDue });
      const beforeEdit = await settledReminder(page, reminderId, initialDue);
      assert.equal(beforeEdit.taskId, taskId);
      assert.equal(beforeEdit.enabled, true);

      await page.getByRole('button', { name: 'Reminders', exact: true }).click();
      await page.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
      const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
      await edit.getByLabel('Time', { exact: true }).fill('09:25');
      const updateRequest = page.waitForRequest((request) => isCommand(request)
        && request.postDataJSON()?.reminderId === reminderId && request.postDataJSON()?.operation === 'update');
      await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const update = await updateRequest;
      const updateBody = update.postDataJSON();
      assert.equal(updateBody.taskId, taskId);
      assert.equal(updateBody.taskRevision, taskRevision);
      assert.equal(updateBody.expectedVersion, 1);
      assert.equal(updateBody.schedule.nextOccurrenceAt, updatedDue);
      const updateKey = await update.headerValue('Idempotency-Key');
      assert.ok(updateKey, 'the held Update sends a concrete idempotency key');
      const edited = await settledReminder(page, reminderId, updatedDue);
      assert.ok(edited.revision > beforeEdit.revision, 'Sync acknowledges the edited business schedule while Push remains held');
      assert.deepEqual(edited.schedule, updateBody.schedule);

      const taskOperation = syncCaptures.flatMap(({ operations }) => operations)
        .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
      assert.equal(taskOperation?.payload?.title, taskTitle);
      const peerRevision = taskRevision + (peerRestoresTask ? 2 : 1);
      let assertConflictRetained;
      if (peerDeletesTaskInConflict) {
        await page.getByRole('button', { name: 'Tasks', exact: true }).click();
        assertConflictRetained = await editLinkedTaskInSyncConflict(page, row, { syncKey, taskOperation, getTaskRevision: () => taskRevision });
      } else {
        const peerTask = { entity: 'task', entityId: taskId, revision: peerRevision, deleted: false,
          payload: { ...taskOperation.payload, title: peerTitle } };
        if (peerRestoresTask) {
          syncServer.remoteChanges.set(`deleted-task:${taskId}`,
            { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true });
        }
        syncServer.revisions.set(`task:${taskId}`, peerRevision);
        syncServer.remoteChanges.set(`task:${taskId}`, peerTask);
        const peerPull = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/sync'
          && response.status() === 200 && (await response.json()).changes.some((entry) => entry.entityId === taskId));
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const { changes } = await (await peerPull).json();
        assert.deepEqual(changes, peerRestoresTask
          ? [{ entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true }, peerTask]
          : [peerTask], 'the incremental pull changes only the task');
        await page.getByRole('button', { name: 'Tasks', exact: true }).click();
        await page.waitForFunction(({ key, id, revision }) => {
          return JSON.parse(localStorage.getItem(key) ?? 'null')?.revisions?.[`task:${id}`] === revision;
        }, { key: syncKey, id: taskId, revision: peerRevision });
      }

      const panelTitle = peerDeletesTaskInConflict ? taskTitle : peerTitle;
      const projectedRow = taskRow(page, panelTitle);
      await projectedRow.getByRole('button', { name: `Inspect reminders for ${panelTitle}`, exact: true }).click();
      const panel = page.getByRole('group', { name: `Reminders for ${panelTitle}`, exact: true });
      const editButton = panel.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true });
      const confirmed = panel.getByText(/ · Confirmed$/);
      await editButton.waitFor();
      assert.deepEqual(await settledReminder(page, reminderId, updatedDue), edited,
        'the observed task replacement or edit leaves the reminder business and Sync revision intact');

      const updateResponse = page.waitForResponse((response) => response.request() === update);
      releaseUpdate();
      const late = await updateResponse;
      assert.equal(late.status(), 200);
      const receipt = (await late.json()).reminder;
      assert.deepEqual(receipt.schedule, edited.schedule);
      assert.equal(receipt.remote.version, 2);
      assert.equal(receipt.remote.scheduleId, scheduleId);
      assert.equal(await late.finished(), null);

      if (peerDeletesTaskInConflict) {
        await page.clock.fastForward(5_000);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const active = await page.evaluate(({ id, taskId }) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id && entry.taskId === taskId && entry.active === true && entry.confirmed === true) ?? [],
        { id: reminderId, taskId });
        assert.deepEqual(active, [], 'the late Update 200 cannot confirm a schedule for the task deleted in the Sync conflict');
        await editButton.waitFor();
        assert.equal(await confirmed.count(), 0, 'the unresolved task edit shows no Confirmed reminder');
        assert.deepEqual(captures.filter(({ path, body }) => path === commandPath && body?.taskId === taskId && body.schedule)
          .map(({ body }) => body.operation), ['create', 'update'], 'no fresh activation is sent for the deleted task');
        await assertConflictRetained();
      } else if (!peerRestoresTask) {
        await waitForReceipt(page, { ...identity, version: 2, due: updatedDue });
        await confirmed.waitFor();
        assert.deepEqual(captures.filter(({ path, body }) => path === commandPath && body?.reminderId === reminderId)
          .map(({ body }) => body.operation), ['create', 'update'], 'the ordinary same-task edit retains the in-flight Update');
      } else {
        // Run reconciliation while every replacement success is still held.
        await page.clock.fastForward(5_000);
        await editButton.waitFor();
        assert.equal(await confirmed.count(), 0, 'the held Update 200 cannot confirm the restored task’s reminder');
        const active = await page.evaluate((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id && entry.active === true && entry.confirmed === true) ?? [], reminderId);
        assert.deepEqual(active, [], 'neither the old Create nor the held Update remains an active confirmed schedule');

        await waitForFixtureSignal(activationStarted, 'fresh activation after the task restore');
        const activations = captures.filter(({ path, body }) => path === commandPath
          && body?.reminderId === reminderId && body.schedule);
        assert.equal(activations.length, 3, 'the Create and held Update are followed by one fresh activation');
        const fresh = activations[2];
        assert.equal(fresh.body.taskId, taskId);
        assert.equal(fresh.body.taskRevision, peerRevision);
        assert.equal(fresh.body.installationId, installationId);
        assert.deepEqual(fresh.body.schedule, edited.schedule);
        assert.ok(fresh.idempotencyKey && fresh.idempotencyKey !== updateKey, 'the restored task starts a distinct activation');
        releaseActivation();
        await waitForReceipt(page, { ...identity, version: 4, due: updatedDue });
        await confirmed.waitFor();
        assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), updatedDue), 'the new confirmation precedes the future occurrence');
      }
      assertMutationsBoundTo(account.id, captures, 'held linked Once Update');
    } finally {
      releaseUpdate();
      releaseActivation();
    }
  }, {
    captures,
    syncCaptures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    ...(peerDeletesTaskInConflict ? {
      expectedErrors: ['POST /api/account/sync 409'],
      expectedErrorUrls: [new URL('/api/account/sync', baseUrl).href],
      allowConsoleError: (message) => message.includes('409 (Conflict)'),
    } : {}),
    async reminderCommandResponse(command) {
      let version;
      if (!initialCommand && command.operation === 'create') {
        initialCommand = command;
        version = 1;
      } else if (!updateCommand && command.operation === 'update') {
        updateCommand = command;
        version = 2;
        await waitForFixtureSignal(heldUpdate, 'release old linked Update after the peer pull', 15_000);
      } else if (command.schedule) {
        signalActivation(command);
        version = 4;
        await waitForFixtureSignal(heldActivation, 'release the new linked activation after checking the old Update', 15_000);
      } else {
        version = 3;
      }
      const schedule = command.schedule ?? updateCommand?.schedule ?? initialCommand.schedule;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
          schedule,
          remote: {
            state: command.schedule ? 'active' : 'cancelled', scheduleId, version,
            occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`, intentSequence: command.intentSequence,
            issuedAt: `2035-01-01T09:00:0${version}.000Z`,
          },
        },
      };
    },
  });
}

test('a late linked Once Update confirms after an ordinary peer edit of the same task', async () => {
  await assertLateLinkedOnceUpdate({ peerRestoresTask: false });
});

test('a late linked Once Update cannot confirm a peer-restored task lifetime', async () => {
  await assertLateLinkedOnceUpdate({ peerRestoresTask: true });
});

test('a late linked Once Update cannot confirm a task deleted in a Sync write conflict', async () => {
  await assertLateLinkedOnceUpdate({ peerDeletesTaskInConflict: true });
});

test('a clean resync cannot retain a confirmed Once schedule from the previous task lifetime', async () => {
  const taskTitle = 'Task before retention reset';
  const restoredTitle = 'Same task restored after retention reset';
  const reminderTitle = 'Confirmed Once before retention reset';
  const due = '2035-01-01T09:25:00.000Z';
  const capturePath = '/api/account/push/reminders/commands';
  const syncPath = '/api/account/sync';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const newCursor = 'bootstrap-after-retention-reset';
  const scheduleId = 'retention-reset-once-schedule';
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let originalSchedule;
  let releaseActivation;
  let signalActivation;
  const heldActivation = new Promise((resolve) => { releaseActivation = resolve; });
  const activationStarted = new Promise((resolve) => { signalActivation = resolve; });

  await withPage(async (page) => {
    const taskRow = (title) => page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    const openReminders = async (title) => {
      const panel = page.getByRole('group', { name: `Reminders for ${title}`, exact: true });
      if (!await panel.isVisible()) await taskRow(title).getByRole('button', { name: `Inspect reminders for ${title}`, exact: true }).click();
      await panel.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).waitFor();
      return panel;
    };
    const confirmed = (panel) => panel.getByText(/ · Confirmed$/);
    const confirmedVersion = (reminderId) => page.evaluate((id) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((entry) => entry.id === id && entry.active === true && entry.confirmed === true)?.version ?? null;
    }, reminderId);

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      await taskRow(taskTitle).getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:25');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const initialResponse = page.waitForResponse((response) => new URL(response.url()).pathname === capturePath
        && response.request().postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const created = await initialResponse;
      assert.equal(created.status(), 200);
      const { taskId, taskRevision, reminderId, installationId, schedule } = created.request().postDataJSON();
      const originalKey = await created.request().headerValue('Idempotency-Key');
      assert.ok(taskId && reminderId && installationId && originalKey && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, due);
      await confirmed(await openReminders(taskTitle)).waitFor();
      assert.equal(await confirmedVersion(reminderId), 1, 'the old task has a confirmed browser schedule before the reset');

      const baseline = await page.waitForFunction(({ key, taskId, reminderId }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminderRevision = state?.revisions?.[`reminder:${reminderId}`];
        return state?.cursor && state.pending?.length === 0 && state.revisions?.[`task:${taskId}`] && reminderRevision
          && { cursor: state.cursor, reminderRevision };
      }, { key: syncKey, taskId, reminderId }).then((handle) => handle.jsonValue());
      const operations = syncCaptures.flatMap((entry) => entry.operations);
      const taskPayload = operations.find((entry) => entry.entity === 'task' && entry.entityId === taskId)?.payload;
      const reminderPayload = operations.find((entry) => entry.entity === 'reminder' && entry.entityId === reminderId)?.payload;
      assert.equal(taskPayload?.title, taskTitle);
      assert.equal(reminderPayload?.taskId, taskId);
      assert.deepEqual(reminderPayload.schedule, schedule);

      const firstLiveRevision = taskRevision + 2;
      const liveRevision = firstLiveRevision + 2;
      const restoredTask = { entity: 'task', entityId: taskId, revision: liveRevision, deleted: false,
        payload: { ...taskPayload, title: restoredTitle } };
      const liveReminder = { entity: 'reminder', entityId: reminderId, revision: baseline.reminderRevision,
        deleted: false, payload: reminderPayload };
      syncServer.revisions.set(`task:${taskId}`, liveRevision);
      await page.route(`**${syncPath}`, async (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        if (body.cursor === baseline.cursor) {
          return route.fulfill({ status: 409, json: { code: 'RESYNC_REQUIRED', retryable: false } });
        }
        if (body.cursor !== null) return route.fallback();
        // A legacy client receives the compatible bootstrap so it can reach the behavioral assertion.
        const optedIn = await request.headerValue('X-TimeTag-Task-Lifetime') === '1';
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: account.id, deviceId: body.deviceId,
          cursor: newCursor, changes: [optedIn ? { ...restoredTask, firstLiveRevision } : restoredTask, liveReminder],
          acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      const expired = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath && response.status() === 409);
      const nextBootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath
        && response.status() === 200 && response.request().postDataJSON()?.cursor === null);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      assert.equal((await expired).request().postDataJSON().cursor, baseline.cursor);
      const bootstrap = await nextBootstrap;
      const bootstrapRequest = bootstrap.request();
      assert.equal(await bootstrapRequest.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(bootstrapRequest.postDataJSON().operations, [], 'clean resync fetches the current snapshot without replaying old writes');
      const { changes } = await bootstrap.json();
      assert.deepEqual(changes.map(({ entity, entityId, deleted }) => [entity, entityId, deleted]), [
        ['task', taskId, false], ['reminder', reminderId, false],
      ], 'the bootstrap never supplies a tombstone or the old lifetime');
      await page.waitForFunction(({ key, cursor, taskId, liveRevision }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        return state?.cursor === cursor && state.revisions?.[`task:${taskId}`] === liveRevision;
      }, { key: syncKey, cursor: newCursor, taskId, liveRevision });
      const restoredPanel = await openReminders(restoredTitle);
      assert.equal(await taskRow(taskTitle).count(), 0);
      await page.clock.fastForward(5_000);
      assert.equal(await confirmed(restoredPanel).count(), 0, 'the restored task cannot show Confirmed while its fresh activation is held');
      assert.equal(await confirmedVersion(reminderId), null, 'the old active receipt is not attached to the restored task');
      assert.equal(await bootstrapRequest.headerValue('X-TimeTag-Task-Lifetime'), '1');
      assert.deepEqual(changes, [{ ...restoredTask, firstLiveRevision }, liveReminder]);

      await waitForFixtureSignal(activationStarted, 'fresh activation after retention reset');
      const activations = captures.filter(({ path, body }) => path === capturePath && body?.reminderId === reminderId && body.schedule);
      assert.equal(activations.length, 2, 'one fresh activation follows the original create');
      const fresh = activations[1];
      assert.deepEqual([fresh.body.installationId, fresh.body.taskId, fresh.body.taskRevision], [installationId, taskId, liveRevision]);
      assert.deepEqual(fresh.body.schedule, schedule, 'the restored activation keeps the future Once intent');
      assert.ok(fresh.idempotencyKey && fresh.idempotencyKey !== originalKey);
      releaseActivation();
      await confirmed(restoredPanel).waitFor();
      assert.equal(await confirmedVersion(reminderId), 3, 'only the fresh activation confirms delivery for the restored task');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), due), 'the newly confirmed Once is still in the future');
      assertMutationsBoundTo(account.id, captures, 'linked Once after clean resync');
    } finally {
      releaseActivation();
    }
  }, {
    captures, syncCaptures, syncServer, clockTime: '2035-01-01T09:00:00.000Z', timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/sync 409'],
    expectedErrorUrls: [new URL(syncPath, baseUrl).href],
    allowConsoleError: (message) => message.includes('409 (Conflict)'),
    async reminderCommandResponse(command) {
      const version = !originalSchedule ? 1 : command.schedule ? 3 : 2;
      originalSchedule ??= command.schedule;
      if (version === 3) {
        signalActivation();
        await waitForFixtureSignal(heldActivation, 'release the fresh activation after checking the old schedule', 15_000);
      }
      const schedule = command.schedule ?? originalSchedule;
      return { kind: 'success', reminder: {
        id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
        schedule, remote: {
          state: command.schedule ? 'active' : 'cancelled', scheduleId, version,
          occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`,
          intentSequence: command.intentSequence, issuedAt: `2035-01-01T09:00:0${version}.000Z`,
        },
      } };
    },
  });
});

async function assertLegacyLinkedReminderAfterImport(outcome = 'renewed') {
  const taskTitle = 'Task retained during Push import';
  const editedTaskTitle = 'Task renamed before its Sync acknowledgement';
  const ackBeforeTick = outcome === 'daily-ack-before-tick';
  const taskDeletedInConflict = outcome === 'daily-grant-after-task-deletion-conflict';
  const unpinnedDeletionConflict = outcome === 'once-grant-after-task-deletion-conflict';
  const daily = ackBeforeTick || outcome === 'daily-ack-after-tick' || taskDeletedInConflict;
  const cadence = daily ? 'daily' : 'once';
  const reminderTitle = outcome === 'daily-ack-after-tick' ? taskTitle
    : daily ? 'Daily reminder retained during Push import' : 'Future Once retained during Push import';
  const clockTime = '2035-01-01T09:00:00.000Z';
  const due = '2035-01-01T09:25:00.000Z';
  const tomorrow = '2035-01-02T09:25:00.000Z';
  const commandsPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const ledgerKey = 'timetag-push-synced-reminders';
  const scheduleId = `legacy-import-${cadence}-schedule`;
  const occurrenceId = `${scheduleId}:${due}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  const waitsThroughDue = outcome === 'pending-edit-due' || unpinnedDeletionConflict;
  const pendingEdit = outcome === 'pending-edit' || waitsThroughDue;
  const peerEdit = outcome === 'peer-edit';
  const interrupted = outcome === 'interrupted';
  const unreadableAck = outcome === 'unreadable-ack';
  const retries = interrupted || unreadableAck;
  const renews = daily || outcome === 'renewed' || outcome === 'pending-edit' || retries || peerEdit;
  const expectedStatus = renews || waitsThroughDue ? 200 : outcome === 'cancelled' ? 409 : 422;
  const failureStatus = interrupted ? 503 : expectedStatus;
  const editOperationId = 'legacy-import-pending-title-edit';
  const truncatedAck = '{"kind":"success","reminder":';
  const isTaskEdit = (operation) => operation.operationId === editOperationId;
  let serverReminder;
  let committedRenewal;
  let renewalMutations = 0;
  let occurrenceState = 'queued';
  let releaseEdit;
  const heldEdit = new Promise((resolve) => { releaseEdit = resolve; });
  let releaseFallback;
  const heldFallback = new Promise((resolve) => { releaseFallback = resolve; });
  let reportLocalGrant;
  const localGrantSelected = new Promise((resolve) => { reportLocalGrant = resolve; });
  let releaseReopen;
  const heldReopen = new Promise((resolve) => { releaseReopen = resolve; });
  let releaseRetry;
  const heldRetry = new Promise((resolve) => { releaseRetry = resolve; });
  let failFirstReopen = interrupted;
  let notificationsAfterConflict;
  const subscriptionRecords = new Map();
  let releaseFirstPeerCommand;
  const heldFirstPeerCommand = new Promise((resolve) => { releaseFirstPeerCommand = resolve; });
  const peerReceipt = new Map();

  async function settlePeerRenewal(command, request, firstTab) {
    if (firstTab) await waitForFixtureSignal(heldFirstPeerCommand, 'release the first tab renewal after its peer commits', 20_000);
    const key = await request.headerValue('Idempotency-Key');
    const payload = request.postData();
    const receipt = peerReceipt.get(key);
    if (receipt) {
      return receipt.payload === payload ? receipt.result : { status: 409, body: { error: 'idempotency-key-reused' } };
    }
    const original = captures.find(({ path }) => path === commandsPath)?.body;
    const currentTaskRevision = syncServer.revisions.get(`task:${original.taskId}`);
    if (!key || await request.headerValue('X-TimeTag-Account') !== encodeURIComponent(account.id)
      || command.operation !== 'task-reopen' || command.installationId !== original.installationId
      || command.reminderId !== original.reminderId || command.taskId !== original.taskId
      || command.scheduleId !== scheduleId || Object.hasOwn(command, 'schedule')
      || ![currentTaskRevision - 1, currentTaskRevision].includes(command.taskRevision)) {
      return { status: 422, body: { kind: 'rejected', code: 'task_not_confirmed' } };
    }
    if (command.expectedVersion !== serverReminder.remote.version) {
      return { status: 409, body: { kind: 'conflict', current: serverReminder } };
    }
    serverReminder = {
      ...serverReminder,
      remote: { ...serverReminder.remote, version: serverReminder.remote.version + 1, intentSequence: command.intentSequence },
    };
    renewalMutations += 1;
    occurrenceState = 'queued';
    const result = { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
    peerReceipt.set(key, { payload, result });
    return result;
  }

  await withPage(async (page) => {
    const task = (title, tab = page) => tab.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    let displayedTitle = taskTitle;
    let imported = false;
    const panel = () => page.getByRole('group', { name: `Reminders for ${displayedTitle}`, exact: true });
    const confirmed = () => panel().getByText(/ · Confirmed$/);
    const commands = () => captures.filter(({ path }) => path === commandsPath);
    const isCommandRequest = (request) => new URL(request.url()).pathname === commandsPath && request.method() === 'POST';
    const isFallbackRequest = (request) => new URL(request.url()).pathname === fallbackPath;
    const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
    const assertGenericSystemAlert = async (tag) => {
      assert.deepEqual((await notifications()).map(({ title, body, tag }) => ({ title, body, tag })),
        [{ title: 'TimeTag', body: 'Reminder due', tag }],
        'exactly one imported linked grant uses generic lock-screen copy for its own occurrence');
    };
    const inAppAlert = (title) => page.locator('.timetag-toast-card').getByText(`Reminder: ${title}`, { exact: true });
    const seedUrl = new URL('/__timetag_test_push_tab_seed', baseUrl).href;
    const openSeedDocument = async (tab) => {
      await tab.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TimeTag test seed</title>' }), { times: 1 });
      await tab.goto(seedUrl);
      assert.equal(await tab.title(), 'TimeTag test seed');
    };
    const commandRequests = [];
    const fallbackRequests = [];
    const commandStatuses = [];
    page.on('request', (request) => {
      if (isCommandRequest(request)) commandRequests.push(request);
      if (isFallbackRequest(request)) fallbackRequests.push(request);
    });
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === commandsPath) commandStatuses.push(response.status());
    });
    const openReminders = async (tab = page, title = displayedTitle) => {
      const reminders = tab.getByRole('group', { name: `Reminders for ${title}`, exact: true });
      if (!await reminders.isVisible()) {
        await task(title, tab).getByRole('button', { name: `Inspect reminders for ${title}`, exact: true }).click();
      }
      const editName = imported && waitsThroughDue ? /^Edit reminder:/ : `Edit reminder: ${reminderTitle}`;
      await reminders.getByRole('button', { name: editName, exact: typeof editName === 'string' }).waitFor();
      return reminders;
    };

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      if (waitsThroughDue || daily) {
        await settings.getByRole('checkbox', { name: 'Reminder due: In-app message', exact: true }).check();
        await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      }
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      if (taskDeletedInConflict) {
        await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
      }
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      await task(taskTitle).getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:25');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      if (daily) {
        await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
        await editor.getByRole('option', { name: 'Daily', exact: true }).click();
      }
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      await openReminders();
      await confirmed().waitFor();

      assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), [['POST', 'create']],
        'the original linked schedule was confirmed once');
      assert.deepEqual(commandStatuses, [200]);
      const original = commands()[0];
      const { installationId, reminderId, taskId, schedule, intentSequence } = original.body;
      assert.ok(installationId && reminderId && taskId && original.idempotencyKey && Number.isSafeInteger(intentSequence));
      assert.equal(schedule.cadence, cadence);
      assert.equal(schedule.nextOccurrenceAt, due);
      const taskRevision = syncServer.revisions.get(`task:${taskId}`);
      assert.ok(Number.isSafeInteger(taskRevision) && taskRevision > 0);
      const liveRevision = pendingEdit ? taskRevision + 1 : outcome === 'task-restored' ? taskRevision + 2 : taskRevision;
      const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
      await page.waitForFunction(({ syncKey, taskId, reminderId, taskRevision, due }) => {
        const sync = JSON.parse(localStorage.getItem(syncKey) ?? 'null');
        const reminder = sync?.snapshot?.reminders?.find((entry) => entry.id === reminderId);
        return sync?.pending?.length === 0 && sync.revisions?.[`task:${taskId}`] === taskRevision
          && sync.revisions?.[`reminder:${reminderId}`] > 0 && reminder?.enabled === true
          && reminder.taskId === taskId && reminder.schedule.nextOccurrenceAt === due;
      }, { syncKey, taskId, reminderId, taskRevision, due });
      const reminderRevision = syncServer.revisions.get(`reminder:${reminderId}`);
      const firedOccurrenceId = `reminder:${reminderId}:${due}`;

      // Reproduce the SQLite-era persisted receipt. The import keeps its server
      // identity and subscription while cancelling the unproved queued occurrence.
      let edit;
      if (pendingEdit) {
        const originalWrite = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalWrite?.payload.title, taskTitle);
        edit = {
          ...originalWrite, operationId: editOperationId, baseRevision: taskRevision,
          occurredAt: await page.evaluate(() => new Date().toISOString()),
          payload: { ...originalWrite.payload, title: editedTaskTitle },
        };
        displayedTitle = editedTaskTitle;
      }
      if (peerEdit) {
        // End the setup document before publishing the imported ledger and removing its Sync proof.
        // Its running app still has the previously acknowledged revision in memory.
        await openSeedDocument(page);
      }
      const legacy = await page.evaluate(({ ledgerKey, reminderId, syncKey, taskId, restoredRevision, edit, untitled, awaitsProof }) => {
        const ledger = JSON.parse(localStorage.getItem(ledgerKey));
        const { taskRevision: _taskRevision, linkedIntent: _linkedIntent, ...entry } = ledger.reminders.find(({ id }) => id === reminderId);
        ledger.reminders = [entry];
        localStorage.setItem(ledgerKey, JSON.stringify(ledger));
        if (restoredRevision !== null || edit || untitled || awaitsProof) {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          if (awaitsProof) delete sync.revisions[`task:${taskId}`];
          if (restoredRevision !== null) {
            // The peer restored the task. The legacy Push receipt cannot prove that lifetime.
            sync.revisions[`task:${taskId}`] = restoredRevision;
          }
          if (edit) {
            // A persisted title edit uses the existing account outbox and optimistic projection.
            sync.pending.push(edit);
            sync.snapshot.tasks.find(({ id }) => id === taskId).title = edit.payload.title;
          }
          if (untitled) {
            // Older linked records can omit their label and display the linked task title in-app.
            delete sync.snapshot.reminders.find(({ id }) => id === reminderId).title;
          }
          localStorage.setItem(syncKey, JSON.stringify(sync));
        }
        return entry;
      }, { ledgerKey, reminderId, syncKey, taskId, restoredRevision: outcome === 'task-restored' ? liveRevision : null,
        edit, untitled: waitsThroughDue, awaitsProof: peerEdit });
      imported = true;
      assert.deepEqual(legacy, {
        id: reminderId, taskId, confirmed: true, active: true, schedule, scheduleId, version: 1, occurrenceId, intentSequence,
      });
      occurrenceState = waitsThroughDue ? 'migration-cancelled' : 'cancelled';
      if (!pendingEdit) syncServer.revisions.set(`task:${taskId}`, liveRevision);
      if (outcome === 'cancelled') {
        serverReminder = {
          ...serverReminder, enabled: false,
          remote: { ...serverReminder.remote, state: 'cancelled', version: 2, cancelledBy: 'cancel', manualDisabled: true },
        };
      }

      const subscriptionPath = `/api/account/push/subscriptions/${installationId}`;
      const reloadRetainedReminder = async () => {
        const subscription = page.waitForResponse((response) => new URL(response.url()).pathname === subscriptionPath
          && response.request().method() === 'GET');
        if (peerEdit) await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        else await page.reload({ waitUntil: 'domcontentloaded' });
        const status = await subscription;
        assert.equal(status.status(), 200);
        assert.equal((await status.json()).state, 'active', 'the same installation remains subscribed');
        await openReminders();
      };

      if (peerEdit) {
        const tabB = await page.context().newPage();
        tabB.setDefaultTimeout(5_000);
        const peerErrors = [];
        tabB.on('pageerror', (error) => peerErrors.push(error.message));
        tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
        tabB.on('requestfailed', (request) => peerErrors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
        tabB.on('response', (response) => {
          if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
            peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
          }
        });
        await tabB.route('**/*', (route) => {
          if (new URL(route.request().url()).origin === target.origin) return route.fallback();
          peerErrors.push(`off-origin request: ${route.request().url()}`);
          return route.abort();
        });
        const fixtureKey = 'timetag-test-push-browser-fixture';
        const browserSubscription = await page.evaluate((key) => sessionStorage.getItem(key), fixtureKey);
        assert.ok(browserSubscription && JSON.parse(browserSubscription).subscription, 'the original mock browser owns a subscription');
        await openSeedDocument(tabB);
        await tabB.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: fixtureKey, value: browserSubscription });
        await tabB.addInitScript(installPushBrowserFixture, {});
        await installAccountAndPushRoutes(tabB, {
          captures, syncCaptures, syncServer, subscriptionRecords,
          reminderCommandResponse: (command, request) => settlePeerRenewal(command, request, false),
        });
        await tabB.clock.install({ time: new Date(clockTime) });
        const subscriptionUrl = new URL(subscriptionPath, baseUrl).href;
        const activeSubscription = () => tabB.waitForResponse((response) => response.url() === subscriptionUrl
          && response.request().method() === 'GET');
        const initialPeerSubscription = activeSubscription();
        initialPeerSubscription.catch(() => {});
        await tabB.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        assert.equal((await (await initialPeerSubscription).json()).state, 'active');
        const initialPeerPanel = await openReminders(tabB, taskTitle);
        await reloadRetainedReminder();
        const peerSeed = await tabB.evaluate(({ ledgerKey, syncKey, reminderId, taskId }) => {
          const ledger = JSON.parse(localStorage.getItem(ledgerKey));
          const sync = JSON.parse(localStorage.getItem(syncKey));
          const receipt = ledger.reminders.find(({ id }) => id === reminderId);
          return [ledger.installationId, receipt.scheduleId, receipt.version, receipt.taskRevision, sync.revisions[`task:${taskId}`]];
        }, { ledgerKey, syncKey, reminderId, taskId });
        assert.deepEqual(peerSeed, [installationId, scheduleId, legacy.version, undefined, undefined],
          'both subscribed documents hydrate the same legacy schedule before receiving task proof');
        assert.deepEqual([await confirmed().count(), await initialPeerPanel.getByText(/ · Confirmed$/).count()], [0, 0]);
        assert.equal(commands().length, 1, 'neither tab has started renewal');

        const originalTask = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalTask?.payload?.title, taskTitle);
        const acceptTaskProof = async (tab, revision, payload) => {
          const proof = { entity: 'task', entityId: taskId, revision, deleted: false, payload };
          syncServer.revisions.set(`task:${taskId}`, revision);
          syncServer.remoteChanges.set(`task:${taskId}`, proof);
          const received = tab.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/sync'
            && response.status() === 200 && (await response.json()).changes.some(({ entityId, revision: actual }) => entityId === taskId && actual === revision));
          received.catch(() => {});
          await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
          const response = await received;
          assert.deepEqual((await response.json()).changes, [proof], 'Sync proves one live task revision without a deletion or replacement');
          assert.equal(await response.request().headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        };
        const firstRequest = page.waitForRequest(isCommandRequest);
        firstRequest.catch(() => {});
        await acceptTaskProof(page, taskRevision, originalTask.payload);
        const first = await firstRequest;
        const renewedSequence = first.postDataJSON().intentSequence;
        assert.ok(Number.isSafeInteger(renewedSequence) && renewedSequence > intentSequence);
        assert.deepEqual(first.postDataJSON(), {
          operation: 'task-reopen', installationId, reminderId, taskId, taskRevision, expectedVersion: legacy.version,
          scheduleId, occurrenceId, intentSequence: renewedSequence,
        });
        const key = await first.headerValue('Idempotency-Key');
        assert.ok(key && key !== original.idempotencyKey);
        assert.equal(await first.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.equal(await confirmed().count(), 0, 'the first tab awaits acknowledgement of its legacy renewal');

        const newRevision = taskRevision + 1;
        assert.equal(syncServer.revisions.get(`task:${taskId}`), taskRevision, 'the fixture starts the title edit at the held revision');
        const peerRequest = tabB.waitForRequest(isCommandRequest);
        peerRequest.catch(() => {});
        await acceptTaskProof(tabB, newRevision, { ...originalTask.payload, title: editedTaskTitle });
        await task(editedTaskTitle, tabB).waitFor();
        await tabB.waitForFunction(({ syncKey, taskId, revision }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return sync.revisions[`task:${taskId}`] === revision;
        }, { syncKey, taskId, revision: newRevision });
        const peer = await peerRequest;
        const peerResponse = await peer.response();
        assert.equal(peerResponse?.status(), 200);
        const peerResult = await peerResponse.json();
        assert.deepEqual([peerResult.kind, peerResult.reminder.remote.scheduleId, peerResult.reminder.remote.version,
          peerResult.reminder.remote.occurrenceId, peerResult.reminder.schedule], ['success', scheduleId, 2, occurrenceId, schedule]);
        const peerPanel = await openReminders(tabB, editedTaskTitle);
        await peerPanel.getByText(/ · Confirmed$/).waitFor();
        releaseFirstPeerCommand();
        const firstResponse = await first.response();
        const firstResult = await firstResponse?.json();
        assert.deepEqual({ key: await peer.headerValue('Idempotency-Key'), payload: peer.postDataJSON(),
          delayedStatus: firstResponse?.status(), delayedError: firstResult?.error },
        { key, payload: first.postDataJSON(), delayedStatus: 200, delayedError: undefined },
        'a peer at r+1 must reuse the original pinned command, so its earlier commit can be replayed by the first tab');

        assert.deepEqual(firstResult, peerResult, 'both browsers receive the same server receipt');
        await confirmed().waitFor();
        await page.clock.fastForward(20_000);
        await tabB.clock.fastForward(20_000);
        const reloadedPeer = activeSubscription();
        reloadedPeer.catch(() => {});
        await tabB.reload({ waitUntil: 'domcontentloaded' });
        assert.equal((await (await reloadedPeer).json()).state, 'active');
        await (await openReminders(tabB, editedTaskTitle)).getByText(/ · Confirmed$/).waitFor();
        const settled = await tabB.evaluate(({ ledgerKey, reminderId }) => JSON.parse(localStorage.getItem(ledgerKey))
          .reminders.find(({ id }) => id === reminderId), { ledgerKey, reminderId });
        assert.deepEqual([settled?.taskRevision, settled?.scheduleId, settled?.version, settled?.active, settled?.confirmed,
          settled?.occurrenceId, settled?.schedule], [taskRevision, scheduleId, 2, true, true, occurrenceId, schedule]);
        assert.deepEqual(commands().map(({ body }) => body.operation), ['create', 'task-reopen', 'task-reopen']);
        assert.equal(renewalMutations, 1, 'two browser requests and a reload mutate the remote reminder only once');
        assert.equal(occurrenceState, 'queued');
        assert.equal(captures.filter(({ path, method }) => path === subscriptionPath && method !== 'GET').length, 1,
          'the original opt-in is the only mutation of this shared installation');
        assertMutationsBoundTo(account.id, captures, 'two tabs renewing the same imported reminder');
        assert.deepEqual(peerErrors, []);
        return;
      }

      const reopenRequest = waitsThroughDue ? null : page.waitForRequest(isCommandRequest);
      // A stale Confirmed result is the primary regression, even when no command is sent.
      reopenRequest?.catch(() => {});
      const editRequest = pendingEdit && page.waitForRequest((request) => new URL(request.url()).pathname === '/api/account/sync'
        && request.method() === 'POST' && request.postDataJSON()?.operations.some(isTaskEdit));
      if (editRequest) editRequest.catch(() => {});
      const deletedTask = { entity: 'task', entityId: taskId, revision: liveRevision, deleted: true };
      if (unpinnedDeletionConflict) {
        await page.route('**/api/account/sync', async (route) => {
          const request = route.request();
          const body = request.postDataJSON();
          if (!body?.operations?.some(isTaskEdit)) return route.fallback();
          assert.equal(request.method(), 'POST');
          assert.equal(body.expectedUid, account.id);
          assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
          assert.deepEqual(body.operations, [edit]);
          await waitForFixtureSignal(heldEdit, 'release the authoritative deletion conflict', 15_000);
          return route.fulfill({ status: 409, json: {
            protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
            cursor: body.cursor, changes: [], acknowledgements: [], rejected: [],
            conflicts: [{ operationId: editOperationId, entityId: taskId, baseRevision: taskRevision, serverRecord: deletedTask }],
          } });
        });
      }
      await reloadRetainedReminder();
      await page.clock.fastForward(2_000);
      if (editRequest) {
        const request = await editRequest;
        assert.deepEqual(request.postDataJSON().operations, [edit], 'the reloaded browser submits the original pending title edit');
        assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        const pendingSync = await page.evaluate(({ syncKey, taskId }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return { revision: sync.revisions[`task:${taskId}`], pending: sync.pending };
        }, { syncKey, taskId });
        assert.equal(pendingSync.revision, taskRevision, 'the browser still has only the old acknowledged revision');
        assert.deepEqual(pendingSync.pending, [edit], 'the title edit remains durable with its Sync response held');
        assert.deepEqual([await confirmed().count(), commandRequests.length], [0, 1],
          'a pending task edit permits neither old Confirmed nor an early reopen');

        if (waitsThroughDue) {
          const untitled = await page.evaluate(({ syncKey, reminderId, taskId }) => {
            const { snapshot } = JSON.parse(localStorage.getItem(syncKey));
            const reminder = snapshot.reminders.find(({ id }) => id === reminderId);
            return [reminder.taskId, Object.hasOwn(reminder, 'title'), snapshot.tasks.find(({ id }) => id === taskId).title];
          }, { syncKey, reminderId, taskId });
          assert.deepEqual(untitled, [taskId, false, editedTaskTitle], 'the retained reminder has no label of its own');
          const dueTime = Date.parse(due);
          assert.ok(await page.evaluate((instant) => Date.now() < instant, dueTime));
          await page.clock.pauseAt(new Date(dueTime - 2_000));
          assert.equal(fallbackRequests.length, 0, 'the linked Once never requests fallback before its due time');
          assert.deepEqual(await notifications(), [], 'there is no system alert before the due time');

          const dueFallback = page.waitForRequest(isFallbackRequest);
          dueFallback.catch(() => {});
          await page.clock.runFor(3_000);
          const fallback = await dueFallback;
          assert.ok(await page.evaluate((instant) => Date.now() >= instant, dueTime));
          assert.equal(fallback.method(), 'POST');
          assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt: due });
          assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
          assert.equal(await fallback.headerValue('X-TimeTag-Pending-Task'), null);
          assert.equal(await fallback.headerValue('X-TimeTag-Task-Revision'), null);
          assert.deepEqual([await confirmed().count(), commandRequests.length], [0, 1],
            'the due tick cannot restore confirmation or send another schedule command without live task proof');
          assert.deepEqual(await notifications(), [], 'no system alert is delivered while the arbiter decision is held');

          await page.clock.resume();
          if (unpinnedDeletionConflict) {
            await waitForFixtureSignal(localGrantSelected, 'the arbiter selected the exact unpinned occurrence before deletion');
            releaseEdit();
            const conflict = await request.response();
            assert.equal(conflict?.status(), 409);
            const syncRequest = request.postDataJSON();
            assert.ok(syncRequest.cursor && syncRequest.requestId && syncRequest.deviceId);
            assert.deepEqual(await conflict.json(), {
              protocolVersion: 1, requestId: syncRequest.requestId, expectedUid: account.id, deviceId: syncRequest.deviceId,
              cursor: syncRequest.cursor, changes: [], acknowledgements: [], rejected: [],
              conflicts: [{ operationId: editOperationId, entityId: taskId, baseRevision: taskRevision, serverRecord: deletedTask }],
            });
            const readConflict = ({ syncKey, taskId }) => {
              const sync = JSON.parse(localStorage.getItem(syncKey));
              return {
                conflict: sync.conflicts.find(({ operation }) => operation.entityId === taskId),
                pending: sync.pending.find(({ entityId }) => entityId === taskId),
                task: sync.snapshot.tasks.find(({ id }) => id === taskId),
              };
            };
            const conflictLookup = { syncKey, taskId };
            const assertConflictRetained = async () => {
              const state = await page.evaluate(readConflict, conflictLookup);
              assert.deepEqual(state.conflict, { operation: edit, serverRecord: deletedTask });
              assert.deepEqual(state.pending, edit);
              assert.equal(state.task?.title, editedTaskTitle, 'the optimistic task stays visible with the deletion unresolved');
              await task(editedTaskTitle).waitFor();
            };
            const conflictDialog = page.locator('dialog[aria-labelledby="timetag-sync-conflicts-title"]');
            await conflictDialog.waitFor();
            await page.keyboard.press('Escape');
            await conflictDialog.waitFor({ state: 'hidden' });
            await assertConflictRetained();
            assert.deepEqual(await notifications(), [], 'the system notification observer stays empty before grant release');
            await page.evaluate((path) => {
              const json = Response.prototype.json;
              Response.prototype.json = async function (...args) {
                const body = await json.apply(this, args);
                if (this.url === new URL(path, location.href).href && body?.state === 'local') {
                  requestAnimationFrame(() => requestAnimationFrame(() => {
                    document.documentElement.dataset.localGrantRead = 'true';
                  }));
                }
                return body;
              };
            }, fallbackPath);
            releaseFallback();
            const grant = await fallback.response();
            assert.equal(grant?.status(), 200);
            assert.deepEqual(await grant.json(), { state: 'local' });
            assert.equal(await grant.finished(), null);
            await page.locator('html[data-local-grant-read="true"]').waitFor({ state: 'attached' });
            await page.clock.runFor(12_000);
            await assertConflictRetained();
            assert.equal(fallbackRequests.length, 1, 'the imported occurrence requested exactly one local decision');
            assert.deepEqual(commandStatuses, [200], 'the deleted task does not trigger a replacement schedule');
            assertMutationsBoundTo(account.id, captures, 'held unpinned Once grant after the task deletion conflict');
            notificationsAfterConflict = await notifications();
            return;
          }
          const grant = page.waitForResponse((response) => response.request() === fallback);
          releaseFallback();
          const granted = await grant;
          assert.equal(granted.status(), 200);
          assert.deepEqual(await granted.json(), { state: 'local' });
          await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
          await inAppAlert(editedTaskTitle).waitFor();
          await assertGenericSystemAlert(firedOccurrenceId);
          assert.equal(commandRequests.length, 1, 'account-bound local delivery did not need a schedule command');
        }

        releaseEdit();
        const ack = await request.response();
        assert.equal(ack?.status(), 200);
        assert.deepEqual((await ack.json()).acknowledgements, [{ operationId: editOperationId, entityId: taskId, revision: liveRevision }]);

        if (waitsThroughDue) {
          // A running timer checkpoint may advance the task revision again
          // before the Sync outbox drains.
          await page.clock.runFor(20_000);
          const projection = await page.waitForFunction(({ syncKey, taskId, reminderId, liveRevision, reminderRevision, editedTaskTitle, due, firedOccurrenceId }) => {
            const sync = JSON.parse(localStorage.getItem(syncKey));
            const taskRevision = sync.revisions[`task:${taskId}`];
            const firedRevision = sync.revisions[`reminder:${reminderId}`];
            const reminder = sync.snapshot.reminders.find(({ id }) => id === reminderId);
            if (taskRevision >= liveRevision && firedRevision > reminderRevision
              && sync.pending.length === 0
              && sync.snapshot.tasks.find(({ id }) => id === taskId)?.title === editedTaskTitle
              && reminder?.lastFiredAt === due && reminder.lastFiredOccurrenceId === firedOccurrenceId) {
              return { taskRevision, firedRevision };
            }
            return false;
          }, { syncKey, taskId, reminderId, liveRevision, reminderRevision, editedTaskTitle, due, firedOccurrenceId });

          const writes = syncCaptures.flatMap(({ operations }) => operations);
          assert.equal(writes.filter(isTaskEdit).length, 1, 'the original title edit was sent only once');
          const subsequentWrites = writes.slice(writes.findIndex(isTaskEdit) + 1);
          const checkpoints = subsequentWrites.filter(({ entity }) => entity === 'task');
          const firedWrites = subsequentWrites.filter(({ entity }) => entity === 'reminder');
          assert.equal(firedWrites.length, 1, 'the due occurrence produces one fired reminder write');
          assert.equal(subsequentWrites.length, checkpoints.length + 1, 'no other entities are written after the held edit');
          let expectedTaskRevision = liveRevision;
          let previousRemainingSec = edit.payload.remainingSec;
          for (const { operationId, kind, entityId, baseRevision, payload } of checkpoints) {
            assert.deepEqual(
              [kind, entityId, baseRevision, payload.title, payload.timerStatus, payload.originalDurationSec],
              ['upsert', taskId, expectedTaskRevision, editedTaskTitle, 'running', edit.payload.originalDurationSec],
            );
            assert.ok(payload.remainingSec > 0 && payload.remainingSec < previousRemainingSec,
              'the checkpoint advances the existing running timer without replacing the title edit');
            previousRemainingSec = payload.remainingSec;
            expectedTaskRevision += 1;
            assert.deepEqual(syncServer.acknowledgements.get(operationId),
              { operationId, entityId: taskId, revision: expectedTaskRevision });
          }
          const [firedReminder] = firedWrites;
          assert.deepEqual(
            [firedReminder.kind, firedReminder.entityId, firedReminder.baseRevision, firedReminder.payload.taskId,
              firedReminder.payload.schedule, firedReminder.payload.lastFiredAt, firedReminder.payload.lastFiredOccurrenceId],
            ['upsert', reminderId, reminderRevision, taskId, schedule, due, firedOccurrenceId],
          );
          assert.deepEqual(await projection.jsonValue(),
            { taskRevision: expectedTaskRevision, firedRevision: reminderRevision + 1 });
          await assertGenericSystemAlert(firedOccurrenceId);
          assert.equal(fallbackRequests.length, 1, 'the consumed occurrence is not arbitrated again after Sync acknowledgement');
          assert.equal(await confirmed().count(), 0, 'Sync acknowledgement never confirms the consumed Once occurrence');
          assert.deepEqual(commandStatuses, [200], 'only the original Create was acknowledged');
          assert.equal(commandRequests.length, 1, 'Sync acknowledgement does not reschedule a consumed Once occurrence');
          assertMutationsBoundTo(account.id, captures, 'legacy linked Once due after Push import');
          return;
        }
        await page.waitForFunction(({ syncKey, taskId, liveRevision }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return sync.revisions[`task:${taskId}`] === liveRevision && sync.pending.length === 0;
        }, { syncKey, taskId, liveRevision });
      }
      assert.equal(await confirmed().count(), 0, 'the legacy receipt cannot show Confirmed while renewal is unacknowledged');

      const request = await reopenRequest;
      const reopen = request.postDataJSON();
      assert.deepEqual([
        reopen.operation, reopen.installationId, reopen.reminderId, reopen.taskId, reopen.taskRevision,
        reopen.expectedVersion, reopen.scheduleId,
      ], ['task-reopen', installationId, reminderId, taskId, liveRevision, legacy.version, scheduleId]);
      assert.equal(Object.hasOwn(reopen, 'schedule'), false, 'automatic renewal uses the server schedule and respects the deletion fence');
      assert.ok(Number.isSafeInteger(reopen.intentSequence) && reopen.intentSequence > intentSequence);
      const key = await request.headerValue('Idempotency-Key');
      assert.ok(key && key !== original.idempotencyKey, 'renewal has a new server receipt key');

      if (daily) {
        const dueTime = Date.parse(due);
        await page.clock.pauseAt(new Date(dueTime - 2_000));
        assert.equal(fallbackRequests.length, 0, 'the browser cannot arbitrate a future occurrence');
        assert.deepEqual(await notifications(), [], 'there is no alert before today is due');
        const fallbackRequest = page.waitForRequest(isFallbackRequest);
        fallbackRequest.catch(() => {});
        const reachDueFallback = async () => {
          await page.clock.runFor(3_000);
          const fallback = await fallbackRequest.catch((error) => {
            if (error.name === 'TimeoutError') {
              assert.equal(fallbackRequests.length, 1, 'the imported Daily must request fallback for the exact due occurrence');
            }
            throw error;
          });
          assert.ok(await page.evaluate((instant) => Date.now() >= instant, dueTime));
          assert.equal(fallback.method(), 'POST');
          assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt: due });
          assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
          return fallback;
        };
        let fallback;
        if (!ackBeforeTick) fallback = await reachDueFallback();

        if (taskDeletedInConflict) {
          assert.equal(reopen.taskRevision, 1, 'the held legacy renewal is pinned to the original task lifetime');
          assert.equal(await fallback.headerValue('X-TimeTag-Pending-Task'), null);
          assert.equal(await fallback.headerValue('X-TimeTag-Task-Revision'), null);
          assert.equal(commandStatuses.length, 1, 'only the original Create has completed while renewal and fallback are held');
          await waitForFixtureSignal(localGrantSelected, 'arbiter selects local delivery before the task edit');
          await page.clock.resume();
          const taskOperation = syncCaptures.flatMap(({ operations }) => operations)
            .find((operation) => operation.entity === 'task' && operation.entityId === taskId && operation.kind === 'upsert');
          assert.equal(taskOperation?.payload?.title, taskTitle);
          const assertConflictUnresolved = await editLinkedTaskInSyncConflict(page, task(taskTitle), {
            syncKey, taskOperation, getTaskRevision: () => syncServer.revisions.get(`task:${taskId}`),
          });
          const optimisticTask = await page.evaluate(({ syncKey, taskId }) => JSON.parse(localStorage.getItem(syncKey))
            .snapshot.tasks.find(({ id }) => id === taskId), { syncKey, taskId });
          assert.equal(optimisticTask?.status, 'active', 'the deletion is only in the conflict, while the visible task remains active');
          assert.equal(optimisticTask.targetAt, '2035-01-02T10:30:00.000Z', 'the task still displays its optimistic edit');
          await task(taskTitle).waitFor();
          await page.waitForFunction(({ ledgerKey, reminderId }) => {
            const ledger = JSON.parse(localStorage.getItem(ledgerKey) ?? 'null');
            const receipt = ledger?.reminders.find(({ id }) => id === reminderId);
            return !receipt?.active;
          }, { ledgerKey, reminderId });
          assert.deepEqual(await notifications(), [], 'the system notification observer stays empty before grant release');
          await page.evaluate((path) => {
            const json = Response.prototype.json;
            Response.prototype.json = async function (...args) {
              const body = await json.apply(this, args);
              if (this.url === new URL(path, location.href).href && body?.state === 'local') {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  document.documentElement.dataset.localGrantRead = 'true';
                }));
              }
              return body;
            };
          }, fallbackPath);
          releaseFallback();
          const grant = await fallback.response();
          assert.equal(grant?.status(), 200);
          assert.deepEqual(await grant.json(), { state: 'local' });
          assert.equal(await grant.finished(), null);
          await page.locator('html[data-local-grant-read="true"]').waitFor({ state: 'attached' });
          await page.clock.runFor(12_000);
          await assertConflictUnresolved();
          assert.equal(fallbackRequests.length, 1, 'the delayed grant was the only arbitration request');
          releaseReopen();
          const refusal = await request.response();
          assert.equal(refusal?.status(), 422, 'the remote renewal also refuses the superseded task lifetime');
          assert.deepEqual(await refusal.json(), { kind: 'rejected', code: 'restore_ineligible' });
          assert.deepEqual(commands().map(({ body }) => body.operation), ['create', 'task-reopen']);
          assert.deepEqual(commandStatuses, [200, 422]);
          assertMutationsBoundTo(account.id, captures, 'held legacy Daily grant after the linked task deletion conflict');
          notificationsAfterConflict = await notifications();
          return;
        }

        releaseReopen();
        const ack = await request.response();
        assert.equal(ack?.status(), 200);
        const result = await ack.json();
        const taskWrites = syncCaptures.flatMap(({ operations }) => operations)
          .filter(({ entity, entityId }) => entity === 'task' && entityId === taskId);
        assert.ok(taskWrites.length > 0, 'the fixture observed the linked task in Sync');
        for (const write of taskWrites) {
          assert.deepEqual([write.kind, write.payload?.title], ['upsert', taskTitle],
            'timer checkpoints are updates to the same live task lifetime');
        }
        const tomorrowSchedule = { ...schedule, localDate: '2035-01-02', nextOccurrenceAt: tomorrow };
        assert.equal(result.kind, 'success');
        assert.equal(result.nextOccurrenceAt, tomorrow);
        assert.deepEqual(result.reminder.schedule, tomorrowSchedule);
        const readAdvancedOccurrence = ({ ledgerKey, syncKey, reminderId }) => {
          const ledger = JSON.parse(localStorage.getItem(ledgerKey));
          const receipt = ledger?.reminders.find(({ id }) => id === reminderId);
          const sync = JSON.parse(localStorage.getItem(syncKey));
          const reminder = sync?.snapshot?.reminders.find(({ id }) => id === reminderId);
          return [ledger?.installationId, receipt?.taskId, receipt?.taskRevision, receipt?.version, receipt?.active,
            receipt?.confirmed, receipt?.occurrenceId, receipt?.schedule?.nextOccurrenceAt, reminder?.schedule?.nextOccurrenceAt];
        };
        const identity = { ledgerKey, syncKey, reminderId };
        const advanced = [installationId, taskId, liveRevision, 2, true, true, `${scheduleId}:${tomorrow}`, tomorrow, tomorrow];
        await page.clock.runFor(500);
        await confirmed().waitFor();
        assert.deepEqual(await page.evaluate(readAdvancedOccurrence, identity), advanced,
          'the browser applies tomorrow to the account reminder and installation receipt while today is awaiting fallback');

        if (ackBeforeTick) {
          assert.ok(await page.evaluate((instant) => Date.now() < instant, dueTime), 'the advancing ACK was applied before the browser due tick');
          assert.equal(fallbackRequests.length, 0, 'the ACK does not arbitrate the occurrence before the browser due tick');
          fallback = await reachDueFallback();
        }
        assert.deepEqual(await notifications(), [], 'today must wait for the local grant even after renewal advances the schedule');

        releaseFallback();
        const grant = await fallback.response();
        assert.equal(grant?.status(), 200);
        assert.deepEqual(await grant.json(), { state: 'local' });
        await page.clock.resume();
        await inAppAlert(reminderTitle).waitFor();
        await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
        await assertGenericSystemAlert(firedOccurrenceId);
        await page.clock.runFor(12_000);
        await assertGenericSystemAlert(firedOccurrenceId);
        assert.deepEqual(await page.evaluate(readAdvancedOccurrence, identity), advanced, 'local delivery leaves tomorrow confirmed');
        assert.equal(fallbackRequests.length, 1, 'subsequent due ticks do not arbitrate today again or arbitrate tomorrow early');
        assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), [['POST', 'create'], ['POST', 'task-reopen']],
          'the local grant does not submit another schedule command');
        assert.deepEqual(commandStatuses, [200, 200]);
        assertMutationsBoundTo(account.id, captures, 'local grant after legacy linked Daily renewal');
        return;
      }

      releaseReopen();
      let response = await request.response();
      if (retries) {
        assert.equal(response?.status(), failureStatus);
        if (interrupted) {
          assert.deepEqual(await response.json(), { error: 'push-unavailable' });
          assert.equal(occurrenceState, 'cancelled', 'the first request failed before admission');
          assert.equal(serverReminder.remote.version, legacy.version);
        } else {
          assert.equal(await response.text(), truncatedAck);
          await assert.rejects(response.json(), SyntaxError);
          assert.equal(occurrenceState, 'queued', 'the server already committed the renewal despite the unreadable response');
          assert.equal(serverReminder.remote.version, 2);
          assert.equal(renewalMutations, 1);
          await page.clock.runFor(250);
        }
        assert.equal(await response.finished(), null);
        assert.deepEqual(commandStatuses, [200, failureStatus]);
        assert.equal(commands().length, 2, 'the document reloads before a retry is sent');

        const retryRequest = page.waitForRequest(isCommandRequest);
        retryRequest.catch(() => {});
        await reloadRetainedReminder();
        await page.clock.fastForward(unreadableAck ? 20_000 : 2_000);
        assert.equal(await confirmed().count(), 0, 'reload cannot present the old legacy receipt as Confirmed after an unacknowledged renewal');

        const retry = await retryRequest.catch((error) => {
          if (unreadableAck && error.name === 'TimeoutError') {
            assert.equal(commandRequests.length, 3, 'a committed renewal with an unreadable HTTP 200 must be replayed after reload');
          }
          throw error;
        });
        assert.equal(await retry.headerValue('Idempotency-Key'), key, 'reload retries the original server receipt key');
        assert.equal(await retry.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.deepEqual(retry.postDataJSON(), reopen, 'reload retries the same versioned task reopen payload without a schedule');
        if (unreadableAck) {
          assert.equal(await retry.headerValue('Content-Type'), await request.headerValue('Content-Type'));
          assert.equal(await retry.headerValue('X-TimeTag-Account'), await request.headerValue('X-TimeTag-Account'));
          assert.equal(retry.postData(), request.postData(), 'the receipt replay preserves the original command bytes');
        }
        assert.equal(await confirmed().count(), 0, 'the retried renewal remains unconfirmed while its ACK is held');
        assert.equal(occurrenceState, interrupted ? 'cancelled' : 'queued');
        releaseRetry();
        response = await retry.response();
      }
      assert.equal(response?.status(), expectedStatus);
      const result = await response.json();
      if (unreadableAck) {
        assert.deepEqual(result, committedRenewal?.result, 'the retry receives the stored result of the initial commit');
        assert.equal(renewalMutations, 1, 'exact replay performs no second renewal mutation');
      }
      const readReceipt = () => page.evaluate(({ ledgerKey, reminderId }) => JSON.parse(localStorage.getItem(ledgerKey))
        ?.reminders.find(({ id }) => id === reminderId), { ledgerKey, reminderId });
      if (renews) {
        assert.equal(result.kind, 'success');
        assert.equal(result.nextOccurrenceAt, due);
        await confirmed().waitFor();
        const receipt = await readReceipt();
        assert.deepEqual(
          [receipt?.active, receipt?.confirmed, receipt?.taskRevision, receipt?.scheduleId, receipt?.version, receipt?.occurrenceId, receipt?.schedule],
          [true, true, liveRevision, scheduleId, 2, occurrenceId, schedule],
        );
      } else if (outcome === 'cancelled') {
        assert.equal(result.kind, 'conflict');
        assert.deepEqual(
          [result.current.enabled, result.current.remote.state, result.current.remote.scheduleId, result.current.remote.version],
          [false, 'cancelled', scheduleId, 2],
        );
      } else {
        assert.deepEqual(result, { kind: 'rejected', code: 'restore_ineligible' });
      }

      await page.clock.fastForward(20_000);
      const expectedConfirmations = renews ? 1 : 0;
      assert.equal(await confirmed().count(), expectedConfirmations, 'the UI reflects the settled server outcome');
      await reloadRetainedReminder();
      await page.clock.fastForward(20_000);
      assert.equal(await confirmed().count(), expectedConfirmations, 'another reload preserves the settled server outcome');
      const settledReceipt = await readReceipt();
      assert.equal(Boolean(settledReceipt?.active && settledReceipt.confirmed), renews,
        'the ledger only retains an active confirmation after successful renewal');
      assert.equal(occurrenceState, renews ? 'queued' : 'cancelled');
      const expectedCommands = [['POST', 'create'], ['POST', 'task-reopen']];
      if (retries) expectedCommands.push(['POST', 'task-reopen']);
      assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), expectedCommands,
        'ACK, retry timers, and reload do not generate another schedule command or rebase a rejected renewal');
      assert.deepEqual(commandStatuses, retries ? [200, failureStatus, 200] : [200, expectedStatus]);
      assert.equal(renewalMutations, renews ? 1 : 0);
      assert.equal(captures.filter(({ path, method }) => path === subscriptionPath && method !== 'GET').length, 1,
        'the initial explicit opt-in is the only subscription mutation');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), due));
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), []);
      assertMutationsBoundTo(account.id, captures, 'legacy linked Once after Push import');
    } finally {
      releaseEdit();
      releaseFallback();
      releaseReopen();
      releaseRetry();
      releaseFirstPeerCommand();
    }
  }, {
    captures, syncCaptures, syncServer, subscriptionRecords, clockTime, timezoneId: 'UTC',
    ...(unpinnedDeletionConflict ? {
      onlyFixtureRequests: true,
      expectedErrors: ['POST /api/account/sync 409'],
      expectedErrorUrls: [new URL('/api/account/sync', baseUrl).href],
      expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 409 (Conflict)'],
    } : {}),
    ...(taskDeletedInConflict ? {
      onlyFixtureRequests: true,
      expectedErrors: ['POST /api/account/sync 409', `POST ${commandsPath} 422`],
      expectedErrorUrls: [new URL('/api/account/sync', baseUrl).href, new URL(commandsPath, baseUrl).href],
      expectedConsoleErrors: [
        'Failed to load resource: the server responded with a status of 409 (Conflict)',
        'Failed to load resource: the server responded with a status of 422 (Unprocessable Entity)',
      ],
    } : {}),
    ...(failureStatus !== 200 ? {
      expectedErrors: [`POST ${commandsPath} ${failureStatus}`],
      expectedErrorUrls: [new URL(commandsPath, baseUrl).href],
      ...(interrupted ? {
        expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
      } : {
        allowConsoleError: (message) => message.includes(expectedStatus === 409 ? '409 (Conflict)' : '422'),
      }),
    } : {}),
    async beforeSyncResponse({ body }) {
      if (pendingEdit && body.operations.some(isTaskEdit)) {
        await waitForFixtureSignal(heldEdit, 'release the pending task title Sync acknowledgement', 15_000);
      }
    },
    async reminderCommandResponse(command, request) {
      if (serverReminder) {
        if (peerEdit) return settlePeerRenewal(command, request, true);
        const revisionAtRequest = syncServer.revisions.get(`task:${command.taskId}`);
        await waitForFixtureSignal(heldReopen, 'release the imported schedule renewal', 15_000);
        if (taskDeletedInConflict) return { status: 422, body: { kind: 'rejected', code: 'restore_ineligible' } };
        if (failFirstReopen) {
          failFirstReopen = false;
          return { status: 503, body: { error: 'push-unavailable' } };
        }
        if (interrupted || committedRenewal) await waitForFixtureSignal(heldRetry, 'release the retried imported schedule renewal', 15_000);
        // The held Daily renewal proved its live task on arrival. Any later
        // timer checkpoint belongs to that same lifetime.
        const confirmedRevision = daily ? revisionAtRequest : syncServer.revisions.get(`task:${command.taskId}`);
        if (command.taskRevision !== confirmedRevision) {
          return { status: 422, body: { kind: 'rejected', code: 'task_not_confirmed' } };
        }
        if (committedRenewal && await request.headerValue('Idempotency-Key') === committedRenewal.key) {
          if (request.postData() === committedRenewal.payload) return committedRenewal.result;
          return { status: 409, body: { error: 'idempotency-key-reused' } };
        }
        if (command.expectedVersion !== serverReminder.remote.version) {
          return { status: 409, body: { kind: 'conflict', current: serverReminder } };
        }
        if (outcome === 'task-restored' && command.operation === 'task-reopen' && !Object.hasOwn(command, 'schedule')) {
          // Deleting an already-inactive imported row leaves its version and saved
          // schedule intact. The server fence still blocks reopen after restoration.
          return { status: 422, body: { kind: 'rejected', code: 'restore_ineligible' } };
        }
        serverReminder = {
          ...serverReminder,
          ...(daily ? { schedule: { ...serverReminder.schedule, localDate: '2035-01-02', nextOccurrenceAt: tomorrow } } : {}),
          remote: {
            ...serverReminder.remote, state: 'active', version: serverReminder.remote.version + 1, intentSequence: command.intentSequence,
            ...(daily ? { occurrenceId: `${scheduleId}:${tomorrow}`, issuedAt: due } : {}),
          },
        };
        renewalMutations += 1;
        if (unreadableAck) {
          const result = { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
          committedRenewal = { key: await request.headerValue('Idempotency-Key'), payload: request.postData(), result };
          occurrenceState = 'queued';
          return { rawBody: truncatedAck };
        }
      } else {
        serverReminder = {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, deleted: false,
          schedule: command.schedule, remote: {
            state: 'active', scheduleId, occurrenceId, version: 1, intentSequence: command.intentSequence, issuedAt: clockTime,
          },
        };
      }
      occurrenceState = 'queued';
      return { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
    },
    async fallbackResponse(body) {
      if (!waitsThroughDue && !daily) return { state: occurrenceState === 'cancelled' ? 'remote' : 'pending' };
      const original = captures.find(({ path }) => path === commandsPath)?.body;
      const exactOccurrence = body.installationId === original?.installationId && body.reminderId === original?.reminderId
        && body.occurredAt === due;
      if ((taskDeletedInConflict || unpinnedDeletionConflict) && exactOccurrence) reportLocalGrant();
      await waitForFixtureSignal(heldFallback, 'release the retained legacy occurrence fallback decision', 15_000);
      if (!exactOccurrence || (!daily && occurrenceState !== 'migration-cancelled')) return { state: 'remote' };
      // The advancing Daily renewal queues tomorrow; the imported handoff for today remains separately eligible.
      if (!daily) occurrenceState = 'local';
      return { state: 'local' };
    },
  });
  if (taskDeletedInConflict || unpinnedDeletionConflict) {
    assert.deepEqual(notificationsAfterConflict, [], 'the authoritative deletion conflict invalidates the exact delayed local grant');
  }
}

test('a legacy linked Once shows Confirmed only after a versioned task reopen following Push import', async () => {
  await assertLegacyLinkedReminderAfterImport();
});

test('a legacy linked Once retries the same task reopen after a failed renewal and reload', async () => {
  await assertLegacyLinkedReminderAfterImport('interrupted');
});

test('a legacy linked Once waits for Sync proof to renew and arbitrates an occurrence that comes due first', async () => {
  await assertLegacyLinkedReminderAfterImport('pending-edit');
  await assertLegacyLinkedReminderAfterImport('pending-edit-due');
});

test('a legacy linked Once replays a committed renewal after an unreadable success response and reload', async () => {
  await assertLegacyLinkedReminderAfterImport('unreadable-ack');
});

test('two tabs renewing an imported linked reminder reuse the pinned task revision after a peer title edit', async () => {
  await assertLegacyLinkedReminderAfterImport('peer-edit');
});

test('a legacy linked Once does not overwrite a newer server cancellation after Push import', async () => {
  await assertLegacyLinkedReminderAfterImport('cancelled');
});

test('a legacy linked Once does not bypass the task deletion fence after Push import and task restoration', async () => {
  await assertLegacyLinkedReminderAfterImport('task-restored');
});

test('a legacy linked Daily delivers the exact local grant after a late reopen advances the schedule', async () => {
  await assertLegacyLinkedReminderAfterImport('daily-ack-after-tick');
});

test('a legacy linked Daily requests the exact local grant when the advancing reopen ACK precedes the due tick', async () => {
  await assertLegacyLinkedReminderAfterImport('daily-ack-before-tick');
});

test('a pinned legacy linked Daily local grant cannot deliver after a task deletion conflict', async () => {
  await assertLegacyLinkedReminderAfterImport('daily-grant-after-task-deletion-conflict');
});

test('an unpinned legacy linked Once local grant cannot deliver after a task deletion conflict', async () => {
  await assertLegacyLinkedReminderAfterImport('once-grant-after-task-deletion-conflict');
});

test('a reloaded portable linked Once reminder retains its pending Create proof and alerts locally once', async () => {
  const taskTitle = 'Task with a durable pending Create';
  const title = 'Portable linked Once reminder';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const commandPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const captures = [];
  const syncServer = createSyncServer();
  let command;
  let releaseCreate;
  let releaseRetry;
  let releaseFallback;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === commandPath
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const create = await createRequest;
      const { installationId, taskId, taskRevision, reminderId, schedule } = create.postDataJSON();
      assert.ok(installationId && taskId && reminderId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.ok(captures.some(({ method, path }) => method === 'PUT' && path === `/api/account/push/subscriptions/${installationId}`),
        'the original Create belongs to the installation enabled in this browser');
      assert.equal(taskRevision, syncServer.revisions.get(`task:${taskId}`));
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, occurredAt);
      const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
      await page.waitForFunction(([key, id, tid]) => {
        const snapshot = JSON.parse(localStorage.getItem(key) ?? 'null')?.snapshot;
        return snapshot?.reminders?.some((record) => record.id === id && record.taskId === tid && record.enabled);
      }, [syncKey, reminderId, taskId]);

      // Model a portable account snapshot on document startup. Only its
      // private reminder metadata is stripped. The installation ledger is real.
      await page.addInitScript(([key, id]) => {
        const envelope = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminder = envelope?.snapshot?.reminders?.find((record) => record.id === id);
        if (!reminder) return;
        reminder.remote = { state: 'active' };
        localStorage.setItem(key, JSON.stringify(envelope));
        window.__portableOnceStartupReminder = JSON.parse(localStorage.getItem(key)).snapshot.reminders.find((record) => record.id === id);
      }, [syncKey, reminderId]);
      const unavailable = page.waitForResponse((response) => response.request() === create);
      releaseCreate();
      const failedCreate = await unavailable;
      assert.equal(failedCreate.status(), 503);
      assert.deepEqual(await failedCreate.json(), { error: 'push-unavailable' });
      assert.equal(await failedCreate.finished(), null);
      const [retry] = await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname === commandPath && request.method() === 'POST'),
        page.reload({ waitUntil: 'domcontentloaded' }),
      ]);
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the reloaded document is ready before the occurrence is due');
      const projected = await page.evaluate(() => window.__portableOnceStartupReminder);
      assert.equal(projected?.id, reminderId);
      assert.equal(projected.taskId, taskId);
      assert.deepEqual(projected.remote, { state: 'active' }, 'the startup projection has no installation receipt or pending command');

      const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      assert.deepEqual(await notifications(), [], 'the reloaded reminder does not notify before it is due');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 0, 'the reloaded reminder does not request fallback before it is due');
      const fallbackRequest = page.waitForRequest((request) => new URL(request.url()).pathname === fallbackPath && request.method() === 'POST');
      await page.clock.fastForward(60_000);
      const fallback = await fallbackRequest;
      assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt });
      assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await fallback.headerValue('X-TimeTag-Pending-Task'), encodeURIComponent(taskId));
      assert.equal(await fallback.headerValue('X-TimeTag-Task-Revision'), String(taskRevision));
      assert.deepEqual(await notifications(), [], 'the account-bound fallback decision precedes the local system alert');
      const localGrant = page.waitForResponse((response) => response.request() === fallback);
      releaseFallback();
      const granted = await localGrant;
      assert.equal(granted.status(), 200);
      assert.deepEqual(await granted.json(), { state: 'local' });
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
      const retryResponse = page.waitForResponse((response) => response.request() === retry);
      releaseRetry();
      const rejectedRetry = await retryResponse;
      assert.equal(rejectedRetry.status(), 422);
      assert.deepEqual(await rejectedRetry.json(), { kind: 'rejected', code: 'invalid-schedule' });
      assert.equal(await rejectedRetry.finished(), null);
      await page.clock.fastForward(5_000);
      await assertGenericReminderNotification(page, reminderId, occurredAt);
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 1, 'later ticks do not arbitrate this occurrence again');
      const commands = captures.filter(({ path }) => path === commandPath);
      assert.equal(commands.length, 2, 'only the initial Create and one retry reach the command endpoint');
      assert.match(commands[0].idempotencyKey ?? '', /\S/, 'the original Create has a nonempty idempotency key');
      assert.equal(commands[1].idempotencyKey, commands[0].idempotencyKey, 'reload retries the original Create with the same idempotency key');
      assert.deepEqual(commands[1].body, commands[0].body, 'reload retries the original Create with the same request body');
      assertMutationsBoundTo(account.id, captures, 'portable linked Once fallback');
    } finally {
      releaseCreate();
      releaseRetry();
      releaseFallback();
    }
  }, {
    captures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: [`POST ${commandPath} 503`, `POST ${commandPath} 422`],
    expectedErrorUrls: [`${target.origin}${commandPath}`, `${target.origin}${commandPath}`],
    expectedConsoleErrors: [
      'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
      'Failed to load resource: the server responded with a status of 422 (Unprocessable Entity)',
    ],
    async reminderCommandResponse(request) {
      if (!command) {
        command = request;
        await waitForFixtureSignal(createGate, 'release unadmitted linked Once Create', 15_000);
        return { status: 503, body: { error: 'push-unavailable' } };
      }
      // Admission remains blocked until the Once occurrence is due and fallback owns it.
      await waitForFixtureSignal(retryGate, 'reject the now-due linked Once Create retry', 15_000);
      return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
    },
    async fallbackResponse(body, headers) {
      await waitForFixtureSignal(fallbackGate, 'release the restored Once fallback decision', 15_000);
      const matches = command?.installationId === body.installationId && command.reminderId === body.reminderId
        && command.schedule.nextOccurrenceAt === body.occurredAt
        && encodeURIComponent(command.taskId) === headers.pendingTask && String(command.taskRevision) === headers.taskRevision;
      return { state: matches ? 'local' : 'remote' };
    },
  });
});

async function assertLinkedDailyGrantSurvivesCreate({ dueDate, nextDate, advanceToDue, order, holdStaleSync = false }) {
  const captures = [];
  const taskTitle = 'Task with a daily reminder awaiting admission';
  const reminderTitle = 'Daily reminder with a late local grant';
  const today = `${dueDate}T09:01:00.000Z`;
  const tomorrow = `${nextDate}T09:01:00.000Z`;
  const scheduleId = 'linked-daily-next-day-schedule';
  const commandsPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  let reportCreate;
  const createStarted = new Promise((resolve) => { reportCreate = resolve; });
  let admitCreate;
  const admissionGate = new Promise((resolve) => { admitCreate = resolve; });
  let reportAdmission;
  const createAdmitted = new Promise((resolve) => { reportAdmission = resolve; });
  let releaseCreateAck;
  const createAckGate = new Promise((resolve) => { releaseCreateAck = resolve; });
  let reportGrant;
  const grantSelected = new Promise((resolve) => { reportGrant = resolve; });
  let releaseGrant;
  const grantGate = new Promise((resolve) => { releaseGrant = resolve; });
  let reportStaleSync;
  const staleSyncStarted = new Promise((resolve) => { reportStaleSync = resolve; });
  let releaseStaleSync;
  const staleSyncGate = new Promise((resolve) => { releaseStaleSync = resolve; });
  let staleSyncHeld = false;

  await withPage(async (page) => {
    try {
      const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
      await editor.getByRole('option', { name: 'Daily', exact: true }).click();
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

      const command = await waitForFixtureSignal(createStarted, 'linked Daily Create waiting for admission');
      assert.ok(command.reminderId && command.taskId && command.installationId, 'Create identifies the linked reminder, task and installation');
      assert.ok(Number.isInteger(command.taskRevision) && command.taskRevision > 0, 'Create carries the acknowledged task revision');
      assert.equal(command.schedule.cadence, 'daily');
      assert.equal(command.schedule.nextOccurrenceAt, '2035-01-01T09:01:00.000Z');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), command.schedule.nextOccurrenceAt), 'Create reaches the boundary before its first occurrence is due');

      const receiveCreateAck = async () => {
        const createResponse = page.waitForResponse((response) => new URL(response.url()).pathname === commandsPath
          && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
          && response.request().postDataJSON()?.reminderId === command.reminderId);
        admitCreate();
        releaseCreateAck();
        const created = await createResponse;
        assert.equal(created.status(), 200);
        assert.equal(await created.finished(), null);
      };
      const nextOccurrence = {
        accountId: account.id,
        installationId: command.installationId,
        reminderId: command.reminderId,
        taskId: command.taskId,
        scheduleId,
        tomorrow,
      };
      const hasConfirmedNextOccurrence = ({ accountId, installationId, reminderId, taskId, scheduleId, tomorrow, ledgerOnly = false }) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        const reminder = sync?.snapshot?.reminders?.find((entry) => entry.id === reminderId);
        // Push schedule and occurrence IDs belong to the installation ledger.
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const confirmed = ledger?.reminders?.find((entry) => entry.id === reminderId);
        const snapshotConfirmed = reminder?.taskId === taskId && reminder.enabled === true && reminder.remote?.state === 'active'
          && reminder.schedule?.cadence === 'daily' && reminder.schedule?.nextOccurrenceAt === tomorrow;
        return (ledgerOnly || snapshotConfirmed)
          && ledger?.accountId === accountId && ledger.installationId === installationId
          && confirmed?.taskId === taskId && confirmed.active === true && confirmed.confirmed === true
          && confirmed.scheduleId === scheduleId && confirmed.occurrenceId === `${scheduleId}:${tomorrow}`
          && confirmed.schedule?.cadence === 'daily' && confirmed.schedule?.nextOccurrenceAt === tomorrow;
      };
      if (order === 'create-ack-before-tick') {
        // The server admits at the due instant while the paused browser is 50 ms behind.
        const beforeDue = Date.parse(today) - 50;
        await page.clock.pauseAt(new Date(beforeDue));
        await receiveCreateAck();
        assert.equal(await page.evaluate(() => Date.now()), beforeDue, 'the browser receives the Create ACK before the due tick');
        assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 0, 'no fallback is requested before the due tick');
        await page.clock.fastForward(3_500);
      } else {
        await page.clock.fastForward(advanceToDue);
        assert.ok(await page.evaluate((instant) => Date.now() >= Date.parse(instant), today), 'today is due before Create can be admitted');
      }

      const grant = await waitForFixtureSignal(grantSelected, 'linked Daily fallback for the due occurrence');
      assert.deepEqual(grant.body, { installationId: command.installationId, reminderId: command.reminderId, occurredAt: today });
      assert.equal(grant.headers.pendingTask, encodeURIComponent(command.taskId));
      assert.equal(grant.headers.taskRevision, String(command.taskRevision));

      if (order === 'grant-before-create-ack') {
        admitCreate();
        await waitForFixtureSignal(createAdmitted, 'Daily Create committed before the fallback response');
      } else if (order === 'grant-after-create-ack') {
        const staleSync = holdStaleSync
          ? await waitForFixtureSignal(staleSyncStarted, 'Sync with the fired reminder still scheduled for today')
          : null;
        if (staleSync) {
          assert.equal(staleSync.operation.entityId, command.reminderId);
          assert.equal(staleSync.operation.payload.taskId, command.taskId);
          assert.ok(staleSync.acknowledgement, 'the held Sync request acknowledges this reminder operation');
        }
        await receiveCreateAck();
        if (staleSync) {
          await page.waitForFunction(hasConfirmedNextOccurrence, { ...nextOccurrence, ledgerOnly: true });
          releaseStaleSync();
          const { operationId, revision } = staleSync.acknowledgement;
          await page.waitForFunction(({ uid, reminderId, operationId, revision }) => {
            const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
            return state?.revisions?.[`reminder:${reminderId}`] >= revision
              && !state.pending?.some((entry) => entry.operationId === operationId);
          }, { uid: account.id, reminderId: command.reminderId, operationId, revision });
        }
        await page.waitForFunction(hasConfirmedNextOccurrence, nextOccurrence);
      }
      assert.deepEqual(await notifications(), [], 'today has not alerted while the grant response is still held');

      const fallbackResponse = page.waitForResponse((response) => new URL(response.url()).pathname === fallbackPath
        && response.request().method() === 'POST' && response.request().postDataJSON()?.reminderId === command.reminderId
        && response.request().postDataJSON()?.occurredAt === today);
      releaseGrant();
      const granted = await fallbackResponse;
      assert.equal(granted.status(), 200);
      assert.deepEqual(await granted.json(), { state: 'local' });
      if (order === 'create-ack-before-tick') await page.clock.runFor(1_000);
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
      if (order === 'grant-before-create-ack') {
        await receiveCreateAck();
        await page.waitForFunction(hasConfirmedNextOccurrence, nextOccurrence);
      }
      await page.clock.runFor(12_000);

      await assertGenericReminderNotification(page, command.reminderId, today);
      assert.equal(await page.evaluate(hasConfirmedNextOccurrence, nextOccurrence), true,
        'the linked daily reminder and its confirmed installation occurrence still point to tomorrow after the late grant');
      assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 1, 'the browser does not ask for today again');
      assert.deepEqual(captures.filter((entry) => entry.path === commandsPath).map((entry) => entry.body.operation), ['create'], 'the late grant does not re-upload, cancel or replace the active schedule');
      assertMutationsBoundTo(account.id, captures, 'local grant for a linked Daily Create');
    } finally {
      admitCreate();
      releaseCreateAck();
      releaseGrant();
      releaseStaleSync();
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async beforeSyncResponse({ body, acknowledgements }) {
      if (!holdStaleSync || staleSyncHeld) return;
      const operation = body.operations.find((entry) => entry.entity === 'reminder' && entry.kind === 'upsert'
        && entry.payload?.title === reminderTitle && entry.payload.schedule?.nextOccurrenceAt === today
        && typeof entry.payload.lastFiredAt === 'string');
      if (!operation) return;
      staleSyncHeld = true;
      reportStaleSync({
        operation,
        acknowledgement: acknowledgements.find((entry) => entry.operationId === operation.operationId),
      });
      await waitForFixtureSignal(staleSyncGate, 'release stale reminder Sync after Create confirms', 15_000);
    },
    async reminderCommandResponse(command) {
      if (command.operation !== 'create') return;
      reportCreate(command);
      await waitForFixtureSignal(admissionGate, 'admit the held Daily Create', 15_000);
      const result = {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          taskId: command.taskId,
          kind: 'scheduled',
          enabled: true,
          deleted: false,
          schedule: { ...command.schedule, localDate: nextDate, nextOccurrenceAt: tomorrow },
          remote: {
            state: 'active',
            scheduleId,
            version: 1,
            occurrenceId: `${scheduleId}:${tomorrow}`,
            intentSequence: command.intentSequence,
            issuedAt: order === 'create-ack-before-tick' ? today : `${dueDate}T09:01:01.000Z`,
          },
        },
      };
      reportAdmission();
      await waitForFixtureSignal(createAckGate, 'send the committed Daily Create response', 15_000);
      return result;
    },
    async fallbackResponse(body, headers) {
      reportGrant({ body, headers });
      await waitForFixtureSignal(grantGate, 'send the selected Daily fallback response', 15_000);
      return { state: 'local' };
    },
  });
}

test('a linked daily reminder delivers a late local grant after Create confirms tomorrow', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-01', nextDate: '2035-01-02', advanceToDue: 61_000, order: 'grant-after-create-ack',
  });
});

test('a linked daily reminder delivers a late local grant after its stale Sync acknowledgement follows Create', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-01', nextDate: '2035-01-02', advanceToDue: 61_000, order: 'grant-after-create-ack', holdStaleSync: true,
  });
});

test('a linked daily reminder held across midnight delivers day two locally before the committed Create ACK', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-02', nextDate: '2035-01-03', advanceToDue: 86_462_000, order: 'grant-before-create-ack',
  });
});

test('a linked daily reminder held across midnight delivers the day-two grant selected before the Create ACK', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-02', nextDate: '2035-01-03', advanceToDue: 86_462_000, order: 'grant-after-create-ack',
  });
});

test('a linked daily reminder held across midnight requests day-two fallback when the Create ACK precedes the due tick', async () => {
  await assertLinkedDailyGrantSurvivesCreate({ dueDate: '2035-01-02', nextDate: '2035-01-03', order: 'create-ack-before-tick' });
});

test('a linked task reminder panel shows pending confirmation only while its create request is in flight', async () => {
  const taskTitle = 'Task with a pending linked reminder';
  const reminderTitle = 'Pending linked reminder';
  let releaseCreate;
  const createHeld = new Promise((resolve) => { releaseCreate = resolve; });
  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
      await taskInput.fill(taskTitle);
      await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.waitFor();
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();

      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'create' && typeof request.postDataJSON()?.taskId === 'string');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      await createRequest;

      const panelButton = row.getByRole('button', { name: `Inspect reminders for ${taskTitle}`, exact: true });
      await panelButton.waitFor();
      await panelButton.click();
      const panel = page.getByRole('group', { name: `Reminders for ${taskTitle}`, exact: true });
      await panel.getByText(/Waiting for server confirmation\./).waitFor();

      releaseCreate();
      await panel.getByText(/ · Confirmed$/).waitFor();
      await panel.getByText(/Waiting for server confirmation\./).waitFor({ state: 'hidden' });
    } finally {
      releaseCreate();
    }
  }, {
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        await createHeld;
      }
      return undefined;
    },
  });
});

test('Enable Web Push asks permission only on its explicit click, registers once, and confirms the server subscription', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    const enableBounds = await enable.boundingBox();
    assert.ok(enableBounds && enableBounds.height >= 44, 'Enable Web Push remains a 44px minimum touch target');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'mount does not invoke Notification.requestPermission');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0, 'mount does not register a worker');
    await enable.click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    const disableBounds = await disable.boundingBox();
    assert.ok(disableBounds && disableBounds.height >= 44, 'Disable Web Push remains a 44px minimum touch target');
    const enabledStatus = settings.getByRole('status').filter({ hasText: 'Web Push is enabled on this device.' });
    assert.equal(await enabledStatus.count(), 1, 'the enabled message is the active status among the notification statuses');
    assert.equal(await enabledStatus.innerText(), 'Web Push is enabled on this device.');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1);
    assert.match(
      await page.locator('#timetag-system-notification-permission').innerText(),
      /System permission: allowed\./,
      'the System permission status reflects the granted explicit Web Push request without a window focus event',
    );
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 1);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1);
    const put = captures.find((entry) => entry.method === 'PUT');
    assert.ok(put, 'opt-in confirms the newly obtained subscription with the server');
    assert.match(put.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(put.path.split('/').at(-1), account.id, 'the installation identity is browser-generated, not the account id');
    assert.ok(put.idempotencyKey, 'each server mutation carries an idempotency key');
    assert.equal(put.accountHeader, encodeURIComponent(account.id), 'the opt-in is bound to the authenticated initiating account');
    assert.deepEqual(put.body, { consent: true, subscription }, 'the confirmation contains consent and exactly the browser subscription JSON');
    assertMutationsBoundTo(account.id, captures, 'opt-in');
  }, { captures });
});

test('an explicitly unsupported endpoint is rejected and its owned browser subscription is released', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() === 1);
    const put = captures.filter((entry) => entry.method === 'PUT');
    assert.equal(put.length, 1, 'the unsupported response belongs to the attempted device subscription');
    assert.deepEqual(put[0].body.subscription, subscription);
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a rejected endpoint never becomes active');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'only the subscription created by this attempt is released');
    assertMutationsBoundTo(account.id, captures, 'unsupported endpoint');
  }, {
    captures,
    subscriptionStatus: 422,
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

test('a supported iPhone Home Screen session can opt in without a permission prompt on load', async () => {
  const captures = [];
  await withPage(async (page) => {
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'loading the standalone page never asks for permission');
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (!link) return null;
      const url = new URL(link.href, location.href);
      const response = await fetch(url);
      return { origin: url.origin, pageOrigin: location.origin, ok: response.ok, body: await response.json() };
    });
    assert.ok(manifest && manifest.ok, 'the page exposes a fetchable manifest');
    assert.equal(manifest.origin, manifest.pageOrigin, 'the manifest is same-origin');
    assert.equal(manifest.body.display, 'standalone', 'the manifest requests standalone display');
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    assert.equal(await enable.isEnabled(), true, 'supported iPhone standalone is eligible for opt-in');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'opening settings also does not ask for permission');
    await enable.click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'permission follows the explicit opt-in');
    assertMutationsBoundTo(account.id, captures, 'iPhone standalone opt-in');
  }, { captures, iphoneStandalone: true });
});

test('a generic 422 does not treat the subscription as an unsupported endpoint', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).waitFor();
    assert.equal(captures.filter((entry) => entry.method === 'PUT').length, 1, 'the failed opt-in reached the subscription API once');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the attempt created a browser subscription');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0, 'a generic validation failure does not destroy the subscription as an unsupported endpoint');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a rejected subscription is not shown as active');
    assertMutationsBoundTo(account.id, captures, 'generic 422');
  }, {
    captures,
    subscriptionStatus: 422,
    subscriptionError: 'push-unavailable',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

test('Web Push keeps denial, unsupported browsers, unavailable configuration, and revocation recoverable', async () => {
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const blockedStatus = settings.getByRole('status').filter({ hasText: 'Web Push is unavailable because notifications are blocked.' });
    await blockedStatus.waitFor();
    assert.equal(await blockedStatus.count(), 1, 'the Web Push status gives one short blocked explanation');
    assert.equal(await blockedStatus.innerText(), 'Web Push is unavailable because notifications are blocked.');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1);
    const systemPermission = page.locator('#timetag-system-notification-permission');
    assert.equal(await systemPermission.count(), 1, 'the detailed permission guidance has one stable system-permission location');
    assert.match(
      await systemPermission.innerText(),
      /System permission: blocked\./,
      'the System permission status reflects the denied explicit Web Push request without a window focus event',
    );
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0, 'denied permission never registers or subscribes');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    assert.equal(await enable.isDisabled(), true, 'blocked browser permission leaves the unusable enable action disabled');
  }, { browser: { permission: 'default', requestResult: 'denied' } });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByText('Web Push is not supported by this browser.', { exact: true }).waitFor();
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    const enableCount = await enable.count();
    assert.ok(enableCount === 0 || await enable.isDisabled(), 'unsupported browsers hide or disable the unusable opt-in');
  }, { browser: { supported: false } });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const unavailableStatus = settings.getByRole('status').filter({ hasText: 'Web Push is temporarily unavailable. Try again later.' });
    await unavailableStatus.waitFor();
    assert.equal(await unavailableStatus.innerText(), 'Web Push is temporarily unavailable. Try again later.');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'unavailable configuration never presents a revoke action');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await retry.waitFor();
    const retryBounds = await retry.boundingBox();
    assert.ok(retryBounds && retryBounds.height >= 44, 'Retry Web Push remains a 44px minimum touch target');
  }, {
    configStatus: 503,
    expectedErrors: ['GET /api/account/push/config 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/config`],
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });

  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
    const deletion = captures.find((entry) => entry.method === 'DELETE');
    assert.ok(deletion, 'revocation calls the user subscription DELETE endpoint');
    assert.match(deletion.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(deletion.path.split('/').at(-1), account.id, 'revocation retains the browser installation identity');
    assert.ok(deletion.idempotencyKey, 'revocation is also idempotent');
    assert.equal(deletion.accountHeader, encodeURIComponent(account.id), 'revocation remains bound to its initiating account');
  }, { captures });
});

test('Web Push never adopts a previous account subscription when its failed unsubscribe remains in the browser', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await page.waitForFunction(() =>
      window.__timetagPushBrowserFixture.unsubscriptions() === 1 &&
      localStorage.getItem('timetag-web-push-installation') === null &&
      localStorage.getItem('timetag-web-push-cleanup') !== null,
    );
    const cleanupAttemptsBeforeClick = await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions());
    assert.equal(cleanupAttemptsBeforeClick, 1, 'the first authoritative account result starts foreign browser cleanup before any enable action');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'the mismatched persisted consent is removed before the user can enable push');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed foreign cleanup remains available for an explicit retry without becoming active consent');
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor();
    const enableBounds = await enable.boundingBox();
    assert.ok(enableBounds && enableBounds.height >= 44, 'Enable Web Push remains a 44px minimum touch target');
    await enable.click();
    await page.waitForFunction((before) => window.__timetagPushBrowserFixture.unsubscriptions() === before + 1, cleanupAttemptsBeforeClick);
    const failedStatus = settings.getByRole('status').filter({ hasText: 'Web Push could not be enabled. Try again.' });
    await failedStatus.waitFor();
    assert.equal(await failedStatus.innerText(), 'Web Push could not be enabled. Try again.', 'a failed old-subscription release is visible');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await retry.waitFor({ state: 'visible' });
    assert.equal(await retry.isDisabled(), false, 'failed cleanup leaves an enabled retry action');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 0, 'a prior account subscription is never reused for the current account');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a failed old-subscription unsubscribe never reports this account as active');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), cleanupAttemptsBeforeClick + 1, 'the explicit enable action retries browser cleanup before it can adopt or replace the foreign endpoint');
    assert.equal(captures.filter((entry) => ['PUT', 'POST', 'DELETE'].includes(entry.method)).length, 0, 'failed old-subscription cleanup makes no server mutation for the current account');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 0, 'the current account never deletes a previous account installation');
    assert.equal(captures.filter((entry) => ['PUT', 'POST'].includes(entry.method) && entry.body?.subscription?.endpoint === priorSubscription.endpoint).length, 0, 'the current account never confirms a previous account endpoint');
  }, { browser: { priorAccountSubscription: true, priorFingerprint: priorSubscriptionFingerprint }, captures });
});

const coldForeignConsent = {
  accountId: 'ec5563c8-e086-4c91-98c5-98267d38adf6',
  installationId: '2a6a0d20-e2b7-48dd-96a7-6d2129602dcc',
  consent: true,
  fingerprint: priorSubscriptionFingerprint,
  expiresAt: '2035-02-01T00:00:00.000Z',
  subscriptionVersion: 4,
};

const coldForeignBrowser = {
  permission: 'granted', priorAccountSubscription: true, priorConsent: coldForeignConsent,
  controlledPriorUnsubscribe: true, unsubscribeSucceeds: false,
};

function coldForeignCleanupSettlement(page) {
  const maintenance = nextFixtureResponse(page, '/admission/push/arm', 'POST', async (response) =>
    response.status() === 200 && response.request().postData() === null
    && await response.request().headerValue('X-TimeTag-Push-Purpose') === 'maintenance'
    && await response.request().headerValue('X-TimeTag-Session-Generation') === fixtureGeneration(account));
  return nextFixtureResponse(page, '/admission/push/settle', 'POST', async (response) =>
    response.status() === 204 && response.request().postData() === null
    && await response.request().headerValue('X-TimeTag-Push-Permit') === (await (await maintenance).json()).permit);
}

function readColdForeignPush(page) {
  return page.evaluate(async () => ({
    installation: JSON.parse(localStorage.getItem('timetag-web-push-installation')),
    cleanup: JSON.parse(localStorage.getItem('timetag-web-push-cleanup')),
    endpoint: (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint ?? null,
    subscriptions: window.__timetagPushBrowserFixture.subscriptions(),
    unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
  }));
}

test('Cold foreign Web Push cleanup cannot overlap or queue a fast Enable', async () => {
  const captures = [];
  let enterCleanup;
  let releaseCleanup;
  let cleanupInvocations = 0;
  let settlement;
  const nativeStarted = new Promise((resolve) => { enterCleanup = resolve; });
  const hold = new Promise((resolve) => { releaseCleanup = resolve; });
  const mutations = () => captures.filter(({ method }) => method !== 'GET');
  try {
    await withPage(async (page) => {
      try {
        const settings = await openNotificationSettings(page);
        const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
        await enable.waitFor();
        await waitForFixtureSignal(nativeStarted, 'cold maintenance invokes native cleanup before any Enable');
        assert.equal((await readColdForeignPush(page)).endpoint, priorSubscription.endpoint);
        await enable.click({ force: true });
        assert.equal(cleanupInvocations, 1, 'Enable cannot overlap the held native cleanup');
        assert.deepEqual(mutations(), []);

        releaseCleanup();
        assert.equal(await (await settlement).finished(), null);
        const recheck = nextFixtureResponse(page, '/admission/push/status', 'POST', (response) =>
          response.status() === 200 && response.request().postData() === null);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        assert.deepEqual(await (await recheck).json(), { state: 'idle' });
        const state = await readColdForeignPush(page);
        assert.equal(state.installation, null);
        assert.equal(state.cleanup?.installationId, coldForeignConsent.installationId);
        assert.equal(state.cleanup?.accountId, coldForeignConsent.accountId);
        assert.equal(state.endpoint, priorSubscription.endpoint);
        assert.equal(state.subscriptions, 0);
        assert.equal(state.unsubscriptions, 1);
        assert.equal(cleanupInvocations, 1, 'the earlier Enable is not replayed after cleanup settles');
        assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);
        assert.deepEqual(mutations(), [], 'no foreign revocation or new consent is sent');
      } finally {
        releaseCleanup();
      }
    }, {
      captures, browser: coldForeignBrowser, onlyFixtureRequests: true, waitUntil: 'domcontentloaded',
      async beforeNavigation(page) {
        settlement = coldForeignCleanupSettlement(page);
        await page.exposeFunction('holdColdForeignPushUnsubscribe', () => {
          cleanupInvocations += 1;
          enterCleanup();
          return hold;
        });
      },
    });
  } finally {
    releaseCleanup();
  }
});

test('Cold foreign Web Push cleanup retains the prior identity when recovery storage fails', async () => {
  const captures = [];
  let settlement;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    assert.equal(await (await settlement).finished(), null);
    assert.deepEqual(await readColdForeignPush(page), {
      installation: coldForeignConsent, cleanup: null, endpoint: priorSubscription.endpoint,
      subscriptions: 0, unsubscriptions: 1,
    });
    assert.deepEqual(captures.filter(({ method }) => method !== 'GET'), []);
    assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);

    await page.evaluate(() => {
      window.__timetagPushBrowserFixture.setCleanupStorageFails(false);
      window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true);
    });
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    const state = await readColdForeignPush(page);
    assert.deepEqual([state.cleanup, state.endpoint, state.subscriptions, state.unsubscriptions], [null, subscription.endpoint, 1, 2]);
    assert.equal(state.installation?.accountId, account.id);
    assert.notEqual(state.installation?.installationId, coldForeignConsent.installationId);
    const writes = captures.filter(({ method, path }) => method !== 'GET' && path.startsWith('/api/account/push/subscriptions/'));
    assert.deepEqual(writes.map(({ method, path, accountHeader, body }) => ({ method, path, accountHeader, body })), [{
      method: 'PUT', path: `/api/account/push/subscriptions/${state.installation.installationId}`,
      accountHeader: encodeURIComponent(account.id), body: { consent: true, subscription },
    }]);
  }, {
    captures, browser: { ...coldForeignBrowser, cleanupStorageFails: true }, onlyFixtureRequests: true,
    beforeNavigation(page) { settlement = coldForeignCleanupSettlement(page); },
  });
});

test('Web Push preserves effective opt-out during an outage after this account explicitly opted in', async () => {
  const captures = [];
  let configStatus = 200;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const storedBeforeOutage = await page.evaluate(() => localStorage.getItem('timetag-web-push-installation'));
    assert.ok(storedBeforeOutage, 'the explicit opt-in stores this account installation before reconciliation');
    assert.equal(JSON.parse(storedBeforeOutage).accountId, account.id, 'the stored installation belongs to the current account');
    const mutationsBeforeOutage = captures.filter((entry) => ['PUT', 'DELETE'].includes(entry.method)).length;

    configStatus = 503;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const unavailable = settings.getByRole('status').filter({ hasText: 'Web Push is temporarily unavailable. Try again later.' });
    await unavailable.waitFor();
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await Promise.all([retry.waitFor({ state: 'visible' }), disable.waitFor({ state: 'visible' })]);
    const retryBounds = await retry.boundingBox();
    const disableBounds = await disable.boundingBox();
    assert.ok(retryBounds && retryBounds.height >= 44, 'Retry Web Push remains a 44px minimum touch target during reconciliation outage');
    assert.ok(disableBounds && disableBounds.height >= 44, 'Disable Web Push remains a 44px minimum touch target during reconciliation outage');
    assert.equal(
      captures.filter((entry) => ['PUT', 'DELETE'].includes(entry.method)).length,
      mutationsBeforeOutage,
      'a failed reconciliation performs no mutation before the user explicitly revokes consent',
    );
    assert.equal(
      captures.filter((entry) => entry.method === 'GET').length,
      1,
      'reconciliation still checks the active server subscription alongside unavailable configuration',
    );

    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'explicit opt-out removes the local account installation during an outage');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'explicit opt-out also releases the browser subscription');
    const deletion = captures.find((entry) => entry.method === 'DELETE');
    assert.ok(deletion, 'explicit opt-out sends the account installation revocation after the outage');
    assert.match(deletion.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
  }, {
    captures,
    initialState: 'active',
    configStatus: () => configStatus,
    expectedErrors: ['GET /api/account/push/config 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/config`],
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

test('Web Push preserves effective opt-out when an earlier idle status arrives during Disable', async () => {
  const captures = [];
  const statusRead = deferFixture();
  const releaseStatus = deferFixture();
  const withdrawalRead = deferFixture();
  const releaseWithdrawal = deferFixture();
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled'));
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true }).and(page.locator(':enabled'));
    const enabled = settings.getByText('Web Push is enabled on this device.', { exact: true });
    const off = settings.getByText('Web Push is off.', { exact: true });
    const initialSettled = nextFixtureWriteClosure(page, 'PUT', 'settle');
    await enable.click();
    assert.equal(await (await initialSettled).finished(), null);
    await enabled.waitFor();
    const before = await browserPushState(page);
    assert.equal(before.endpoint, subscription.endpoint);
    assert.equal(before.subscribes, 1);
    assert.equal(before.unsubscribes, 0);
    assert.equal(before.consent.length, 1);
    const stored = JSON.parse(before.consent[0][1]);
    assert.equal(stored.accountId, account.id);
    assert.equal(stored.consent, true);
    const path = '/api/account/push/subscriptions/' + stored.installationId;
    const writes = () => captures.filter(({ method, path }) =>
      path.startsWith('/api/account/push/subscriptions/') && ['PUT', 'POST', 'DELETE'].includes(method));
    assert.deepEqual(writes().map(({ method, path }) => [method, path]), [['PUT', path]]);

    const statusPath = '/api/account/admission/push/status';
    const statusUrl = target.origin + statusPath;
    const deleteResponses = [];
    page.on('response', (response) => {
      if (response.url() === target.origin + path && response.request().method() === 'DELETE') deleteResponses.push(response);
    });
    await page.evaluate((url) => {
      const json = Response.prototype.json;
      window.fixtureReadPushStatuses = [];
      Response.prototype.json = async function () {
        const value = await json.call(this);
        if (this.url === url) {
          const prior = this.headers.get('x-timetag-fixture-prior-status') === '1';
          requestAnimationFrame(() => requestAnimationFrame(() => {
            window.fixtureReadPushStatuses.push({ prior, state: value.state });
          }));
        }
        return value;
      };
    }, statusUrl);
    await page.route(statusUrl, async (route) => {
      statusRead.resolve(route.request());
      await releaseStatus.promise;
      await route.fulfill({ json: { state: 'idle' }, headers: { 'x-timetag-fixture-prior-status': '1' } });
    }, { times: 1 });

    try {
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      const priorRequest = await waitForFixtureSignal(statusRead.promise, 'ordinary status request before Disable');
      assert.equal(priorRequest.method(), 'POST');
      assert.equal(priorRequest.postData(), null);

      const grantReply = nextFixtureResponse(page, '/admission/push/withdraw', 'POST');
      const closed = nextFixtureWriteClosure(page, 'DELETE', 'settle', path);
      await disable.click();
      const withdrawal = await waitForFixtureSignal(withdrawalRead.promise, 'explicit withdrawal grant request');
      assert.equal(withdrawal.installationId, stored.installationId);
      assert.equal(withdrawal.pendingCreate, false);
      assert.ok(withdrawal.key);

      // Let the page consume the exact earlier reply with the withdrawal reply still held.
      releaseStatus.resolve();
      await page.waitForFunction(() => window.fixtureReadPushStatuses.some(({ prior, state }) => prior && state === 'idle'));
      assert.deepEqual(writes().map(({ method }) => method), ['PUT'], 'withdrawal awaits its grant');
      releaseWithdrawal.resolve();
      const grantResponse = await grantReply;
      assert.equal(grantResponse.status(), 200);
      const grant = await grantResponse.json();
      assert.equal(grant.role, 'owner');
      assert.ok(grant.permit);
      assert.equal(await grantResponse.request().headerValue('x-timetag-session-generation'), fixtureGeneration(account));
      assert.equal(await (await closed).finished(), null, 'the exact withdrawal grant closes');

      const after = await browserPushState(page);
      assert.deepEqual({
        deletes: deleteResponses.map((response) => response.status()),
        endpoint: after.endpoint,
        unsubscribes: after.unsubscribes,
        remainingConsent: after.consent.length,
      }, { deletes: [204], endpoint: null, unsubscribes: 1, remainingConsent: 0 },
      'one explicitly authorized withdrawal completes both effects after the earlier idle reply is consumed');
      const deletion = deleteResponses[0].request();
      assert.equal(await deletion.headerValue('x-timetag-push-permit'), grant.permit);
      assert.equal(await deletion.headerValue('idempotency-key'), withdrawal.key);
      assert.equal(await deletion.headerValue('x-timetag-session-generation'), fixtureGeneration(account));
      await enable.waitFor();
      await off.waitFor();
      assert.equal(await enabled.count(), 0);

      const recheck = nextFixtureResponse(page, '/admission/push/status', 'POST');
      await page.evaluate(() => {
        window.fixtureReadPushStatuses.length = 0;
        window.dispatchEvent(new Event('online'));
      });
      assert.equal((await recheck).status(), 200);
      await page.waitForFunction(() => window.fixtureReadPushStatuses.some(({ prior, state }) => !prior && state === 'idle'));
      await enable.waitFor();
      await off.waitFor();
      assert.deepEqual(writes().map(({ method, path }) => [method, path]), [['PUT', path], ['DELETE', path]],
        'an ordinary recheck does not replay Enable or Disable');
      assertMutationsBoundTo(account.id, captures, 'withdrawal after an earlier idle status');
      assert.deepEqual(await browserPushState(page), { ...before, endpoint: null, consent: [], unsubscribes: 1 });
    } finally {
      releaseStatus.resolve();
      releaseWithdrawal.resolve();
    }
  }, {
    captures,
    onlyFixtureRequests: true,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 204 : 200,
    orchestration: {
      beforeWithdrawal: (request) => {
        withdrawalRead.resolve(request);
        return releaseWithdrawal.promise;
      },
    },
  });
});

test('ordinary subscription reconciliation preserves the original installation when the shared session changes', async () => {
  const captures = [];
  const subscriptionCalls = [];
  const revocations = [];
  const sessionB = 'ec5563c8-e086-4c91-98c5-98267d38adf6';
  const ownerHeader = encodeURIComponent(account.id);
  let sessionAccount = sessionB;
  let installationPath;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const sections = settings.getByRole('navigation', { name: 'Settings sections', exact: true });
    await sections.getByRole('button', { name: 'Profile', exact: true }).click();
    await settings.getByRole('tabpanel', { name: 'Account', exact: true }).getByText(account.email, { exact: false }).waitFor();
    await sections.getByRole('button', { name: 'Notifications', exact: true }).click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    const initialFocus = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await (await initialFocus).finished(), null);
    const readInstallation = () => page.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
    const original = await readInstallation();
    assert.ok(original?.installationId && original.fingerprint && original.consent === true);
    assert.equal(original.accountId, account.id);
    installationPath = `/api/account/push/subscriptions/${original.installationId}`;
    assert.ok(captures.some((entry) => entry.method === 'PUT' && entry.path === installationPath && entry.accountHeader === ownerHeader));
    const url = `${target.origin}${installationPath}`;
    const beforeSwitch = captures.length;

    // The profile still reports A. The subscription endpoint now authenticates
    // B, as it would after another tab replaced the shared session cookie.
    await page.route(url, async (route) => {
      const method = route.request().method();
      const accountHeader = await route.request().headerValue('X-TimeTag-Account');
      subscriptionCalls.push({ method, accountHeader, sessionAccount });
      if ((method !== 'GET' || accountHeader !== null) && accountHeader !== encodeURIComponent(sessionAccount)) {
        return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'account-mismatch' }) });
      }
      if (method === 'GET') {
        const status = sessionAccount === account.id
          ? { state: 'active', subscriptionVersion: 1, expiresAt: original.expiresAt, quietUntil: null }
          : { state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
      }
      if (method === 'DELETE') {
        revocations.push(sessionAccount);
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 405 });
    });

    const reconcile = page.waitForResponse((response) => response.url() === url && response.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const read = await reconcile;
    assert.equal(await read.request().headerValue('X-TimeTag-Account'), ownerHeader, 'the ordinary read is bound to A even though B now authenticates');
    assert.equal(read.status(), 403);
    assert.deepEqual(await read.json(), { error: 'account-mismatch' });
    await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
    assert.deepEqual(await readInstallation(), original, 'B cannot erase or replace the retained installation of A');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0);
    assert.deepEqual(subscriptionCalls, [{ method: 'GET', accountHeader: ownerHeader, sessionAccount: sessionB }]);

    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    const rejectedDelete = page.waitForResponse((response) => response.url() === url && response.request().method() === 'DELETE');
    await disable.click();
    assert.equal((await rejectedDelete).status(), 403);
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await readInstallation(), null, 'explicit opt-out drops active consent');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'the rejected withdrawal leaves the original cleanup retry available');
    assert.deepEqual(revocations, [], 'the account mismatch cannot revoke an installation under B');

    sessionAccount = account.id;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    const acceptedDelete = page.waitForResponse((response) => response.url() === url && response.request().method() === 'DELETE');
    await disable.click();
    assert.equal((await acceptedDelete).status(), 204);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click({ trial: true });
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    assert.deepEqual(revocations, [account.id], 'only the original account can complete the withdrawal');
    assert.deepEqual(subscriptionCalls, [
      { method: 'GET', accountHeader: ownerHeader, sessionAccount: sessionB },
      { method: 'DELETE', accountHeader: ownerHeader, sessionAccount: sessionB },
      { method: 'DELETE', accountHeader: ownerHeader, sessionAccount: account.id },
    ]);
    assert.deepEqual(captures.slice(beforeSwitch).filter((entry) => entry.method !== 'GET'), [],
      'reconciliation and cleanup never mutate another Push route or installation');
  }, {
    captures,
    allowHttpError: ({ responseLabel }) => [`GET ${installationPath} 403`, `DELETE ${installationPath} 403`].includes(responseLabel),
    allowConsoleError: (message) => message.includes('403 (Forbidden)'),
  });
});

test('a same-subscription reconciliation cannot revoke a delayed successful retry Enable', async () => {
  const captures = [];
  let configStatus = 200;
  let holdNextPut = false;
  let releasePut;
  const delayedPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const stored = JSON.parse(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')));
    configStatus = 503;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
    configStatus = 200;
    holdNextPut = true;
    const delayedRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/subscriptions/') && request.method() === 'PUT');
    await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
    await delayedRequest;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    releasePut();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0, 'reconciliation leaves the reused browser subscription alone');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 0, 'a late same-consent Enable result never becomes a revocation');
    const active = JSON.parse(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')));
    assert.deepEqual([active.accountId, active.installationId, active.fingerprint], [stored.accountId, stored.installationId, stored.fingerprint], 'the same account and installation remain active after the race');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the race does not create a cleanup record for valid consent');
    assertMutationsBoundTo(account.id, captures, 'delayed Enable reconciliation');
  }, {
    captures,
    initialState: 'active',
    configStatus: () => configStatus,
    async subscriptionStatus(request) {
      if (request.method() === 'PUT' && holdNextPut) {
        holdNextPut = false;
        await delayedPut;
      }
      return 200;
    },
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503',
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('Disable fences a held same-installation Retry PUT after DELETE', async () => {
  const captures = [];
  let configStatus = 200;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    const enabledStatus = settings.getByText('Web Push is enabled on this device.', { exact: true });
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await enabledStatus.waitFor();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
    assert.equal(stored.accountId, account.id);
    assert.match(stored.installationId, /^[0-9a-f-]{36}$/i);
    const url = `${target.origin}/api/account/push/subscriptions/${stored.installationId}`;
    const initialPut = captures.find((entry) => entry.method === 'PUT');
    assert.equal(initialPut?.path, new URL(url).pathname);
    assert.deepEqual(initialPut.body, { consent: true, subscription });
    assert.equal(initialPut.ifMatch, null, 'fresh creation has no If-Match');

    // The held request is evaluated against the committed version at arrival.
    let serverActive = true;
    let version = 1;
    const commits = [];
    const retryRequests = [];
    await page.route(url, async (route) => {
      const request = route.request();
      const method = request.method();
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const ifMatch = await request.headerValue('If-Match');
      retryRequests.push({ method, accountHeader, ifMatch });
      if ((method === 'PUT' || method === 'DELETE') && accountHeader !== encodeURIComponent(account.id)) {
        await route.fulfill({ status: 401 });
        return;
      }
      if (method === 'PUT') {
        await heldPut;
        if (ifMatch !== `"${version}"`) {
          await route.fulfill({ status: 412, json: { error: 'subscription-version-conflict' } });
          return;
        }
        serverActive = true;
        version += 1;
        commits.push('PUT');
      }
      if (method === 'DELETE') {
        serverActive = false;
        version += 1;
        commits.push('DELETE');
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({
        json: {
          state: serverActive ? 'active' : 'inactive',
          subscriptionVersion: version,
          expiresAt: serverActive ? '2035-02-01T00:00:00.000Z' : null,
          quietUntil: null,
        },
      });
    });

    try {
      configStatus = 503;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      const delayedRequest = page.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const put = await delayedRequest;
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription }, 'Retry confirms the same browser endpoint');
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await put.headerValue('If-Match'), '"1"', 'Retry uses the observed strong version');

      const matchesWithdrawal = (response) => response.url() === url && response.request().method() === 'DELETE' && response.status() === 204;
      const firstWithdrawal = page.waitForResponse(matchesWithdrawal);
      await disable.click();
      await firstWithdrawal;
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() > 0
        && localStorage.getItem('timetag-web-push-installation') === null);
      assert.deepEqual(commits, ['DELETE'], 'explicit opt-out commits while the Retry PUT remains held');
      assert.equal(serverActive, false);
      const retained = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint);
      assert.equal(retained, subscription.endpoint, 'failed browser unsubscribe leaves the original endpoint installed');

      const lateConflict = page.waitForResponse((response) => response.request() === put && response.status() === 412);
      releasePut();
      assert.deepEqual(await (await lateConflict).json(), { error: 'subscription-version-conflict' });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(commits, ['DELETE'], 'the stale PUT never commits and needs no compensating DELETE');
      assert.equal(retryRequests.filter((entry) => entry.method === 'PUT').length, 1, 'conflict does not rebase or retry automatically');
      assert.equal(retryRequests.filter((entry) => entry.method === 'DELETE').length, 1, 'conflict does not revoke again');
      assert.equal(serverActive, false, 'the server installation is no longer effectively opted in');
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
      assert.equal(await enabledStatus.count(), 0, 'the conflict does not show active consent');
      assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'the conflict does not restore persisted consent');
      assertMutationsBoundTo(account.id, [...captures, ...retryRequests], 'same-installation withdrawal after late Retry');

      // Model a returning tab holding the old installation identity, then require
      // a server read before a new, deliberate opt-in may reuse that identity.
      await page.evaluate((record) => localStorage.setItem('timetag-web-push-installation', JSON.stringify(record)), stored);
      const inactiveRead = page.waitForResponse((response) => response.url() === url && response.request().method() === 'GET' && response.status() === 200);
      await page.reload();
      const readback = await (await inactiveRead).json();
      assert.deepEqual(readback, { state: 'inactive', subscriptionVersion: 2, expiresAt: null, quietUntil: null });
      assert.ok(readback.subscriptionVersion > 0, 'inactive record retains a positive version');
      assert.deepEqual(commits, ['DELETE'], 'readback does not renew consent');
      assert.equal(retryRequests.filter((entry) => entry.method === 'PUT').length, 1, 'no automatic PUT occurred through the completed readback');
      assert.equal(retryRequests.filter((entry) => entry.method === 'DELETE').length, 1, 'no duplicate DELETE occurred through the completed readback');
      const reopenedSettings = await openNotificationSettings(page);
      const retryRenewal = reopenedSettings.getByRole('button', { name: 'Retry Web Push', exact: true });
      await retryRenewal.waitFor({ state: 'visible' });
      const renewed = page.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await retryRenewal.click();
      const renewal = await renewed;
      assert.equal(await renewal.headerValue('If-Match'), `"${readback.subscriptionVersion}"`, 'deliberate renewal uses the version observed after withdrawal');
      assert.equal(await renewal.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(renewal.postDataJSON(), { consent: true, subscription });
      await reopenedSettings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      assert.deepEqual(commits, ['DELETE', 'PUT'], 'only explicit renewal may reactivate the installation');
    } finally {
      releasePut();
    }
  }, {
    captures,
    browser: { unsubscribeSucceeds: false },
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503' || (responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 412')),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('412 (Precondition Failed)'),
  });
});

test('Disable in another tab fences a held same-installation Retry PUT after DELETE', async () => {
  const captures = [];
  const installationKey = 'timetag-web-push-installation';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const enabledMessage = 'Web Push is enabled on this device.';
  const browserFixture = { unsubscribeSucceeds: false };
  let configStatus = 200;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (tabA) => {
    const settingsA = await openNotificationSettings(tabA);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settingsA.getByText(enabledMessage, { exact: true }).waitFor();
    const seed = await tabA.evaluate(({ installationKey, fixtureKey }) => ({
      installation: localStorage.getItem(installationKey),
      pushFixture: sessionStorage.getItem(fixtureKey),
    }), { installationKey, fixtureKey });
    assert.ok(seed.installation);
    assert.ok(seed.pushFixture);
    const { accountId, installationId } = JSON.parse(seed.installation);
    assert.equal(accountId, account.id);
    assert.match(installationId, /^[0-9a-f-]{36}$/i);
    const subscriptionPathPrefix = '/api/account/push/subscriptions/';
    const path = `${subscriptionPathPrefix}${installationId}`;
    const url = `${target.origin}${path}`;
    const isSubscriptionRequest = (entry) => entry.path.startsWith(subscriptionPathPrefix);
    const initialPut = captures.filter((entry) => entry.method === 'PUT' && isSubscriptionRequest(entry));
    assert.equal(initialPut.length, 1);
    assert.equal(initialPut[0].path, path);
    assert.deepEqual(initialPut[0].body, { consent: true, subscription });
    assert.equal(initialPut[0].ifMatch, null, 'fresh creation has no If-Match');

    // Both tabs use the same server model. Commit order is independent of request order.
    let serverActive = true;
    let version = 1;
    const commits = [];
    const installationRoute = async (route) => {
      const request = route.request();
      const method = request.method();
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const ifMatch = await request.headerValue('If-Match');
      captures.push({ method, path, accountHeader, ifMatch });
      if (method !== 'GET' && accountHeader !== encodeURIComponent(account.id)) {
        await route.fulfill({ status: 401 });
        return;
      }
      if (method === 'PUT') {
        await heldPut;
        if (ifMatch !== `"${version}"`) {
          await route.fulfill({ status: 412, json: { error: 'subscription-version-conflict' } });
          return;
        }
        serverActive = true;
        version += 1;
        commits.push('PUT');
      } else if (method === 'DELETE') {
        serverActive = false;
        version += 1;
        commits.push('DELETE');
        await route.fulfill({ status: 204 });
        return;
      } else if (method !== 'GET') {
        await route.fulfill({ status: 405 });
        return;
      }
      await route.fulfill({
        json: {
          state: serverActive ? 'active' : 'inactive',
          subscriptionVersion: version,
          expiresAt: serverActive ? '2035-02-01T00:00:00.000Z' : null,
          quietUntil: null,
        },
      });
    };

    const context = tabA.context();
    const tabB = await context.newPage();
    tabB.setDefaultTimeout(5_000);
    const offOrigin = [];
    const tabBErrors = [];
    tabB.on('pageerror', (error) => tabBErrors.push(error.message));
    try {
      await tabB.route('**/*', (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.origin === target.origin) return route.fallback();
        offOrigin.push(requestUrl.href);
        return route.abort();
      });
      // Only the mocked browser subscription needs seeding in the new tab.
      // Installation consent and its removal use the browser's shared localStorage.
      const seedUrl = `${target.origin}/__timetag_test_push_tab_seed`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(({ fixtureKey, value }) => sessionStorage.setItem(fixtureKey, value), { fixtureKey, value: seed.pushFixture });
      await tabB.addInitScript(installPushBrowserFixture, browserFixture);
      await installAccountAndPushRoutes(tabB, { captures });
      await tabA.route(url, installationRoute);
      await tabB.route(url, installationRoute);
      await tabB.goto(baseUrl);
      const settingsB = await openNotificationSettings(tabB);
      await settingsB.getByText(enabledMessage, { exact: true }).waitFor();
      assert.equal(await tabB.evaluate((key) => localStorage.getItem(key), installationKey), seed.installation);

      configStatus = 503;
      await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
      await settingsA.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      const delayedRequest = tabA.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await settingsA.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const put = await delayedRequest;
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription }, 'Retry reuses the original endpoint and installation');
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await put.headerValue('If-Match'), '"1"', 'Retry uses the observed strong version');
      const admission = fixtureAdmission.get(context);
      const authorizedRetry = admission.writes.get(installationId);
      assert.equal(authorizedRetry?.method, 'PUT');
      assert.equal(authorizedRetry.key, await put.headerValue('idempotency-key'));
      assert.equal(authorizedRetry.page, tabA);

      const matchesWithdrawal = (response) => response.url() === url && response.request().method() === 'DELETE' && response.status() === 204;
      await tabA.evaluate(({ key, installationId }) => {
        window.addEventListener('storage', (event) => {
          if (event.key === key && event.oldValue && event.newValue === null
            && JSON.parse(event.oldValue).installationId === installationId) {
            document.documentElement.dataset.observedPushConsentRemoval = 'true';
          }
        });
      }, { key: installationKey, installationId });
      const firstWithdrawal = tabB.waitForResponse(matchesWithdrawal);
      await settingsB.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
      const withdrawal = (await firstWithdrawal).request();
      const withdrawalKey = await withdrawal.headerValue('idempotency-key');
      const admissionWithdrawal = admission.events.filter(({ page, action, body }) =>
        page === tabB && action === 'push/withdraw' && body?.installationId === installationId);
      assert.equal(admissionWithdrawal.length, 1);
      assert.equal(admissionWithdrawal[0].grant.role, 'owner');
      assert.equal(await withdrawal.headerValue('x-timetag-push-permit'), admissionWithdrawal[0].grant.token);
      assert.equal(authorizedRetry.fencedBy, JSON.stringify([installationId, withdrawalKey, false]));
      await settingsB.getByRole('button', { name: 'Enable Web Push', exact: true }).and(tabB.locator(':enabled')).waitFor();
      await tabA.waitForFunction(() => document.documentElement.dataset.observedPushConsentRemoval === 'true');
      assert.deepEqual(commits, ['DELETE'], 'Tab B commits its opt-out before the held PUT reaches the server');
      assert.equal(serverActive, false);
      const browserAfterDisable = await tabB.evaluate(async () => ({
        attempts: window.__timetagPushBrowserFixture.unsubscriptions(),
        endpoint: (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint,
      }));
      assert.ok(browserAfterDisable.attempts > 0, 'Tab B attempts browser unsubscribe');
      assert.equal(browserAfterDisable.endpoint, subscription.endpoint, 'failed unsubscribe leaves the original endpoint installed');

      const lateConflict = tabA.waitForResponse((response) => response.request() === put && response.status() === 412);
      releasePut();
      assert.deepEqual(await (await lateConflict).json(), { error: 'subscription-version-conflict' });
      await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(commits, ['DELETE'], 'the stale PUT never commits and needs no compensating DELETE');
      assert.equal(captures.filter((entry) => entry.path === path && entry.method === 'PUT').length, 2, 'only initial Enable and held Retry occur');
      assert.equal(captures.filter((entry) => entry.path === path && entry.method === 'DELETE').length, 1, 'no duplicate withdrawal occurs');
      assert.equal(serverActive, false, 'the server installation stays withdrawn after the retry settles');
      for (const [tab, settings] of [[tabA, settingsA], [tabB, settingsB]]) {
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(tab.locator(':enabled')).waitFor();
        assert.equal(await settings.getByText(enabledMessage, { exact: true }).count(), 0, 'the conflict never shows active consent');
        assert.equal(await tab.evaluate((key) => localStorage.getItem(key), installationKey), null, 'the conflict never restores shared consent');
      }
      const mutations = captures.filter(({ method }) => ['PUT', 'POST', 'DELETE'].includes(method));
      const subscriptionMutations = mutations.filter(isSubscriptionRequest);
      assert.deepEqual([...new Set(subscriptionMutations.map((entry) => entry.path))], [path], 'all subscription mutations target the original installation');
      assertMutationsBoundTo(account.id, mutations, 'cross-tab withdrawal after late Retry');
      assert.deepEqual(offOrigin, []);
      assert.deepEqual(tabBErrors, []);
    } finally {
      releasePut();
      await tabB.close();
    }
  }, {
    captures,
    browser: browserFixture,
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503' || (responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 412')),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('412 (Precondition Failed)'),
  });
});

test('Disable releases the shared endpoint after the Retry tab closes (without Web Locks)', async () => {
  const prefix = '/api/account/push/subscriptions/';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const browserFixture = { withoutWebLocks: true, unsubscribeSucceeds: true };
  const captures = [];
  const calls = [];
  const enabled = 'Web Push is enabled on this device.';
  let configStatus = 200;
  let reportRetry;
  let releaseRetry;
  const retryStarted = new Promise((resolve) => { reportRetry = resolve; });
  const retryHeld = new Promise((resolve) => { releaseRetry = resolve; });

  await withPage(async (tabA) => {
    const settingsA = await openNotificationSettings(tabA);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settingsA.getByText(enabled, { exact: true }).waitFor();
    const initial = captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));
    assert.equal(initial.length, 1, 'Tab A establishes exactly one confirmed installation');
    const [{ path, body }] = initial;
    assert.match(path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.deepEqual(body, { consent: true, subscription });
    const seed = await tabA.evaluate((key) => sessionStorage.getItem(key), fixtureKey);
    assert.equal(JSON.parse(seed)?.subscription?.endpoint, subscription.endpoint);
    assert.equal(await tabA.evaluate(() => navigator.locks), undefined);

    const url = `${target.origin}${path}`;
    const routeSubscription = (tab) => tab.route(url, async (route) => {
      const request = route.request();
      const method = request.method();
      calls.push({ method, path, accountHeader: await request.headerValue('X-TimeTag-Account') });
      if (method === 'GET') return route.fulfill({ json: {
        state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null,
      } });
      if (method === 'PUT' && tab === tabA) {
        reportRetry(request);
        await retryHeld;
        return; // Tab A and its in-flight browser request have been closed.
      }
      return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    });

    const tabB = await tabA.context().newPage();
    const errors = [];
    tabB.setDefaultTimeout(5_000);
    tabB.on('pageerror', (error) => errors.push(error.message));
    tabB.on('response', (response) => {
      if (response.status() < 400 || new URL(response.url()).pathname === '/favicon.ico') return;
      if (response.url() === url && response.request().method() === 'DELETE' && response.status() === 503) return;
      errors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
    });
    try {
      await tabB.route('**/*', (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.origin === target.origin) return route.fallback();
        errors.push(`off-origin request: ${requestUrl.href}`);
        return route.abort();
      });
      // Chromium shares product consent between the tabs. Seed only B's browser mock
      // with the already-installed subscription because the fixture uses sessionStorage.
      const seedUrl = `${target.origin}/__timetag_test_interrupted_push_retry`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(([key, value]) => sessionStorage.setItem(key, value), [fixtureKey, seed]);
      await tabB.addInitScript(installPushBrowserFixture, browserFixture);
      await installAccountAndPushRoutes(tabB, { captures });
      await routeSubscription(tabB);
      await routeSubscription(tabA);
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      let settingsB = await openNotificationSettings(tabB);
      await settingsB.getByText(enabled, { exact: true }).waitFor();
      assert.equal(await tabB.evaluate(() => navigator.locks), undefined);
      const readBrowser = () => tabB.evaluate(async () => ({
        endpoint: (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.endpoint ?? null,
        attempts: window.__timetagPushBrowserFixture.unsubscriptions(),
        subscriptions: window.__timetagPushBrowserFixture.subscriptions(),
      }));
      const before = await readBrowser();
      assert.deepEqual(before, { endpoint: subscription.endpoint, attempts: 0, subscriptions: 1 });

      configStatus = 503;
      await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
      await settingsA.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      await settingsA.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const retry = await waitForFixtureSignal(retryStarted, 'Tab A versioned Retry PUT reached the held route');
      assert.equal(await retry.headerValue('If-Match'), '"1"');
      assert.deepEqual(retry.postDataJSON(), { consent: true, subscription });
      await tabA.close();

      const deleteFailed = tabB.waitForResponse((response) => response.url() === url
        && response.request().method() === 'DELETE' && response.status() === 503);
      await settingsB.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
      assert.equal(await (await deleteFailed).finished(), null, 'the original installation DELETE fails while the server is unavailable');
      await settingsB.getByRole('button', { name: /^(Enable|Disable) Web Push$/ })
        .and(tabB.locator(':enabled')).waitFor();
      assert.deepEqual(await readBrowser(), { ...before, endpoint: null, attempts: before.attempts + 1 },
        'Disable releases the browser endpoint despite the closed Retry tab and failed DELETE');

      await tabB.reload({ waitUntil: 'networkidle' });
      settingsB = await openNotificationSettings(tabB);
      await settingsB.getByRole('button', { name: /^(Enable|Disable) Web Push$/ }).waitFor();
      assert.equal(await settingsB.getByText(enabled, { exact: true }).count(), 0, 'reload cannot revive withdrawn consent');
      assert.equal((await readBrowser()).endpoint, null, 'reload leaves the shared browser registration without a subscription');
      assert.equal((await readBrowser()).subscriptions, before.subscriptions, 'reload does not subscribe again');
      assert.deepEqual([...captures, ...calls].filter(({ method, path: requestPath }) => requestPath.startsWith(prefix)
        && ['PUT', 'DELETE'].includes(method)).map(({ method, path: requestPath }) => [method, requestPath]),
      [['PUT', path], ['PUT', path], ['DELETE', path]], 'only the explicit Enable, interrupted Retry, and Disable mutate subscriptions');
      assertMutationsBoundTo(account.id, [...initial, ...calls], 'withdrawal after closing the Retry tab');
      assert.deepEqual(errors, []);
    } finally {
      if (!tabA.isClosed()) await tabA.close();
      releaseRetry();
      await tabB.close();
    }
  }, {
    captures,
    browser: browserFixture,
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503',
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('an unsupported response from the previous installation does not revoke a same-endpoint replacement', async () => {
  const captures = [];
  const replacementId = '16b9a7ab-de7b-4c5f-919b-137b935b1d5b';
  const replacementPath = `/api/account/push/subscriptions/${replacementId}`;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    try {
      const firstPut = page.waitForRequest((request) => request.method() === 'PUT'
        && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      const put = await firstPut;
      const previousPath = new URL(put.url()).pathname;
      assert.match(previousPath, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.notEqual(previousPath, replacementPath);
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription });
      const endpoint = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint);
      assert.equal(endpoint, subscription.endpoint, 'the replacement shares the exact live browser endpoint');
      const replacement = {
        accountId: account.id,
        installationId: replacementId,
        consent: true,
        expiresAt: '2035-02-01T00:00:00.000Z',
        fingerprint: createHash('sha256').update(endpoint, 'utf8').digest('hex'),
      };
      const replacementRead = page.waitForResponse((response) => response.url() === `${target.origin}${replacementPath}`
        && response.request().method() === 'GET' && response.status() === 200);
      await page.evaluate((record) => {
        const key = 'timetag-web-push-installation';
        const oldValue = localStorage.getItem(key);
        const newValue = JSON.stringify(record);
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage, url: location.href }));
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, replacement);
      const rejected = page.waitForResponse((response) => response.request() === put && response.status() === 422);
      releasePut();
      const [rejectedResponse, activeResponse] = await Promise.all([rejected, replacementRead]);
      assert.deepEqual(await rejectedResponse.json(), { error: 'unsupported-endpoint' });
      assert.equal((await activeResponse.json()).state, 'active');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      const current = await page.evaluate(async () => ({
        stored: JSON.parse(localStorage.getItem('timetag-web-push-installation')),
        endpoint: (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint,
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      }));
      assert.deepEqual(
        [current.stored?.accountId, current.stored?.installationId, current.stored?.consent, current.stored?.fingerprint],
        [replacement.accountId, replacement.installationId, true, replacement.fingerprint],
        'the rejected old PUT leaves the replacement consent and device identity intact',
      );
      assert.equal(current.endpoint, endpoint, 'the active replacement keeps the existing browser endpoint');
      assert.equal(current.unsubscriptions, 0, 'stale rejection never unsubscribes the replacement endpoint');
      assert.deepEqual(captures.filter(({ method }) => method === 'DELETE'), [], 'stale rejection sends no remote revocation');
    } finally {
      releasePut();
    }
  }, {
    captures,
    initialState: 'active',
    async subscriptionStatus(request) {
      if (request.method() === 'PUT') {
        await heldPut;
        return 422;
      }
      return 204;
    },
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

for (const replacement of [false, true]) {
  const scenario = replacement ? 'with B replacement consent' : 'as guest';
  test(`a delayed first Web Push PUT cannot reactivate an installation after peer sign-out (${scenario})`, async () => {
    const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
    const subscriptionPrefix = '/api/account/push/subscriptions/';
    const captures = [];
    const calls = [];
    const installations = new Map();
    let currentAccount = account;
    let retired = false;
    let releaseFirstPut;
    const heldFirstPut = new Promise((resolve) => { releaseFirstPut = resolve; });

    await withPage(async (page) => {
      await routeFixtureCurrent(page, '**/api/account/current', (route) => route.fulfill({ json: {
        account: currentAccount,
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentAccount !== null },
      } }));
      await installFixtureDeparture(page, account, () => { retired = true; currentAccount = null; });
      await page.route('**/api/account/sync', (route) => {
        const body = route.request().postDataJSON();
        if (body.expectedUid !== accountB.id) return route.fallback();
        assert.equal(currentAccount?.id, accountB.id);
        assert.deepEqual(body.operations, []);
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
          cursor: 'browser-sync-b', changes: [], acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      await page.route(`**${subscriptionPrefix}**`, async (route) => {
        const request = route.request();
        const method = request.method();
        const path = new URL(request.url()).pathname;
        const sessionId = currentAccount?.id ?? null;
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        calls.push({ method, path, sessionId, accountHeader });
        if (!sessionId || accountHeader !== encodeURIComponent(sessionId)) {
          return route.fulfill({ status: 403, json: { error: 'account-mismatch' } });
        }
        const key = `${sessionId}:${path}`;
        const existing = installations.get(key);
        if (method === 'GET') return route.fulfill({ json: existing ?? {
          state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null,
        } });
        if (method === 'DELETE') {
          installations.set(key, { state: 'inactive', subscriptionVersion: (existing?.subscriptionVersion ?? 0) + 1, expiresAt: null, quietUntil: null });
          return route.fulfill({ status: 204 });
        }
        assert.equal(method, 'PUT');
        const active = { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null };
        assert.equal(existing, undefined, 'this fixture accepts only the first PUT for each installation');
        installations.set(key, active);
        // The server committed A's create before sign-out. Only its response is delayed.
        if (sessionId === account.id) await waitForFixtureSignal(heldFirstPut, 'release the signed-out owner’s first PUT', 15_000);
        return route.fulfill({ json: active });
      });

      const readBrowser = () => page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return {
          installation: JSON.parse(localStorage.getItem('timetag-web-push-installation') ?? 'null'),
          endpoint: (await registration?.pushManager.getSubscription())?.endpoint ?? null,
          unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
        };
      });
      const isSubscriptionPut = (request) => request.method() === 'PUT' && new URL(request.url()).pathname.startsWith(subscriptionPrefix);
      const closeSettings = async (settings) => {
        await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
        await settings.waitFor({ state: 'hidden' });
      };
      try {
        let settings = await openNotificationSettings(page);
        const firstPut = page.waitForRequest(isSubscriptionPut);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
        const putA = await firstPut;
        const pathA = new URL(putA.url()).pathname;
        assert.equal(await putA.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.deepEqual(putA.postDataJSON(), { consent: true, subscription });
        assert.equal((await readBrowser()).endpoint, subscription.endpoint);

        await closeSettings(settings);
        // A peer tab ends the shared session while this tab still owns the pending opt-in.
        await retireFixtureSession(page, account);
        const guestSession = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
          && response.status() === 200 && (await response.json()).account === null);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await guestSession;
        await page.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
        let replacementBeforeReceipt;
        let pathB;
        if (replacement) {
          // Another tab authenticates B. The actual Enable action creates B's independent consent.
          currentAccount = accountB;
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          const profile = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
          await profile.click();
          await page.getByRole('menu', { name: 'Account', exact: true }).getByText(accountB.name, { exact: true }).waitFor();
          await page.keyboard.press('Escape');
          settings = await openNotificationSettings(page);
          const secondPut = page.waitForRequest(isSubscriptionPut);
          await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
          const putB = await secondPut;
          pathB = new URL(putB.url()).pathname;
          assert.notEqual(pathB, pathA);
          assert.equal(await putB.headerValue('X-TimeTag-Account'), encodeURIComponent(accountB.id));
          assert.deepEqual(putB.postDataJSON(), { consent: true, subscription });
          await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          replacementBeforeReceipt = await readBrowser();
          assert.equal(replacementBeforeReceipt.installation?.accountId, accountB.id);
          assert.equal(replacementBeforeReceipt.installation?.consent, true);
          assert.equal(replacementBeforeReceipt.endpoint, subscription.endpoint);
        }

        const lateResponse = page.waitForResponse((response) => response.request() === putA);
        releaseFirstPut();
        const accepted = await lateResponse;
        assert.equal(accepted.status(), 200);
        assert.equal((await accepted.json()).state, 'active');
        assert.equal(await accepted.finished(), null);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

        if (replacement) {
          await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          assert.deepEqual(await readBrowser(), replacementBeforeReceipt, 'A’s active response cannot alter B’s consent or unsubscribe its current endpoint');
        } else {
          await page.waitForFunction(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            return !await registration?.pushManager.getSubscription();
          }, undefined, { timeout: 5_000 });
          const guest = await readBrowser();
          assert.equal(guest.unsubscriptions, 1, 'the browser releases the endpoint acquired by A exactly once');
          assert.equal(guest.installation?.consent === true, false, 'the late response never restores active consent');
          settings = await openNotificationSettings(page);
          assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
        }
        assert.deepEqual(calls.filter(({ method }) => method === 'PUT').map(({ path }) => path), replacement ? [pathA, pathB] : [pathA], 'the old response never triggers a new opt-in');
        assert.deepEqual(calls.filter(({ method }) => method === 'DELETE'), [],
          'the retired A response grants neither the guest nor B a remote cleanup continuation');
        assert.equal(retired, true);
        assert.deepEqual(captures.filter(({ method, accountHeader, path }) => method !== 'GET' && accountHeader !== encodeURIComponent(account.id)
          && !(pathB && path === pathB.replace('/subscriptions/', '/focus/') && accountHeader === encodeURIComponent(accountB.id))), [], 'no other Push route performs stale work under the replacement account');
      } finally {
        releaseFirstPut();
      }
    }, {
      captures,
      browser: { permission: 'granted' },
      orchestration: { retired: () => retired },
    });
  });
}

test('a fresh subscribe resolves after peer sign-out and releases the guest endpoint before any PUT', async () => {
  const captures = [];
  let currentStatus = account;
  let retired = false;
  let signalSubscribeStarted;
  let releaseSubscribe;
  const subscribeStarted = new Promise((resolve) => { signalSubscribeStarted = resolve; });
  const heldSubscribe = new Promise((resolve) => { releaseSubscribe = resolve; });
  const subscriptionPuts = () => captures.filter(({ method, path }) => method === 'PUT'
    && path.startsWith('/api/account/push/subscriptions/'));

  await withPage(async (page) => {
    await routeFixtureCurrent(page, '**/api/account/current', (route) => route.fulfill({ json: {
      account: currentStatus,
      capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentStatus !== null },
    } }));
    await installFixtureDeparture(page, account, () => { retired = true; currentStatus = null; });
    await page.exposeFunction('holdBrowserSubscribe', async () => {
      signalSubscribeStarted();
      await waitForFixtureSignal(heldSubscribe, 'release fresh browser subscribe after peer sign-out', 15_000);
    });
    await page.evaluate(async () => {
      const { pushManager } = await navigator.serviceWorker.ready;
      const subscribe = pushManager.subscribe.bind(pushManager);
      pushManager.subscribe = async (options) => {
        await window.holdBrowserSubscribe();
        return subscribe(options);
      };
    });

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await waitForFixtureSignal(subscribeStarted, 'explicit Enable reaches PushManager.subscribe');
      const beforeSignOut = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return [Boolean(registration), await registration?.pushManager.getSubscription()];
      });
      assert.deepEqual(beforeSignOut, [true, null], 'the service worker is registered but the fresh subscription is still pending');
      assert.deepEqual(subscriptionPuts(), [], 'no installation PUT precedes browser subscription');

      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });
      await retireFixtureSession(page, account);
      const guestSession = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
        && response.status() === 200 && (await response.json()).account === null);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await guestSession;
      await page.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      releaseSubscribe();
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.subscriptions() === 1);
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() > 0);
      const guestDevice = await page.evaluate(async () => ({
        installation: JSON.parse(localStorage.getItem('timetag-web-push-installation') ?? 'null'),
        subscription: await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription(),
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      }));
      assert.equal(guestDevice.unsubscriptions, 1, 'the browser releases the late endpoint exactly once');
      assert.equal(guestDevice.subscription, null, 'no endpoint remains attached to the guest browser');
      assert.equal(guestDevice.installation?.consent === true, false, 'the stale Enable does not restore installation consent');
      assert.deepEqual(subscriptionPuts(), [], 'sign-out fences the first installation PUT');
      assert.deepEqual(captures.filter(({ method, path }) => method === 'DELETE' && path.startsWith('/api/account/push/subscriptions/')), []);
      const compensation = fixtureAdmission.get(page.context()).events.filter(({ action, body, grant }) =>
        action === 'push/effect' && body?.action === 'compensate' && grant);
      assert.equal(compensation.length, 1, 'only one native-only departure permit is issued after exact retirement');
    } finally {
      releaseSubscribe();
    }
  }, { captures, browser: { permission: 'granted' }, orchestration: { retired: () => retired } });
});

async function installSharedPushRegistration(page, holdBeforeAcquire = null, newEndpoint = subscription.endpoint, replacementEndpoint, subscriptionFixture = subscription) {
  await page.evaluate(async ({ subscription, holdBeforeAcquire, newEndpoint, replacementEndpoint }) => {
    const registration = await navigator.serviceWorker.ready;
    const key = 'timetag-test-shared-push-endpoint';
    let subscriptions = 0;
    let unsubscriptions = 0;
    window.sharedPushSubscriptions = () => subscriptions;
    window.sharedPushUnsubscriptions = () => unsubscriptions;
    const applicationServerKey = Uint8Array.from(atob(`BA${'A'.repeat(85)}=`), (character) => character.charCodeAt(0)).buffer;
    const readSubscription = () => {
      const endpoint = localStorage.getItem(key);
      if (endpoint === null) return null;
      const value = { ...subscription, endpoint };
      return {
        ...value,
        options: { applicationServerKey },
        toJSON: () => value,
        async unsubscribe() {
          unsubscriptions += 1;
          if (localStorage.getItem(key) === endpoint) localStorage.removeItem(key);
          return true;
        },
      };
    };
    navigator.serviceWorker.getRegistration = async () => registration;
    registration.pushManager.getSubscription = async () => readSubscription();
    registration.pushManager.subscribe = async () => {
      subscriptions += 1;
      if (holdBeforeAcquire === true) await window.holdSharedPushSubscribe();
      if (readSubscription() === null) localStorage.setItem(key, subscriptions > 1 && replacementEndpoint ? replacementEndpoint : newEndpoint);
      const acquired = readSubscription();
      if (holdBeforeAcquire === false) await window.holdSharedPushSubscribe();
      document.documentElement.dataset.sharedPushSubscribeReturned = acquired.endpoint;
      return acquired;
    };
  }, { subscription: subscriptionFixture, holdBeforeAcquire, newEndpoint, replacementEndpoint });
}

test('a late Web Push subscribe preserves the replacement tab endpoint before its first PUT', async () => {
  const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
  const captures = [];
  const browser = { permission: 'granted', withoutWebLocks: true };
  const prefix = '/api/account/push/subscriptions/';
  let currentAccount = account;
  const holds = [false, true].map(() => {
    let entered;
    let release;
    const started = new Promise((resolve) => { entered = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    return { entered, release, started, pending };
  });
  const [heldA, heldB] = holds;
  const installSessionRoute = (tab) => routeFixtureCurrent(tab, '**/api/account/current', (route) => route.fulfill({ json: {
    account: currentAccount,
    capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentAccount !== null },
  } }));
  const enable = (settings) => settings.getByRole('button', { name: 'Enable Web Push', exact: true });
  const readEndpoint = (tab) => tab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration.pushManager.getSubscription())?.endpoint ?? null;
  });
  const puts = () => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('console', (message) => {
      if (message.type() === 'error' && !expectedFixtureAdmissionConsole(message)) peerErrors.push(message.text());
    });
    tabB.on('response', (response) => {
      if (response.status() === 409 && fixtureAdmissionConflicts.has(response.request())) return;
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    try {
      await tabB.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === target.origin) return route.fallback();
        peerErrors.push(`off-origin request: ${route.request().url()}`);
        return route.abort();
      });
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, { captures, orchestration: { preservePeerEndpoint: true } });
      await installSessionRoute(tabA);
      await installSessionRoute(tabB);
      await installFixtureDeparture(tabB, account, () => { currentAccount = null; });
      await tabB.route('**/api/account/sync', (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        if (body.expectedUid !== accountB.id) return route.fallback();
        assert.equal(currentAccount?.id, accountB.id);
        assert.deepEqual(body.operations, []);
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
          cursor: 'browser-sync-b', changes: [], acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      for (const [tab, hold] of [[tabA, heldA], [tabB, heldB]]) {
        await tab.exposeFunction('holdSharedPushSubscribe', async () => {
          hold.entered();
          await waitForFixtureSignal(hold.pending, 'release shared browser subscribe', 15_000);
        });
        await installSharedPushRegistration(tab, hold === heldA);
        assert.equal(await tab.evaluate(() => navigator.locks), undefined);
      }

      const settingsA = await openNotificationSettings(tabA);
      await enable(settingsA).click();
      await waitForFixtureSignal(heldA.started, 'A reaches subscribe before creating an endpoint');
      assert.equal(await readEndpoint(tabB), null, 'A has not yet created an endpoint on the shared registration');
      await settingsA.getByRole('button', { name: 'Close settings', exact: true }).click();
      await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
      await tabB.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      for (const tab of [tabB, tabA]) {
        await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
        await tab.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      }

      currentAccount = accountB;
      await tabB.evaluate(() => window.dispatchEvent(new Event('focus')));
      await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
      await tabB.getByRole('menu', { name: 'Account', exact: true }).getByText(accountB.name, { exact: true }).waitFor();
      await tabB.keyboard.press('Escape');
      const settingsB = await openNotificationSettings(tabB);
      assert.equal(await readEndpoint(tabB), null, 'B starts a fresh opt-in against an empty registration');
      await enable(settingsB).click();
      await waitForFixtureSignal(heldB.started, 'B acquires the endpoint while its subscribe result is still held');
      assert.equal(await readEndpoint(tabA), subscription.endpoint, 'both tabs see the endpoint acquired by B');
      assert.deepEqual(await tabB.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:'))), []);
      assert.deepEqual(puts(), [], 'neither account has sent its first PUT');

      const admission = fixtureAdmission.get(tabA.context());
      const acquisitions = admission.events.filter(({ page, action, body }) =>
        page === tabA && action === 'push/effect' && body?.action === 'begin' && body.kind === 'subscribe');
      assert.equal(acquisitions.length, 1, 'A holds one independently observed subscribe segment');
      const aTerminal = nextFixtureResponse(tabA, '/admission/push/effect', 'POST', (response) => {
        const body = response.request().postDataJSON();
        return body?.action === 'terminal' && body.segment === acquisitions[0].body.segment;
      });
      heldA.release();
      await tabA.waitForFunction(() => Boolean(document.documentElement.dataset.sharedPushSubscribeReturned));
      const terminal = await aTerminal;
      assert.equal(terminal.status(), 204);
      assert.equal(await terminal.finished(), null);
      await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await readEndpoint(tabB), subscription.endpoint, 'A must leave B’s endpoint live before B finishes opting in');
      assert.equal(await tabA.evaluate(() => window.sharedPushUnsubscriptions()), 0);
      assert.deepEqual(puts(), []);

      heldB.release();
      await settingsB.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      assert.equal(await readEndpoint(tabA), subscription.endpoint, 'B’s active status matches the live shared endpoint');
      assert.equal(await readEndpoint(tabB), subscription.endpoint);
      assert.equal(puts().length, 1);
      assert.match(puts()[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.equal(puts()[0].accountHeader, encodeURIComponent(accountB.id));
      assert.deepEqual(puts()[0].body, { consent: true, subscription });
      assertMutationsBoundTo(accountB.id, captures, 'replacement opt-in');
      assert.deepEqual(peerErrors, []);
    } finally {
      heldA.release();
      heldB.release();
      await tabB.close();
    }
  }, { captures, browser, orchestration: { preservePeerEndpoint: true } });
});

test('a Web Push Enable delayed before worker readiness cannot steal a peer first PUT', () => runWorkerReadinessRace());

const replacementPushAccount = {
  ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test',
};

test('a Web Push Enable delayed before worker readiness cannot steal a peer first PUT after shared account replacement', () =>
  runWorkerReadinessRace(replacementPushAccount));

test('a fresh same-account sign-in lets the formerly stale tab Enable Web Push without a reload', () =>
  runWorkerReadinessRace(replacementPushAccount, { signBackIn: true }));

test('a delayed positive Enable account check cannot revoke existing consent after peer sign-in', () =>
  runPeerSignInPushRace());

for (const withoutWebLocks of [false, true]) {
  const mode = withoutWebLocks ? 'without Web Locks' : 'with Web Locks';
  test(`Enable during peer sign-in preserves existing consent before the sign-in UI receives completion (${mode})`, () =>
    runPeerSignInPushRace({ duringSignIn: true, withoutWebLocks }));

  test(`a failed peer sign-in leaves existing Web Push consent available for a fresh explicit Retry (${mode})`, () =>
    runPeerSignInPushRace({ failedSignIn: true, withoutWebLocks }));
}

test('Enable stays fenced after a second peer sign-in fails while the first remains pending', () =>
  runPeerSignInPushRace({ duringSignIn: true, overlappingFailure: true }));

test('Enable during a pending peer sign-in preserves consent at full storage and can retry after recovery', () =>
  runPeerSignInPushRace({ duringSignIn: true, failedSignIn: true, storageFull: true }));

test('Enable during a pending peer sign-in preserves consent when storage recovers before sign-in finishes', () =>
  runPeerSignInPushRace({ duringSignIn: true, failedSignIn: true, storageFull: true, storageRecoversWhilePending: true }));

test('Enable remains fenced when IndexedDB and localStorage recover during held peer sign-in', () =>
  runPeerSignInPushRace({ duringSignIn: true, storageFull: true, storageRecoversWhilePending: true,
    indexedDbRecoversWhilePending: true, successfulSignInAtFullStorage: true }));

async function runPeerSignInPushRace({
  duringSignIn = false, failedSignIn = false, withoutWebLocks = true, overlappingFailure = false, storageFull = false,
  storageRecoversWhilePending = false, successfulSignInAtFullStorage = false, indexedDbRecoversWhilePending = false,
} = {}) {
  const browser = { permission: 'granted', withoutWebLocks };
  const prefix = '/api/account/push/subscriptions/';
  const currentUrl = new URL('/api/account/current', baseUrl).href;
  const loginUrl = new URL('/api/account/login', baseUrl).href;
  const originalGeneration = 'a'.repeat(64);
  const returningGeneration = 'c'.repeat(64);
  const password = 'TimeTag synthetic account only';
  const capturesA = [];
  const capturesB = [];
  const subscriptionRecords = new Map();
  const subscriptionMutations = (captures) => captures.filter(({ path, method }) => path.startsWith(prefix) && method !== 'GET');
  const enable = (settings) => settings.getByRole('button', { name: 'Enable Web Push', exact: true });
  const enabled = (settings) => settings.getByText('Web Push is enabled on this device.', { exact: true });
  const readConsent = (tab) => tab.evaluate(() => Object.keys(localStorage)
    .filter((key) => key === 'timetag-web-push-installation' || key === 'timetag-web-push-cleanup'
      || key.startsWith('timetag-web-push-pending:'))
    .sort().map((key) => [key, localStorage.getItem(key)]));
  const readEndpoint = (tab) => tab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return [(await registration.pushManager.getSubscription())?.endpoint ?? null, window.sharedPushUnsubscriptions()];
  });
  const browserEffects = (tab) => tab.evaluate(() => ({
    permissions: window.__timetagPushBrowserFixture.permissionRequests(),
    registrations: window.__timetagPushBrowserFixture.registrations(),
    subscriptions: window.sharedPushSubscriptions(),
    unsubscriptions: window.sharedPushUnsubscriptions(),
  }));
  const currentProfile = (owner, generation) => ({
    ...(generation && { headers: { 'x-timetag-session-generation': generation } }),
    json: { account: owner, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: owner !== null } },
  });
  let reportCheck;
  let releaseCheck;
  const checkStarted = new Promise((resolve) => { reportCheck = resolve; });
  const checkHeld = new Promise((resolve) => { releaseCheck = resolve; });
  let observeEnable = false;
  let heldRequest;
  let signIns = 0;
  let signedInB = false;
  let warmingStorage = storageFull;
  let reportLogin;
  let releaseLogin;
  const loginStarted = new Promise((resolve) => { reportLogin = resolve; });
  const loginHeld = new Promise((resolve) => { releaseLogin = resolve; });
  let configStatusB = 200;
  const installationId = '2a6a0d20-e2b7-48dd-96a7-6d2129602dcc';
  const subscriptionPath = `${prefix}${installationId}`;
  const existingConsent = {
    accountId: replacementPushAccount.id, installationId, consent: true,
    fingerprint: createHash('sha256').update(subscription.endpoint).digest('hex'),
    expiresAt: '2035-02-01T00:00:00.000Z', subscriptionVersion: 1,
  };
  const staleSubscriptionRejections = [];
  const staleConsoleErrors = [];

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    let freshProfile;
    let login;
    let tabC;
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    const expectedPeerConsole = [];
    const expectedPeerHttp = [];
    tabB.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (failedSignIn && message.text() === 'Failed to load resource: the server responded with a status of 401 (Unauthorized)') {
        expectedPeerConsole.push(401);
      } else if ((duringSignIn || failedSignIn) && message.text() === 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)') {
        expectedPeerConsole.push(503);
      } else peerErrors.push(message.text());
    });
    tabB.on('requestfailed', (request) => peerErrors.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText}`));
    tabB.on('response', (response) => {
      if (failedSignIn && response.url() === loginUrl && response.request().method() === 'POST' && response.status() === 401) {
        expectedPeerHttp.push(401);
      } else if ((duringSignIn || failedSignIn) && response.url() === new URL('/api/account/push/config', baseUrl).href
        && response.request().method() === 'GET' && response.status() === 503) {
        expectedPeerHttp.push(503);
      } else if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    try {
      await blockUninterceptedRequests(tabB);
      await tabB.addInitScript(installPushBrowserFixture, browser);
      if (duringSignIn && !storageFull) {
        // The browser receives the HTTP result, but app code cannot consume it until released.
        await tabB.addInitScript((url) => {
          const fetchFromBrowser = window.fetch.bind(window);
          const completion = new Promise((resolve) => { window.releaseTestLoginCompletion = resolve; });
          window.fetch = async (input, options) => {
            const response = await fetchFromBrowser(input, options);
            if (response.url === url && options?.method === 'POST') {
              document.documentElement.dataset.testLoginReceived = String(response.status);
              await completion;
            }
            return response;
          };
        }, loginUrl);
      }
      await installAccountAndPushRoutes(tabB, { captures: capturesB, subscriptionRecords, configStatus: () => configStatusB });
      await routeFixtureCurrent(tabB, currentUrl, (route) => route.fulfill(signedInB
        ? (warmingStorage ? currentProfile(account, originalGeneration) : currentProfile(replacementPushAccount, returningGeneration))
        : currentProfile(null, null)));
      await tabB.route('**/api/account/sync', async (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        assert.equal(request.method(), 'POST');
        const owner = warmingStorage ? account : replacementPushAccount;
        assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(owner.id));
        assert.equal(body.expectedUid, owner.id);
        assert.deepEqual(body.operations, []);
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, deviceId: body.deviceId, expectedUid: body.expectedUid,
          cursor: 'browser-sync-existing-owner', changes: [], acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      await routeFixtureLogin(tabB, loginUrl, () => warmingStorage ? originalGeneration : returningGeneration, async (route) => {
        const request = route.request();
        assert.equal(request.method(), 'POST');
        assert.equal(signedInB, false);
        assert.deepEqual(request.postDataJSON(), { email: warmingStorage ? account.email : replacementPushAccount.email, password });
        if (warmingStorage) {
          signedInB = true;
          return route.fulfill({ status: 204 });
        }
        if (!duringSignIn && !failedSignIn) assert.ok(heldRequest, 'B submits sign-in after A has reached the held account check');
        signIns += 1;
        if (duringSignIn && (!storageFull || signIns === 1)) {
          reportLogin(request);
          await waitForFixtureSignal(loginHeld, 'release B’s pending sign-in response', 15_000);
        }
        if (failedSignIn && signIns === 1) return route.fulfill({ status: 401, json: { error: 'invalid-credentials' } });
        signedInB = true;
        return route.fulfill({ status: 204 });
      });
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      await installSharedPushRegistration(tabB);
      for (const tab of [tabA, tabB]) {
        assert.equal(await tab.evaluate(() => Boolean(navigator.locks)), !withoutWebLocks);
      }
      const guestProfile = tabB.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true });
      const dialog = tabB.getByRole('dialog', { name: 'TimeTag account', exact: true });
      const fillSignIn = async () => {
        await guestProfile.click();
        await dialog.getByLabel('Email', { exact: true }).fill(warmingStorage ? account.email : replacementPushAccount.email);
        await dialog.getByLabel('Password', { exact: true }).fill(password);
      };
      const submit = dialog.getByRole('button', { name: 'Sign in', exact: true }).last();
      const loginResponse = () => tabB.waitForResponse((response) => response.url() === loginUrl && response.request().method() === 'POST');
      if (storageFull) {
        // A normal prior sign-in allocates browser state before the shared origin runs out of space.
        await fillSignIn();
        login = loginResponse();
        const syncUrl = new URL('/api/account/sync', baseUrl).href;
        // The dialog can close while this initial account sync is still in flight.
        const warmSync = tabB.waitForEvent('requestfinished', (request) => request.url() === syncUrl
          && request.method() === 'POST' && request.postDataJSON()?.expectedUid === account.id);
        const [completedSync] = await Promise.all([
          warmSync,
          login.then((response) => assert.equal(response.status(), 204)),
          submit.click(),
        ]);
        assert.equal((await completedSync.response())?.status(), 200, 'the warm account sync completes before reload');
        await dialog.waitFor({ state: 'hidden' });
        warmingStorage = false;
        signedInB = false;
        await tabB.reload({ waitUntil: 'networkidle' });
        await installSharedPushRegistration(tabB);
        await tabA.reload({ waitUntil: 'networkidle' });
      }
      await fillSignIn();

      const capturesC = [];
      let secondCredentials;
      if (overlappingFailure) {
        // Hydrate the second guest document before seeding the shared subscription.
        tabC = await tabA.context().newPage();
        tabC.setDefaultTimeout(5_000);
        await blockUninterceptedRequests(tabC);
        await tabC.addInitScript(installPushBrowserFixture, browser);
        await installAccountAndPushRoutes(tabC, { signedIn: false, captures: capturesC });
        await routeFixtureLogin(tabC, loginUrl, () => returningGeneration, async (route) => {
          const request = route.request();
          assert.equal(request.method(), 'POST');
          assert.deepEqual(request.postDataJSON(), { email: replacementPushAccount.email, password });
          assert.equal(signedInB, false, 'C’s rejection precedes B’s held success');
          await route.fulfill({ status: 401, json: { error: 'invalid-credentials' } });
        });
        await tabC.goto(baseUrl, { waitUntil: 'networkidle' });
        await installSharedPushRegistration(tabC);
        await tabC.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true }).click();
        secondCredentials = tabC.getByRole('dialog', { name: 'TimeTag account', exact: true });
        await secondCredentials.getByLabel('Email', { exact: true }).fill(replacementPushAccount.email);
        await secondCredentials.getByLabel('Password', { exact: true }).fill(password);
      }

      await tabA.bringToFront();
      await installSharedPushRegistration(tabA, null, 'https://push.invalid/subscription/stale-account-a');
      const settingsA = await openNotificationSettings(tabA);
      // Both app documents are hydrated. Seed the already confirmed consent and
      // its matching browser/server subscription without another Enable action.
      subscriptionRecords.set(subscriptionPath, { state: 'active', version: 1 });
      await tabB.evaluate(({ consent, endpoint }) => {
        localStorage.setItem('timetag-test-shared-push-endpoint', endpoint);
        localStorage.setItem('timetag-web-push-installation', JSON.stringify(consent));
      }, { consent: existingConsent, endpoint: subscription.endpoint });
      const consentBefore = await readConsent(tabA);
      const recordsBefore = structuredClone([...subscriptionRecords]);
      const registrationsBefore = await tabA.evaluate(() => window.__timetagPushBrowserFixture.registrations());
      assert.deepEqual(consentBefore, [['timetag-web-push-installation', JSON.stringify(existingConsent)]]);
      assert.deepEqual(await readEndpoint(tabA), [subscription.endpoint, 0]);
      const readBothBrowserEffects = () => Promise.all([browserEffects(tabA), browserEffects(tabB)]);
      const browserEffectsBefore = indexedDbRecoversWhilePending ? await readBothBrowserEffects() : null;
      if (indexedDbRecoversWhilePending) {
        assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
        assert.deepEqual(browserEffectsBefore.map(({ permissions, subscriptions, unsubscriptions }) =>
          [permissions, subscriptions, unsubscriptions]), [[0, 0, 0], [0, 0, 0]]);
        assert.deepEqual(recordsBefore, [[subscriptionPath, { state: 'active', version: 1 }]]);
      }
      const watchProfileResponse = () => {
        freshProfile = tabB.waitForResponse((response) => response.url() === currentUrl && response.request().method() === 'GET');
        freshProfile.catch(() => {});
      };
      const finishSignIn = async () => {
        const signedIn = await freshProfile;
        assert.equal(signedIn.status(), 200);
        assert.equal((await signedIn.json()).account.id, replacementPushAccount.id);
        assert.equal(await signedIn.headerValue('x-timetag-session-generation'), returningGeneration);
        assert.equal(await signedIn.finished(), null);
        await dialog.waitFor({ state: 'hidden' });
        const returningSettings = await openNotificationSettings(tabB);
        await enabled(returningSettings).waitFor();
        await returningSettings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
        return returningSettings;
      };
      const retryUnderCurrentOwner = async (returningSettings) => {
        // Reuse the ordinary unavailable → explicit Retry path for the same installation.
        configStatusB = 503;
        await tabB.evaluate(() => window.dispatchEvent(new Event('online')));
        await returningSettings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
        configStatusB = 200;
        const put = tabB.waitForResponse((response) => response.url() === new URL(subscriptionPath, baseUrl).href
          && response.request().method() === 'PUT');
        await returningSettings.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
        const renewed = await put;
        assert.equal(renewed.status(), 200);
        assert.equal(await renewed.finished(), null);
        await enabled(returningSettings).waitFor();
        assert.deepEqual(subscriptionMutations(capturesB).map(({ method, path, accountHeader, body }) => ({ method, path, accountHeader, body })), [{
          method: 'PUT', path: subscriptionPath, accountHeader: encodeURIComponent(replacementPushAccount.id),
          body: { consent: true, subscription },
        }]);
        assert.deepEqual([...subscriptionRecords], [[subscriptionPath, { state: 'active', version: 2 }]]);
        const [[key, payload]] = await readConsent(tabB);
        assert.equal(key, 'timetag-web-push-installation');
        assert.deepEqual(JSON.parse(payload), { ...existingConsent, subscriptionVersion: 2 });
        assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
        assert.deepEqual(peerErrors, []);
        assert.deepEqual(expectedPeerHttp, failedSignIn ? [401, 503] : [503]);
        assert.deepEqual(expectedPeerConsole, expectedPeerHttp);
      };
      if (failedSignIn && !storageFull) {
        login = loginResponse();
        await submit.click();
        assert.equal((await login).status(), 401);
        await dialog.getByText('Sign in failed.', { exact: true }).waitFor();
        assert.deepEqual(await readConsent(tabB), consentBefore);
        assert.deepEqual(await readEndpoint(tabA), [subscription.endpoint, 0]);
        assert.deepEqual([...subscriptionRecords], recordsBefore);
        assert.deepEqual(subscriptionMutations(capturesB), []);
        await dialog.getByLabel('Password', { exact: true }).fill(password);
        login = loginResponse();
        watchProfileResponse();
        await submit.click();
        assert.equal((await login).status(), 204);
        const returningSettings = await finishSignIn();
        assert.equal(signIns, 2);
        assert.deepEqual(subscriptionMutations(capturesA), []);
        assert.deepEqual(subscriptionMutations(capturesB), [], 'sign-in retry does not renew consent');
        await retryUnderCurrentOwner(returningSettings);
        return;
      }
      await enable(settingsA).evaluate((button) => button.addEventListener('click', (event) => {
        document.documentElement.dataset.staleEnableClicked = String(event.isTrusted);
      }, { once: true }));
      await routeFixtureCurrent(tabA, currentUrl, async (route) => {
        const request = route.request();
        assert.equal(request.method(), 'GET');
        assert.equal(request.postData(), null);
        if (observeEnable && !heldRequest) {
          assert.equal(await request.headerValue('X-TimeTag-Session-Contract'), '1');
          assert.equal(signedInB, false, 'the held positive check belongs to the session before B signs in');
          heldRequest = request;
          reportCheck(request);
          await waitForFixtureSignal(checkHeld, 'release A’s pre-sign-in positive account check', 15_000);
          return route.fulfill(currentProfile(account, originalGeneration));
        }
        return route.fulfill(signedInB ? currentProfile(replacementPushAccount, returningGeneration) : currentProfile(account, originalGeneration));
      });
      const assertNewStorageKeyRejected = async (tab, message) => {
        const probe = await tab.evaluate(() => {
          const key = 'timetag-test-quota-probe-new';
          try {
            let failedWrite;
            try { localStorage.setItem(key, 'probe'); }
            catch (error) { failedWrite = error.name; }
            return [failedWrite, localStorage.getItem(key)];
          } finally {
            localStorage.removeItem(key);
          }
        });
        assert.deepEqual(probe, ['QuotaExceededError', null], message);
      };
      if (storageFull) {
        for (const tab of [tabA, tabB]) {
          const probe = await tab.evaluate(() => {
            const key = 'timetag-test-quota-probe';
            localStorage.setItem(key, 'a');
            const { setItem } = Storage.prototype;
            Storage.prototype.setItem = function (name, value) {
              const previous = this.getItem(name);
              if (this === localStorage && (previous === null || String(value).length > previous.length)) {
                throw new DOMException('fixture local storage is full', 'QuotaExceededError');
              }
              setItem.call(this, name, value);
            };
            window.restoreTestStorage = () => { Storage.prototype.setItem = setItem; };
            try {
              localStorage.setItem(key, 'b');
              let failedWrite;
              try { localStorage.setItem(`${key}-new`, 'c'); }
              catch (error) { failedWrite = error.name; }
              return [localStorage.getItem(key), failedWrite, localStorage.getItem(`${key}-new`)];
            } finally {
              localStorage.removeItem(key);
              localStorage.removeItem(`${key}-new`);
            }
          });
          assert.deepEqual(probe, ['b', 'QuotaExceededError', null], 'full storage allows same-size updates and rejects new keys');
          if (indexedDbRecoversWhilePending) {
            const probe = await tab.evaluate(async () => {
              const descriptor = Object.getOwnPropertyDescriptor(window, 'indexedDB');
              const readable = Array.isArray(await indexedDB.databases());
              Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined });
              window.restoreTestIndexedDb = () => {
                if (descriptor) Object.defineProperty(window, 'indexedDB', descriptor);
                else delete window.indexedDB;
              };
              return [readable, typeof window.indexedDB, typeof navigator.locks?.request];
            });
            assert.deepEqual(probe, [true, 'undefined', 'undefined'], 'each tab loses IndexedDB and lacks Web Locks before the login');
          }
        }
      }
      if (duringSignIn) {
        login = loginResponse();
        await submit.click();
        await waitForFixtureSignal(loginStarted, 'B starts signing in before A clicks Enable');
        await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
        if (storageRecoversWhilePending || successfulSignInAtFullStorage) {
          for (const tab of [tabA, tabB]) {
            await assertNewStorageKeyRejected(tab, 'new localStorage keys are rejected while B’s login response is held');
          }
        }
        if (storageRecoversWhilePending) {
          for (const tab of [tabA, tabB]) {
            const probe = await tab.evaluate(() => {
              window.restoreTestStorage();
              const key = 'timetag-test-quota-probe-recovered';
              localStorage.setItem(key, 'available');
              try { return localStorage.getItem(key); }
              finally { localStorage.removeItem(key); }
            });
            assert.equal(probe, 'available', 'storage can allocate new entries while B is still signing in');
            if (indexedDbRecoversWhilePending) {
              const probe = await tab.evaluate(async () => {
                const unavailableWhileHeld = typeof indexedDB;
                window.restoreTestIndexedDb();
                return [unavailableWhileHeld, Array.isArray(await indexedDB.databases()), typeof navigator.locks?.request];
              });
              assert.deepEqual(probe, ['undefined', true, 'undefined'], 'IndexedDB is restored while the peer login response is still held and Web Locks remain absent');
            }
          }
          if (indexedDbRecoversWhilePending) {
            assert.equal(signIns, 1, 'the account POST was admitted during the combined outage');
            assert.equal(signedInB, false, 'the route has not completed the held account POST');
            await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
          }
        }
        if (overlappingFailure) {
          const rejected = tabC.waitForResponse((response) => response.url() === loginUrl && response.request().method() === 'POST');
          rejected.catch(() => {});
          await secondCredentials.getByRole('button', { name: 'Sign in', exact: true }).last().click();
          assert.equal((await rejected).status(), 401);
          await secondCredentials.getByText('Sign in failed.', { exact: true }).waitFor();
          assert.deepEqual(subscriptionMutations(capturesC), []);
          assert.deepEqual(await readConsent(tabC), consentBefore);
          await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
        }
        await tabA.bringToFront();
      }
      await enable(settingsA).click({ trial: true });
      observeEnable = true;
      await enable(settingsA).click();
      const settledA = settingsA.getByRole('button', { name: /^(Enable|Retry|Disable) Web Push$/ }).and(tabA.locator(':enabled'));
      const retryable = settingsA.getByRole('button', { name: 'Retry Web Push', exact: true }).and(tabA.locator(':enabled'))
        .or(settingsA.getByText(/^(Web Push could not be enabled\. Try again\.|Web Push is temporarily unavailable\. Try again later\.)$/));
      const check = await (duringSignIn
        ? Promise.race([checkStarted, retryable.first().waitFor().then(() => null)])
        : waitForFixtureSignal(checkStarted, 'the explicit Enable makes its account check'));
      if (check) assert.equal(await settledA.count(), 0, 'the explicit Enable remains pending');
      assert.equal(await tabA.locator('html').getAttribute('data-stale-enable-clicked'), 'true');
      if (storageFull) {
        releaseCheck();
        if (check) {
          const checkedProfile = await check.response();
          assert.equal(checkedProfile?.status(), 200);
          assert.equal((await checkedProfile.json()).account.id, account.id);
          assert.equal(await checkedProfile.finished(), null);
        }
        await settledA.first().waitFor();
        await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
        if (indexedDbRecoversWhilePending) {
          assert.equal(signedInB, false, 'B remains held through the stale Enable result');
        }
        assert.deepEqual({
          consent: await readConsent(tabA),
          browserA: await readEndpoint(tabA),
          browserB: await readEndpoint(tabB),
          registrationsA: await tabA.evaluate(() => window.__timetagPushBrowserFixture.registrations()),
          acquiredA: await tabA.locator('html').getAttribute('data-shared-push-subscribe-returned'),
          records: [...subscriptionRecords],
          mutationsA: subscriptionMutations(capturesA),
          mutationsB: subscriptionMutations(capturesB),
          ...(indexedDbRecoversWhilePending && { browserEffects: await readBothBrowserEffects() }),
        }, {
          consent: consentBefore,
          browserA: [subscription.endpoint, 0],
          browserB: [subscription.endpoint, 0],
          registrationsA: registrationsBefore,
          acquiredA: null,
          records: recordsBefore,
          mutationsA: [],
          mutationsB: [],
          ...(indexedDbRecoversWhilePending && { browserEffects: browserEffectsBefore }),
        }, 'while sign-in remains pending, another Enable leaves the current device unchanged');
        assert.equal(await enabled(settingsA).count(), 0, 'A never presents B’s device consent as its own');
        await retryable.first().waitFor();
        if (successfulSignInAtFullStorage) {
          watchProfileResponse();
          releaseLogin();
          assert.equal((await login).status(), 204);
          const returningSettings = await finishSignIn();
          assert.equal(signIns, 1, indexedDbRecoversWhilePending ? 'B completes its one held sign-in after recovery'
            : 'B completes sign-in without restoring storage or resubmitting credentials');
          assert.deepEqual(await readConsent(tabB), consentBefore);
          assert.deepEqual(await readEndpoint(tabA), [subscription.endpoint, 0]);
          assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
          assert.equal(await tabA.locator('html').getAttribute('data-shared-push-subscribe-returned'), null);
          assert.deepEqual([...subscriptionRecords], recordsBefore);
          assert.deepEqual(subscriptionMutations([...capturesA, ...capturesB]), [], 'A’s stale Enable does not run after B signs in');
          for (const tab of [tabA, tabB]) {
            if (!indexedDbRecoversWhilePending) await assertNewStorageKeyRejected(tab, 'the origin remains full through the successful account result');
            await tab.evaluate(() => window.restoreTestStorage());
          }
          if (indexedDbRecoversWhilePending) assert.deepEqual(await readBothBrowserEffects(), browserEffectsBefore);
          await retryUnderCurrentOwner(returningSettings);
          if (indexedDbRecoversWhilePending) assert.deepEqual(await readBothBrowserEffects(), browserEffectsBefore,
            'the explicit Retry reuses the confirmed browser endpoint without permission, registration or replacement effects');
          return;
        }
        releaseLogin();
        assert.equal((await login).status(), 401);
        await dialog.getByText('Sign in failed.', { exact: true }).waitFor();
        assert.deepEqual(await readConsent(tabB), consentBefore);
        assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
        assert.deepEqual([...subscriptionRecords], recordsBefore);
        assert.deepEqual(subscriptionMutations(capturesB), []);
        for (const tab of [tabA, tabB]) await tab.evaluate(() => window.restoreTestStorage());
        await dialog.getByLabel('Password', { exact: true }).fill(password);
        login = loginResponse();
        watchProfileResponse();
        await submit.click();
        assert.equal((await login).status(), 204);
        const returningSettings = await finishSignIn();
        assert.equal(signIns, 2);
        assert.deepEqual(subscriptionMutations(capturesA), [], 'peer sign-in completion does not renew consent from A');
        assert.deepEqual(subscriptionMutations(capturesB), [], 'signing in again does not renew consent');
        assert.deepEqual(await readConsent(tabB), consentBefore);
        assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
        await retryUnderCurrentOwner(returningSettings);
        return;
      }
      assert.deepEqual(await readConsent(tabA), consentBefore);
      assert.deepEqual(await readEndpoint(tabA), [subscription.endpoint, 0]);

      if (duringSignIn) releaseLogin();
      else {
        login = loginResponse();
        watchProfileResponse();
        await submit.click();
      }
      assert.equal((await login).status(), 204);
      if (duringSignIn) {
        await tabB.locator('html[data-test-login-received="204"]').waitFor();
        await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
      } else await finishSignIn();
      assert.equal(signIns, 1);
      assert.deepEqual(subscriptionMutations(capturesB), [], 'normal sign-in does not request new device consent');
      assert.deepEqual(await readConsent(tabB), consentBefore);
      assert.deepEqual(await readEndpoint(tabB), [subscription.endpoint, 0]);
      if (check) assert.equal(await settledA.count(), 0, 'A has yet to settle after the browser receives B’s sign-in');

      releaseCheck();
      if (check) {
        const staleProfile = await check.response();
        assert.equal(staleProfile?.status(), 200);
        assert.equal((await staleProfile.json()).account.id, account.id);
        assert.equal(await staleProfile.headerValue('x-timetag-session-generation'), originalGeneration);
        assert.equal(await staleProfile.finished(), null);
      }
      await settledA.first().waitFor();
      if (duringSignIn) await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
      assert.deepEqual(peerErrors, []);
      const observed = {
        consentUnchanged: JSON.stringify(await readConsent(tabB)) === JSON.stringify(consentBefore),
        browserA: await readEndpoint(tabA),
        browserB: await readEndpoint(tabB),
        serverUnchanged: JSON.stringify([...subscriptionRecords]) === JSON.stringify(recordsBefore),
        mutationsA: subscriptionMutations(capturesA).map(({ path, method, accountHeader }) => ({ path, method, accountHeader })),
        mutationsB: subscriptionMutations(capturesB).length,
        staleSubscriptionRejections,
        staleConsoleErrors,
      };
      assert.deepEqual(observed, {
        consentUnchanged: true,
        browserA: [subscription.endpoint, 0],
        browserB: [subscription.endpoint, 0],
        serverUnchanged: true,
        mutationsA: [],
        mutationsB: 0,
        staleSubscriptionRejections: [],
        staleConsoleErrors: [],
      }, 'the stale Enable leaves B’s already confirmed subscription and consent intact after the browser receives normal sign-in');
      if (duringSignIn) {
        assert.equal(await enabled(settingsA).count(), 0, 'A never presents B’s subscription as enabled for A');
        await retryable.first().waitFor();
        watchProfileResponse();
        await tabB.evaluate(() => window.releaseTestLoginCompletion());
        await retryUnderCurrentOwner(await finishSignIn());
      }
    } finally {
      releaseCheck();
      releaseLogin();
      login?.catch(() => {});
      if (duringSignIn) await tabB.evaluate(() => window.releaseTestLoginCompletion?.()).catch(() => {});
      if (storageFull) {
        for (const tab of [tabA, tabB]) await tab.evaluate(() => {
          window.restoreTestStorage?.();
          window.restoreTestIndexedDb?.();
        }).catch(() => {});
      }
      await tabC?.close();
      await tabB.close();
    }
  }, {
    browser, onlyFixtureRequests: true, captures: capturesA, sessionGeneration: originalGeneration, subscriptionRecords,
    orchestration: { preventPush: () => observeEnable && (signedInB || (duringSignIn && signIns === 1 && !failedSignIn)) },
    subscriptionStatus: (request) => request.method() === 'PUT' && signedInB ? 403 : 200,
    allowHttpError: ({ responseLabel, url }) => {
      if (responseLabel !== `PUT ${new URL(url).pathname} 403` || !new URL(url).pathname.startsWith(prefix)) return false;
      staleSubscriptionRejections.push(responseLabel);
      return true;
    },
    allowConsoleError: (message) => {
      if (message !== 'Failed to load resource: the server responded with a status of 403 (Forbidden)') return false;
      staleConsoleErrors.push(message);
      return true;
    },
  });
}

test('Enable during held successful peer sign-in preserves consent at persistent full storage without Web Locks', () =>
  runPeerSignInPushRace({ duringSignIn: true, storageFull: true, successfulSignInAtFullStorage: true }));

for (const operation of ['subscribe', 'unsubscribe']) {
  const scenario = operation === 'subscribe' ? 'first consent' : 'replacement Enable';
  test(`a held browser ${operation} during ${scenario} cannot mutate the device after peer sign-in commits (without Web Locks)`, () =>
    runHeldBrowserMutationAndPeerSignIn(operation));
}

test('a pending peer sign-in blocks withdrawal until it settles (without Web Locks)', () =>
  runHeldBrowserMutationAndPeerSignIn('pending-withdrawal'));

test('pagehide aborts a pending peer sign-in and permits a fresh explicit opt-in (without Web Locks)', () =>
  runHeldBrowserMutationAndPeerSignIn('pagehide'));

for (const withoutWebLocks of [false, true]) {
  const mode = withoutWebLocks ? 'fallback' : 'Web Locks';
  for (const operation of ['subscribe', 'unsubscribe']) {
    test(`sign-in order (${mode}): live sign-in waits for held ${operation}`, () =>
      runHeldBrowserMutationAndPeerSignIn(operation, { withoutWebLocks, order: 'live' }));
    test(`sign-in order (${mode}): timed-out sign-in never sends after held ${operation}`, () =>
      runHeldBrowserMutationAndPeerSignIn(operation, { withoutWebLocks, order: 'timeout' }));
  }
}

test('sign-in order: account access survives unavailable cross-tab coordination and defers unsafe Enable', () =>
  runHeldBrowserMutationAndPeerSignIn('unavailable', { order: 'unavailable' }));

test('sign-in order: Header sign-out escapes while browser subscribe stays held', () =>
  runHeldBrowserMutationAndPeerSignIn('subscribe', { withoutWebLocks: false, order: 'header' }));

test('sign-in order: Header sign-out escapes its own held Push revocation', async () => {
  const captures = [];
  const history = [];
  const logoutUrl = new URL('/api/account/logout', baseUrl).href;
  let releaseRevocation;
  let finishRevocation;
  const revocationHeld = new Promise((resolve) => { releaseRevocation = resolve; });
  const revocationFinished = new Promise((resolve) => { finishRevocation = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const created = captures.filter(({ method, path }) => method === 'PUT' && path.startsWith('/api/account/push/subscriptions/'));
    const installationPaths = new Set(created.map(({ path }) => path));
    assert.equal(installationPaths.size, 1, 'Header starts with one confirmed installation identity');
    assert.ok(created.every(({ accountHeader }) => accountHeader === account.id));
    const [installationPath] = installationPaths;
    let signedOut = false;
    await routeFixtureCurrent(page, '**/api/account/current', (route) => route.fulfill({
      ...(signedOut ? {} : { headers: { 'x-timetag-session-generation': 'a'.repeat(64) } }),
      json: { account: signedOut ? null : account, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: !signedOut } },
    }));
    await page.route(new URL(installationPath, baseUrl).href, async (route) => {
      const request = route.request();
      if (request.method() === 'GET') return route.fallback();
      try {
        history.push([request.method(), await request.headerValue('X-TimeTag-Account')]);
        await revocationHeld;
        await route.fulfill({ status: 204 });
      } finally {
        finishRevocation();
      }
    });
    await page.route(logoutUrl, async (route) => {
      history.push([route.request().method(), 'logout']);
      signedOut = true;
      await route.fulfill({ status: 204 });
    });
    try {
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      const banner = page.getByRole('banner');
      await banner.getByRole('button', { name: 'Profile', exact: true }).click();
      const logout = page.waitForResponse((response) => response.url() === logoutUrl
        && response.request().method() === 'POST', { timeout: 2_500 });
      logout.catch(() => {});
      await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      assert.equal((await logout).status(), 204);
      await banner.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      assert.deepEqual(history, [['DELETE', account.id], ['POST', 'logout']],
        'the authenticated revocation entered first and remains unresolved when bounded logout finishes');
      releaseRevocation();
      await waitForFixtureSignal(revocationFinished, 'Header revocation route drains');
    } finally {
      releaseRevocation();
    }
  }, { browser: { permission: 'granted' }, onlyFixtureRequests: true, captures, sessionGeneration: 'a'.repeat(64) });
});

test('integrated admission: a Header sign-out started for A cannot log out a replacement generation of the same UID', { timeout: 20_000 }, async () => {
  const generationA = 'a'.repeat(64);
  const generationB = 'b'.repeat(64);
  const replacement = { ...account, name: 'Replacement session of the same account' };
  const entered = deferFixture();
  const release = deferFixture();
  const logout = [];
  const captures = [];
  let selected = { profile: account, generation: generationA };
  await withPage(async (page) => {
    await routeFixtureCurrent(page, '**/api/account/current', (route) => route.fulfill({
      headers: selected ? { 'x-timetag-session-generation': selected.generation } : {},
      json: { account: selected?.profile ?? null, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: Boolean(selected) } },
    }));
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    const puts = captures.filter(({ method, path }) => method === 'PUT' && path.startsWith('/api/account/push/subscriptions/'));
    assert.equal(puts.length, 1);
    const installationPath = puts[0].path;
    await page.route(new URL(installationPath, baseUrl).href, async (route) => {
      const request = route.request();
      if (request.method() !== 'DELETE') return route.fallback();
      assert.equal(await request.headerValue('x-timetag-account'), encodeURIComponent(account.id));
      assert.equal(await request.headerValue('x-timetag-session-generation'), generationA);
      entered.resolve(request);
      await waitForFixtureSignal(release.promise, 'release A’s held DELETE after Header has had its grace interval');
      return route.fulfill({ status: 204 });
    });
    await page.route('**/api/account/logout', async (route) => {
      assert.equal(route.request().method(), 'POST');
      const body = route.request().postDataJSON();
      logout.push(body);
      if (body.expectedAccountId === selected?.profile.id && body.expectedSessionGeneration === selected.generation) selected = null;
      return route.fulfill({ status: 204 });
    });
    try {
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      const banner = page.getByRole('banner');
      const launcher = banner.getByRole('button', { name: 'Profile', exact: true });
      await launcher.click();
      const signOut = page.getByRole('menuitem', { name: 'Sign out', exact: true });
      await signOut.evaluate((element) => element.addEventListener('click', () => {
        window.fixtureHeaderSignOutAt = performance.now();
      }, { capture: true, once: true }));
      await signOut.click();
      const held = await waitForFixtureSignal(entered.promise, 'Header starts the exact generation A revocation');
      selected = { profile: replacement, generation: generationB };
      const current = nextFixtureResponse(page, '/current', 'GET', (response) =>
        response.headers()['x-timetag-session-generation'] === generationB);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const authoritative = await current;
      assert.equal((await authoritative.json()).account.name, replacement.name);
      assert.equal(await authoritative.finished(), null);
      // The Alert/Account menu can remain open during Sign out. Settings reads
      // the same Profile state and exposes the replacement without another sign-out click.
      await page.keyboard.press('Escape');
      await launcher.waitFor();
      await launcher.click();
      await page.getByRole('menu', { name: 'Account', exact: true }).getByText(replacement.name, { exact: true }).waitFor();
      assert.ok(await page.evaluate(() => performance.now() - window.fixtureHeaderSignOutAt < 1_200),
        'generation B was rendered while A was still inside the cleanup grace interval');
      assert.deepEqual(logout, []);
      await page.waitForFunction(() => performance.now() - window.fixtureHeaderSignOutAt >= 1_250);
      assert.ok(logout.length <= 1);
      assert.ok(logout.every((body) => body.expectedAccountId === account.id && body.expectedSessionGeneration === generationA),
        'a stale sign-out may be cancelled or remain bound to generation A');
      assert.deepEqual(selected, { profile: replacement, generation: generationB });
      const peerConsent = await browserPushState(page);
      const late = page.waitForResponse((response) => response.request() === held);
      release.resolve();
      assert.equal((await late).status(), 204);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(selected, { profile: replacement, generation: generationB });
      assert.deepEqual(await browserPushState(page), peerConsent);
      assert.ok(logout.every((body) => body.expectedSessionGeneration === generationA));
      assert.equal(captures.filter(({ method, path }) => method === 'PUT' && path === installationPath).length, 1);
    } finally { release.resolve(); }
  }, { captures, browser: { permission: 'granted' }, sessionGeneration: generationA, onlyFixtureRequests: true });
});

async function runHeldBrowserMutationAndPeerSignIn(operation, { withoutWebLocks = true, order } = {}) {
  const reverse = operation === 'subscribe' || operation === 'unsubscribe';
  const replace = operation === 'unsubscribe';
  const withdraw = operation === 'pending-withdrawal';
  const abort = operation === 'pagehide';
  const unavailable = order === 'unavailable';
  const header = order === 'header';
  const browser = { permission: 'granted', withoutWebLocks };
  const records = new Map();
  const captures = [];
  const browserCalls = [];
  const loginRequests = [];
  const loginUrl = new URL('/api/account/login', baseUrl).href;
  const logoutUrl = new URL('/api/account/logout', baseUrl).href;
  const currentUrl = new URL('/api/account/current', baseUrl).href;
  const password = 'TimeTag synthetic account only';
  const loginCredentials = { email: replacementPushAccount.email, password };
  const freshLoginCredentials = { ...loginCredentials, password: 'Fresh TimeTag synthetic password' };
  const mutations = () => captures.filter(({ method, path }) => method !== 'GET' && path.startsWith('/api/account/push/subscriptions/'));
  const history = [];
  const gate = () => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  };
  const browserEntered = gate();
  const browserReturned = gate();
  const releaseBrowser = gate();
  const loginEntered = gate();
  const releaseLogin = gate();
  const loginHandlerExited = gate();
  let owner = account;
  let atAccountCommit;

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    const peerErrors = [];
    const peerFailures = [];
    const device = async () => ({
      ...await tabA.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return {
          endpoint: (await registration?.pushManager.getSubscription())?.endpoint ?? null,
          consent: Object.keys(localStorage).filter((key) => key === 'timetag-web-push-installation'
            || key === 'timetag-web-push-cleanup' || key.startsWith('timetag-web-push-pending:'))
            .sort().map((key) => [key, localStorage.getItem(key)]),
        };
      }),
      browserCalls: browserCalls.slice(),
      remote: structuredClone([...records]),
      mutations: structuredClone(mutations()),
    });
    const profile = (current) => ({
      ...(current && { headers: { 'x-timetag-session-generation': (current === account ? 'a' : 'c').repeat(64) } }),
      json: { account: current, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: Boolean(current) } },
    });
    const getLoginResponse = () => tabB.waitForResponse((response) => response.url() === loginUrl
      && response.request().method() === 'POST');
    const expectReplacementProfile = () => tabB.waitForResponse(async (response) => response.url() === currentUrl
      && response.request().method() === 'GET' && (await response.json()).account?.id === replacementPushAccount.id);
    tabB.setDefaultTimeout(5_000);
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('requestfailed', (request) => peerFailures.push([request.method(), request.url(), request.failure()?.errorText]));
    let releaseTimer;
    let loginResponse;
    let profileResponse;
    const watchLoginOutcome = () => {
      loginResponse = getLoginResponse();
      profileResponse = expectReplacementProfile();
      loginResponse.catch(() => {});
      profileResponse.catch(() => {});
    };
    try {
      await blockUninterceptedRequests(tabB);
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, { captures, subscriptionRecords: records, orchestration: { waitForNative: reverse },
        subscriptionStatus: (request) => request.method() === 'DELETE' ? 204 : 200 });
      for (const tab of [tabA, tabB]) {
        await routeFixtureCurrent(tab, currentUrl, (route) => route.fulfill(profile(tab === tabA || header || owner !== account ? owner : null)));
        await tab.route('**/api/account/sync', async (route) => {
          const request = route.request();
          const body = request.postDataJSON();
          assert.equal(request.method(), 'POST');
          assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(body.expectedUid));
          assert.ok([account.id, replacementPushAccount.id].includes(body.expectedUid));
          assert.deepEqual(body.operations, []);
          await route.fulfill({ json: {
            protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
            cursor: 'peer-device-ordering', changes: [], acknowledgements: [], conflicts: [], rejected: [],
          } });
        });
        await tab.exposeFunction('recordTestBrowserMutation', async (kind, boundary) => {
          if (boundary !== 'returned') browserCalls.push(`${kind}:${boundary}`);
          history.push(`${kind}:${boundary}`);
          if (reverse && operation === kind && boundary === 'returned') browserReturned.release();
          if (reverse && operation === kind && boundary === 'entered') {
            browserEntered.release();
            await releaseBrowser.promise;
          }
        });
        if (unavailable) await tab.addInitScript(() => {
          for (const name of ['BroadcastChannel', 'SharedWorker', 'indexedDB']) {
            Object.defineProperty(window, name, { configurable: true, value: undefined });
          }
          for (const method of ['setItem', 'removeItem', 'clear']) {
            const original = Storage.prototype[method];
            Storage.prototype[method] = function (...args) {
              if (this === localStorage) throw new DOMException('fixture local storage is unavailable', 'QuotaExceededError');
              return original.apply(this, args);
            };
          }
        });
      }
      await routeFixtureLogin(tabB, loginUrl, () => 'c'.repeat(64), async (route) => {
        try {
          const request = route.request();
          loginRequests.push([request.method(), request.postDataJSON()]);
          history.push('login:request');
          loginEntered.release();
          if (!unavailable && (!reverse || order)) await releaseLogin.promise;
          if (abort) return;
          atAccountCommit = await device();
          history.push('login:commit');
          owner = replacementPushAccount;
          await route.fulfill({ status: 204 });
        } finally {
          if (reverse && !order) releaseBrowser.release();
          loginHandlerExited.release();
        }
      });
      const logoutRequests = [];
      if (header) await tabB.route(logoutUrl, async (route) => {
        assert.deepEqual(route.request().postDataJSON(), {
          expectedAccountId: account.id, expectedSessionGeneration: 'a'.repeat(64),
        });
        logoutRequests.push(route.request().method());
        history.push('logout:request');
        owner = null;
        await route.fulfill({ status: 204 });
      });
      if (unavailable) await tabA.reload({ waitUntil: 'networkidle' });
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      for (const tab of [tabA, tabB]) {
        assert.equal(await tab.evaluate(() => typeof navigator.locks?.request), withoutWebLocks ? 'undefined' : 'function');
        if (unavailable) {
          assert.deepEqual(await tab.evaluate(() => {
            let storage = 'writable';
            try { localStorage.setItem('timetag-test-coordination-probe', 'value'); }
            catch (error) { storage = error.name; }
            return [typeof BroadcastChannel, typeof SharedWorker, typeof indexedDB, storage];
          }), ['undefined', 'undefined', 'undefined', 'QuotaExceededError']);
        }
        await installSharedPushRegistration(tab, null, replace && tab === tabA
          ? 'https://push.invalid/subscription/replacement-from-stale-enable' : subscription.endpoint);
        await tab.evaluate(async () => {
          const { pushManager } = await navigator.serviceWorker.ready;
          const subscribe = pushManager.subscribe.bind(pushManager);
          const getSubscription = pushManager.getSubscription.bind(pushManager);
          pushManager.subscribe = async (...args) => {
            await window.recordTestBrowserMutation('subscribe', 'entered');
            const before = (await getSubscription())?.endpoint;
            const result = await subscribe(...args);
            if ((await getSubscription())?.endpoint !== before) await window.recordTestBrowserMutation('subscribe', 'effect');
            await window.recordTestBrowserMutation('subscribe', 'returned');
            return result;
          };
          pushManager.getSubscription = async () => {
            const current = await getSubscription();
            if (!current) return null;
            const unsubscribe = current.unsubscribe.bind(current);
            current.unsubscribe = async () => {
              await window.recordTestBrowserMutation('unsubscribe', 'entered');
              const before = (await getSubscription())?.endpoint;
              const result = await unsubscribe();
              if ((await getSubscription())?.endpoint !== before) await window.recordTestBrowserMutation('unsubscribe', 'effect');
              await window.recordTestBrowserMutation('unsubscribe', 'returned');
              return result;
            };
            return current;
          };
        });
      }
      const dialog = tabB.getByRole('dialog', { name: 'TimeTag account', exact: true });
      const banner = tabB.getByRole('banner');
      if (!header) {
        await banner.getByRole('button', { name: 'Open profile', exact: true }).click();
        await dialog.getByLabel('Email', { exact: true }).fill(loginCredentials.email);
        await dialog.getByLabel('Password', { exact: true }).fill(loginCredentials.password);
      }
      const signIn = dialog.getByRole('button', { name: 'Sign in', exact: true }).last();
      const settings = await openNotificationSettings(tabA);
      const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
      const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      const settled = settings.getByRole('button', { name: /^(Enable|Retry|Disable) Web Push$/ }).and(tabA.locator(':enabled')).first();
      if (withdraw) {
        await enable.click();
        await disable.waitFor();
        const installed = await device();
        assert.equal(installed.endpoint, subscription.endpoint);
        assert.deepEqual(installed.mutations.map(({ method, accountHeader }) => [method, accountHeader]), [['PUT', account.id]]);
        assert.equal(installed.consent.length, 1);
        assert.equal(JSON.parse(installed.consent[0][1]).consent, true);
      } else {
        await enable.waitFor();
      }
      if (replace) {
        // A has never opted in. Its Enable encounters the existing installation
        // that belongs to the peer signing into a different account.
        const installationId = '2a6a0d20-e2b7-48dd-96a7-6d2129602dcc';
        const existingConsent = {
          accountId: replacementPushAccount.id, installationId, consent: true,
          fingerprint: createHash('sha256').update(subscription.endpoint).digest('hex'),
          expiresAt: '2035-02-01T00:00:00.000Z', subscriptionVersion: 1,
        };
        const path = `/api/account/push/subscriptions/${installationId}`;
        records.set(path, { state: 'active', version: 1 });
        await tabB.evaluate(({ consent, endpoint }) => {
          localStorage.setItem('timetag-test-shared-push-endpoint', endpoint);
          localStorage.setItem('timetag-web-push-installation', JSON.stringify(consent));
        }, { consent: existingConsent, endpoint: subscription.endpoint });
        const installed = await device();
        assert.equal(installed.endpoint, subscription.endpoint);
        assert.deepEqual(installed.consent, [['timetag-web-push-installation', JSON.stringify(existingConsent)]]);
        assert.deepEqual(installed.remote, [[path, { state: 'active', version: 1 }]]);
        assert.deepEqual(installed.mutations, []);
      }
      const before = await device();
      const action = withdraw ? disable : enable;
      if (reverse) {
        await action.press('Space');
        await waitForFixtureSignal(browserEntered.promise, `${operation} entered before peer sign-in`);
        const held = await device();
        assert.equal(held.endpoint, before.endpoint, 'the held browser call has not changed the endpoint');
        assert.deepEqual(held.mutations, before.mutations, 'the held browser call has not sent a subscription mutation');
        if (replace) assert.deepEqual(held.consent, before.consent, 'the held Enable has not changed the other account’s consent');
        assert.equal(history.includes(`${operation}:returned`), false, 'the browser call remains inside its fixture gate');
      }
      if (header) {
        await banner.getByRole('button', { name: 'Profile', exact: true }).click();
        const logout = tabB.waitForResponse((response) => response.url() === logoutUrl
          && response.request().method() === 'POST', { timeout: 2_500 });
        logout.catch(() => {});
        await tabB.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
        assert.equal((await logout).status(), 204);
        await banner.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
        assert.deepEqual(logoutRequests, ['POST']);
        assert.deepEqual(history, ['subscribe:entered', 'logout:request'], 'Header reaches signed-out UI while subscribe is still held');
        const admission = fixtureAdmission.get(tabA.context());
        const checkpoint = admission.events.length;
        const lateLocalDenied = nextFixtureResponse(tabA, '/admission/push/effect', 'POST', (response) => {
          const body = response.request().postDataJSON();
          return body?.action === 'begin' && body.kind === 'local' && response.status() === 401;
        });
        releaseBrowser.release();
        await waitForFixtureSignal(browserReturned.promise, 'subscribe returns after Header logout');
        assert.deepEqual(await (await lateLocalDenied).json(), { error: 'unauthenticated' });
        await settled.waitFor();
        const denied = admission.events.slice(checkpoint).filter(({ page, action, body, headers }) =>
          page === tabA && action === 'push/effect' && body?.action === 'begin'
          && headers['x-timetag-session-generation'] === 'a'.repeat(64));
        assert.deepEqual(denied.map(({ body }) => body.kind), ['local', 'unsubscribe'],
          'the late result and its cleanup reach the protected continuations for retired A');
        assert.deepEqual(mutations(), before.mutations, 'the late result cannot write a remote subscription after logout');
        assert.deepEqual(peerFailures, []);
        assert.deepEqual(peerErrors, []);
        return;
      }
      if (unavailable && await action.isEnabled()) {
        await action.press('Space');
        await settled.waitFor();
      }
      if (!abort && order !== 'live' && order !== 'timeout') watchLoginOutcome();
      await signIn.click();
      if (order === 'live' || order === 'timeout') {
        await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor({ timeout: 1_000 });
        assert.deepEqual(loginRequests, [], 'sign-in must be visibly pending with zero POSTs while the browser mutation is held');
        assert.ok(!history.includes(`${operation}:returned`), 'the browser mutation is still held');
        if (order === 'timeout') {
          const notice = dialog.getByText('The account service is unavailable. Try again later.', { exact: true });
          const tryAgain = dialog.getByRole('button', { name: 'Try again', exact: true });
          await Promise.race([notice.waitFor({ timeout: 12_000 }), loginEntered.promise]);
          assert.deepEqual(loginRequests, [], 'the admission timeout sends no login POST');
          await tryAgain.waitFor();
          assert.ok(await tryAgain.isEnabled(), 'timed-out sign-in exposes the localized recovery action');
          releaseBrowser.release();
          await waitForFixtureSignal(browserReturned.promise, `${operation} returns after admission timeout`);
          await settled.waitFor();
          assert.ok(await notice.isVisible(), 'late settlement retains the timeout outcome');
          assert.deepEqual(loginRequests, [], 'settling the held operation does not send the timed-out credentials');
          await dialog.getByLabel('Email', { exact: true }).fill(freshLoginCredentials.email);
          await dialog.getByLabel('Password', { exact: true }).fill(freshLoginCredentials.password);
          assert.deepEqual(loginRequests, [], 'entering credentials does not dispatch another attempt');
          watchLoginOutcome();
          await tryAgain.click();
        } else {
          watchLoginOutcome();
          releaseBrowser.release();
          await waitForFixtureSignal(browserReturned.promise, `${operation} returns before live sign-in`);
        }
        releaseLogin.release();
      } else if (reverse) {
        // A bounded fixture release permits an implementation to queue the login
        // behind the device action. Assertions use the observed commit order.
        releaseTimer = setTimeout(releaseBrowser.release, 1_000);
      }
      await waitForFixtureSignal(loginEntered.promise, 'peer login POST is admitted');
      const expectedLogin = order === 'timeout' ? freshLoginCredentials : loginCredentials;
      assert.deepEqual(loginRequests, [['POST', expectedLogin]]);
      if (!reverse && !unavailable) {
        await dialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
        if (await action.isEnabled()) {
          await action.press('Space');
          await settled.waitFor();
        }
        assert.deepEqual(await device(), before, `the device stays unchanged while login is still pending (${operation})`);
      }
      if (abort) {
        await tabB.evaluate(() => window.addEventListener('pagehide', () => {
          localStorage.setItem('timetag-test-peer-pagehide', 'observed');
        }, { once: true }));
        const cancelled = tabB.waitForEvent('requestfailed', (request) => request.url() === loginUrl);
        cancelled.catch(() => {});
        await tabB.goto('about:blank');
        assert.equal((await cancelled).failure()?.errorText, 'net::ERR_ABORTED');
        assert.equal(await tabA.evaluate(() => localStorage.getItem('timetag-test-peer-pagehide')), 'observed');
        releaseLogin.release();
        await waitForFixtureSignal(loginHandlerExited.promise, 'aborted peer fixture drained');
        assert.deepEqual(await device(), before, 'aborting the peer does not queue the earlier Enable');
        await settled.click();
        await disable.waitFor();
        const enabled = await device();
        assert.equal(enabled.endpoint, subscription.endpoint);
        assert.deepEqual(enabled.browserCalls, ['subscribe:entered', 'subscribe:effect']);
        assert.deepEqual(enabled.mutations.map(({ method, accountHeader, body }) => [method, accountHeader, body]),
          [['PUT', account.id, { consent: true, subscription }]]);
        assert.equal(enabled.consent.length, 1);
        assert.equal(JSON.parse(enabled.consent[0][1]).accountId, account.id);
        assert.deepEqual(peerFailures, [['POST', loginUrl, 'net::ERR_ABORTED']]);
        await disable.press('Space');
        await enable.and(tabA.locator(':enabled')).waitFor();
        const withdrawn = await device();
        assert.equal(withdrawn.endpoint, null);
        assert.deepEqual(withdrawn.consent, []);
        assert.deepEqual(withdrawn.browserCalls, ['subscribe:entered', 'subscribe:effect', 'unsubscribe:entered', 'unsubscribe:effect']);
        assert.deepEqual(withdrawn.mutations.map(({ method, path, accountHeader }) => [method, path, accountHeader]),
          [['PUT', enabled.mutations[0].path, account.id], ['DELETE', enabled.mutations[0].path, account.id]]);
        assert.deepEqual(withdrawn.remote, [[enabled.mutations[0].path, { state: 'inactive', version: 2 }]]);
        await enable.press('Space');
        await disable.waitFor();
        const reenabled = await device();
        assert.equal(reenabled.endpoint, subscription.endpoint);
        assert.deepEqual(reenabled.browserCalls, [...withdrawn.browserCalls, 'subscribe:entered', 'subscribe:effect']);
        assert.equal(reenabled.mutations.length, 3);
        assert.deepEqual(reenabled.mutations.slice(0, 2), withdrawn.mutations);
        assert.deepEqual(reenabled.mutations.slice(2).map(({ method, accountHeader, body }) => [method, accountHeader, body]),
          [['PUT', account.id, { consent: true, subscription }]]);
        assert.equal(reenabled.consent.length, 1);
        assert.equal(JSON.parse(reenabled.consent[0][1]).consent, true);
      } else {
        releaseLogin.release();
        assert.equal((await loginResponse).status(), 204);
        assert.equal((await (await profileResponse).json()).account.id, replacementPushAccount.id);
        await dialog.waitFor({ state: 'hidden' });
        await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).waitFor();
        if (reverse) await waitForFixtureSignal(browserReturned.promise, `${operation} returned after the fixture release`);
        await settled.waitFor();
        const after = await device();
        assert.ok(atAccountCommit, 'the successful account transition sampled the shared device');
        const mutationIndex = history.indexOf(`${operation}:entered`);
        const commitIndex = history.indexOf('login:commit');
        assert.ok(commitIndex >= 0);
        if (reverse) assert.ok(mutationIndex >= 0 && mutationIndex < history.indexOf('login:request'), history.join(' → '));
        if (order === 'live' || order === 'timeout') {
          assert.ok(history.indexOf(`${operation}:returned`) < history.indexOf('login:request'), history.join(' → '));
          assert.deepEqual(loginRequests, [['POST', expectedLogin]], 'only the live explicit submission reaches the account endpoint');
        }
        assert.deepEqual(after, atAccountCommit,
          `no endpoint, consent, installation, browser mutation attempt or remote mutation may land after login commits (${history.join(' → ')})`);
        if (!reverse) assert.deepEqual(after, before, unavailable
          ? 'unavailable coordination leaves endpoint, consent, and remote state unchanged across sign-in'
          : 'settling sign-in must not run the earlier withdrawal');
        assert.deepEqual(peerFailures, []);
      }
      assert.deepEqual(peerErrors, []);
    } finally {
      clearTimeout(releaseTimer);
      releaseBrowser.release();
      releaseLogin.release();
      await tabB.close();
    }
  }, {
    browser, onlyFixtureRequests: true, captures, subscriptionRecords: records, sessionGeneration: 'a'.repeat(64),
    orchestration: {
      preventPush: () => unavailable,
      ...(header && { selectedGeneration: () => owner === account ? 'a'.repeat(64) : null }),
    },
    ...(header && {
      expectedErrors: Array(2).fill('POST /api/account/admission/push/effect 401'),
      expectedErrorUrls: Array(2).fill(`${target.origin}/api/account/admission/push/effect`),
      expectedConsoleErrors: Array(2).fill('Failed to load resource: the server responded with a status of 401 (Unauthorized)'),
    }),
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 204 : 200,
  });
}

async function runWorkerReadinessRace(replacementAccount, { signBackIn = false } = {}) {
  const browser = { permission: 'granted', withoutWebLocks: true };
  const prefix = '/api/account/push/subscriptions/';
  const capturesA = [];
  const capturesB = [];
  const subscriptionResponsesA = [];
  const subscriptionRecords = new Map();
  let currentAccount = account;
  const initialSession = 'a'.repeat(64);
  const replacementSession = 'b'.repeat(64);
  const freshSession = 'c'.repeat(64);
  let currentSession = initialSession;
  let accountReadsA = 0;
  let observedFreshEnable;
  const freshEndpoint = 'https://push.invalid/subscription/fresh-account-a';
  const password = 'TimeTag synthetic account only';
  const authActions = [];
  const puts = (captures) => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));
  let reportReady;
  let releaseReady;
  const readyStarted = new Promise((resolve) => { reportReady = resolve; });
  const readyHeld = new Promise((resolve) => { releaseReady = resolve; });
  let reportPut;
  let releasePut;
  const putStarted = new Promise((resolve) => { reportPut = resolve; });
  const putHeld = new Promise((resolve) => { releasePut = resolve; });
  let holdProfileRefreshA = false;
  let passiveRefreshStarted = false;
  let staleClickStarted = false;
  const staleProbeOwners = [];
  let profileRefreshResponsesA = 0;
  let reportProfileRefresh;
  let releaseProfileRefresh;
  const profileRefreshStarted = new Promise((resolve) => { reportProfileRefresh = resolve; });
  const profileRefreshHeld = new Promise((resolve) => { releaseProfileRefresh = resolve; });
  const enable = (settings) => settings.getByRole('button', { name: 'Enable Web Push', exact: true });
  const active = (settings) => settings.getByText('Web Push is enabled on this device.', { exact: true });
  const assertActive = async (settings) => {
    await active(settings).waitFor();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0);
  };
  const readBrowserPush = (tab) => tab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return {
      endpoint: (await registration.pushManager.getSubscription())?.endpoint ?? null,
      unsubscriptions: window.sharedPushUnsubscriptions(),
    };
  });

  const statusUrl = new URL('/api/account/admission/push/status', baseUrl).href;
  const commitStatusReads = new Map();
  let confirmingPeerConsent = false;
  let cancelledStatus = null;
  await withPage(async (tabA) => {
    if (!replacementAccount) {
      tabA.on('request', (request) => {
        if (confirmingPeerConsent && request.url() === statusUrl && request.method() === 'POST'
          && request.postData() === null && request.frame() === tabA.mainFrame()) {
          let settle;
          const settled = new Promise((resolve) => { settle = resolve; });
          commitStatusReads.set(request, { order: commitStatusReads.size, finished: false, settled, settle });
        }
      });
      tabA.on('requestfinished', (request) => {
        const read = commitStatusReads.get(request);
        if (confirmingPeerConsent && read) {
          read.finished = true;
          read.settle();
        }
      });
    }
    if (signBackIn) tabA.on('response', (response) => {
      if (response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith(prefix)) {
        subscriptionResponsesA.push([response.url(), response.status()]);
      }
    });
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
    tabB.on('requestfailed', (request) => {
      peerErrors.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? 'unknown failure'}`);
    });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    try {
      await blockUninterceptedRequests(tabB);
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, {
        captures: capturesB,
        subscriptionRecords,
        async subscriptionStatus(request) {
          if (request.method() === 'PUT') {
            reportPut();
            await putHeld;
          }
          return 200;
        },
      });
      if (replacementAccount) {
        for (const tab of [tabA, tabB]) {
          await routeFixtureCurrent(tab, '**/api/account/current', async (route) => {
            const request = route.request();
            assert.equal(request.url(), new URL('/api/account/current', baseUrl).href);
            assert.equal(request.method(), 'GET');
            assert.equal(request.postData(), null);
            const observeA = tab === tabA && holdProfileRefreshA;
            if (tab === tabA) accountReadsA += 1;
            const held = observeA && !passiveRefreshStarted;
            if (held) {
              passiveRefreshStarted = true;
              reportProfileRefresh();
              await profileRefreshHeld;
            } else if (observeA) {
              assert.equal(staleClickStarted, true, 'only deliberate Enable may probe current while the passive profile read is held');
              assert.equal(currentAccount?.id, replacementAccount.id, 'an explicit probe sees the live B session');
              staleProbeOwners.push(currentAccount.id);
            }
            await route.fulfill({
              ...(signBackIn && currentSession ? { headers: { 'x-timetag-session-generation': currentSession } } : {}),
              json: { account: currentAccount, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentAccount !== null } },
            });
            if (held) profileRefreshResponsesA += 1;
          });
          await tab.route('**/api/account/sync', async (route) => {
            const request = route.request();
            const body = request.postDataJSON();
            if (body.expectedUid !== replacementAccount.id) return route.fallback();
            assert.equal(currentAccount.id, replacementAccount.id);
            assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(replacementAccount.id));
            assert.deepEqual(body.operations, []);
            return route.fulfill({ json: {
              protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
              cursor: 'browser-sync-replacement', changes: [], acknowledgements: [], conflicts: [], rejected: [],
            } });
          });
        }
      }
      if (signBackIn) {
        await tabA.route('**/api/account/logout', async (route) => {
          const request = route.request();
          assert.equal(request.url(), new URL('/api/account/logout', baseUrl).href);
          assert.equal(request.method(), 'POST');
          assert.equal(currentAccount?.id, account.id);
          assert.deepEqual(request.postDataJSON(), { expectedAccountId: account.id, expectedSessionGeneration: initialSession });
          authActions.push('logout:A');
          currentAccount = null;
          currentSession = null;
          await route.fulfill({ status: 204 });
        });
        await routeFixtureLogin(tabA, '**/api/account/login', () => freshSession, async (route) => {
          const request = route.request();
          assert.equal(request.url(), new URL('/api/account/login', baseUrl).href);
          assert.equal(request.method(), 'POST');
          assert.equal(currentAccount, null);
          assert.deepEqual(request.postDataJSON(), { email: account.email, password });
          authActions.push('login:A');
          currentAccount = account;
          currentSession = freshSession;
          await route.fulfill({ status: 204 });
        });
      }
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      const settingsA = await openNotificationSettings(tabA);
      for (const tab of [tabA, tabB]) {
        await installSharedPushRegistration(tab, null, signBackIn && tab === tabA ? freshEndpoint : subscription.endpoint);
        assert.deepEqual(await readBrowserPush(tab), { endpoint: null, unsubscriptions: 0 });
        assert.deepEqual(await tab.evaluate(() => [Notification.permission, Boolean(navigator.locks)]), ['granted', false]);
      }
      assert.deepEqual([...puts(capturesA), ...puts(capturesB)], [], 'no consent is sent before explicit Enable');
      await tabA.exposeFunction('holdPushWorkerReady', async () => {
        reportReady();
        await readyHeld;
      });
      await tabA.evaluate(() => {
        const worker = navigator.serviceWorker;
        const ready = worker.ready;
        Object.defineProperty(worker, 'ready', { get: async () => {
          await window.holdPushWorkerReady();
          return ready;
        } });
      });

      await enable(settingsA).click();
      await waitForFixtureSignal(readyStarted, 'A reaches worker readiness before B clicks Enable');
      const settledA = settingsA.getByRole('button', { name: /^(Enable|Retry|Disable) Web Push$/ })
        .and(tabA.locator(':enabled'));
      assert.equal(await settledA.count(), 0, 'A is still waiting at worker readiness');
      const readsBeforeReplacement = accountReadsA;
      if (replacementAccount) {
        // Both tabs share the authenticated session. Only B refreshes its profile here.
        currentAccount = replacementAccount;
        currentSession = replacementSession;
        await tabB.evaluate(() => window.dispatchEvent(new Event('focus')));
        await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
        await tabB.getByRole('menu', { name: 'Account', exact: true }).getByText(replacementAccount.name, { exact: true }).waitFor();
        await tabB.keyboard.press('Escape');
      }
      const settingsB = await openNotificationSettings(tabB);
      await enable(settingsB).click();
      await waitForFixtureSignal(putStarted, 'B reaches its first PUT while A is held');
      assert.deepEqual(puts(capturesA), []);
      assert.equal(puts(capturesB).length, 1);
      const [put] = puts(capturesB);
      assert.match(put.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.equal(put.accountHeader, encodeURIComponent(currentAccount.id));
      assert.ok(put.idempotencyKey);
      assert.deepEqual(put.body, { consent: true, subscription });
      assert.equal(await active(settingsB).count(), 0, 'B has not received confirmation');
      const expectedBrowserPush = { endpoint: subscription.endpoint, unsubscriptions: 0 };
      for (const tab of [tabA, tabB]) assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush);
      if (replacementAccount) {
        assert.equal(accountReadsA, readsBeforeReplacement, 'A has not refreshed its account while B’s PUT is held');
      }

      releaseReady();
      await settledA.first().waitFor();
      assert.deepEqual(puts(capturesA), [], 'late A must not launch a competing PUT');
      assert.deepEqual(await readBrowserPush(tabA), expectedBrowserPush, 'A leaves B’s shared endpoint live');
      const successB = tabB.waitForResponse((response) => {
        const accepted = response.url() === new URL(put.path, baseUrl).href
          && response.request().method() === 'PUT' && response.status() === 200;
        if (accepted && !replacementAccount) confirmingPeerConsent = true;
        return accepted;
      });
      releasePut();
      assert.equal(await (await successB).finished(), null);
      await assertActive(settingsB);
      if (!replacementAccount) {
        await assertActive(settingsA);
        await waitForFixtureSignal(Promise.all([...commitStatusReads.values()].map(({ settled }) => settled)),
          'consent-change status reads settle before the online recheck');
        if (cancelledStatus) {
          // Request starts establish successor order even if the earlier failure is reported later.
          const cancelledOrder = commitStatusReads.get(cancelledStatus).order;
          const isSuccessor = (request) => {
            const read = commitStatusReads.get(request);
            return read && read.order > cancelledOrder;
          };
          const finished = [...commitStatusReads].find(([request, read]) => read.finished && isSuccessor(request));
          const replacement = finished?.[0] ?? await tabA.waitForEvent('requestfinished', isSuccessor);
          const response = await replacement.response();
          assert.equal(response?.status(), 200);
          assert.deepEqual(await response.json(), { state: 'idle' });
        }
        confirmingPeerConsent = false;
        const admissionStatus = nextFixtureResponse(tabA, '/admission/push/status', 'POST', (response) =>
          response.request().postData() === null && response.status() === 200);
        const peerRecheck = tabA.waitForResponse((response) => new URL(response.url()).pathname === put.path
          && response.request().method() === 'GET' && response.status() === 200);
        await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
        assert.deepEqual(await (await admissionStatus).json(), { state: 'idle' });
        assert.equal((await (await peerRecheck).json()).state, 'active', 'A reads B’s committed installation');
        await assertActive(settingsA);
        await assertActive(settingsB);
      } else {
        const mutationsA = () => capturesA.filter(({ method }) => method !== 'GET');
        assert.deepEqual(mutationsA(), [], 'stale A sends no Push mutation');
        const assertReplacementPreserved = async (phase) => {
          for (const tab of [tabA, tabB]) {
            assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush, `${phase}: B’s endpoint is live with no unsubscribe`);
          }
          const installation = await tabB.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
          assert.equal(installation?.consent, true, `${phase}: B keeps active device consent`);
          assert.equal(installation.accountId, replacementAccount.id, `${phase}: consent stays bound to B`);
          assert.equal(`${prefix}${installation.installationId}`, put.path);
          assert.equal(subscriptionRecords.get(put.path)?.state, 'active', `${phase}: B’s shared server installation stays active`);
          await assertActive(settingsB);
        };
        const recheckVisibleTabA = async () => {
          for (const eventType of ['online', 'visibilitychange', 'online', 'visibilitychange']) {
            const status = nextFixtureResponse(tabA, '/admission/push/status', 'POST', (response) =>
              response.request().postData() === null && response.status() === 200);
            await tabA.evaluate((type) => {
              if (document.visibilityState !== 'visible') throw new Error('Tab A must be visible during the Push recheck');
              (type === 'online' ? window : document).dispatchEvent(new Event(type));
            }, eventType);
            assert.deepEqual(await (await status).json(), { state: 'idle' });
            await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          }
        };

        await assertReplacementPreserved('after B’s confirmed PUT');
        holdProfileRefreshA = true;
        await tabA.bringToFront();
        await tabA.evaluate(() => window.dispatchEvent(new Event('focus')));
        await waitForFixtureSignal(profileRefreshStarted, 'returning A requests its current profile');
        await recheckVisibleTabA();
        assert.equal(profileRefreshResponsesA, 0, 'A’s profile refresh stays pending through the passive rechecks');
        await assertReplacementPreserved('while A’s profile refresh is pending');
        assert.deepEqual(mutationsA(), [], 'A sends no Push mutation while its profile refresh is pending');

        // A still shows its own opt-in control after B has confirmed the shared
        // endpoint. Exercise the explicit action while its passive profile read is held.
        const readConsent = () => tabA.evaluate(() => Object.keys(localStorage)
          .filter((key) => key === 'timetag-web-push-installation' || key === 'timetag-web-push-cleanup'
            || key.startsWith('timetag-web-push-pending:'))
          .sort().map((key) => [key, localStorage.getItem(key)]));
        const consentBeforeClick = await readConsent();
        const serverBeforeClick = structuredClone([...subscriptionRecords]);
        await tabA.evaluate(() => {
          const button = [...document.querySelectorAll('#timetag-settings-panel button')]
            .find((element) => element.textContent.trim() === 'Enable Web Push');
          if (!button) throw new Error('A must still offer Enable Web Push before its profile refresh completes');
          button.addEventListener('click', (event) => {
            document.documentElement.dataset.stalePushEnableClicked = String(event.isTrusted);
          }, { once: true });
        });
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.sharedPushSubscribeReturned ?? null), null);
        staleClickStarted = true;
        await enable(settingsA).click();
        await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await settledA.first().waitFor();
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.stalePushEnableClicked), 'true', 'A receives the explicit Enable click');
        assert.equal(profileRefreshResponsesA, 0, 'A’s profile refresh stays held through the Enable attempt');
        await assertReplacementPreserved('after stale A clicks Enable while its profile refresh is pending');
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.sharedPushSubscribeReturned ?? null), null, 'A does not subscribe using B’s worker');
        assert.equal(await active(settingsA).count(), 0, 'A does not show B’s installation as its own');
        assert.deepEqual(await readConsent(), consentBeforeClick, 'A leaves shared installation, cleanup, and pending consent unchanged');
        assert.deepEqual([...subscriptionRecords], serverBeforeClick, 'A leaves the confirmed server installation unchanged');
        assert.deepEqual(mutationsA(), [], 'A sends no Push mutation after clicking Enable during its profile refresh');
        assert.ok(staleProbeOwners.length <= 1, 'the stale click may make one read-only session check');

        const refreshed = tabA.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/current'
          && response.request().method() === 'GET' && response.status() === 200);
        if (signBackIn) {
          // Restore the shared server session to A before submitting A’s owner-bound logout.
          // The browser document never adopts B’s profile, even though a fresh probe saw B.
          currentAccount = account;
          currentSession = initialSession;
          holdProfileRefreshA = false;
          releaseProfileRefresh();
          assert.equal((await (await refreshed).json()).account.id, account.id);
          await assertReplacementPreserved('after the passive profile confirms A again');
          assert.deepEqual(await readConsent(), consentBeforeClick);
          await settingsA.getByRole('button', { name: 'Close settings', exact: true }).click();
          const profileLauncher = tabA.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
          await profileLauncher.click();
          const menu = tabA.getByRole('menu', { name: 'Account', exact: true });
          await menu.getByText(account.name, { exact: true }).waitFor();
          const currentResponse = (owner) => tabA.waitForResponse(async (response) => response.request().method() === 'GET'
            && response.url() === new URL('/api/account/current', baseUrl).href && response.status() === 200
            && ((await response.json()).account?.id ?? null) === owner);
          const logout = tabA.waitForResponse((response) => response.request().method() === 'POST'
            && response.url() === new URL('/api/account/logout', baseUrl).href && response.status() === 204);
          const guest = currentResponse(null);
          await menu.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
          await logout;
          assert.equal((await (await guest).json()).account, null);
          const guestLauncher = tabA.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true });
          await guestLauncher.waitFor();
          assert.deepEqual(authActions, ['logout:A']);
          assert.deepEqual(mutationsA(), [], 'signing out does not send any Push mutation for B');

          await guestLauncher.click();
          const dialog = tabA.getByRole('dialog', { name: 'TimeTag account', exact: true });
          await dialog.getByLabel('Email', { exact: true }).fill(account.email);
          await dialog.getByLabel('Password', { exact: true }).fill(password);
          const login = tabA.waitForResponse((response) => response.request().method() === 'POST'
            && response.url() === new URL('/api/account/login', baseUrl).href && response.status() === 204);
          const readmitted = currentResponse(account.id);
          await dialog.getByRole('button', { name: 'Sign in', exact: true }).last().click();
          await login;
          const freshProfile = await readmitted;
          assert.equal((await freshProfile.json()).account.id, account.id);
          assert.equal(await freshProfile.headerValue('X-TimeTag-Session-Generation'), freshSession);
          await dialog.waitFor({ state: 'hidden' });
          await profileLauncher.waitFor();
          assert.deepEqual(authActions, ['logout:A', 'login:A']);
          const signedInSettings = await openNotificationSettings(tabA);
          await enable(signedInSettings).waitFor();
          assert.equal(await active(signedInSettings).count(), 0);
          assert.deepEqual(mutationsA(), [], 'fresh sign-in leaves consent to the explicit Enable action');
          assert.deepEqual(puts(capturesB), [put]);
          assert.deepEqual([...subscriptionRecords], serverBeforeClick, 'signing in as A does not alter B’s server consent');

          await enable(signedInSettings).evaluate((button) => button.addEventListener('click', (event) => {
            document.documentElement.dataset.freshPushEnableClicked = String(event.isTrusted);
          }, { once: true }));
          await enable(signedInSettings).click();
          await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await settledA.first().waitFor();
          assert.deepEqual(await tabA.evaluate(() => [
            document.documentElement.dataset.stalePushEnableClicked, document.documentElement.dataset.freshPushEnableClicked,
          ]), ['true', 'true'], 'stale and fresh Enable are real clicks in the same document');
          observedFreshEnable = { active: await active(signedInSettings).isVisible(), putCount: puts(capturesA).length };
          if (observedFreshEnable.active) {
            await assertActive(signedInSettings);
            const [freshPut] = puts(capturesA);
            assert.match(freshPut?.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
            assert.notEqual(freshPut.path, put.path, 'A acquires a new installation identity');
            assert.equal(freshPut.accountHeader, encodeURIComponent(account.id));
            assert.ok(freshPut.idempotencyKey);
            assert.deepEqual(freshPut.body, { consent: true, subscription: { ...subscription, endpoint: freshEndpoint } });
            assert.deepEqual(subscriptionResponsesA, [[new URL(freshPut.path, baseUrl).href, 200]]);
            assert.equal((await readBrowserPush(tabA)).endpoint, freshEndpoint);
            const installation = await tabA.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
            assert.deepEqual([installation?.accountId, installation?.consent, `${prefix}${installation?.installationId}`],
              [account.id, true, freshPut.path]);
            assert.equal(subscriptionRecords.get(freshPut.path)?.state, 'active');
          } else {
            assert.deepEqual(subscriptionResponsesA, []);
          }
          assert.deepEqual(subscriptionRecords.get(put.path), serverBeforeClick.find(([path]) => path === put.path)[1]);
          assert.deepEqual([...capturesA, ...capturesB].filter(({ method }) => method === 'DELETE'), []);
          assert.deepEqual(puts(capturesB), [put]);
          assert.equal(await tabA.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0);
          assert.deepEqual(peerErrors, []);
          return;
        }
        const synced = tabA.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync'
          && response.request().method() === 'POST' && response.request().postDataJSON()?.expectedUid === replacementAccount.id
          && response.status() === 200);
        holdProfileRefreshA = false;
        releaseProfileRefresh();
        const [profile, sync] = await Promise.all([refreshed, synced]);
        assert.equal((await profile.json()).account.id, replacementAccount.id);
        assert.equal(await sync.finished(), null, 'A has adopted B for account sync');
        await recheckVisibleTabA();
        await assertReplacementPreserved('after A learns the replacement account');
        for (const mutation of mutationsA()) {
          assert.equal(mutation.method, 'PUT');
          assert.equal(mutation.path, put.path.replace('/subscriptions/', '/focus/'), 'only focus reporting for B’s installation is permitted after A adopts B');
          assert.equal(mutation.accountHeader, encodeURIComponent(replacementAccount.id));
          assert.deepEqual(mutation.body, { quietUntil: null });
          assert.match(mutation.idempotencyKey ?? '', /^focus:.+/);
        }
      }
      assert.deepEqual(puts(capturesA), []);
      assert.deepEqual(puts(capturesB), [put], 'B’s explicit Enable is the only subscription PUT');
      for (const tab of [tabA, tabB]) assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush);
      assert.deepEqual(peerErrors, []);
    } finally {
      releaseReady();
      releasePut();
      releaseProfileRefresh();
      await tabB.close();
    }
  }, {
    browser, captures: capturesA, subscriptionRecords, onlyFixtureRequests: signBackIn,
    sessionGeneration: signBackIn ? initialSession : undefined,
    allowRequestFailure: ({ request, failure }) => {
      const read = commitStatusReads.get(request);
      read?.settle();
      if (!confirmingPeerConsent || cancelledStatus || !read || failure?.errorText !== 'net::ERR_ABORTED') return false;
      cancelledStatus = request;
      return true;
    },
    get expectedRequestFailureCount() { return cancelledStatus ? 1 : 0; },
  });
  if (signBackIn) {
    assert.deepEqual(observedFreshEnable, { active: true, putCount: 1 },
      'fresh explicit Enable must confirm one A installation without reloading the formerly stale tab');
  }
}

test('a first Web Push pending quota failure releases the endpoint without a PUT', async () => {
  const captures = [];
  const puts = () => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith('/api/account/push/subscriptions/'));
  await withPage(async (page) => {
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      window.__pendingWriteFailures = 0;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key.startsWith('timetag-web-push-pending:')) {
          window.__pendingWriteFailures += 1;
          throw new DOMException('fixture first pending storage failure', 'QuotaExceededError');
        }
        return setItem.call(this, key, value);
      };
      window.__restorePendingStorage = () => { Storage.prototype.setItem = setItem; };
    });
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: /^(Enable|Retry) Web Push$/ });
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await page.waitForFunction(() => window.__pendingWriteFailures > 0);
    await enable.click({ trial: true });
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the storage fault follows a real browser acquisition');
    assert.deepEqual(puts(), [], 'the failed pending write cannot issue a first PUT');
    assert.equal(await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return (await registration.pushManager.getSubscription())?.endpoint ?? null;
    }), null, 'the first failed opt-in leaves no orphaned browser endpoint');
    assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);

    await page.evaluate(() => window.__restorePendingStorage());
    await enable.click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 2, 'recovery obtains a new browser subscription');
    assert.equal(puts().length, 1, 'only the explicit retry with available storage registers');
    assert.equal(puts()[0].accountHeader, encodeURIComponent(account.id));
    assert.deepEqual(puts()[0].body, { consent: true, subscription });
  }, { captures, browser: { permission: 'granted' } });
});

test('missing restored server installation and absent browser subscription can be disabled', async () => {
  const captures = [];
  const httpErrors = [];
  let deleteStatus = 204;
  let restored = false;
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    const initialFocusUpdate = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const focusResponse = await initialFocusUpdate;
    assert.equal(await focusResponse.finished(), null, 'initial focus update finishes before restoring the browser endpoint');
    assert.equal(focusResponse.status(), 200, 'the initial focus update succeeds before restoring the browser endpoint');
    const put = captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.equal(put.length, 1, 'preflight confirms one account device before the restore');
    assert.equal(put[0].accountHeader, encodeURIComponent(account.id));
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null, 'the registered browser has no subscription after restore');
    restored = true;
    deleteStatus = 404;
    const missing = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname === put[0].path && response.status() === 404);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    const response = await missing;
    assert.deepEqual(await response.json(), { error: 'subscription-not-found' }, 'the empty store returns the actual missing-installation contract');
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1, 'reload does not opt in automatically');
    const deletes = captures.filter((entry) => entry.method === 'DELETE');
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].path, put[0].path);
    assert.deepEqual(httpErrors, [`DELETE ${target.origin}${put[0].path} 404`], 'only the exact missing installation DELETE fails');
    assertMutationsBoundTo(account.id, captures, 'empty restored push store');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    subscriptionStoreRestored: () => restored,
    allowHttpError: ({ responseLabel, url }) => {
      if (!responseLabel.startsWith('DELETE /api/account/push/subscriptions/') || !responseLabel.endsWith(' 404')) return false;
      httpErrors.push(`DELETE ${url} 404`); return true;
    },
    allowConsoleError: (message) => message.includes('404 (Not Found)'),
  });
});

test('rejected first opt-in can finish cleanup after browser drops its endpoint', async () => {
  const captures = [];
  const httpErrors = [];
  const deleteResponses = [];
  await withPage(async (page) => {
    page.on('response', (response) => {
      if (response.request().method() === 'DELETE' && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/')) deleteResponses.push(response);
    });
    let settings = await openNotificationSettings(page);
    const rejected = page.waitForResponse((response) => response.request().method() === 'PUT'
      && response.url().includes('/api/account/push/subscriptions/') && response.status() === 422);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.deepEqual(await (await rejected).json(), { error: 'unsupported-endpoint' });
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() === 1);
    assert.equal(await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint), subscription.endpoint, 'failed unsubscribe retains the attempted endpoint');
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1);
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed browser release retains cleanup');
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null, 'the registered browser now has no subscription');
    settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click({ trial: true });
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1, 'no automatic PUT follows rejection or reload');
    const put = captures.find((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    const deletes = captures.filter((entry) => entry.method === 'DELETE' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.ok(deletes.length <= 1, 'at most one DELETE targets the rejected installation');
    assert.ok(deletes.every((entry) => entry.path === put.path), 'any DELETE targets the attempted installation');
    assert.equal(deleteResponses.length, deletes.length, 'each observed DELETE has a response');
    for (const response of deleteResponses) {
      assert.equal(response.status(), 404);
      assert.deepEqual(await response.json(), { error: 'subscription-not-found' });
    }
    assert.deepEqual(httpErrors, [`PUT ${target.origin}${put.path} 422`, ...deletes.map(() => `DELETE ${target.origin}${put.path} 404`)], 'only the attempted PUT and any exact missing-installation DELETE fail');
    assertMutationsBoundTo(account.id, captures, 'rejected first opt-in cleanup');
  }, {
    captures,
    browser: { unsubscribeSucceeds: false },
    subscriptionStatus: (request) => request.method() === 'PUT' ? 422 : 404,
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel, url }) => {
      const match = /^(PUT|DELETE) \/api\/account\/push\/subscriptions\/[^ ]+ (422|404)$/.exec(responseLabel);
      if (!match || !((match[1] === 'PUT' && match[2] === '422') || (match[1] === 'DELETE' && match[2] === '404'))) return false;
      httpErrors.push(`${match[1]} ${url} ${match[2]}`); return true;
    },
    allowConsoleError: (message) => message.includes('422') || message.includes('404 (Not Found)'),
  });
});

test('absent browser subscription does not erase uncertain remote revocation', async () => {
  const captures = [];
  const httpErrors = [];
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    const initialFocusUpdate = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const focusResponse = await initialFocusUpdate;
    assert.equal(await focusResponse.finished(), null, 'initial focus update finishes before dropping the browser endpoint');
    assert.equal(focusResponse.status(), 200, 'the initial focus update succeeds before dropping the browser endpoint');
    const put = captures.find((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.ok(put, 'preflight confirms the remote installation');
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null);
    const failed = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname === put.path && response.status() === 503);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    assert.equal(await (await failed).finished(), null, 'the failed remote response finishes before reload');
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0, 'uncertain remote revoke remains retry-only');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')));
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1);
    assert.deepEqual(httpErrors, [`DELETE ${target.origin}${put.path} 503`], 'only the exact failed revocation is observed');
    assertMutationsBoundTo(account.id, captures, 'uncertain revoke with absent browser endpoint');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 503 : 200,
    allowHttpError: ({ responseLabel, url }) => {
      if (!responseLabel.startsWith('DELETE /api/account/push/subscriptions/') || !responseLabel.endsWith(' 503')) return false;
      httpErrors.push(`DELETE ${url} 503`); return true;
    },
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a failed remote and browser revocation remains retryable without retaining active consent', async () => {
  const captures = [];
  let deleteStatus = 204;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    deleteStatus = 503;
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'failed revocation removes active consent immediately');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed revocation retains only a private cleanup record for retry');
    const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await retryDisable.click({ trial: true });
    assert.equal(await retryDisable.isDisabled(), false, 'the user can retry a failed revocation');
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0, 'a failed opt-out never exposes the action that could re-enable consent');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'the browser endpoint release was attempted even while the remote DELETE failed');

    deleteStatus = 204;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    await retryDisable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click({ trial: true });
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'a successful retry clears the cleanup record');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 2, 'the retry releases the original browser subscription');
    assertMutationsBoundTo(account.id, captures, 'failed revocation retry');
  }, {
    captures,
    subscriptionStatus(request) {
      return request.method() === 'DELETE' ? deleteStatus : 200;
    },
    browser: { unsubscribeSucceeds: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a reload after failed remote and browser revocation preserves cleanup-only recovery', async () => {
  const captures = [];
  let deleteStatus = 503;
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    const failedInitialDelete = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && response.url().includes('/api/account/push/subscriptions/') && response.status() === 503);
    const failedInitialDeleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE'
      && request.url().includes('/api/account/push/subscriptions/'));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await Promise.all([failedInitialDelete, failedInitialDeleteFinished]);
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await retryDisable.click({ trial: true });
    assert.equal(await retryDisable.isDisabled(), false, 'the persisted cleanup-only identity remains retryable after reload');
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0, 'cleanup-only recovery cannot expose a new opt-in');
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0, 'cleanup-only recovery cannot expose an opt-in retry');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'reload does not revive active consent from the cleanup record');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'reload retains the cleanup identity while both channels remain unavailable');

    deleteStatus = 204;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    const retryDeleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE'
      && request.url().includes('/api/account/push/subscriptions/'));
    await retryDisable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click({ trial: true });
    await retryDeleteFinished;
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the explicit cleanup retry clears its durable identity after either channel succeeds');
    assertMutationsBoundTo(account.id, captures, 'reloaded cleanup-only revocation');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a cleanup storage failure still attempts both revocation channels and retains retryable consent', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'a failed cleanup write cannot suppress browser revocation');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 1, 'a failed cleanup write cannot suppress remote revocation');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), 'when neither revocation channel succeeds, the original consent remains a retry identity');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the fixture rejects only the separate cleanup record');
    assertMutationsBoundTo(account.id, captures, 'cleanup storage failure');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 503 : 200,
    browser: { cleanupStorageFails: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a recovered cleanup store lets the Disable retry unsubscribe the retained browser endpoint', async () => {
  const captures = [];
  let deleteStatus = 503;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await page.evaluate(() => {
      window.__timetagPushBrowserFixture.setCleanupStorageFails(false);
      window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true);
    });
    deleteStatus = 204;
    const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await retryDisable.click({ trial: true });
    await retryDisable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click({ trial: true });
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 2, 'the recovered retry invokes the browser unsubscription instead of only clearing UI state');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 2, 'the recovered retry also retries remote revocation');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'no active consent remains after the recovered retry');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the recovered retry clears durable cleanup state');
    assertMutationsBoundTo(account.id, captures, 'recovered cleanup-storage revocation');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    browser: { cleanupStorageFails: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a recovered cleanup store offers a fresh Disable retry only after the failed withdrawal closes', async () => {
  const captures = [];
  const deleteResponses = [];
  const expectedErrors = [];
  const expectedErrorUrls = [];
  const subscriptionWrites = () => captures
    .filter(({ method, path }) => ['PUT', 'DELETE'].includes(method) && path.startsWith('/api/account/push/subscriptions/'))
    .map(({ method, path }) => [method, path]);
  let deleteStatus = 503;
  let retryWasActionableWhileHeld;

  await withPage(async (page) => {
    page.on('response', (response) => {
      if (response.request().method() === 'DELETE') deleteResponses.push([response.url(), response.status()]);
    });
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await enable.click();
    await disable.click({ trial: true });
    const enabledState = await browserPushState(page);
    assert.equal(enabledState.endpoint, subscription.endpoint);
    assert.ok(enabledState.consent.some(([key]) => key === 'timetag-web-push-installation'));
    const [[method, installationPath]] = subscriptionWrites();
    assert.deepEqual(subscriptionWrites(), [['PUT', installationPath]]);
    assert.equal(method, 'PUT');
    const installationUrl = target.origin + installationPath;
    expectedErrors.push(`DELETE ${installationPath} 503`);
    expectedErrorUrls.push(installationUrl);

    const admission = fixtureAdmission.get(page.context());
    assert.ok(admission, 'observe grants for the actual browser page');
    const checkpoint = admission.events.length;
    const withdrawals = () => admission.events.slice(checkpoint)
      .filter((entry) => entry.page === page && entry.action === 'push/withdraw');
    const holdReached = deferFixture();
    const releaseClose = deferFixture();
    let held = false;
    await page.route(target.origin + '/api/account/admission/push/settle', async (route) => {
      const request = route.request();
      const firstWithdrawal = withdrawals()[0];
      if (!held && request.method() === 'POST' && request.postData() === null
        && firstWithdrawal?.grant?.token
        && request.headers()['x-timetag-push-permit'] === firstWithdrawal.grant.token) {
        held = true;
        holdReached.resolve();
        await releaseClose.promise;
      }
      await route.fallback();
    });

    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    const firstClose = nextFixtureWriteClosure(page, 'DELETE', 'settle', installationPath);
    const failedState = { ...enabledState, unsubscribes: enabledState.unsubscribes + 1 };
    try {
      await disable.click();
      await waitForFixtureSignal(holdReached.promise, 'first failed Disable parent settlement');
      assert.deepEqual(withdrawals().map(({ body }) => body.installationId), [installationPath.split('/').at(-1)]);
      assert.deepEqual(deleteResponses, [[installationUrl, 503]]);
      assert.deepEqual(await browserPushState(page), failedState);
      await page.evaluate(() => {
        window.__timetagPushBrowserFixture.setCleanupStorageFails(false);
        window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true);
      });
      deleteStatus = 204;
      // Let Chrome paint the UI with the first settlement still withheld.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      retryWasActionableWhileHeld = await disable.isVisible() && await disable.isEnabled();
      assert.equal(withdrawals().length, 1, 'recovery cannot start a withdrawal while the first close is held');
      assert.deepEqual(subscriptionWrites(), [['PUT', installationPath], ['DELETE', installationPath]]);
      assert.deepEqual(await browserPushState(page), failedState);
    } finally {
      releaseClose.resolve();
    }

    assert.equal(await (await firstClose).finished(), null, 'the exact first withdrawal closes before retry');
    await disable.click({ trial: true });
    assert.equal(withdrawals().length, 1, 'settlement cannot replay the withdrawal without a fresh action');
    assert.deepEqual(subscriptionWrites(), [['PUT', installationPath], ['DELETE', installationPath]]);
    assert.deepEqual(await browserPushState(page), failedState);

    const retryClose = nextFixtureWriteClosure(page, 'DELETE', 'settle', installationPath);
    await disable.click();
    assert.equal(await (await retryClose).finished(), null);
    await enable.click({ trial: true });
    assert.equal(withdrawals().length, 2, 'one fresh explicit action starts one retry');
    assert.deepEqual(deleteResponses, [[installationUrl, 503], [installationUrl, 204]]);
    assert.deepEqual(subscriptionWrites(), [['PUT', installationPath], ['DELETE', installationPath], ['DELETE', installationPath]]);
    assert.deepEqual(await browserPushState(page), {
      ...enabledState, endpoint: null, consent: [], unsubscribes: enabledState.unsubscribes + 2,
    });
    assertMutationsBoundTo(account.id, captures, 'recovered cleanup after the failed withdrawal settles');
  }, {
    captures,
    browser: { cleanupStorageFails: true },
    onlyFixtureRequests: true,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    expectedErrors,
    expectedErrorUrls,
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
  assert.equal(retryWasActionableWhileHeld, false, 'Disable retry must not be actionable while the previous withdrawal is still closing');
});

test('Focus delivery retries its first unavailable update and keeps the initiating account binding', async () => {
  const captures = [];
  let focusedAttempts = 0;
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    await title.fill('Focus retry task');
    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pomodoro', exact: true }).click();
    await page.getByRole('button', { name: 'Add & start', exact: true }).click();
    await page.getByText('Focus retry task', { exact: true }).waitFor();

    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const firstFailure = page.waitForResponse((response) =>
      response.url().includes('/api/account/push/focus/') && response.status() === 503,
    );
    await settings.getByRole('checkbox', { name: 'Mute ordinary reminder sound and system notifications during Pomodoro focus sessions', exact: true }).check();
    await firstFailure;
    const recovered = page.waitForResponse((response) =>
      response.url().includes('/api/account/push/focus/') && response.status() === 200,
    );
    await recovered;

    const focused = captures.filter((entry) => entry.path.startsWith('/api/account/push/focus/') && entry.body?.quietUntil !== null);
    assert.equal(focused.length, 2, 'one failed focus update is retried exactly once after the bounded retry delay');
    assertMutationsBoundTo(account.id, captures, 'focus retry');
  }, {
    captures,
    focusStatus(body) {
      if (body?.quietUntil === null) return 200;
      focusedAttempts += 1;
      return focusedAttempts === 1 ? 503 : 200;
    },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/focus/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a portable restore with the same reminder id reconciles changed intent and retires its disabled copy', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  let lastSchedule = null;
  let version = 0;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const original = await createConfirmedRemoteReminder(page, { title: 'Portable same-id reminder', time: '09:01' });
    const originalCommands = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    const changedOccurrence = '2035-01-01T09:20:00.000Z';
    const changedResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.schedule?.nextOccurrenceAt === changedOccurrence
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: true,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await changedResponse;
    const reconciliation = captures.slice(originalCommands).find((entry) => entry.body?.reminderId === original.id
      && entry.body?.schedule?.nextOccurrenceAt === changedOccurrence);
    assert.ok(reconciliation, 'a restored active reminder with stripped remote metadata sends its changed local schedule instead of trusting the old same-id ledger entry');
    assert.ok(['create', 'update'].includes(reconciliation.body.operation), 'the portable reconciliation is an observable schedule create or update, not a no-op');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'loading the restored snapshot preserves the original permission request count');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'loading the restored snapshot preserves the original browser subscription count');

    const disabledCancel = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: false,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await disabledCancel;
    const cancellation = captures.findLast((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === original.id);
    assert.ok(cancellation, 'the disabled same-id restore targets the previously remote schedule for cancellation');
    assert.ok(cancellation.body.scheduleId || cancellation.body.expectedVersion, 'the restore cancellation retains a scoped remote identity rather than broadcasting an unscoped delete');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'the disabled restored snapshot never asks for notification permission');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the disabled restored snapshot never creates a browser subscription');
    const commandsBeforeReactivation = captures.length;
    const reactivatedResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.schedule?.nextOccurrenceAt === changedOccurrence
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: true,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await reactivatedResponse;
    assert.ok(
      captures.slice(commandsBeforeReactivation).some((entry) => ['create', 'update'].includes(entry.body?.operation)
        && entry.body?.reminderId === original.id && entry.body?.schedule?.nextOccurrenceAt === changedOccurrence),
      'an enabled same-id restore after cancellation explicitly reactivates its schedule instead of assuming the server is still active',
    );
    assertMutationsBoundTo(account.id, captures, 'portable same-id restore');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.schedule) lastSchedule = command.schedule;
      version += 1;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: command.operation !== 'cancel',
          deleted: false,
          schedule: lastSchedule,
          remote: {
            state: command.operation === 'cancel' ? 'cancelled' : 'active',
            scheduleId: 'portable-restore-schedule',
            version,
            occurrenceId: `portable-restore-schedule:${lastSchedule.nextOccurrenceAt}`,
            ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  }, { captures, syncServer });
});

async function assertDelayedCreateRetirement({ firstCancelTransportFailure = false, restoreAfterRetirement = false, restoreWhileCancellationPending = false } = {}) {
  const captures = [];
  let releaseCreate;
  const createRelease = new Promise((resolve) => { releaseCreate = resolve; });
  let acknowledgeCreate;
  const createAcknowledged = new Promise((resolve) => { acknowledgeCreate = resolve; });
  let latestSchedule = null;
  let cancelAttempts = 0;
  let remoteVersion = 0;
  let remoteActive = false;
  const syncServer = createSyncServer();
  let pageUnderTest;
  let releaseCancellation;
  const cancellationReleased = new Promise((resolve) => { releaseCancellation = resolve; });
  await withPage(async (page) => {
    pageUnderTest = page;
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const title = 'Create acknowledged after planner deletion';
    const createRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'create');
    await createConfirmedRemoteReminder(page, { title, time: '09:05', confirmed: false });
    const pendingCreate = await createRequest;
    const createCommand = pendingCreate.postDataJSON();
    assert.equal(createCommand.reminderId !== undefined, true, 'the held request is a concrete remote create');
    const cancelRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel'
      && request.postDataJSON()?.reminderId === createCommand.reminderId);
    const createResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'create'
      && response.request().postDataJSON()?.reminderId === createCommand.reminderId
      && response.status() === 200);
    const cancelResponse = firstCancelTransportFailure ? null : page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === createCommand.reminderId
      && response.status() === 200);
    const firstCancelFailure = firstCancelTransportFailure
      ? page.waitForEvent('requestfailed', (request) => request.url().includes('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === createCommand.reminderId)
      : null;
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, createCommand.reminderId);
    releaseCreate();
    let restoredWhileCancellationPending = false;
    let restoreResponse = null;
    if (restoreWhileCancellationPending) {
      await Promise.all([cancelRequest, createResponse]);
      restoreResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      publishRemoteReminder(syncServer, { id: createCommand.reminderId, title, kind: 'scheduled', enabled: true, deleted: false, schedule: createCommand.schedule, remote: { state: 'active' } }, remoteVersion + 1);
      const restoredAccountSnapshot = page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active') === true;
      }, [account.id, createCommand.reminderId]);
      // Publishing only makes the synthetic feed eligible for the next pull.
      // A focus-triggered pull proves the client has actually observed the
      // restored account record before the held cancellation can complete.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await restoredAccountSnapshot;
      restoredWhileCancellationPending = true;
      releaseCancellation();
      await cancelResponse;
    } else if (firstCancelTransportFailure) {
      await Promise.all([cancelRequest, createResponse, firstCancelFailure]);
      await page.waitForFunction((reminderId) => {
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return ledger?.retired?.some((reminder) => reminder.id === reminderId && reminder.pendingRetirement === true) === true;
      }, createCommand.reminderId);
      const retryResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === 'cancel'
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      await page.clock.fastForward(1_000);
      await retryResponse;
    } else {
      await Promise.all([cancelRequest, createResponse, cancelResponse]);
    }
    if (!restoredWhileCancellationPending) await page.waitForFunction((expectedTitle) => ![...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .some((heading) => heading.textContent === expectedTitle), title);
    if (!restoredWhileCancellationPending) await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return Array.isArray(ledger?.reminders) && !ledger.reminders.some((reminder) => reminder.id === reminderId);
    }, createCommand.reminderId);
    const cancelCountBeforeReload = captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId).length;
    assert.equal(cancelCountBeforeReload, firstCancelTransportFailure ? 2 : 1, 'retirement has exactly one initial cancellation and, only after the injected transport failure, one bounded retry');
    assert.equal(remoteActive, false, 'the completed retirement leaves the remote schedule inactive after either the first cancellation or its bounded retry');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'deleting data during a pending command never re-asks permission in the active document');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'deleting data during a pending command never creates another browser subscription in the active document');
    if (restoreAfterRetirement) {
      restoreResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      publishRemoteReminder(syncServer, { id: createCommand.reminderId, title, kind: 'scheduled', enabled: true, deleted: false, schedule: createCommand.schedule, remote: { state: 'active' } }, remoteVersion + 1);
    }
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: 'All', exact: true }).waitFor();
    const postReloadSettings = await openNotificationSettings(page);
    await postReloadSettings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await postReloadSettings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await postReloadSettings.waitFor({ state: 'hidden' });
    if (!restoreAfterRetirement && !restoredWhileCancellationPending) await page.waitForFunction((expectedTitle) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ![...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].some((heading) => heading.textContent === expectedTitle)
        && Array.isArray(ledger?.reminders) && ledger.reminders.length === 0;
    }, title);
    if (!restoreAfterRetirement && !restoredWhileCancellationPending) {
      assert.equal(await page.getByText(title, { exact: true }).count(), 0, 'the late create acknowledgement never recreates the deleted local reminder');
    }
    assert.equal(
      captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId).length,
      cancelCountBeforeReload,
      'the retirement receipt survives reload and does not send a duplicate cancellation',
    );
    const createCapture = captures.find((entry) => entry.body?.operation === 'create' && entry.body?.reminderId === createCommand.reminderId);
    const cancelCapture = captures.find((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId);
    assert.ok(createCapture && cancelCapture, 'the observable lifecycle includes both the delayed create and its compensating cancel');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'reload after retirement never asks permission again');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'reload after retirement never creates another browser subscription');
    if (restoreAfterRetirement || restoredWhileCancellationPending) {
      const cancellation = captures.findLast((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId);
      assert.ok(cancellation?.body?.intentSequence, 'the retirement establishes a server-facing intent floor');
      await restoreResponse;
      const restoredCommand = captures.findLast((entry) => ['create', 'update'].includes(entry.body?.operation) && entry.body?.reminderId === createCommand.reminderId);
      assert.ok(restoredCommand.body.intentSequence > cancellation.body.intentSequence, 'a portable restore starts above the durable retirement fence');
      assert.equal(restoredCommand.body.title, undefined, 'restoring a retired reminder still keeps its text on the device');
      await page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active')
          && ledger?.reminders?.some((reminder) => reminder.id === reminderId && reminder.active === true);
      }, [account.id, createCommand.reminderId]);
      const commandsBeforeSecondReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active');
      }, [account.id, createCommand.reminderId]);
      assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeSecondReload, 'an acknowledged restored reminder does not send a duplicate command after reload');
    }
    assertMutationsBoundTo(account.id, captures, 'late create retirement');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    ...(firstCancelTransportFailure ? {
      allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED',
      allowRequestFailure: ({ request }) => request.url().includes('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'cancel',
      expectedRequestFailureCount: 1,
    } : {}),
    async reminderCommandResponse(command) {
      if (command.schedule) latestSchedule = command.schedule;
      if (command.operation === 'create') {
        await waitForFixtureSignal(createRelease, 'delayed create release');
        acknowledgeCreate();
      }
      if (command.operation === 'cancel') {
        await waitForFixtureSignal(createAcknowledged, 'delayed create acknowledgement');
        if (restoreWhileCancellationPending) await waitForFixtureSignal(cancellationReleased, 'late cancellation release');
        cancelAttempts += 1;
        if (firstCancelTransportFailure && cancelAttempts === 1) {
          await pageUnderTest.waitForFunction((reminderId) => {
            const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
            return ledger?.retired?.some((reminder) => reminder.id === reminderId && reminder.pendingRetirement === true) === true;
          }, command.reminderId);
          return { transportError: 'failed' };
        }
      }
      if (command.operation === 'create') remoteActive = true;
      if (command.operation === 'cancel') remoteActive = false;
      remoteVersion += 1;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: command.operation !== 'cancel',
          deleted: false,
          schedule: latestSchedule,
          remote: {
            state: command.operation === 'cancel' ? 'cancelled' : 'active',
            scheduleId: 'late-create-schedule',
            version: remoteVersion,
            occurrenceId: `late-create-schedule:${latestSchedule.nextOccurrenceAt}`,
            ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  });
}

test('a delayed create acknowledged after local data deletion is retired once without recreating local data', async () => {
  await assertDelayedCreateRetirement();
});

test('a delayed create retirement retries exactly once after its first post-acknowledgement transport failure', async () => {
  await assertDelayedCreateRetirement({ firstCancelTransportFailure: true });
});

test('a portable restore after retirement starts above the durable cancellation fence', async () => {
  await assertDelayedCreateRetirement({ restoreAfterRetirement: true });
});

test('a lost committed cancellation response cannot retire a restored same-id reminder', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  const title = 'Restore after a lost cancellation response';
  let schedule = null;
  let serverVersion = 0;
  let serverIntent = 0;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const original = await createConfirmedRemoteReminder(page, { title, time: '09:05' });
    const cancellationFailure = page.waitForEvent('requestfailed', (request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === original.id);
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, original.id);
    await cancellationFailure;

    const staleRestoreConflict = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.expectedVersion === 1
      && response.request().postDataJSON()?.intentSequence === 3
      && response.status() === 409);
    const restored = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.expectedVersion === 2
      && response.request().postDataJSON()?.intentSequence === 4
      && response.status() === 200);
    publishRemoteReminder(syncServer, original, (syncServer.revisions.get(`reminder:${original.id}`) ?? 0) + 1);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await staleRestoreConflict;
    await restored;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([accountId, reminderId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId
        && reminder.remote?.state === 'active')
        && ledger?.reminders?.some((reminder) => reminder.id === reminderId && reminder.version === 3 && reminder.intentSequence === 4);
    }, [account.id, original.id]);
    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([accountId, reminderId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active');
    }, [account.id, original.id]);
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the acknowledged restored reminder does not replay after reload');
    assertMutationsBoundTo(account.id, captures, 'lost cancellation response restore');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED' || message.includes('409 (Conflict)'),
    allowRequestFailure: ({ request }) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel',
    expectedRequestFailureCount: 1,
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    reminderCommandResponse(command) {
      if (command.schedule) schedule = command.schedule;
      if (command.operation === 'cancel') {
        assert.equal(command.expectedVersion, 1, 'the retirement targets the confirmed remote record');
        assert.equal(command.intentSequence, 2, 'the retirement raises the original intent sequence');
        serverVersion = 2;
        serverIntent = 2;
        return { transportError: 'failed' };
      }
      if (command.operation === 'update' && command.expectedVersion === 1) {
        assert.equal(command.intentSequence, 3, 'the restored copy starts above the cancellation fence');
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: command.reminderId,
              kind: 'scheduled',
              enabled: false,
              deleted: false,
              schedule,
              remote: {
                state: 'cancelled', scheduleId: 'lost-response-schedule', version: serverVersion,
                occurrenceId: `lost-response-schedule:${schedule.nextOccurrenceAt}`, intentSequence: serverIntent,
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      if (command.operation === 'update') {
        assert.equal(command.expectedVersion, 2, 'the retry uses the server cancellation version');
        assert.equal(command.intentSequence, 4, 'the retry advances beyond both local intents');
        serverVersion = 3;
        serverIntent = 4;
      } else {
        serverVersion = 1;
        serverIntent = command.intentSequence;
      }
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: true,
          deleted: false,
          schedule,
          remote: {
            state: 'active', scheduleId: 'lost-response-schedule', version: serverVersion,
            occurrenceId: `lost-response-schedule:${schedule.nextOccurrenceAt}`, intentSequence: serverIntent,
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  });
});

test('a same-id restore during pending retirement resumes above the late cancellation fence', async () => {
  await assertDelayedCreateRetirement({ restoreWhileCancellationPending: true });
});

test('a retirement ledger write failure cannot dispatch a cancellation from stale active identity', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  const title = 'Retirement waits for its ledger fence';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:05' });
    const originalIntentSequence = await page.evaluate(([accountId, reminderId]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const installation = ledger?.accountId === accountId && ledger?.reminders?.find((entry) => entry.id === reminderId);
      if (typeof installation?.intentSequence !== 'number') throw new Error('missing confirmed installation intent sequence');
      return installation.intentSequence;
    }, [account.id, reminder.id]);
    const originalSetItem = await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      function failLedgerWrite(key, value) {
        if (key === 'timetag-push-synced-reminders') {
          window.__timetagLedgerWriteFaults = (window.__timetagLedgerWriteFaults ?? 0) + 1;
          throw new DOMException('fixture ledger write failure', 'QuotaExceededError');
        }
        return original.call(this, key, value);
      }
      failLedgerWrite.__timetagOriginal = original;
      Storage.prototype.setItem = failLedgerWrite;
      return true;
    });
    assert.equal(originalSetItem, true, 'the test installs a ledger-only persistence fault after the active identity is confirmed');
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, reminder.id);
    await page.waitForFunction(() => window.__timetagLedgerWriteFaults > 0);
    assert.equal(captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === reminder.id).length, 0, 'a stale active ledger cannot issue cancellation before its retirement fence persists');
    const cancellationAfterRecovery = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === reminder.id);
    await page.evaluate(() => {
      const failed = Storage.prototype.setItem;
      if (!failed.__timetagOriginal) throw new Error('missing original Storage.setItem');
      Storage.prototype.setItem = failed.__timetagOriginal;
    });
    await page.clock.fastForward(1_000);
    const cancellation = await cancellationAfterRecovery;
    assert.ok(cancellation.postDataJSON().intentSequence > originalIntentSequence, 'the first cancellation after recovery is above the confirmed active identity');
    await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.retired?.some((entry) => entry.id === reminderId && entry.retired === true)
        && !ledger?.reminders?.some((entry) => entry.id === reminderId);
    }, reminder.id);
    assertMutationsBoundTo(account.id, captures, 'ledger-write retirement recovery');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
  });
});

async function assertRemoteSnoozeStaysLocal({ cadence, title }) {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    if (cadence === 'daily') {
      await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
      await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    }
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await card.waitFor();
    const confirmedInstallation = await page.waitForFunction(() => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((candidate) => candidate.active === true && candidate.version === 1) ?? false;
    });
    const reminder = await confirmedInstallation.jsonValue();
    const command = captures.find((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.ok(command, 'the active installation receives a title-free reminder schedule command');
    assert.equal(command.body.title, undefined, 'remote scheduling never uploads the reminder title');
    assertMutationsBoundTo(account.id, captures, `${cadence} reminder scheduling`);

    await page.clock.fastForward(60_000);
    const toast = page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${title}` });
    await toast.waitFor({ state: 'visible' });
    assert.deepEqual(
      await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()),
      [],
      'the confirmed remote occurrence does not duplicate a local system alert',
    );

    const startedAt = await page.evaluate(() => Date.now());
    await card.getByRole('button', { name: `Snooze for 10 minutes: ${title}`, exact: true }).click();
    const ledgerEntry = await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const value = ledger?.reminders?.find((candidate) => candidate.id === reminderId);
      return value?.active === true && value?.version === 1 ? value : false;
    }, reminder.id);
    const stored = await ledgerEntry.jsonValue();
    assert.equal(stored.version, 1, 'a device-only snooze does not increment the active installation ledger version');
    assert.equal(
      captures.filter((entry) => entry.path === '/api/account/push/reminders/commands' && entry.body?.operation === 'update').length,
      0,
      'a device-only snooze never writes an unchanged or past schedule to the push service',
    );

    await page.clock.fastForward(10 * 60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const delivered = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
    assert.equal(delivered.length, 1, 'the device-only snooze keeps exactly one local system alert');
    assert.equal(delivered[0].title, 'TimeTag', 'the snooze uses the regular local system-notification title');
    assert.equal(delivered[0].body, `Reminder: ${title}`, 'the snooze uses the regular local system-notification content');
    assert.match(delivered[0].tag, /^reminder:/, 'the local snooze retains its own occurrence receipt identity');
  }, { captures, clockTime: '2035-01-01T09:00:00.000Z', timezoneId: 'UTC' });
}

test('a confirmed remote schedule suppresses only regular local alerts and keeps daily and once snoozes device-local', async () => {
  await assertRemoteSnoozeStaysLocal({ cadence: 'daily', title: 'Remote daily reminder with local snooze' });
  await assertRemoteSnoozeStaysLocal({ cadence: 'once', title: 'Remote one-time reminder with local snooze' });
});

test('a delayed remote update cannot replace a newer device-only snooze receipt', async () => {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let heldUpdate = false;
  const title = 'Daily reminder with delayed update';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    await page.clock.fastForward(60_000);
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${title}`, exact: true }).click();
    const editor = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill(`${title} edited`);
    const updateRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands') && request.postDataJSON()?.operation === 'update');
    const updateResponse = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands') && response.request().postDataJSON()?.operation === 'update');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await updateRequest;
    const editedCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: `${title} edited`, exact: true }) });
    await editedCard.getByRole('button', { name: `Snooze for 10 minutes: ${title} edited`, exact: true }).click();
    const beforeResponse = await page.waitForFunction(([expectedTitle, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const reminder = raw && JSON.parse(raw).reminders.find((item) => item.title === expectedTitle);
      return reminder?.snoozedUntil && reminder?.snoozedForOccurrenceId ? reminder : false;
    }, [`${title} edited`, account.id]);
    const snoozeBeforeResponse = await beforeResponse.jsonValue();
    releaseUpdate();
    const { reminder: { remote: { version: acknowledgedVersion } } } = await (await updateResponse).json();
    await page.waitForFunction(([reminderId, version]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.some((reminder) => reminder.id === reminderId
        && reminder.active === true && reminder.version === version) === true;
    }, [snoozeBeforeResponse.id, acknowledgedVersion]);
    const afterResponse = await page.waitForFunction(([reminderId, snooze, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const reminder = raw && JSON.parse(raw).reminders.find((item) => item.id === reminderId);
      return reminder?.remote?.state === 'active' && reminder?.snoozedUntil === snooze.snoozedUntil && reminder?.snoozedForOccurrenceId === snooze.snoozedForOccurrenceId ? reminder : false;
    }, [snoozeBeforeResponse.id, snoozeBeforeResponse, account.id]);
    const persisted = await afterResponse.jsonValue();
    assert.equal(persisted.lastFiredOccurrenceId, snoozeBeforeResponse.lastFiredOccurrenceId, 'the earlier server response preserves the local observed occurrence');
    assert.equal(persisted.snoozeConsumedOccurrenceId, snoozeBeforeResponse.snoozeConsumedOccurrenceId, 'the earlier server response preserves local snooze delivery state');
    assert.equal(heldUpdate, true, 'the test observed the intended delayed update path');
    assertMutationsBoundTo(account.id, captures, 'delayed update snooze');
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async reminderCommandResponse(command) {
      if (command.operation === 'update') {
        heldUpdate = true;
        await updateReleased;
        const version = (command.expectedVersion ?? 0) + 1;
        return {
          kind: 'success',
          reminder: {
            id: command.reminderId,
            kind: 'scheduled',
            enabled: true,
            deleted: false,
            schedule: command.schedule,
            remote: {
              state: 'active',
              scheduleId: 'browser-test-schedule',
              version,
              occurrenceId: `browser-test-schedule:${command.schedule.nextOccurrenceAt}`,
              intentSequence: command.intentSequence,
              issuedAt: new Date().toISOString(),
            },
          },
        };
      }
      return undefined;
    },
  });
});

async function assertConfirmedDeliveryFallback({ linkedTaskTitle } = {}) {
  const captures = [];
  let fallbackCalls = 0;
  const title = 'Fallback after remote delivery failure';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    let reminder;
    if (linkedTaskTitle) {
      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(linkedTaskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(linkedTaskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(linkedTaskTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/account/push/reminders/commands'
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const { reminderId, taskId, taskRevision } = (await createRequest).postDataJSON();
      assert.ok(reminderId && taskId && taskRevision > 0, 'Create identifies a reminder linked to a confirmed task');
      reminder = await page.waitForFunction(({ uid, reminderId }) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        const record = sync?.snapshot?.reminders?.find(({ id }) => id === reminderId);
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const receipt = ledger?.reminders?.find(({ id }) => id === reminderId);
        return record?.remote?.state === 'active' && ledger?.accountId === uid
          && receipt?.confirmed && receipt.active && receipt.version === 1 ? record : false;
      }, { uid: account.id, reminderId }).then((handle) => handle.jsonValue());
      assert.equal(reminder.taskId, taskId);
      assert.equal(reminder.title, linkedTaskTitle, 'the confirmed reminder label repeats the private task title');

      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
        .getByRole('button', { name: 'General', exact: true }).click();
      await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
      await page.getByRole('option', { name: 'Russian', exact: true }).click();
      await page.waitForFunction(() => document.documentElement.lang === 'ru');
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
    } else {
      reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    }
    const firstFallback = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback') && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 0);
    await firstFallback;
    if (linkedTaskTitle) {
      await page.locator('.timetag-toast-card').getByText(`Напоминание: ${linkedTaskTitle}`, { exact: true }).waitFor();
    }
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 2, 'one pending fallback check is followed by one decisive local eligibility check');
    assert.deepEqual(fallback.map((entry) => entry.accountHeader), [encodeURIComponent(account.id), encodeURIComponent(account.id)], 'fallback calls remain bound to the initiating account');
    assert.deepEqual(fallback.map((entry) => Object.keys(entry.body).sort()), [['installationId', 'occurredAt', 'reminderId'], ['installationId', 'occurredAt', 'reminderId']], 'fallback never uploads reminder text or unrelated state');
    assert.equal(fallback[0].body.reminderId, reminder.id, 'fallback identifies the due reminder');
    assert.equal(fallback[0].body.occurredAt, occurredAt, 'fallback uses the canonical scheduled instant');
    if (linkedTaskTitle) {
      assert.deepEqual(fallback.map(({ pendingTask, taskRevision }) => [pendingTask, taskRevision]), [[null, null], [null, null]],
        'both checks arbitrate an ordinary confirmed occurrence without pending Create proof');
      await assertGenericReminderNotification(page, reminder.id, occurredAt, 'Напоминание');
    } else {
      const notifications = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      assert.equal(notifications.length, 1, 'fallback still respects the local system-channel receipt');
      assert.equal(notifications[0].body, `Reminder: ${title}`, 'fallback uses the normal local notification copy');
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    fallbackResponse() {
      fallbackCalls += 1;
      return { state: fallbackCalls === 1 ? 'pending' : 'local' };
    },
  });
}

test('a confirmed remote delivery failure releases one timely local system alert after one pending check', async () => {
  await assertConfirmedDeliveryFallback();
});

test('a confirmed linked reminder with a matching label keeps task text in the Russian toast after fallback', async () => {
  await assertConfirmedDeliveryFallback({ linkedTaskTitle: 'Private task awaiting confirmed fallback' });
});

test('a transient fallback 503 retries on the same scoped reminder before one local delivery', async () => {
  const captures = [];
  let fallbackCalls = 0;
  const title = 'Fallback retries after 503';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    await page.clock.fastForward(60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 0);
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 2, 'one retry follows a transient server rejection at the next bounded checkpoint');
    assert.deepEqual(fallback.map((entry) => entry.accountHeader), [encodeURIComponent(account.id), encodeURIComponent(account.id)], 'the retry remains bound to the initiating account');
    assert.deepEqual(fallback.map((entry) => entry.body.reminderId), [reminder.id, reminder.id], 'the retry cannot change reminder identity');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 1, 'a recovered fallback creates exactly one system notification');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    fallbackResponse() {
      fallbackCalls += 1;
      return fallbackCalls === 1 ? { status: 503 } : { state: 'local' };
    },
    expectedErrors: ['POST /api/account/push/reminders/fallback 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/fallback`],
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a late local fallback grant cannot deliver after the reminder becomes ineligible', async () => {
  const captures = [];
  let releaseFallback;
  const fallbackReleased = new Promise((resolve) => { releaseFallback = resolve; });
  const title = 'Fallback becomes stale before grant';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    const fallbackRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback')
      && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    try {
      await fallbackRequest;
      await page.getByRole('switch', { name: `Disable reminder: ${title}`, exact: true }).click();
      await page.getByRole('switch', { name: `Enable reminder: ${title}`, exact: true }).waitFor();
    } finally {
      releaseFallback();
    }
    await page.clock.fastForward(70_000);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 0, 'a local grant observed after disable cannot show the old reminder');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback').length, 1, 'stale eligibility prevents further fallback retries for the old occurrence');
    assertMutationsBoundTo(account.id, captures, 'stale fallback eligibility');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async fallbackResponse() {
      await waitForFixtureSignal(fallbackReleased, 'stale fallback release');
      return { state: 'local' };
    },
  });
});

async function assertTransientAccountAvailabilityOutage({ title, responseLabel, triggerRefresh, selectOutage }) {
  const captures = [];
  let configStatus = 200;
  let currentStatus = 200;
  let releaseFallback;
  const fallbackReleased = new Promise((resolve) => { releaseFallback = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    const unavailable = page.waitForResponse((response) => `${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}` === responseLabel);
    await selectOutage({ setConfigStatus: (value) => { configStatus = value; }, setCurrentStatus: (value) => { currentStatus = value; } });
    await triggerRefresh(page);
    await unavailable;
    const fallbackRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback')
      && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    try {
      await fallbackRequest;
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), [], 'an outage alone cannot turn remote suppression into an unconditional local system notification');
    } finally {
      releaseFallback();
    }
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 1, 'one acknowledged due occurrence asks the server for one atomic fallback decision');
    assert.equal(fallback[0].accountHeader, encodeURIComponent(account.id), 'fallback is bound to the account that consented to the remote schedule');
    assert.deepEqual(Object.keys(fallback[0].body).sort(), ['installationId', 'occurredAt', 'reminderId'], 'the fallback handoff carries no reminder text or unrelated planner data');
    assert.equal(fallback[0].body.reminderId, reminder.id, 'the fallback handoff targets the acknowledged remote reminder');
    assert.equal(fallback[0].body.occurredAt, '2035-01-01T09:01:00.000Z', 'the fallback handoff uses the canonical due instant');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    configStatus: () => configStatus,
    currentStatus: () => currentStatus,
    async fallbackResponse() {
      await waitForFixtureSignal(fallbackReleased, 'account outage fallback release');
      return { state: 'local' };
    },
    allowHttpError: ({ responseLabel: actualResponseLabel }) => actualResponseLabel === responseLabel,
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
}

test('temporary configuration and account outages cannot bypass the account-bound fallback decision for an acknowledged remote reminder', async () => {
  await assertTransientAccountAvailabilityOutage({
    title: 'Remote reminder during configuration outage',
    responseLabel: 'GET /api/account/push/config 503',
    selectOutage({ setConfigStatus }) { setConfigStatus(503); },
    async triggerRefresh(page) {
      const settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    },
  });
  await assertTransientAccountAvailabilityOutage({
    title: 'Remote reminder during account outage',
    responseLabel: 'GET /api/account/current 503',
    selectOutage({ setCurrentStatus }) { setCurrentStatus(503); },
    async triggerRefresh(page) {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
        .getByRole('button', { name: 'Profile', exact: true }).click();
      await settings.getByRole('tabpanel', { name: 'Account', exact: true })
        .getByText(account.email, { exact: false }).waitFor();
      await page.keyboard.press('Escape');
    },
  });
});

function nextFixtureWriteClosure(page, method, action, installationPath) {
  const admission = fixtureAdmission.get(page.context());
  assert.ok(admission);
  const checkpoint = admission.events.length;
  return nextFixtureResponse(page, `/admission/push/${action}`, 'POST', (response) => {
    const permit = response.request().headers()['x-timetag-push-permit'];
    return response.status() === 204 && admission.events.slice(checkpoint).some((entry) => {
      if (entry.page !== page) return false;
      if (method === 'DELETE') return entry.action === 'push/withdraw' && entry.grant?.token === permit
        && `/api/account/push/subscriptions/${entry.body.installationId}` === installationPath;
      return entry.action === 'push/authorize-write' && entry.headers['x-timetag-push-method'] === method
        && entry.headers['x-timetag-push-permit'] === permit;
    });
  });
}

for (const scenario of ['committed', 'missing retry', 'missing disable']) {
  const committed = scenario === 'committed';
  test(`uncertain first Web Push opt-in after reload (${scenario})`, async () => {
    const captures = [];
    const subscriptionCalls = [];
    const errors = [];
    const records = new Map();
    let firstPut = true;
    await withPage(async (page) => {
      // This route models the public subscription API, including the ambiguous
      // first response; the record map survives document reloads.
      await page.route('**/api/account/push/subscriptions/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const method = request.method();
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        const key = await request.headerValue('Idempotency-Key');
        const pending = await request.headerValue('X-TimeTag-Pending-Create');
        subscriptionCalls.push({ method, path, accountHeader, key, pending, body: request.postDataJSON?.() ?? null });
        if (accountHeader !== encodeURIComponent(account.id)) return route.fulfill({ status: 401 });
        if (method === 'GET') {
          const active = records.has(path);
          return route.fulfill({ status: 200, json: { state: active ? 'active' : 'missing', subscriptionVersion: active ? 1 : null, expiresAt: active ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null } });
        }
        if (method === 'PUT') {
          if (firstPut) {
            firstPut = false;
            if (committed) records.set(path, { key });
            return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
          }
          records.set(path, { key });
          return route.fulfill({ status: 200, json: { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null } });
        }
        if (method === 'DELETE') {
          if (!records.has(path) && pending !== '1') return route.fulfill({ status: 404, json: { error: 'subscription-not-found' } });
          records.delete(path);
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ status: 405 });
      });
      let settings = await openNotificationSettings(page);
      const failed = page.waitForResponse((response) => response.request().method() === 'PUT'
        && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/') && response.status() === 503);
      const finished = page.waitForEvent('requestfinished', (request) => request.method() === 'PUT'
        && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      const putClosed = nextFixtureWriteClosure(page, 'PUT', 'cancel');
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await Promise.all([failed, finished]);
      assert.equal(await (await putClosed).finished(), null);
      const initial = subscriptionCalls.filter((entry) => entry.method === 'PUT');
      assert.equal(initial.length, 1);
      assert.match(initial[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.ok(initial[0].key, 'the initial explicit request carries a retry identity');
      assert.deepEqual(initial[0].body, { consent: true, subscription });
      assert.equal(records.size, committed ? 1 : 0, 'the fixture establishes the intended server outcome');
      await page.reload({ waitUntil: 'networkidle' });
      settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForLoadState('networkidle');
      assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, 1, 'reload and focus never opt in again');
      assert.equal(records.size, committed ? 1 : 0, 'reload cannot create a duplicate server installation');
      const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
      const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      const enable = () => settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled'));
      if (scenario === 'missing disable') {
        await disable.waitFor();
        const removed = page.waitForResponse((value) => value.request().method() === 'DELETE' && new URL(value.url()).pathname === initial[0].path && value.status() === 204);
        const withdrawalClosed = nextFixtureWriteClosure(page, 'DELETE', 'settle', initial[0].path);
        await disable.click();
        await removed;
        assert.equal(await (await withdrawalClosed).finished(), null);
        await enable().waitFor();
        const deletes = subscriptionCalls.filter((entry) => entry.method === 'DELETE');
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0].pending, '1', 'unconfirmed creation is fenced even when no server record exists');
        assert.equal(records.size, 0);
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, 1, 'withdrawal cannot become an automatic opt-in');
      } else if (!committed) {
        await retry.waitFor();
        const response = page.waitForResponse((value) => value.request().method() === 'PUT' && new URL(value.url()).pathname === initial[0].path && value.status() === 200);
        await retry.click();
        await response;
        await disable.waitFor();
        const puts = subscriptionCalls.filter((entry) => entry.method === 'PUT');
        assert.equal(puts.length, 2, 'only the explicit retry follows the first attempt');
        assert.equal(puts[1].path, initial[0].path, 'retry retains the original installation');
        assert.equal(puts[1].key, initial[0].key, 'retry retains the original idempotency key');
        assert.equal(records.size, 1);
      } else {
        // A recovered active record may be disabled directly; otherwise the
        // explicit recovery control must still be available for this device.
        if (!await disable.isVisible()) {
          await retry.waitFor();
          const response = page.waitForResponse((value) => value.request().method() === 'PUT' && new URL(value.url()).pathname === initial[0].path && value.status() === 200);
          await retry.click();
          await response;
          await disable.waitFor();
        }
        const removed = page.waitForResponse((value) => value.request().method() === 'DELETE' && new URL(value.url()).pathname === initial[0].path && value.status() === 204);
        const withdrawalClosed = nextFixtureWriteClosure(page, 'DELETE', 'settle', initial[0].path);
        await disable.click();
        await removed;
        assert.equal(await (await withdrawalClosed).finished(), null);
        await enable().waitFor();
        const deletes = subscriptionCalls.filter((entry) => entry.method === 'DELETE');
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0].path, initial[0].path, 'withdrawal revokes the original committed installation');
        assert.equal(records.size, 0);
        const putsBeforeReload = subscriptionCalls.filter((entry) => entry.method === 'PUT').length;
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, putsBeforeReload, 'disabled identity cannot be automatically re-enabled');
      }
      assert.ok(subscriptionCalls.every((entry) => entry.path === initial[0].path && entry.accountHeader === encodeURIComponent(account.id)), 'every subscription call is bound to the original installation and account');
      assert.deepEqual(errors, [`PUT ${target.origin}${initial[0].path} 503`]);
    }, {
      captures,
      allowHttpError: ({ responseLabel, url }) => {
        if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
        errors.push(`PUT ${url} 503`); return true;
      },
      expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
    });
  });
}

test('Header sign-out during held peer login permits a fresh Push opt-in without reloading', async () => {
  const nextAccount = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6',
    name: 'Fresh Push owner', email: 'fresh-push-owner@example.test' };
  const replacementEndpoint = 'https://push.invalid/subscription/device-0002';
  const browser = { permission: 'granted', withoutWebLocks: true };
  const prefix = '/api/account/push/subscriptions/';
  const currentUrl = new URL('/api/account/current', baseUrl).href;
  const loginUrl = new URL('/api/account/login', baseUrl).href;
  const logoutUrl = new URL('/api/account/logout', baseUrl).href;
  const password = 'TimeTag synthetic account only';
  const records = new Map();
  const calls = [];
  const accountHistory = [];
  const mutations = () => calls.filter(({ method }) => method !== 'GET');
  const active = { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null };
  const missing = { state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null };
  const profile = (owner, generation) => ({
    ...(owner && { headers: { 'x-timetag-session-generation': generation.repeat(64) } }),
    json: { account: owner, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: owner !== null } },
  });
  let ownerA = account;
  let ownerB = null;
  let reportPeerLogin;
  let releasePeerLogin;
  const peerLoginEntered = new Promise((resolve) => { reportPeerLogin = resolve; });
  const peerLoginHeld = new Promise((resolve) => { releasePeerLogin = resolve; });

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    const peerReads = new Map();
    const statusUrl = new URL('/api/account/admission/push/status', baseUrl).href;
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
    tabB.on('request', (request) => {
      if (request.url() === statusUrl && request.method() === 'POST' && request.postData() === null) {
        peerReads.set(request, { after: accountHistory.at(-1), startedAt: performance.now(), result: null });
      }
    });
    tabB.on('requestfinished', (request) => {
      const read = peerReads.get(request);
      if (read) read.result = 'finished';
    });
    tabB.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText;
      const read = peerReads.get(request);
      if (read) {
        read.result = failure;
        read.elapsedMs = performance.now() - read.startedAt;
      }
      peerErrors.push(`${request.method()} ${request.url()} ${failure}`);
    });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    const browserState = () => Promise.all([tabA, tabB].map((tab) => tab.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return {
        endpoint: (await registration.pushManager.getSubscription())?.endpoint ?? null,
        subscriptions: window.sharedPushSubscriptions(),
        unsubscriptions: window.sharedPushUnsubscriptions(),
      };
    })));
    const accountActionResponse = (tab, url) => {
      const response = tab.waitForResponse((result) => result.url() === url && result.request().method() === 'POST');
      response.catch(() => {});
      return response;
    };
    const watchOwner = (tab, owner) => {
      const response = tab.waitForResponse(async (result) => result.url() === currentUrl
        && result.request().method() === 'GET' && result.status() === 200 && (await result.json()).account?.id === owner.id);
      response.catch(() => {});
      return response;
    };
    const enterCredentials = async (tab, owner) => {
      await tab.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true }).click();
      const dialog = tab.getByRole('dialog', { name: 'TimeTag account', exact: true });
      await dialog.getByLabel('Email', { exact: true }).fill(owner.email);
      await dialog.getByLabel('Password', { exact: true }).fill(password);
      return dialog;
    };
    const postCredentials = (dialog) => dialog.getByRole('button', { name: 'Sign in', exact: true }).last().click();
    const pendingKeys = () => tabA.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:')));

    try {
      await blockUninterceptedRequests(tabB);
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, { signedIn: false });
      // Each tab consumes its own mocked account response. The Push endpoint
      // and persistent consent remain shared across the browser context.
      for (const [tab, readOwner] of [[tabA, () => ownerA], [tabB, () => ownerB]]) {
        await routeFixtureCurrent(tab, currentUrl, (route) => route.fulfill(profile(readOwner(), tab === tabB ? 'b' : ownerA === account ? 'a' : 'c')));
        await tab.route('**/api/account/sync', async (route) => {
          if (tab === tabA && ownerA === account) return route.fallback();
          const request = route.request();
          const body = request.postDataJSON();
          assert.equal(request.method(), 'POST');
          assert.equal(body.expectedUid, readOwner()?.id);
          assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(body.expectedUid));
          assert.deepEqual(body.operations, []);
          return route.fulfill({ json: {
            protocolVersion: 1, requestId: body.requestId, deviceId: body.deviceId, expectedUid: body.expectedUid,
            cursor: 'browser-sync-fresh-push-owner', changes: [], acknowledgements: [], conflicts: [], rejected: [],
          } });
        });
        await tab.route(`**${prefix}**`, async (route) => {
          const request = route.request();
          const sessionId = readOwner()?.id;
          const method = request.method();
          const path = new URL(request.url()).pathname;
          const accountHeader = await request.headerValue('X-TimeTag-Account');
          const key = await request.headerValue('Idempotency-Key');
          const body = request.postDataJSON?.() ?? null;
          calls.push({ method, path, sessionId, accountHeader, key, body });
          if (!sessionId || accountHeader !== encodeURIComponent(sessionId)) return route.fulfill({ status: 403 });
          const recordKey = `${sessionId}:${path}`;
          if (method === 'GET') return route.fulfill({ json: records.has(recordKey) ? active : missing });
          if (method === 'PUT') {
            records.set(recordKey, body?.subscription?.endpoint);
            return sessionId === account.id
              ? route.fulfill({ status: 503, json: { error: 'push-unavailable' } })
              : route.fulfill({ json: active });
          }
          if (method === 'DELETE') {
            records.delete(recordKey);
            return route.fulfill({ status: 204 });
          }
          return route.fulfill({ status: 405 });
        });
      }
      await routeFixtureLogin(tabB, loginUrl, () => 'b'.repeat(64), async (route) => {
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), { email: replacementPushAccount.email, password });
        accountHistory.push('B login request');
        reportPeerLogin();
        await waitForFixtureSignal(peerLoginHeld, 'release B after A reaches signed-out UI', 15_000);
        accountHistory.push('B login result');
        ownerB = replacementPushAccount;
        await route.fulfill({ status: 204 });
      });
      await tabA.route(logoutUrl, async (route) => {
        assert.equal(route.request().method(), 'POST');
        accountHistory.push('A Header logout');
        ownerA = null;
        await route.fulfill({ status: 204 });
      });
      await routeFixtureLogin(tabA, loginUrl, () => 'c'.repeat(64), async (route) => {
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), { email: nextAccount.email, password });
        accountHistory.push('A fresh login request');
        ownerA = nextAccount;
        await route.fulfill({ status: 204 });
      });
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      await installSharedPushRegistration(tabA, null, subscription.endpoint, replacementEndpoint);
      await installSharedPushRegistration(tabB);
      await tabA.evaluate(() => { window.testPushDocument = 'original mounted tab'; });

      let settings = await openNotificationSettings(tabA);
      const firstPut = tabA.waitForResponse((response) => response.request().method() === 'PUT'
        && new URL(response.url()).pathname.startsWith(prefix) && response.status() === 503);
      firstPut.catch(() => {});
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      assert.equal(await (await firstPut).finished(), null);
      await settings.getByText(/^(Web Push could not be enabled\. Try again\.|Web Push is temporarily unavailable\. Try again later\.)$/).waitFor();
      assert.equal(mutations().length, 1);
      const [putA] = mutations();
      assert.match(putA.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.equal(putA.accountHeader, encodeURIComponent(account.id));
      assert.ok(putA.key, 'the uncertain first PUT has an idempotency key');
      assert.deepEqual(putA.body, { consent: true, subscription });
      const remoteBefore = [[`${account.id}:${putA.path}`, subscription.endpoint]];
      assert.deepEqual([...records], remoteBefore, 'the service committed the first installation despite the uncertain response');
      const pendingBefore = await pendingKeys();
      assert.equal(pendingBefore.length, 1, 'the first opt-in left a pending installation');
      const browserBefore = [
        { endpoint: subscription.endpoint, subscriptions: 1, unsubscriptions: 0 },
        { endpoint: subscription.endpoint, subscriptions: 0, unsubscriptions: 0 },
      ];
      assert.deepEqual(await browserState(), browserBefore);

      const peerDialog = await enterCredentials(tabB, replacementPushAccount);
      const loginB = accountActionResponse(tabB, loginUrl);
      const profileB = watchOwner(tabB, replacementPushAccount);
      await postCredentials(peerDialog);
      await waitForFixtureSignal(peerLoginEntered, 'B sends sign-in before A uses Header sign-out');
      await peerDialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
      await tabA.bringToFront();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      const banner = tabA.getByRole('banner');
      await banner.getByRole('button', { name: 'Profile', exact: true }).click();
      const logoutA = accountActionResponse(tabA, logoutUrl);
      await tabA.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      assert.equal((await logoutA).status(), 204);
      await banner.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      await peerDialog.getByRole('button', { name: 'Working…', exact: true }).waitFor();
      assert.deepEqual(accountHistory, ['B login request', 'A Header logout'], 'A completes Header logout before B can settle');
      assert.deepEqual(await browserState(), browserBefore, 'no browser subscription change is admitted during peer sign-in');
      assert.deepEqual(mutations(), [putA], 'no new subscription write is admitted during peer sign-in');
      assert.deepEqual([...records], remoteBefore);

      const peerStatus = nextFixtureResponse(tabB, '/admission/push/status', 'POST', (response) =>
        response.request().postData() === null && response.status() === 200);
      releasePeerLogin();
      assert.equal((await loginB).status(), 204);
      assert.equal(await (await profileB).finished(), null);
      await peerDialog.waitFor({ state: 'hidden' });
      await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).waitFor();
      assert.deepEqual(await (await peerStatus).json(), { state: 'idle' }, 'B finishes its signed-in status read before A starts a new transition');

      const nextDialog = await enterCredentials(tabA, nextAccount);
      const loginA = accountActionResponse(tabA, loginUrl);
      const profileA = watchOwner(tabA, nextAccount);
      await postCredentials(nextDialog);
      assert.equal((await loginA).status(), 204);
      assert.equal(await (await profileA).finished(), null);
      await nextDialog.waitFor({ state: 'hidden' });
      assert.deepEqual(accountHistory, ['B login request', 'A Header logout', 'B login result', 'A fresh login request']);
      assert.equal(await tabA.evaluate(() => window.testPushDocument), 'original mounted tab');
      settings = await openNotificationSettings(tabA);
      const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
      await enable.waitFor();
      assert.deepEqual(mutations(), [putA], 'neither account settlement nor signing in under a different account enables Push');
      assert.deepEqual((await browserState()).map(({ subscriptions }) => subscriptions), [1, 0], 'no browser subscription is created implicitly');

      await enable.click();
      const enabled = settings.getByText('Web Push is enabled on this device.', { exact: true });
      const recoverable = settings.getByText(/^(Web Push could not be enabled\. Try again\.|Web Push is temporarily unavailable\. Try again later\.)$/);
      await enabled.or(recoverable).waitFor();
      const after = await browserState();
      assert.deepEqual({
        enabled: await enabled.isVisible(),
        puts: mutations().filter(({ method }) => method === 'PUT').length,
        endpoints: after.map(({ endpoint }) => endpoint),
        subscriptions: after.map(({ subscriptions }) => subscriptions),
        unsubscriptions: after[0].unsubscriptions + after[1].unsubscriptions,
      }, {
        enabled: true, puts: 2, endpoints: [replacementEndpoint, replacementEndpoint], subscriptions: [2, 0], unsubscriptions: 1,
      }, 'fresh explicit Enable must release the old endpoint and confirm one new installation');
      assert.equal(mutations().length, 2, 'neither later account may write the original owner’s installation');
      const [, putNext] = mutations();
      assert.equal(putNext.method, 'PUT');
      assert.equal(putNext.accountHeader, encodeURIComponent(nextAccount.id));
      assert.equal(putNext.sessionId, nextAccount.id);
      assert.match(putNext.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.notEqual(putNext.path, putA.path);
      assert.ok(putNext.key);
      assert.notEqual(putNext.key, putA.key);
      assert.deepEqual(putNext.body, { consent: true, subscription: { ...subscription, endpoint: replacementEndpoint } });
      assert.deepEqual([...records], [...remoteBefore, [`${nextAccount.id}:${putNext.path}`, replacementEndpoint]]);
      const consent = await tabA.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
      assert.equal(consent?.accountId, nextAccount.id);
      assert.equal(consent?.consent, true);
      assert.equal(putNext.path, `${prefix}${consent?.installationId}`);
      assert.equal(await tabA.evaluate(() => window.testPushDocument), 'original mounted tab');
      const reads = [...peerReads];
      const cancelled = reads.filter(([, read]) => read.result === 'net::ERR_ABORTED');
      assert.ok(cancelled.length <= 1, `peer status reads: ${JSON.stringify(reads.map(([, read]) => read))}`);
      if (cancelled.length === 0) assert.deepEqual(peerErrors, []);
      else {
        const [[request, read]] = cancelled;
        assert.equal(read.after, 'A fresh login request');
        assert.ok(read.elapsedMs < 750, 'the superseded read is cancelled before the bounded status timeout');
        const replacement = reads.slice(reads.findIndex(([item]) => item === request) + 1)
          .find(([, next]) => next.after === read.after && next.result === 'finished');
        assert.ok(replacement, 'the same peer completes a later status read after the cancellation');
        const response = await replacement[0].response();
        assert.equal(response?.status(), 200);
        assert.deepEqual(await response.json(), { state: 'idle' });
        assert.deepEqual(peerErrors, [`${request.method()} ${request.url()} net::ERR_ABORTED`]);
      }
    } finally {
      releasePeerLogin();
      await tabB.close();
    }
  }, {
    browser, onlyFixtureRequests: true, sessionGeneration: 'a'.repeat(64),
    allowHttpError: ({ responseLabel }) => /^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel),
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

test('cold account replacement after an uncertain first Web Push opt-in uses a fresh endpoint', async () => {
  const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
  const replacementEndpoint = 'https://push.invalid/subscription/device-0002';
  const prefix = '/api/account/push/subscriptions/';
  const calls = [];
  const records = new Map();
  const errors = [];
  let currentAccount = account;
  const active = { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null };
  const missing = { state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null };
  const mutations = () => calls.filter(({ method }) => method !== 'GET');

  await withPage(async (page) => {
    const focusResponses = [];
    page.on('response', (response) => {
      if (response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith('/api/account/push/focus/')) {
        focusResponses.push(response);
      }
    });
    await routeFixtureCurrent(page, '**/api/account/current', (route) => route.fulfill({ json: {
      account: currentAccount,
      capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: true },
    } }));
    await page.route('**/api/account/sync', async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      if (currentAccount === account) return route.fallback();
      assert.equal(body.expectedUid, accountB.id);
      assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(accountB.id));
      assert.deepEqual(body.operations, []);
      return route.fulfill({ json: {
        protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
        cursor: 'browser-sync-replacement', changes: [], acknowledgements: [], conflicts: [], rejected: [],
      } });
    });
    await page.route(`**${prefix}**`, async (route) => {
      const request = route.request();
      const method = request.method();
      const path = new URL(request.url()).pathname;
      const sessionId = currentAccount.id;
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const idempotencyKey = await request.headerValue('Idempotency-Key');
      const body = request.postDataJSON?.() ?? null;
      calls.push({ method, path, sessionId, accountHeader, idempotencyKey, body });
      if (accountHeader !== encodeURIComponent(sessionId)) return route.fulfill({ status: 403 });
      const recordKey = `${sessionId}:${path}`;
      if (method === 'GET') return route.fulfill({ json: records.has(recordKey) ? active : missing });
      if (method === 'PUT') {
        records.set(recordKey, body?.subscription?.endpoint);
        if (sessionId === account.id) return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
        return route.fulfill({ json: active });
      }
      if (method === 'DELETE') {
        if (!records.delete(recordKey)) return route.fulfill({ status: 404, json: { error: 'subscription-not-found' } });
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 405 });
    });

    const readBrowserPush = () => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return {
        endpoint: (await registration?.pushManager.getSubscription())?.endpoint ?? null,
        subscriptions: window.__timetagPushBrowserFixture.subscriptions(),
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      };
    });
    const reloadAs = async (owner) => {
      currentAccount = owner;
      const authenticated = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
        && response.status() === 200 && (await response.json()).account?.id === owner.id);
      await page.reload({ waitUntil: 'networkidle' });
      await authenticated;
    };
    const subscriptionResponse = (method, status) => page.waitForResponse((response) => response.request().method() === method
      && new URL(response.url()).pathname.startsWith(prefix) && response.status() === status);

    let settings = await openNotificationSettings(page);
    const failed = subscriptionResponse('PUT', 503);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.equal(await (await failed).finished(), null);
    assert.equal(mutations().length, 1, 'A makes one explicit first PUT before the reload');
    const [putA] = mutations();
    assert.match(putA.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.equal(putA.accountHeader, encodeURIComponent(account.id));
    assert.ok(putA.idempotencyKey, 'A has an original request identity');
    assert.deepEqual(putA.body, { consent: true, subscription });
    const keyA = `${account.id}:${putA.path}`;
    assert.equal(records.get(keyA), subscription.endpoint, 'the service committed A’s installation despite returning 503');
    assert.deepEqual(await readBrowserPush(), { endpoint: subscription.endpoint, subscriptions: 1, unsubscriptions: 0 },
      'A’s endpoint is still attached when the last authenticated document goes away');

    // Change the mocked session at the navigation boundary. The old document
    // never receives a sign-out or a successful account refresh as B.
    await reloadAs(accountB);
    settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor();
    assert.deepEqual(mutations(), [putA], 'the cold B session cannot opt in or withdraw A’s consent on load');
    await enable.click();
    const enabled = settings.getByText('Web Push is enabled on this device.', { exact: true });
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await enabled.or(retry).waitFor();
    assert.equal(mutations().length, 2, 'B’s explicit Enable must produce one new subscription PUT');
    const [, putB] = mutations();
    assert.equal(putB.method, 'PUT');
    assert.equal(putB.accountHeader, encodeURIComponent(accountB.id));
    assert.equal(putB.sessionId, accountB.id);
    assert.match(putB.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(putB.path, putA.path, 'B receives a new installation identity');
    assert.deepEqual(putB.body, { consent: true, subscription: { ...subscription, endpoint: replacementEndpoint } });
    assert.equal(await enabled.isVisible(), true, 'B’s fresh subscription is enabled');
    assert.deepEqual(await readBrowserPush(), { endpoint: replacementEndpoint, subscriptions: 2, unsubscriptions: 1 },
      'B’s browser released A’s endpoint before creating its own');
    assert.equal(records.get(keyA), subscription.endpoint, 'B did not withdraw the uncertain A installation');

    const isBFocus = (response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname === putB.path.replace('/subscriptions/', '/focus/');
    const focusResponse = focusResponses.find(isBFocus) ?? await page.waitForResponse(isBFocus);
    assert.equal(focusResponse.status(), 200);
    assert.equal(await focusResponse.finished(), null, 'B’s initial focus update finishes before the next navigation');

    await reloadAs(account);
    settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await page.waitForFunction(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return await registration?.pushManager.getSubscription() === null;
    });
    assert.equal((await readBrowserPush()).subscriptions, 2, 'A’s cold return releases B’s browser endpoint without creating another');
    assert.deepEqual(mutations(), [putA, putB], 'A’s return preserves explicit withdrawal and does not create new consent');
    const withdrawn = subscriptionResponse('DELETE', 204);
    await disable.click();
    assert.equal(await (await withdrawn).finished(), null);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
    assert.deepEqual(mutations().map(({ method, path, sessionId, accountHeader }) => [method, path, sessionId, accountHeader]), [
      ['PUT', putA.path, account.id, encodeURIComponent(account.id)],
      ['PUT', putB.path, accountB.id, encodeURIComponent(accountB.id)],
      ['DELETE', putA.path, account.id, encodeURIComponent(account.id)],
    ], 'only A can withdraw its original uncertain installation after authenticating again');
    assert.deepEqual([...records.entries()], [[`${accountB.id}:${putB.path}`, replacementEndpoint]]);
    assert.deepEqual(errors, [`PUT ${target.origin}${putA.path} 503`]);
  }, {
    browser: { replacementEndpoint },
    allowHttpError: ({ responseLabel, url }) => {
      if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
      errors.push(`PUT ${url} 503`);
      return true;
    },
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

test('two tabs finish disabling the same pending Web Push creation after the first response clears shared storage', async () => {
  const prefix = '/api/account/push/subscriptions/';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const expectedAccount = encodeURIComponent(account.id);
  const calls = [];
  const errors = [];
  const ownerDeleteEntered = deferFixture();
  const peerDeleteEntered = deferFixture();
  const committed = deferFixture();
  let withdrawalReceipt;
  const held = new Map();
  const release = new Map();
  for (const name of ['A', 'B']) {
    held.set(name, new Promise((resolve) => release.set(`seen${name}`, resolve)));
    release.set(name, new Promise((resolve) => release.set(`done${name}`, resolve)));
  }
  let inactive = false;
  const installSubscriptionRoute = (page, name) => page.route(`**${prefix}**`, async (route) => {
    const request = route.request();
    const call = {
      name, method: request.method(), path: new URL(request.url()).pathname,
      accountHeader: await request.headerValue('X-TimeTag-Account'),
      key: await request.headerValue('Idempotency-Key'),
      pending: await request.headerValue('X-TimeTag-Pending-Create'),
    };
    calls.push(call);
    if (call.accountHeader !== expectedAccount) return route.fulfill({ status: 401 });
    if (call.method === 'GET') return route.fulfill({ json: {
      state: inactive ? 'inactive' : 'missing', subscriptionVersion: inactive ? 1 : null, expiresAt: null, quietUntil: null,
    } });
    if (call.method === 'PUT') return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    if (call.method !== 'DELETE' || call.pending !== '1' || !call.key) return route.fulfill({ status: 400 });
    if (name === 'A') {
      ownerDeleteEntered.resolve(call);
      await waitForFixtureSignal(peerDeleteEntered.promise, 'peer DELETE reaches the server before the receipt commits');
      assert.equal(withdrawalReceipt, undefined, 'only the owner creates the withdrawal receipt');
      withdrawalReceipt = { key: call.key, path: call.path, pending: call.pending, accountHeader: call.accountHeader };
      inactive = true;
      committed.resolve(withdrawalReceipt);
    } else {
      assert.equal(withdrawalReceipt, undefined, 'the receipt-only DELETE actually arrives before commit');
      peerDeleteEntered.resolve(call);
      const receipt = await waitForFixtureSignal(committed.promise, 'the receipt-only DELETE waits for the exact committed owner receipt', 2_500);
      assert.deepEqual(receipt, { key: call.key, path: call.path, pending: call.pending, accountHeader: call.accountHeader });
    }
    release.get(`seen${name}`)(call);
    await waitForFixtureSignal(release.get(name), `release tab ${name} withdrawal response`, 15_000);
    return route.fulfill({ status: 204 });
  });

  await withPage(async (tabA) => {
    await installSubscriptionRoute(tabA, 'A');
    const settingsA = await openNotificationSettings(tabA);
    const firstPut = tabA.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith(prefix) && response.status() === 503);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.equal(await (await firstPut).finished(), null);
    const pending = await tabA.evaluate((key) => ({
      keys: Object.keys(localStorage).filter((entry) => entry.startsWith('timetag-web-push-pending:')),
      subscription: sessionStorage.getItem(key),
    }), fixtureKey);
    assert.equal(pending.keys.length, 1);
    assert.ok(pending.subscription, 'the first explicit Enable created a browser subscription');
    const [pendingKey] = pending.keys;
    const puts = () => calls.filter(({ method }) => method === 'PUT');
    assert.equal(puts().length, 1);
    const initial = puts()[0];
    assert.match(initial.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.ok(initial.key);

    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const tabBErrors = [];
    tabB.on('pageerror', (error) => tabBErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') tabBErrors.push(message.text()); });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        tabBErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    tabB.on('requestfailed', (request) => tabBErrors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
    try {
      await tabB.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === target.origin) return route.fallback();
        tabBErrors.push(`off-origin request: ${url.href}`);
        return route.abort();
      });
      // localStorage is shared by Chromium. Seed only the mocked browser subscription.
      const seedUrl = `${target.origin}/__timetag_test_pending_push_tab`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(([key, value]) => sessionStorage.setItem(key, value), [fixtureKey, pending.subscription]);
      await tabB.addInitScript(installPushBrowserFixture);
      await installAccountAndPushRoutes(tabB, { orchestration: {
        async beforeWithdrawal({ installationId, key, pendingCreate }) {
          const ownerDelete = await waitForFixtureSignal(ownerDeleteEntered.promise, 'assign A the owner role while the two explicit clicks overlap');
          assert.equal(ownerDelete.path, prefix + installationId);
          assert.equal(ownerDelete.key, key);
          assert.equal(pendingCreate, true);
          assert.equal(withdrawalReceipt, undefined, 'peer admission does not wait for the receipt');
        },
      } });
      await installSubscriptionRoute(tabB, 'B');
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      const settingsB = await openNotificationSettings(tabB);

      await tabB.evaluate((key) => {
        window.addEventListener('storage', ({ key: changedKey, oldValue, newValue }) => {
          if (changedKey === key && oldValue !== null && newValue === null) {
            document.documentElement.dataset.observedPendingRemoval = 'true';
          }
        });
      }, pendingKey);
      const disable = (settings) => settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      const installationId = initial.path.slice(prefix.length);
      const admission = fixtureAdmission.get(tabA.context());
      const authorizedPut = admission.writes.get(installationId);
      assert.equal(authorizedPut?.method, 'PUT');
      assert.equal(authorizedPut.key, initial.key);
      // Start both explicit actions together and keep the peer's single DELETE open until the owner commits.
      const bothClicks = Promise.all([disable(settingsA).click(), disable(settingsB).click()]);
      bothClicks.catch(() => {});
      const first = await waitForFixtureSignal(held.get('A'), 'owner DELETE reaches its held response');
      await bothClicks;
      const withdrawals = await Promise.all([...held].map(([name, signal]) => waitForFixtureSignal(signal, `tab ${name} withdrawal reached`)));
      for (const withdrawal of withdrawals) {
        assert.equal(withdrawal.path, initial.path);
        assert.equal(withdrawal.accountHeader, expectedAccount);
        assert.equal(withdrawal.pending, '1');
        assert.equal(withdrawal.key, `withdraw-${initial.key}`);
      }
      assert.equal(authorizedPut.fencedBy, JSON.stringify([installationId, first.key, true]));
      const grants = admission.events.filter(({ action, body }) => action === 'push/withdraw' && body?.installationId === installationId);
      assert.equal(grants.length, 2, 'one withdrawal grant per tab');
      for (const [page, role] of [[tabA, 'owner'], [tabB, 'remote-only']]) {
        const event = grants.find((grant) => grant.page === page);
        assert.equal(event?.grant?.role, role);
        assert.equal(event.headers['idempotency-key'], first.key);
      }
      assert.equal(await tabB.evaluate((key) => localStorage.getItem(key) !== null, pendingKey), true, 'pending identity still exists while both responses are held');
      const isWithdrawal = (response) => response.url() === `${target.origin}${initial.path}`
        && response.request().method() === 'DELETE' && response.status() === 204;
      const finishedA = tabA.waitForResponse(isWithdrawal);
      release.get('doneA')();
      assert.equal(await (await finishedA).finished(), null);
      await tabB.waitForFunction(() => document.documentElement.dataset.observedPendingRemoval === 'true');

      const finishedB = tabB.waitForResponse(isWithdrawal);
      release.get('doneB')();
      assert.equal(await (await finishedB).finished(), null);
      for (const [tab, settings] of [[tabA, settingsA], [tabB, settingsB]]) {
        await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
        await enable.and(tab.locator(':enabled')).waitFor();
        assert.equal(await enable.isEnabled(), true, 'withdrawal settles and a fresh user opt-in is available');
        assert.equal(await disable(settings).count(), 0);
        assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);
        assert.deepEqual(await tab.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:'))), []);
        assert.equal(await tab.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
      }
      assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 2);
      assert.equal(puts().length, 1, 'neither tab automatically opts back in');
      assert.deepEqual(await Promise.all([tabA, tabB].map((tab) =>
        tab.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()))), [1, 0],
      'only the owner performs native withdrawal');
      assert.deepEqual(errors, [`PUT ${target.origin}${initial.path} 503`]);
      assert.deepEqual(tabBErrors, []);
    } finally {
      release.get('doneA')();
      release.get('doneB')();
      await tabB.close();
    }
  }, {
    allowHttpError: ({ responseLabel, url }) => {
      if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
      errors.push(`PUT ${url} 503`);
      return true;
    },
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

for (const scenario of ['pending storage failure', 'withdrawal response lost']) {
  test(`uncertain first Web Push opt-in: ${scenario}`, async () => {
    const calls = [];
    const errors = [];
    const receipts = new Map();
    let active = false;
    let transitions = 0;
    await withPage(async (page) => {
      await page.route('**/api/account/push/subscriptions/**', async (route) => {
        const request = route.request();
        const method = request.method();
        const path = new URL(request.url()).pathname;
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        const key = await request.headerValue('Idempotency-Key');
        const pending = await request.headerValue('X-TimeTag-Pending-Create');
        calls.push({ method, path, accountHeader, key, pending });
        if (accountHeader !== encodeURIComponent(account.id)) return route.fulfill({ status: 401 });
        if (method === 'GET') return route.fulfill({ status: 200, json: { state: active ? 'active' : 'inactive', subscriptionVersion: active ? 1 : 2, expiresAt: active ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null } });
        if (method === 'PUT') {
          active = true;
          return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
        }
        if (method === 'DELETE') {
          if (pending !== '1' || !key) return route.fulfill({ status: 400 });
          if (!receipts.has(key)) {
            receipts.set(key, path);
            active = false;
            transitions += 1;
            if (scenario === 'withdrawal response lost') return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
          } else if (receipts.get(key) !== path) return route.fulfill({ status: 409 });
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ status: 405 });
      });
      let settings = await openNotificationSettings(page);
      const putFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'PUT' && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      const putFailed = page.waitForResponse((response) => response.request().method() === 'PUT' && response.status() === 503 && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      const putClosed = nextFixtureWriteClosure(page, 'PUT', 'cancel');
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await Promise.all([putFinished, putFailed]);
      assert.equal(await (await putClosed).finished(), null);
      const puts = calls.filter((entry) => entry.method === 'PUT');
      assert.equal(puts.length, 1);
      assert.match(puts[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.ok(puts[0].key);
      assert.equal(active, true, 'first PUT committed despite the 503');
      const pendingKeys = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:')));
      assert.equal(pendingKeys.length, 1, 'initial uncertain operation was persisted before fault injection');
      await page.reload({ waitUntil: 'networkidle' });
      settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForLoadState('networkidle');
      assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 1, 'reload and focus cannot opt in again');
      const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      await disable.waitFor();
      if (scenario === 'pending storage failure') {
        await page.evaluate((pendingKey) => {
          const setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (this === localStorage && key === pendingKey) throw new DOMException('fixture pending storage failure', 'QuotaExceededError');
            return setItem.call(this, key, value);
          };
        }, pendingKeys[0]);
      }
      const firstStatus = scenario === 'withdrawal response lost' ? 503 : 204;
      const deleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE' && new URL(request.url()).pathname === puts[0].path);
      const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === puts[0].path && response.status() === firstStatus);
      const withdrawalClosed = nextFixtureWriteClosure(page, 'DELETE', 'settle', puts[0].path);
      await disable.click();
      await Promise.all([deleteFinished, deleted]);
      assert.equal(await (await withdrawalClosed).finished(), null);
      assert.ok(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()) > 0, 'explicit withdrawal attempts browser unsubscribe');
      if (scenario === 'withdrawal response lost') {
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 1, 'uncertain withdrawal never automatically opts in');
        const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
        await retryDisable.waitFor();
        const retryFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE' && new URL(request.url()).pathname === puts[0].path);
        const retryResponse = page.waitForResponse((response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === puts[0].path && response.status() === 204);
        const retryClosed = nextFixtureWriteClosure(page, 'DELETE', 'settle', puts[0].path);
        await retryDisable.click();
        await Promise.all([retryFinished, retryResponse]);
        assert.equal(await (await retryClosed).finished(), null);
      }
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).and(page.locator(':enabled')).waitFor();
      const deletes = calls.filter((entry) => entry.method === 'DELETE');
      assert.equal(deletes.length, scenario === 'withdrawal response lost' ? 2 : 1);
      assert.ok(deletes[0].key);
      assert.notEqual(deletes[0].key, puts[0].key, 'withdrawal is a distinct operation');
      assert.ok(deletes.every((entry) => entry.path === puts[0].path && entry.pending === '1' && entry.key === deletes[0].key), 'withdrawal retries retain installation, pending fence and key');
      assert.ok(calls.every((entry) => entry.path === puts[0].path && entry.accountHeader === encodeURIComponent(account.id)));
      assert.equal(transitions, 1, 'idempotent withdrawal causes exactly one server transition');
      assert.equal(active, false);
      assert.equal(await page.evaluate((pendingKey) => localStorage.getItem(pendingKey), pendingKeys[0]), null, 'withdrawn pending identity is cleared');
      assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'withdrawn installation identity is cleared');
      assert.deepEqual(errors, scenario === 'withdrawal response lost' ? [`PUT ${target.origin}${puts[0].path} 503`, `DELETE ${target.origin}${puts[0].path} 503`] : [`PUT ${target.origin}${puts[0].path} 503`]);
    }, {
      allowHttpError: ({ responseLabel, url }) => {
        if (!/^(PUT|DELETE) \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
        errors.push(`${responseLabel.split(' ')[0]} ${url} 503`); return true;
      },
      expectedConsoleErrors: Array(scenario === 'withdrawal response lost' ? 2 : 1).fill('Failed to load resource: the server responded with a status of 503 (Service Unavailable)'),
    });
  });
}

const availabilityCredentials = { email: 'admission-retry@example.test', password: 'synthetic test password' };

function browserAccountRequest(page, path, options) {
  return page.evaluate(async ({ path, options }) => {
    const response = await fetch('/api/account' + path, {
      ...options, cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }, { path, options });
}

async function withAdmissionAvailability(run) {
  const { randomBytes } = require('node:crypto');
  const { once } = require('node:events');
  const fs = require('node:fs/promises');
  const { createServer } = require('node:http');
  const { tmpdir } = require('node:os');
  const path = require('node:path');
  const { createAuthService } = require('../../backend/auth/service.cjs');
  const { handleAccountRequest } = require('../../backend/auth/http.cjs');
  const { createAdmission } = require('../../backend/auth/admission.cjs');
  const { createSqliteAdmissionStore } = require('../../backend/auth/admission-store.cjs');

  const tempRoot = await fs.realpath(tmpdir());
  const directory = await fs.mkdtemp(path.join(tempRoot, 'timetag-admission-chrome-'));
  const databasePath = path.join(directory, 'admission.sqlite');
  const scope = randomBytes(32).toString('base64url');
  const initialCredentials = { ...availabilityCredentials, email: 'admission-current@example.test' };
  const wire = [];
  const unexpectedOrigins = [];
  const fixtureErrors = [];
  let origin, service, store, admission, browser;
  let seedLogin = true;
  const server = createServer(async (incoming, outgoing) => {
    try {
      if (incoming.method === 'GET' && incoming.url === '/') {
        outgoing.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        return outgoing.end('<!doctype html><title>Admission availability fixture</title>');
      }
      if (incoming.method === 'POST' && incoming.url === '/fixture/scope') {
        outgoing.writeHead(204, {
          'set-cookie': 'timetag_admission_proof=' + scope + '; Path=/api/account; HttpOnly; SameSite=Strict',
        });
        return outgoing.end();
      }
      if (!incoming.url.startsWith('/api/account/')) return outgoing.writeHead(404).end();
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = new Request(origin + incoming.url, {
        method: incoming.method, headers: incoming.headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const legacyLogin = seedLogin && incoming.method === 'POST' && incoming.url === '/api/account/login';
      if (legacyLogin) seedLogin = false;
      const response = await handleAccountRequest(request, legacyLogin ? { service } : { service, admission });
      const cookies = response.headers.getSetCookie();
      const headers = Object.fromEntries(response.headers);
      if (cookies.length) headers['set-cookie'] = cookies;
      wire.push([
        incoming.method, incoming.url.slice('/api/account'.length), response.status,
        (incoming.headers.cookie ?? '').split(/;\s*/).includes('timetag_admission_proof=' + scope),
        cookies.some((cookie) => cookie.startsWith('timetag_auth_session=')),
      ]);
      outgoing.writeHead(response.status, headers);
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      fixtureErrors.push(error);
      outgoing.writeHead(500).end();
    }
  });

  async function restoreAdmission() {
    store = createSqliteAdmissionStore({ databasePath });
    await store.initialize();
    admission = createAdmission({ store });
  }
  async function stopAdmission() {
    if (!store) return;
    await store.close();
    store = undefined;
  }

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    service = createAuthService({ origin, dataDir: directory });
    await restoreAdmission();
    await store.createScope({ origin, scope });
    for (const credentials of [initialCredentials, availabilityCredentials]) {
      assert.equal((await service.register(credentials)).state, 'verification-required');
      const message = service.readLocalOutbox().find((entry) => entry.recipientEmail === credentials.email);
      assert.ok(message, 'local verification uses the disposable outbox');
      const token = new URLSearchParams(new URL(message.verificationUrl).hash.slice(1)).get('token');
      assert.equal(service.verify({ email: credentials.email, token }).state, 'verified');
    }

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext();
    async function newTab() {
      const page = await context.newPage();
      await page.route('**/*', (route) => {
        const requestOrigin = new URL(route.request().url()).origin;
        if (requestOrigin === origin) return route.fallback();
        unexpectedOrigins.push(requestOrigin);
        return route.abort();
      });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'locks', { value: undefined });
        Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('fixture storage fault', 'InvalidStateError'); } });
        Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('fixture storage fault', 'SecurityError'); } });
      });
      await page.goto(origin, { waitUntil: 'load', timeout: 5_000 });
      assert.deepEqual(await page.evaluate(() => {
        const errors = ['indexedDB', 'localStorage'].map((name) => {
          try { void window[name]; return null; } catch (error) { return error.name; }
        });
        return { errors, noLocks: navigator.locks === undefined, pushCapable: isSecureContext && Boolean(window.PushManager && navigator.serviceWorker) };
      }), { errors: ['InvalidStateError', 'SecurityError'], noLocks: true, pushCapable: true });
      return page;
    }
    const tab = await newTab();
    const peer = await newTab();
    assert.equal(await tab.evaluate(async () => (await fetch('/fixture/scope', { method: 'POST' })).status), 204);
    await submitAdmissionLogin(tab, initialCredentials, null, 204);
    await assertAvailabilityCurrent(peer, initialCredentials.email);

    await run({ tab, peer, wire, stopAdmission, restoreAdmission, service });
    assert.deepEqual(unexpectedOrigins, []);
    assert.deepEqual(fixtureErrors, []);
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server.listening) {
          await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        }
        await stopAdmission();
      } finally {
        service?.close();
        assert.equal(path.dirname(directory), tempRoot);
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  }
}

async function assertAvailabilityCurrent(page, email) {
  const current = await browserAccountRequest(page, '/current');
  assert.equal(current.status, 200);
  assert.equal(current.body.account?.email, email);
  assert.equal(current.body.account?.emailVerified, true);
}

async function submitAdmissionLogin(page, credentials, ticket, expectedStatus) {
  const headers = { 'content-type': 'application/json' };
  if (ticket) headers['x-timetag-admission-ticket'] = ticket;
  const result = await browserAccountRequest(page, '/login', { method: 'POST', headers, body: JSON.stringify(credentials) });
  assert.deepEqual(result, {
    status: expectedStatus,
    body: expectedStatus === 204 ? null : { error: 'invalid-credentials' },
  });
}

function requestAdmissionTicket(page) {
  return browserAccountRequest(page, '/admission/sign-in', { method: 'POST' });
}

async function getAdmissionTicket(page) {
  const result = await requestAdmissionTicket(page);
  assert.equal(result.status, 200);
  assert.ok(typeof result.body.ticket === 'string' && result.body.ticket.length > 0);
  return result.body.ticket;
}

test('admission availability: healthy authority permits idle sign-in without browser coordination stores', { timeout: 30_000 }, async () => {
  await withAdmissionAvailability(async ({ tab, peer, wire }) => {
    const rejectedTicket = await getAdmissionTicket(tab);
    await submitAdmissionLogin(tab, { ...availabilityCredentials, password: 'incorrect synthetic password' }, rejectedTicket, 401);
    await assertAvailabilityCurrent(peer, 'admission-current@example.test');
    const freshTicket = await getAdmissionTicket(tab);
    assert.notEqual(freshTicket, rejectedTicket);
    await submitAdmissionLogin(tab, availabilityCredentials, freshTicket, 204);
    await assertAvailabilityCurrent(peer, availabilityCredentials.email);
    assert.deepEqual(wire, [
      ['POST', '/login', 204, true, true],
      ['GET', '/current', 200, true, false],
      ['POST', '/admission/sign-in', 200, true, false],
      ['POST', '/login', 401, true, false],
      ['GET', '/current', 200, true, false],
      ['POST', '/admission/sign-in', 200, true, false],
      ['POST', '/login', 204, true, true],
      ['GET', '/current', 200, true, false],
    ]);
  });
});

for (const held of [false, true]) {
  test('admission availability: authority loss with ' + (held ? 'a peer-held browser effect' : 'an idle browser'), { timeout: 30_000 }, async () => {
    await withAdmissionAvailability(async ({ tab, peer, wire, stopAdmission, restoreAdmission, service }) => {
      const heldReply = { status: 409, body: { error: 'push-held' } };
      const unavailableReply = { status: 503, body: { error: 'admission-unavailable' } };
      const push = (page, action, permit) => browserAccountRequest(page, '/admission/push/' + action, {
        method: 'POST', headers: permit ? { 'x-timetag-push-permit': permit } : undefined,
      });
      const loginStatuses = () => wire.filter(([, route]) => route === '/login').map(([, , status]) => status);
      let permit;
      if (held) {
        const armed = await push(peer, 'arm');
        assert.equal(armed.status, 200);
        permit = armed.body.permit;
        assert.ok(typeof permit === 'string' && permit.length > 0);
        const invoked = await peer.evaluate(() => {
          const effect = { calls: 0, settled: false };
          const pushManager = {
            subscribe() {
              effect.calls += 1;
              return new Promise((resolve) => { effect.release = resolve; });
            },
          };
          effect.completion = pushManager.subscribe().then(() => { effect.settled = true; });
          window.admissionFixtureEffect = effect;
          return { calls: effect.calls, settled: effect.settled };
        });
        assert.deepEqual(invoked, { calls: 1, settled: false });
        assert.deepEqual(await push(peer, 'start', permit), { status: 204, body: null });
        assert.deepEqual(await requestAdmissionTicket(tab), heldReply);
      }

      await stopAdmission();
      // Independent local auth control, outside the HTTP admission path.
      assert.equal((await service.login(availabilityCredentials)).state, 'authenticated');
      await assertAvailabilityCurrent(tab, 'admission-current@example.test');
      assert.deepEqual(await requestAdmissionTicket(tab), unavailableReply);
      assert.deepEqual(await push(tab, 'arm'), unavailableReply);
      assert.deepEqual(loginStatuses(), [204], 'admission loss sends no new credential POST');

      await restoreAdmission();
      if (held) {
        assert.deepEqual(await requestAdmissionTicket(tab), heldReply, 'a fresh connection sees the persisted active owner');
        const effect = await peer.evaluate(() => {
          const { calls, settled } = window.admissionFixtureEffect;
          return { calls, settled };
        });
        assert.deepEqual(effect, { calls: 1, settled: false });
        await peer.evaluate(async () => {
          const effect = window.admissionFixtureEffect;
          effect.release();
          await effect.completion;
        });
        assert.deepEqual(await push(peer, 'settle', permit), { status: 204, body: null });
      }

      assert.deepEqual(loginStatuses(), [204], 'recovery and settlement send no credential POST');
      await submitAdmissionLogin(tab, availabilityCredentials, await getAdmissionTicket(tab), 204);
      await assertAvailabilityCurrent(peer, availabilityCredentials.email);
      assert.deepEqual(wire, [
        ['POST', '/login', 204, true, true],
        ['GET', '/current', 200, true, false],
        ...(held ? [
          ['POST', '/admission/push/arm', 200, true, false],
          ['POST', '/admission/push/start', 204, true, false],
          ['POST', '/admission/sign-in', 409, true, false],
        ] : []),
        ['GET', '/current', 200, true, false],
        ['POST', '/admission/sign-in', 503, true, false],
        ['POST', '/admission/push/arm', 503, true, false],
        ...(held ? [
          ['POST', '/admission/sign-in', 409, true, false],
          ['POST', '/admission/push/settle', 204, true, false],
        ] : []),
        ['POST', '/admission/sign-in', 200, true, false],
        ['POST', '/login', 204, true, true],
        ['GET', '/current', 200, true, false],
      ]);
    });
  });
}

const publicationPrefix = 'timetag_session_';
const publicationScopeCookie = 'timetag_admission_proof';
const publicationNamePattern = /^timetag_session_[0-9a-f]{12}_[01]$/;
const publicationAdmissionLifetimeMs = 2_500;
const publicationProviderTokenLifetimeMs = 30 * 60 * 1_000;
const emptyAccountReply = { status: 204, body: null };
const publicationPendingReply = { status: 409, body: { error: 'sign-in-pending' } };
const invalidPublicationTicket = { status: 409, body: { error: 'invalid-admission-ticket' } };
const duplicatePublicationReply = { status: 202, body: { state: 'accepted' } };
const requiredAppFixture = { application: true, coldAdmission: true };

const accountUi = {
  en: {
    settings: 'Settings', sections: 'Settings sections', profile: 'Profile', account: 'Account', guest: 'Open profile', dialog: 'TimeTag account',
    email: 'Email', password: 'Password', submit: 'Sign in', working: 'Working…', retry: 'Try again',
    unavailable: 'The account service is unavailable. Try again later.', expired: 'Your session expired. Sign in again.',
    recovery: 'Sign in without Web Push in this browser', dismiss: 'Cancel', confirm: 'Pause Web Push and continue to sign in',
    warning: 'Web Push changes will be paused in this browser. The browser operation that already started may still finish.',
  },
  ru: {
    settings: 'Настройки', sections: 'Разделы настроек', profile: 'Профиль', account: 'Аккаунт', guest: 'Открыть профиль', dialog: 'Аккаунт TimeTag',
    email: 'Электронная почта', password: 'Пароль', submit: 'Войти', working: 'Выполняется…', retry: 'Повторить',
    unavailable: 'Сейчас сервис аккаунтов недоступен. Попробуйте позже.', expired: 'Сессия завершилась. Войдите снова.',
    recovery: 'Войти без Web Push в этом браузере', dismiss: 'Отмена', confirm: 'Приостановить Web Push и перейти ко входу',
    warning: 'Изменения Web Push в этом браузере будут приостановлены. Уже начатая операция браузера ещё может завершиться.',
  },
};

async function openAdmissionCredentials(page, { language = 'en', surface = 'Header' } = {}) {
  const strings = accountUi[language];
  await page.locator('header [data-header-ready="true"]').waitFor();
  if (surface === 'Header') {
    const launcher = page.getByRole('banner').getByRole('button', { name: strings.guest, exact: true });
    await launcher.and(page.locator('[aria-haspopup="dialog"]')).press('Enter');
    const dialog = page.getByRole('dialog', { name: strings.dialog, exact: true });
    await dialog.waitFor();
    return dialog;
  }
  await page.getByRole('button', { name: strings.settings, exact: true }).press('Enter');
  const settings = page.locator('#timetag-settings-panel');
  await settings.getByRole('navigation', { name: strings.sections, exact: true })
    .getByRole('button', { name: strings.profile, exact: true }).press('Enter');
  await settings.getByRole('tablist', { name: strings.profile, exact: true })
    .getByRole('tab', { name: strings.account, exact: true }).press('Enter');
  return settings;
}

async function fillAdmissionCredentials(surface, identity, language = 'en') {
  const strings = accountUi[language];
  await surface.getByLabel(strings.email, { exact: true }).fill(identity.email);
  await surface.getByLabel(strings.password, { exact: true }).fill(identity.password);
  return surface.locator('button[type="submit"]').filter({ hasText: strings.submit });
}

function appProfileLauncher(page, language = 'en') {
  return page.getByRole('banner').getByRole('button', { name: accountUi[language].profile, exact: true })
    .and(page.locator('[aria-haspopup="menu"]'));
}

function deferFixture() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function nextFixtureResponse(page, pathname, method, match = () => true) {
  const pending = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account' + pathname
    && response.request().method() === method && match(response));
  pending.catch(() => {});
  return pending;
}

function appCredentialTraffic(fixture, checkpoint) {
  return credentialWire(fixture.wire.slice(checkpoint)).map(({ route, method, status, requestBody, ticket }) => ({
    route, method, status, email: requestBody?.email, ticket,
  }));
}

function appPushWrites(fixture, checkpoint) {
  return fixture.wire.slice(checkpoint).filter(({ route, method, fixtureProbe }) =>
    route.startsWith('/push/') && method !== 'GET' && fixtureProbe === null);
}

function appSubscriptionPuts(fixture, checkpoint) {
  return appPushWrites(fixture, checkpoint).filter(({ route, method }) => route.startsWith('/push/subscriptions/') && method === 'PUT');
}

async function browserPushState(page) {
  return page.evaluate(async () => {
    const native = window.__timetagPushBrowserFixture;
    const registration = await navigator.serviceWorker.getRegistration();
    const endpoint = (await registration?.pushManager.getSubscription())?.endpoint ?? null;
    const consent = Object.keys(localStorage).filter((key) => key === 'timetag-web-push-installation'
      || key === 'timetag-web-push-cleanup' || key.startsWith('timetag-web-push-pending:'))
      .sort().map((key) => [key, localStorage.getItem(key)]);
    return { endpoint, consent, requests: native.permissionRequests(), workers: native.registrations(),
      subscribes: window.sharedPushSubscriptions?.() ?? native.subscriptions(),
      unsubscribes: window.sharedPushUnsubscriptions?.() ?? native.unsubscriptions() };
  });
}

async function appSignIn(fixture, page, control, identity, language = 'en') {
  const checkpoint = fixture.wire.length;
  const password = page.getByLabel(accountUi[language].password, { exact: true }).and(page.locator(':visible'));
  await password.fill(identity.password);
  assert.deepEqual(appCredentialTraffic(fixture, checkpoint), [], 'entering the password alone does not submit credentials');
  const login = nextFixtureResponse(page, '/login', 'POST');
  await control.press('Enter');
  assert.equal((await login).status(), 204);
  await appProfileLauncher(page, language).waitFor();
  const calls = appCredentialTraffic(fixture, checkpoint);
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0], ticket: Boolean(calls[0].ticket) }, {
    route: '/login', method: 'POST', status: 204, email: identity.email, ticket: true,
  });
  const [issued] = credentialWire(fixture.wire.slice(checkpoint));
  const selected = await publicationCurrent(fixture, page, identity, { generation: issued.generation });
  assert.match(selected.generation ?? '', /^[0-9a-f]{64}$/);
  return selected;
}

async function establishAppOwner(fixture, page, identity) {
  const owner = await confirmPublication(fixture, '/login', identity, page);
  const account = nextFixtureResponse(page, '/current', 'GET', (response) =>
    response.request().headers()['x-timetag-session-contract'] === '1');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const visible = await account;
  assert.equal(visible.status(), 200);
  assert.equal(await visible.headerValue('x-timetag-session-generation'), owner.generation);
  assert.equal((await visible.json()).account?.email, identity.email);
  await appProfileLauncher(page).waitFor();
  return owner;
}

async function appPushStatus(page) {
  const reply = await publicationPost(page, '/admission/push/status');
  assert.equal(reply.status, 200);
  return reply.body;
}

async function bootstrapRequiredApp(page) {
  const issued = await coldBootstrap(page);
  assert.deepEqual(issued, coldCandidateReply, 'a fresh browser receives a candidate before preparing credentials');
  assert.deepEqual(await coldBootstrap(page), coldConfirmedReply, 'the browser reads back its confirmed scope');
}

async function loseAppCoordinationStorage(page) {
  const state = await page.evaluate(async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'indexedDB');
    const { setItem } = Storage.prototype;
    if (Array.isArray(await indexedDB.databases())) {
      Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined });
      Storage.prototype.setItem = function (name, value) {
        const prior = this.getItem(name);
        if (this === localStorage && (prior === null || String(value).length > prior.length)) {
          throw new DOMException('fixture full browser storage', 'QuotaExceededError');
        }
        return setItem.call(this, name, value);
      };
      window.restoreAdmissionTestStores = () => {
        Storage.prototype.setItem = setItem;
        if (original) Object.defineProperty(window, 'indexedDB', original);
        else delete window.indexedDB;
      };
    }
    let write;
    try { localStorage.setItem('admission-test-quota-probe', 'new'); }
    catch (error) { write = error.name; }
    finally { localStorage.removeItem('admission-test-quota-probe'); }
    return [typeof navigator.locks, typeof indexedDB, write];
  });
  assert.deepEqual(state, ['undefined', 'undefined', 'QuotaExceededError']);
}

async function restoreAppCoordinationStorage(page) {
  assert.deepEqual(await page.evaluate(async () => {
    window.restoreAdmissionTestStores();
    const probe = 'admission-test-recovered-quota-probe';
    try {
      localStorage.setItem(probe, 'recovered');
      return [typeof navigator.locks, Array.isArray(await indexedDB.databases()), localStorage.getItem(probe)];
    } finally { localStorage.removeItem(probe); }
  }), ['undefined', true, 'recovered']);
}

async function holdAppSubscribe(page) {
  const entered = deferFixture();
  const release = deferFixture();
  await page.exposeFunction('holdAdmissionBrowserSubscribe', async () => {
    entered.resolve();
    await waitForFixtureSignal(release.promise, 'release the real UI native-subscribe segment', 20_000);
  });
  await page.evaluate(async () => {
    const { pushManager } = await navigator.serviceWorker.ready;
    const subscribe = pushManager.subscribe.bind(pushManager);
    pushManager.subscribe = async (...args) => {
      await window.holdAdmissionBrowserSubscribe();
      return subscribe(...args);
    };
  });
  return { entered: entered.promise, release: release.resolve };
}

async function startHeldAppEnable(fixture, page) {
  const native = await holdAppSubscribe(page);
  const settings = await openNotificationSettings(page);
  const start = nextFixtureResponse(page, '/admission/push/effect', 'POST', (response) => {
    const body = response.request().postDataJSON();
    return body?.action === 'started' && fixture.wire.some((entry) =>
      entry.requestBody?.action === 'begin' && entry.requestBody?.kind === 'subscribe'
      && entry.requestBody.segment === body.segment);
  });
  const pulse = nextFixtureResponse(page, '/admission/push/effect', 'POST', (response) => {
    const body = response.request().postDataJSON();
    return body?.action === 'pulse' && fixture.wire.some((entry) =>
      entry.requestBody?.action === 'begin' && entry.requestBody?.kind === 'subscribe'
      && entry.requestBody.segment === body.segment);
  });
  await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
  await waitForFixtureSignal(native.entered, 'Enable invoked the synthetic native subscription');
  assert.equal((await start).status(), 200);
  assert.equal((await pulse).status(), 204, 'real admission acknowledged the live started native owner');
  const status = await appPushStatus(page);
  assert.equal(status.state, 'held');
  assert.equal(typeof status.owner, 'string');
  assert.match(status.segment, /^[0-9a-f-]{36}$/);
  return { ...native, status, settings };
}

async function watchAccountSubmission(surface, button, language = 'en') {
  const strings = accountUi[language];
  await button.evaluate((control, labels) => {
    control.addEventListener('click', () => {
      const form = control.closest('form');
      const submittedAt = performance.now();
      const sample = { pendingAt: null, retryAt: null };
      window.admissionUiDeadline = sample;
      const observe = () => {
        const label = control.textContent.trim();
        if (label === labels.working && form.getAttribute('aria-busy') === 'true') sample.pendingAt ??= performance.now() - submittedAt;
        if (label === labels.retry && !control.disabled && control.getClientRects().length !== 0) {
          sample.retryAt = performance.now() - submittedAt;
          observer.disconnect();
        }
      };
      const observer = new MutationObserver(observe);
      observer.observe(form, { subtree: true, childList: true, attributes: true, characterData: true });
      observe();
    }, { capture: true, once: true });
  }, { working: strings.working, retry: strings.retry });
  await button.press('Enter');
  const retry = surface.getByRole('button', { name: strings.retry, exact: true });
  await retry.waitFor();
  assert.equal(await retry.isEnabled(), true);
  await surface.getByRole('alert').filter({ hasText: strings.unavailable }).waitFor();
  const elapsed = await surface.page().evaluate(() => window.admissionUiDeadline);
  assert.ok(elapsed?.pendingAt !== null && elapsed.pendingAt < 250, `pending begins with submission: ${JSON.stringify(elapsed)}`);
  // The service deadline is 2,500 ms. The DOM observer has two frames to see React commit it.
  assert.ok(elapsed.retryAt !== null && elapsed.retryAt <= 2_534, `Retry reached the DOM at ${elapsed.retryAt} ms`);
  return retry;
}

test('integrated admission: a real HELD subscribe refuses replacement until the native owner settles', { timeout: 35_000 }, async (t) => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    const guest = await fixture.appTab();
    const credentials = await openAdmissionCredentials(guest);
    const submit = await fillAdmissionCredentials(credentials, publicationIdentity.next);
    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
    const held = await startHeldAppEnable(fixture, tab);
    try {
      const checkpoint = wire.length;
      const providerBefore = [...fixture.providerCalls];
      const states = await Promise.all([browserPushState(tab), browserPushState(guest)]);
      const retry = await watchAccountSubmission(credentials, submit);
      const denied = wire.slice(checkpoint).filter(({ route }) => route === '/admission/sign-in');
      assert.ok(denied.length > 0, 'the UI reaches the real fence at least once');
      assert.ok(denied.every(({ status, body, requestBody }) => status === 409 && body?.error === 'push-held' && requestBody === null));
      assert.equal(await credentials.getByRole('button', { name: accountUi.en.recovery, exact: true }).count(), 0);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      assert.deepEqual(fixture.providerCalls, providerBefore);
      assert.deepEqual(await Promise.all([browserPushState(tab), browserPushState(guest)]), states);
      assert.deepEqual(await appPushStatus(tab), held.status, 'retry cannot retire or replace the running owner');
      await publicationCurrent(fixture, tab, publicationIdentity.original, selected);

      const settled = nextFixtureResponse(tab, '/admission/push/settle', 'POST', (response) => response.status() === 204
        && wire.some(({ route, requestBody, permit }) => route === '/admission/push/effect'
          && requestBody?.action === 'terminal' && requestBody?.segment === held.status.segment
          && permit === response.request().headers()['x-timetag-push-permit']));
      held.release();
      await settled;
      await held.settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      assert.deepEqual(await appPushStatus(tab), { state: 'idle' });
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), [], 'terminal proof does not send the timed-out credentials');
      await appSignIn(fixture, guest, retry, publicationIdentity.next);
      const puts = appSubscriptionPuts(fixture, checkpoint);
      assert.equal(puts.length, 1, 'only the original explicit Enable reaches an installation PUT');
      assert.equal(puts[0].accountBinding, encodeURIComponent(publicationIdentity.original.uid));
      assert.equal(puts[0].requestGeneration, selected.generation);
      assert.deepEqual(puts[0].requestBody, { consent: true, subscription: fixture.fixtureSubscription });
      t.diagnostic(`real HELD denials=${denied.length}; credentials while held=0; original PUT after terminal=1`);
    } finally {
      held.release();
    }
  }, requiredAppFixture);
});

test('integrated admission: recovering both browser stores cannot renew consent during a real held login', { timeout: 35_000 }, async (t) => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    const peer = await fixture.appTab();
    const surface = await openAdmissionCredentials(peer);
    const submit = await fillAdmissionCredentials(surface, publicationIdentity.next);
    t.diagnostic('peer negotiated Current and opened its sign-in form');
    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
    t.diagnostic('initiating tab rendered the original selected generation');
    for (const page of [tab, peer]) {
      await waitForFixtureSignal(installSharedPushRegistration(page, null, fixture.fixtureSubscription.endpoint, undefined,
        fixture.fixtureSubscription), 'install the shared synthetic Push registration');
    }
    const settings = await openNotificationSettings(tab);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    const installed = await waitForFixtureSignal(browserPushState(tab), 'observe the original endpoint and consent');
    assert.equal(installed.endpoint, fixture.fixtureSubscription.endpoint);
    assert.equal(installed.consent.length, 1);
    assert.equal(JSON.parse(installed.consent[0][1]).accountId, publicationIdentity.original.uid);
    const created = appSubscriptionPuts(fixture, 0);
    assert.equal(created.length, 1);
    const initialPut = created[0];
    assert.equal(initialPut.requestGeneration, selected.generation);
    assert.equal(initialPut.status, 200);
    t.diagnostic('original Enable settled with one exact-generation PUT and a persisted endpoint');

    const configUrl = '**/api/account/push/config';
    const temporarilyUnavailable = (route) => route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    await tab.route(configUrl, temporarilyUnavailable);
    await waitForFixtureSignal(tab.evaluate(() => window.dispatchEvent(new Event('online'))), 'dispatch the configuration outage refresh');
    await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
    await waitForFixtureSignal(tab.unroute(configUrl, temporarilyUnavailable), 'restore the real Push configuration route');
    t.diagnostic('temporary config outage reached Retry and the real configuration route was restored');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    const heldLogin = fixture.holdResponse('/login');
    const checkpoint = wire.length;
    try {
      for (const [role, page] of [['Push owner', tab], ['signing-in peer', peer]]) {
        await waitForFixtureSignal(loseAppCoordinationStorage(page), `inject full storage and absent IndexedDB for ${role}`);
      }
      t.diagnostic('both tabs verified quota failure and unavailable IndexedDB');
      const login = nextFixtureResponse(peer, '/login', 'POST');
      await submit.press('Enter');
      const admitted = await waitForFixtureSignal(heldLogin.ready, 'real provider issued the held peer login through unavailable browser storage');
      assert.equal(admitted.status, 204);
      assert.ok(admitted.ticket);
      assert.equal(admitted.headersOrder, null);
      await surface.getByRole('button', { name: accountUi.en.working, exact: true }).waitFor();
      t.diagnostic('the application shows the real admitted Login pending while its response remains held');
      for (const [role, page] of [['Push owner', tab], ['signing-in peer', peer]]) {
        await waitForFixtureSignal(restoreAppCoordinationStorage(page), `recover both stores for ${role}`);
      }
      assert.equal(admitted.headersOrder, null);
      t.diagnostic('both stores are verified recovered while the same Login response stays held');
      await waitForFixtureSignal(publicationCurrent(fixture, tab, publicationIdentity.original, selected),
        'the original selected credential remains usable while the newer publication is pending');
      assert.equal(admitted.headersOrder, null);
      const rejected = nextFixtureResponse(tab, '/admission/push/arm', 'POST', (response) =>
        response.url() === `${fixture.origin}/api/account/admission/push/arm`
        && response.request().headers()['x-timetag-push-purpose'] === 'retry');
      await retry.click();
      const denied = await rejected;
      assert.equal(denied.status(), 409);
      const arms = wire.slice(checkpoint).filter(({ route, method, purpose }) =>
        route === '/admission/push/arm' && method === 'POST' && purpose === 'retry');
      assert.equal(arms.length, 1);
      const [arm] = arms;
      assert.equal(arm.requestGeneration, selected.generation);
      assert.equal(arm.requestBody, null);
      assert.equal(arm.status, denied.status());
      assert.deepEqual(arm.body, { error: 'invalid-push-permit' });
      assert.ok(admitted.requestOrder < arm.requestOrder && arm.headersOrder !== null);
      await settings.getByText('Web Push could not be enabled. Try again.', { exact: true }).waitFor();
      assert.equal(admitted.headersOrder, null, 'both stores recover and the stale click completes before Chrome sees the login');
      assert.deepEqual(await waitForFixtureSignal(browserPushState(tab), 'observe the unchanged device through Stale Retry'), installed);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      t.diagnostic('stale Retry completed without endpoint, consent or remote mutation while the Login stayed held');
      heldLogin.release();
      assert.equal((await login).status(), 204);
      await appProfileLauncher(peer).waitFor();
      await waitForFixtureSignal(publicationCurrent(fixture, peer, publicationIdentity.next, admitted), 'read the selected peer generation');
      assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
      assert.deepEqual(appSubscriptionPuts(fixture, checkpoint), [], 'the denied intent does not replay after the peer settles');
      t.diagnostic('real Login held after issue; quota and IndexedDB recovered before receipt; stale Retry received exact admission denial');
    } catch (error) {
      t.diagnostic(`browser-handler wire after the hold checkpoint: ${JSON.stringify(appAdmissionTrace(wire, checkpoint))}`);
      throw error;
    } finally {
      heldLogin.release();
      for (const page of [tab, peer]) {
        if (page.isClosed()) continue;
        await waitForFixtureSignal(
          page.evaluate(() => window.restoreAdmissionTestStores?.()), 'restore browser fixture storage before disposal',
        );
      }
    }
  }, { ...requiredAppFixture, signal: t.signal });
});

for (const heldPeer of [false, true]) {
  const history = heldPeer ? 'H1 started subscribe' : 'H0 idle scope';
  test(`integrated admission: ${history} outage shows bounded Retry and needs a fresh sign-in`, { timeout: 40_000 }, async (t) => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const guest = await fixture.appTab();
      const credentials = await openAdmissionCredentials(guest);
      const submit = await fillAdmissionCredentials(credentials, publicationIdentity.next);
      await bootstrapRequiredApp(tab);
      const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
      const held = heldPeer ? await startHeldAppEnable(fixture, tab) : null;
      if (!heldPeer) assert.deepEqual(await appPushStatus(tab), { state: 'idle' });

      const states = await Promise.all([browserPushState(tab), browserPushState(guest)]);
      const checkpoint = wire.length;
      const providerBefore = [...fixture.providerCalls];
      try {
        await fixture.stopAdmission();
        await publicationCurrent(fixture, tab, publicationIdentity.original, selected);
        const retry = await watchAccountSubmission(credentials, submit);
        const denied = wire.slice(checkpoint).filter(({ route }) => route === '/admission/bootstrap');
        assert.ok(denied.length > 0, 'the outage fixture is reached at the real application bootstrap boundary');
        assert.ok(denied.every(({ status, body, requestBody }) => status === 503 && body?.error === 'admission-unavailable' && requestBody === null));
        assert.equal(await credentials.getByRole('button', { name: accountUi.en.recovery, exact: true }).count(), 0);
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
        assert.deepEqual(appPushWrites(fixture, checkpoint), []);
        assert.deepEqual(fixture.providerCalls, providerBefore);
        assert.deepEqual(await Promise.all([browserPushState(tab), browserPushState(guest)]), states);

        await fixture.restoreAdmission();
        assert.deepEqual(await appPushStatus(tab), held?.status ?? { state: 'idle' });
        if (held) {
          const terminal = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) => {
            const body = response.request().postDataJSON();
            return body?.action === 'terminal' && body.segment === held.status.segment;
          });
          const settle = nextFixtureResponse(tab, '/admission/push/settle', 'POST', (response) => response.status() === 204);
          held.release();
          assert.equal((await terminal).status(), 204);
          await settle;
          assert.deepEqual(await appPushStatus(tab), { state: 'idle' });
          await held.settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
        }
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), [], 'restoration and terminal work do not replay a denied attempt');
        await appSignIn(fixture, guest, retry, publicationIdentity.next);
        t.diagnostic(`${history}; observed real unavailable replies=${denied.length}; credential POSTs after explicit Retry=1`);
      } finally {
        held?.release();
      }
    }, requiredAppFixture);
  });
}

async function installSettlementTransportFault(page, { kind, action, loseReply, holdRetries = false }) {
  await page.evaluate(({ kind, action, loseReply, holdRetries }) => {
    const originalFetch = window.fetch;
    const transport = originalFetch.bind(window);
    const effect = '/api/account/admission/push/effect';
    const phases = { segment: null, attempted: null, replyStatus: null, offline: false };
    let releaseReply;
    const heldReply = new Promise((resolve) => { releaseReply = resolve; });
    window.admissionSettlementFault = {
      phases,
      reconnect() {
        phases.offline = false;
        releaseReply();

      },
      dispose() {
        releaseReply();
        window.fetch = originalFetch;
        delete window.admissionSettlementFault;
      },
    };
    window.fetch = async (input, options) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      const body = path === effect && typeof options?.body === 'string' ? JSON.parse(options.body) : null;
      if (phases.segment === null && body?.action === 'begin' && body.kind === kind) {
        phases.segment = body.segment;
        if (action === 'cancel') {
          const response = await transport(input, options);
          phases.offline = true;
          phases.replyStatus = response.status;
          throw new TypeError('Fixture lost the committed begin reply');
        }
      }
      const exactAction = phases.segment !== null && body?.segment === phases.segment && body.action === action;
      if (exactAction && phases.attempted && holdRetries) {
        await heldReply;
        if (options?.signal?.aborted) throw options.signal.reason;
        return transport(input, options);
      }
      if (exactAction && !phases.attempted) {
        phases.attempted = body;
        if (loseReply) {
          const response = await transport(input, options);
          phases.replyStatus = response.status;
          await heldReply;
          throw new TypeError('Fixture lost the committed terminal reply');
        }
        phases.offline = true;
      }
      if (phases.offline && path.startsWith('/api/account/admission/')) {
        throw new TypeError('Fixture disconnected the owner before transport');
      }
      return transport(input, options);
    };
  }, { kind, action, loseReply, holdRetries });
}

for (const { scenario, kind, action, loseReply = false } of [
  { scenario: 'lost begin and unreachable no-start cancel', kind: 'worker-register', action: 'cancel' },
  { scenario: 'unreachable known native terminal', kind: 'worker-register', action: 'terminal' },
  { scenario: 'unreachable known local terminal', kind: 'local', action: 'terminal' },
  { scenario: 'committed terminal with a lost reply', kind: 'worker-register', action: 'terminal', loseReply: true },
]) {
  test('integrated admission: mounted settlement after ' + scenario, { timeout: 35_000 }, async (t) => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire, fixtureSubscription } = fixture;
      const guest = await fixture.appTab();
      const credentials = await openAdmissionCredentials(guest);
      const submit = await fillAdmissionCredentials(credentials, publicationIdentity.next);
      await bootstrapRequiredApp(tab);
      const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
      const settings = await openNotificationSettings(tab);
      const before = await browserPushState(tab);
      const attemptMarker = () => tab.evaluate(() => localStorage.getItem('timetag-web-push-browser-attempt'));
      assert.equal(await attemptMarker(), null);
      assert.deepEqual(before, { endpoint: null, consent: [], requests: 0, workers: 0, subscribes: 0, unsubscribes: 0 });
      const checkpoint = wire.length;
      const providerBefore = [...fixture.providerCalls];
      await installSettlementTransportFault(tab, { kind, action, loseReply });
      try {
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
        await tab.waitForFunction((committed) => {
          const { attempted, offline, replyStatus } = window.admissionSettlementFault.phases;
          return attempted !== null && (committed ? replyStatus !== null : offline);
        }, loseReply);
        const { attempted, segment, replyStatus } = await tab.evaluate(() => window.admissionSettlementFault.phases);
        assert.equal(replyStatus, loseReply ? 204 : action === 'cancel' ? 200 : null);
        const effectRows = wire.slice(checkpoint).filter(({ route, requestBody }) =>
          route === '/admission/push/effect' && requestBody?.segment === segment);
        const begins = effectRows.filter(({ requestBody }) => requestBody.action === 'begin');
        assert.equal(begins.length, 1);
        const [begin] = begins;
        assert.equal(begin.status, 200);
        assert.deepEqual(begin.body, { segment });
        assert.ok(begin.permit);
        const arm = wire.find(({ route, body }) => route === '/admission/push/arm' && body?.permit === begin.permit);
        assert.ok(arm?.body.owner);
        const observed = await appPushStatus(guest);
        assert.deepEqual(observed, { state: loseReply ? 'held' : 'indeterminate',
          owner: arm.body.owner, segment, kind, terminal: loseReply });
        const atServer = effectRows.filter(({ requestBody }) => requestBody.action === action);
        assert.equal(atServer.length, loseReply ? 1 : 0, 'distinguish a committed settlement from one that has not reached the server');
        if (loseReply) assert.equal(atServer[0].status, 204);

        const interrupted = await browserPushState(tab);
        assert.equal(interrupted.requests, 0);
        assert.equal(interrupted.unsubscribes, 0);
        assert.equal(interrupted.workers, action === 'cancel' ? 0 : 1);
        assert.equal(interrupted.subscribes, 0);
        assert.equal(interrupted.endpoint, null);
        assert.deepEqual(interrupted.consent, []);
        const interruptedMarker = await attemptMarker();
        if (kind === 'local') {
          assert.match(interruptedMarker ?? '', /^[0-9a-f-]{36}$/, 'the local bookkeeping operation actually ran');
        } else {
          assert.equal(interruptedMarker, null);
        }
        if (action === 'cancel') {
          assert.deepEqual(effectRows.map(({ requestBody }) => requestBody.action), ['begin']);
          assert.deepEqual(attempted, { action: 'cancel', segment });
        } else {
          assert.deepEqual(attempted, { action: 'terminal', segment, outcome: 'applied',
            ...(kind === 'worker-register' && { observation: { worker: 'present' } }) });
        }

        let retry = submit;
        if (!loseReply) {
          retry = await watchAccountSubmission(credentials, submit);
          assert.ok(wire.slice(checkpoint).some(({ route, status, body }) =>
            route === '/admission/sign-in' && status === 409 && body?.error === 'push-held'));
          assert.equal(await credentials.getByRole('button', { name: accountUi.en.recovery, exact: true }).count(), 0);
          assert.deepEqual(await appPushStatus(guest), observed, 'the exact unsettled segment still protects the scope');
        }
        await publicationCurrent(fixture, tab, publicationIdentity.original, selected);
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
        assert.deepEqual(appPushWrites(fixture, checkpoint), []);
        assert.deepEqual(fixture.providerCalls, providerBefore);
        t.diagnostic(scenario + ': real begin and protective status observed, settlement commits before reconnect=' + atServer.length
          + ', worker calls=' + interrupted.workers + ', subscribe calls=' + interrupted.subscribes + ', permission and credential calls=0');

        const reconnect = wire.length;
        // The guest polls after Retry appears. Let its own idle response finish before submitting again.
        let observeGuestPoll = !loseReply;
        const guestIdle = observeGuestPoll ? nextFixtureResponse(guest, '/admission/push/status', 'POST', async (response) =>
          observeGuestPoll && response.status() === 200 && (await response.json()).state === 'idle') : null;
        const closed = tab.waitForResponse((response) => {
          const request = response.request();
          return response.status() === 204 && request.method() === 'POST'
            && request.headers()['x-timetag-push-permit'] === begin.permit
            && /^\/api\/account\/admission\/push\/(cancel|settle)$/.test(new URL(response.url()).pathname);
        });
        closed.catch(() => {});
        await tab.evaluate(() => window.admissionSettlementFault.reconnect());
        await closed.catch(async (error) => {
          observeGuestPoll = false; // Keep the direct failure readback out of the guest poll observation.
          assert.deepEqual(await appPushStatus(guest), { state: 'idle' }, 'the mounted owner must clear its exact fence after connectivity returns');
          throw error;
        });
        if (guestIdle) assert.equal(await (await guestIdle).finished(), null, 'the guest’s own recovery poll finishes with idle');
        assert.deepEqual(await appPushStatus(guest), { state: 'idle' });
        const settlement = wire.slice(loseReply ? checkpoint : reconnect).find(({ route, requestBody, status, permit }) =>
          route === '/admission/push/effect' && requestBody?.action === action && requestBody.segment === segment
          && status === 204 && permit === begin.permit);
        assert.ok(settlement, 'the server accepted settlement for the original permit and segment');
        assert.deepEqual(settlement.requestBody, attempted);
        assert.equal(wire.slice(reconnect).some(({ purpose, requestBody }) =>
          purpose === 'enable' || purpose === 'retry' || requestBody?.action === 'begin'), false, 'recovery starts no Push business action');
        assert.deepEqual(await browserPushState(tab), interrupted);
        assert.equal(await attemptMarker(), interruptedMarker, 'settlement does not repeat local bookkeeping');
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
        assert.deepEqual(appPushWrites(fixture, checkpoint), []);
        assert.deepEqual(fixture.providerCalls, providerBefore);

        const next = await appSignIn(fixture, guest, retry, publicationIdentity.next);
        const notifications = await openNotificationSettings(guest);
        const enable = notifications.getByRole('button', { name: 'Enable Web Push', exact: true });
        await enable.waitFor();
        assert.deepEqual(appPushWrites(fixture, checkpoint), [], 'sign-in does not opt the browser in');
        const beforeOptIn = await browserPushState(guest);
        assert.deepEqual(beforeOptIn, before, 'sign-in does not invoke permission, registration or subscription');
        await enable.click();
        await notifications.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
        const writes = appPushWrites(fixture, checkpoint);
        const subscriptions = writes.filter(({ route }) => route.startsWith('/push/subscriptions/'));
        assert.equal(subscriptions.length, 1);
        const [put] = subscriptions;
        assert.equal(put.method, 'PUT');
        assert.match(put.route, /^\/push\/subscriptions\/[0-9a-f-]{36}$/);
        assert.equal(put.accountBinding, encodeURIComponent(publicationIdentity.next.uid));
        assert.equal(put.requestGeneration, next.generation);
        assert.deepEqual(put.requestBody, { consent: true, subscription: fixtureSubscription });
        assert.ok(writes.every((entry) => entry === put || (entry.method === 'PUT'
          && entry.route === put.route.replace('/subscriptions/', '/focus/')
          && entry.accountBinding === put.accountBinding)), 'only consent and its advisory focus update may reach Push after opt-in');
        const optedIn = await browserPushState(guest);
        assert.equal(optedIn.endpoint, fixtureSubscription.endpoint);
        assert.equal(optedIn.subscribes, beforeOptIn.subscribes + 1);
        assert.equal(optedIn.requests, 0);
        assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
        assert.deepEqual(fixture.providerCalls, [...providerBefore, ['login', publicationIdentity.next.uid]]);
        t.diagnostic('exact parent closed while mounted; fresh explicit login and subscription PUT each reached the server once');
      } finally {
        if (!tab.isClosed()) await waitForFixtureSignal(
          tab.evaluate(() => window.admissionSettlementFault?.dispose()), 'restore the mounted settlement transport fixture',
        );
      }
    }, { ...requiredAppFixture, signal: t.signal });
  });
}

test('integrated admission: a delayed successful preparation cannot dispatch after the UI deadline', { timeout: 30_000 }, async () => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    await bootstrapRequiredApp(tab);
    const credentials = await openAdmissionCredentials(tab);
    const submit = await fillAdmissionCredentials(credentials, publicationIdentity.next);
    const held = deferFixture();
    const released = deferFixture();
    await tab.exposeFunction('holdOldSuccessfulAdmissionReply', async () => {
      held.resolve();
      await waitForFixtureSignal(released.promise, 'deliver the already-received preparation after the deadline');
    });
    await tab.evaluate(() => {
      const fetchNetwork = window.fetch.bind(window);
      let heldOnce = false;
      window.fetch = async (input, options) => {
        const reply = await fetchNetwork(input, options);
        if (!heldOnce && new URL(reply.url).pathname === '/api/account/admission/sign-in' && reply.status === 200) {
          heldOnce = true;
          const delivered = new Response(await reply.clone().text(), { status: 200, headers: reply.headers });
          await window.holdOldSuccessfulAdmissionReply();
          document.documentElement.dataset.oldAdmissionAborted = String(options?.signal?.aborted);
          return delivered;
        }
        return reply;
      };
    });

    try {
      const checkpoint = wire.length;
      const before = await browserPushState(tab);
      const retryVisible = watchAccountSubmission(credentials, submit);
      retryVisible.catch(() => {});
      await waitForFixtureSignal(held.promise, 'the real successful preparation is held at the application fetch boundary');
      const old = wire.slice(checkpoint).filter(({ route }) => route === '/admission/sign-in');
      assert.equal(old.length, 1);
      assertPublicationTicket(old[0]);
      assert.equal(old[0].requestBody, null);
      await fixture.stopAdmission();
      const retry = await retryVisible;
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      await fixture.restoreAdmission();
      fixture.advanceClock(publicationAdmissionLifetimeMs + 1);
      released.resolve();
      await tab.waitForFunction(() => document.documentElement.dataset.oldAdmissionAborted === 'true');
      await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await retry.isEnabled(), true);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      assert.deepEqual(await browserPushState(tab), before);

      await appSignIn(fixture, tab, retry, publicationIdentity.next);
      const [posted] = appCredentialTraffic(fixture, checkpoint);
      assert.notEqual(posted.ticket, old[0].body.ticket, 'the only credential POST uses the fresh preparation');
    } finally {
      released.resolve();
    }
  }, requiredAppFixture);
});

async function exactAppLogout(page, identity, generation) {
  const reply = await browserAccountRequest(page, '/logout', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedAccountId: identity.uid, expectedSessionGeneration: generation }),
  });
  assert.deepEqual(reply, emptyAccountReply);
}

function appAdmissionTrace(wire, checkpoint) {
  return wire.slice(checkpoint).map(({ method, route, status, headersOrder }) => ({ method, route, status, delivered: headersOrder !== null }));
}

test('integrated admission: H1 Header logout escapes while its unavailable cleanup response is held', { timeout: 35_000 }, async () => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire, fixtureSubscription } = fixture;
    const peer = await fixture.appTab();
    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
    for (const page of [tab, peer]) {
      await installSharedPushRegistration(page, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
    }
    const settings = await openNotificationSettings(tab);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    const installed = await browserPushState(tab);
    assert.equal(installed.endpoint, fixtureSubscription.endpoint);
    assert.equal(installed.consent.length, 1);
    const jar = await fixture.cookies();
    const arm = await publicationPost(peer, '/admission/push/arm', {
      'x-timetag-session-generation': selected.generation, 'x-timetag-push-purpose': 'maintenance',
    });
    assert.equal(arm.status, 200);
    const { permit, owner } = arm.body;
    assert.ok(permit && owner);
    const segment = require('node:crypto').randomUUID();
    const permitHeader = { 'x-timetag-push-permit': permit };
    const effect = (body, headers = {}) => browserAccountRequest(peer, '/admission/push/effect', {
      method: 'POST', headers: { 'content-type': 'application/json', ...permitHeader, ...headers }, body: JSON.stringify(body),
    });
    const fingerprint = createHash('sha256').update(fixtureSubscription.endpoint).digest('hex');
    assert.deepEqual(await effect({ action: 'begin', kind: 'unsubscribe', segment, observation: { fingerprint } },
      { 'x-timetag-session-generation': selected.generation }), { status: 200, body: { segment } });
    await peer.evaluate(async () => {
      const { pushManager } = await navigator.serviceWorker.getRegistration();
      const subscription = await pushManager.getSubscription();
      if (!subscription) throw new Error('peer must see the existing synthetic endpoint');
      window.h1BrowserCall = new Promise((resolve) => { window.releaseH1BrowserCall = resolve; })
        .then(() => subscription.unsubscribe());
    });
    const started = await effect({ action: 'started', segment });
    assert.equal(started.status, 200);
    assert.ok(started.body?.ack);
    assert.deepEqual(await effect({ action: 'pulse', segment, ack: started.body.ack }), emptyAccountReply);
    const held = await appPushStatus(peer);
    assert.deepEqual([held.state, held.owner, held.segment], ['held', owner, segment]);

    const cleanupStarted = deferFixture();
    const releaseCleanup = deferFixture();
    const seenLogout = deferFixture();
    await tab.exposeFunction('holdUnavailableHeaderCleanup', async () => {
      cleanupStarted.resolve();
      await waitForFixtureSignal(releaseCleanup.promise, 'release the H1 cleanup response to its original Header caller');
    });
    await tab.exposeFunction('recordHeaderLogoutResponse', seenLogout.resolve);
    await tab.evaluate(() => {
      const browserFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await browserFetch(input, options);
        const path = new URL(response.url).pathname;
        if (path === '/api/account/logout' && options?.method === 'POST') {
          await window.recordHeaderLogoutResponse({ status: response.status, elapsedMs: performance.now() - window.fixtureH1LogoutAt });
        }
        if (path === '/api/account/admission/push/withdraw' && response.status === 503) {
          const copy = new Response(await response.clone().text(), { status: 503, headers: response.headers });
          await window.holdUnavailableHeaderCleanup();
          return copy;
        }
        return response;
      };
    });
    try {
      await fixture.stopAdmission();
      await publicationCurrent(fixture, tab, publicationIdentity.original, selected);
      const checkpoint = wire.length;
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      const banner = tab.getByRole('banner');
      await appProfileLauncher(tab).click();
      const signOut = tab.getByRole('menuitem', { name: 'Sign out', exact: true });
      await signOut.click({ trial: true });
      await signOut.evaluate((control) => control.addEventListener('click', () => {
        window.fixtureH1LogoutAt = performance.now();
      }, { capture: true, once: true }));
      await signOut.click();
      await waitForFixtureSignal(cleanupStarted.promise, 'real unavailable withdrawal reached Header and its response is held');
      const logout = await waitForFixtureSignal(seenLogout.promise, 'Chrome receives the real logout response').catch((cause) => {
        throw new Error(`No Header logout response during held cleanup. ${JSON.stringify(appAdmissionTrace(wire, checkpoint))}`, { cause });
      });
      assert.equal(logout.status, 204);
      assert.ok(logout.elapsedMs <= 1_500,
        `logout response took ${logout.elapsedMs} ms from click during the 1,200 ms cleanup escape`);
      await banner.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      const history = wire.slice(checkpoint);
      const withdrawn = history.filter(({ route }) => route === '/admission/push/withdraw');
      const loggedOut = history.filter(({ route }) => route === '/logout');
      assert.equal(withdrawn.length, 1);
      assert.equal(withdrawn[0].status, 503);
      assert.equal(loggedOut.length, 1);
      assert.ok(withdrawn[0].requestOrder < loggedOut[0].requestOrder);
      assert.deepEqual(loggedOut[0].requestBody, { expectedAccountId: publicationIdentity.original.uid, expectedSessionGeneration: selected.generation });
      assert.deepEqual(loggedOut[0].setCookies, []);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(await browserPushState(tab), installed);
      await fixture.withReplayedJar(jar, (replay) => publicationCurrent(fixture, replay, null));

      await fixture.restoreAdmission();
      assert.deepEqual(await appPushStatus(peer), held);
      releaseCleanup.resolve();
      await peer.evaluate(async () => {
        window.releaseH1BrowserCall();
        if (await window.h1BrowserCall !== true) throw new Error('the exact synthetic native owner did not complete');
      });
      assert.deepEqual(await effect({ action: 'terminal', segment, outcome: 'applied', observation: { fingerprint: null } }), emptyAccountReply);
      assert.deepEqual(await publicationPost(peer, '/admission/push/settle', permitHeader), emptyAccountReply);
      assert.deepEqual(await appPushStatus(peer), { state: 'idle' });
      await fixture.withReplayedJar(jar, (replay) => publicationCurrent(fixture, replay, null));
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
    } finally {
      releaseCleanup.resolve();
      await peer.evaluate(() => window.releaseH1BrowserCall?.()).catch(() => {});
    }
  }, requiredAppFixture);
});

test('integrated admission: Settings reports a denied Disable and requires a fresh click', { timeout: 35_000 }, async (t) => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire, fixtureSubscription, origin } = fixture;
    const identity = publicationIdentity.original;
    const withdraw = '/admission/push/withdraw';
    const withdrawUrl = origin + '/api/account' + withdraw;
    const unavailable = { error: 'admission-unavailable' };
    const attempts = [];
    const httpErrors = [];
    const consoleErrors = [];
    const pageErrors = [];
    const requestFailures = [];
    const checkErrors = () => {
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(requestFailures, []);
      assert.deepEqual(httpErrors, [['POST', withdrawUrl, 503]]);
      assert.deepEqual(consoleErrors, [[withdrawUrl,
        'Failed to load resource: the server responded with a status of 503 (Service Unavailable)']]);
    };
    tab.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/account' + withdraw) attempts.push(request);
    });
    tab.on('response', (response) => {
      if (response.status() >= 400) httpErrors.push([response.request().method(), response.url(), response.status()]);
    });
    tab.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push([message.location().url, message.text()]);
    });
    tab.on('pageerror', (error) => pageErrors.push(error.message));
    tab.on('requestfailed', (request) => requestFailures.push([request.method(), request.url(), request.failure()?.errorText]));

    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, identity);
    const settings = await openNotificationSettings(tab);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true }).and(tab.locator(':enabled'));
    const liveStatus = settings.locator('[role="status"], [aria-live]:not([aria-live="off"])');
    await enable.click();
    await liveStatus.filter({ hasText: /^Web Push is enabled on this device\.$/ }).waitFor();
    await disable.click({ trial: true });
    const installed = await browserPushState(tab);
    assert.equal(installed.endpoint, fixtureSubscription.endpoint);
    assert.equal(installed.subscribes, 1);
    assert.equal(installed.unsubscribes, 0);
    assert.equal(installed.consent.length, 1);
    const [[consentKey, record]] = installed.consent;
    assert.equal(consentKey, 'timetag-web-push-installation');
    const { installationId, accountId, consent } = JSON.parse(record);
    assert.match(installationId, /^[0-9a-f-]{36}$/);
    assert.equal(accountId, identity.uid);
    assert.equal(consent, true);
    const installation = '/push/subscriptions/' + installationId;
    const binding = encodeURIComponent(identity.uid);
    const readInstallation = () => browserAccountRequest(tab, installation, {
      headers: { 'x-timetag-account': binding, 'x-timetag-session-generation': selected.generation },
    });
    const active = await readInstallation();
    assert.equal(active.status, 200);
    assert.equal(active.body.state, 'active');
    assert.ok(active.body.subscriptionVersion > 0);
    assert.deepEqual(attempts, []);

    const checkpoint = wire.length;
    const refuse = (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: unavailable }) : route.fallback();
    await tab.route(withdrawUrl, refuse);
    const denied = nextFixtureResponse(tab, withdraw, 'POST');
    await disable.click();
    const deniedResponse = await denied;
    assert.equal(await deniedResponse.finished(), null);
    assert.equal(deniedResponse.status(), 503);
    assert.deepEqual(await deniedResponse.json(), unavailable);
    assert.deepEqual(attempts.map((request) => [request.method(), request.url()]), [['POST', withdrawUrl]]);
    const deniedRequest = deniedResponse.request();
    assert.deepEqual(deniedRequest.postDataJSON(), { installationId, pendingCreate: false });
    assert.ok(await deniedRequest.headerValue('idempotency-key'));
    assert.equal(await deniedRequest.headerValue('x-timetag-session-generation'), selected.generation);
    await disable.click({ trial: true });
    assert.deepEqual(await readInstallation(), active, 'the permit denial leaves the exact remote installation active');
    assert.deepEqual(await browserPushState(tab), installed, 'the permit denial leaves the browser and active consent intact');
    assert.deepEqual(appPushWrites(fixture, checkpoint), []);
    checkErrors();
    t.diagnostic('Chrome received one generation-bound withdrawal 503; the device and exact remote installation were unchanged');

    const failure = liveStatus.filter({ hasText: /^Web Push could not be disabled\. Try again\.$/ });
    await failure.waitFor().catch(async (cause) => {
      const observed = await liveStatus.allTextContents();
      throw new Error(`Denied Disable must announce “Web Push could not be disabled. Try again.” Live status: ${JSON.stringify(observed)}`, { cause });
    });

    await tab.unroute(withdrawUrl, refuse);
    const recheck = async () => {
      const status = nextFixtureResponse(tab, '/admission/push/status', 'POST');
      await tab.evaluate(() => window.dispatchEvent(new Event('online')));
      const reply = await status;
      assert.equal(reply.status(), 200);
      assert.deepEqual(await reply.json(), { state: 'idle' });
      await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await recheck();
    await disable.click({ trial: true });
    assert.equal(attempts.length, 1, 'recovery leaves withdrawal for a fresh explicit click');
    assert.deepEqual(await browserPushState(tab), installed);
    assert.deepEqual(await readInstallation(), active);
    assert.deepEqual(appPushWrites(fixture, checkpoint), []);

    const granted = nextFixtureResponse(tab, withdraw, 'POST');
    const deleted = nextFixtureResponse(tab, installation, 'DELETE');
    await disable.click();
    const grantResponse = await granted;
    assert.equal(grantResponse.status(), 200);
    const grant = await grantResponse.json();
    assert.equal(grant.role, 'owner');
    assert.ok(grant.permit);
    const grantedRequest = grantResponse.request();
    assert.deepEqual(grantedRequest.postDataJSON(), { installationId, pendingCreate: false });
    const withdrawalKey = await grantedRequest.headerValue('idempotency-key');
    assert.ok(withdrawalKey);
    assert.equal(await grantedRequest.headerValue('x-timetag-session-generation'), selected.generation);
    const deletion = await deleted;
    assert.equal(await deletion.finished(), null);
    assert.equal(deletion.status(), 204);
    const deletionRequest = deletion.request();
    assert.equal(await deletionRequest.headerValue('x-timetag-account'), binding);
    assert.equal(await deletionRequest.headerValue('x-timetag-session-generation'), selected.generation);
    assert.equal(await deletionRequest.headerValue('x-timetag-push-permit'), grant.permit);
    assert.equal(await deletionRequest.headerValue('idempotency-key'), withdrawalKey);
    await settings.getByText('Web Push is off.', { exact: true }).waitFor();
    await enable.click({ trial: true });
    await recheck();

    const inactive = await readInstallation();
    assert.equal(inactive.status, 200);
    assert.equal(inactive.body.state, 'inactive');
    assert.equal(inactive.body.subscriptionVersion, active.body.subscriptionVersion + 1);
    assert.deepEqual(await browserPushState(tab), { ...installed, endpoint: null, consent: [], unsubscribes: 1 });
    assert.deepEqual(attempts.map((request) => [request.method(), request.url()]),
      [['POST', withdrawUrl], ['POST', withdrawUrl]], 'online rechecks do not replay either withdrawal');
    assert.deepEqual(appPushWrites(fixture, checkpoint).map(({ method, route, status }) => [method, route, status]),
      [['DELETE', installation, 204]]);
    assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
    checkErrors();
  }, { ...requiredAppFixture, signal: t.signal });
});

test('integrated admission: Header signs out the selected generation when admission mode is unknown', { timeout: 35_000 }, async (t) => {
  const identity = publicationIdentity.original;
  let selectedGeneration, observed;
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, identity);
    selectedGeneration = selected.generation;
    const beforePush = await browserPushState(tab);
    const providerCount = fixture.providerCalls.length;
    const checkpoint = wire.length;

    fixture.loseAdmissionMode();
    const current = nextFixtureResponse(tab, '/current', 'GET', (response) =>
      response.request().headers()['x-timetag-session-contract'] === '1');
    await tab.reload({ waitUntil: 'load' });
    const selectedCurrent = await current;
    assert.equal(selectedCurrent.status(), 200);
    assert.equal(await selectedCurrent.headerValue('x-timetag-push-admission'), null);
    assert.equal(await selectedCurrent.headerValue('x-timetag-session-generation'), selectedGeneration);
    assert.equal((await selectedCurrent.json()).account?.id, identity.uid);

    const unavailable = { status: 503, body: { error: 'admission-unavailable' } };
    await assertPublicationExclusion(fixture, tab, unavailable);
    assert.deepEqual(await publicationPost(tab, '/admission/push/arm', {
      'x-timetag-session-generation': selectedGeneration, 'x-timetag-push-purpose': 'enable',
    }), unavailable);

    await appProfileLauncher(tab).click();
    const logout = nextFixtureResponse(tab, '/logout', 'POST');
    await tab.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    const response = await logout;
    const signedOut = tab.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true });
    if (response.status() === 204) await signedOut.waitFor();
    const readback = await browserAccountRequest(tab, '/current', { headers: { 'x-timetag-session-contract': '1' } });
    observed = {
      logout: wire.slice(checkpoint).filter(({ route }) => route === '/logout')
        .map(({ method, requestBody, status, body }) => ({ method, requestBody, status, body })),
      currentStatus: readback.status,
      currentAccount: readback.body.account?.id ?? readback.body.account,
      signedOutHeader: await signedOut.isVisible(),
    };
    assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
    assert.equal(fixture.providerCalls.length, providerCount);
    assert.deepEqual(appPushWrites(fixture, checkpoint), []);
    assert.deepEqual(await browserPushState(tab), beforePush);
  }, { ...requiredAppFixture, signal: t.signal });
  assert.deepEqual(observed, {
    logout: [{ method: 'POST', requestBody: { expectedAccountId: identity.uid, expectedSessionGeneration: selectedGeneration }, status: 204, body: null }],
    currentStatus: 200,
    currentAccount: null,
    signedOutHeader: true,
  });
});

for (const [control, admissionMode] of [
  ['previous negotiated Current', null],
  ['isolated disabled Current', 'disabled'],
]) {
  test(`integrated admission: Header sends UID-only logout for ${control}`, { timeout: 20_000 }, async () => {
    const generation = 'a'.repeat(64);
    const currentUrl = new URL('/api/account/current', baseUrl).href;
    const logoutUrl = new URL('/api/account/logout', baseUrl).href;
    const bootstrapUrl = new URL('/api/account/admission/bootstrap', baseUrl).href;
    const modeHeaders = admissionMode ? { 'x-timetag-push-admission': admissionMode } : {};
    const expectedLogout = { expectedAccountId: account.id };
    const logoutRequests = [];
    const unexpectedMutations = [];
    let signedIn = true;
    let initialCurrent;
    await withPage(async (page) => {
      const current = await initialCurrent;
      assert.equal(current.status(), 200);
      assert.equal(await current.request().headerValue('x-timetag-session-contract'), '1');
      assert.equal(await current.headerValue('x-timetag-session-generation'), generation);
      assert.equal(await current.headerValue('x-timetag-push-admission'), admissionMode);
      assert.equal((await current.json()).account.id, account.id);

      const beforePush = await browserPushState(page);
      await appProfileLauncher(page).click();
      const logout = nextFixtureResponse(page, '/logout', 'POST');
      await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      const response = await logout;
      assert.deepEqual(logoutRequests, [{ method: 'POST', body: expectedLogout }]);
      assert.equal(response.status(), 204);
      assert.equal(await response.headerValue('set-cookie'), null);
      await page.getByRole('banner').getByRole('button', { name: 'Open profile', exact: true }).waitFor();

      const guest = await browserAccountRequest(page, '/current', { headers: { 'x-timetag-session-contract': '1' } });
      assert.equal(guest.status, 200);
      assert.equal(guest.body.account, null);
      assert.deepEqual(logoutRequests, [{ method: 'POST', body: expectedLogout }]);
      assert.deepEqual(unexpectedMutations, []);
      assert.deepEqual(await browserPushState(page), beforePush);
    }, {
      browser: { permission: 'granted' },
      onlyFixtureRequests: true,
      beforeNavigation: async (page) => {
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (path === '/api/account/login' || path === '/api/account/register'
            || (request.method() !== 'GET' && /^\/api\/account\/(?:admission\/)?push\//.test(path))) {
            unexpectedMutations.push(`${request.method()} ${path}`);
          }
        });
        await page.route(currentUrl, (route) => {
          if (route.request().method() !== 'GET') return route.abort();
          return route.fulfill({
            headers: signedIn ? { ...modeHeaders, 'x-timetag-session-generation': generation } : modeHeaders,
            json: {
              account: signedIn ? account : null,
              capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: signedIn },
            },
          });
        });
        await page.route(logoutUrl, (route) => {
          const request = route.request();
          const body = request.postDataJSON();
          logoutRequests.push({ method: request.method(), body });
          // Both compatibility contracts accept the UID alone even when Current carries a generation.
          if (!signedIn || request.method() !== 'POST' || body?.expectedAccountId !== account.id
            || Object.keys(body).length !== 1) {
            return route.fulfill({ status: 412, json: { error: 'precondition-failed' } });
          }
          signedIn = false;
          return route.fulfill({ status: 204 });
        });
        await page.route(`${target.origin}/api/account/admission/**`, (route) => {
          const request = route.request();
          if (request.url() !== bootstrapUrl || request.method() !== 'POST' || request.postData() !== null) return route.abort();
          return admissionMode ? route.fulfill({ status: 204, headers: modeHeaders })
            : route.fulfill({ status: 405, json: { error: 'method-not-allowed' } });
        });
        initialCurrent = nextFixtureResponse(page, '/current', 'GET');
      },
      allowHttpError: ({ responseLabel, url }) => admissionMode === null && url === bootstrapUrl
        && responseLabel === 'POST /api/account/admission/bootstrap 405',
      allowConsoleError: (message) => admissionMode === null
        && message === 'Failed to load resource: the server responded with a status of 405 (Method Not Allowed)',
    });
  });
}

async function assertKeyboardFocus(control) {
  await control.and(control.page().locator(':focus-visible')).waitFor().catch(async (cause) => {
    throw new Error(`The expected control did not receive visible keyboard focus. ${JSON.stringify(await appFocusSnapshot(control.page()))}`, { cause });
  });
  assert.equal(await control.evaluate((element) => document.activeElement === element), true);
}

function appFocusSnapshot(page) {
  return page.evaluate(() => {
    const active = document.activeElement;
    return { tag: active?.tagName, id: active?.id, text: active?.matches('button') ? active.textContent.trim() : null,
      focusVisible: active?.matches(':focus-visible'), inAccountDialog: Boolean(active?.closest('dialog[open]')) };
  });
}

async function installOpenWarning(fixture, guest, credentialSurface, labels) {
  const trigger = credentialSurface.getByRole('button', { name: labels.recovery, exact: true });
  await trigger.waitFor();
  const opening = fixture.wire.length;
  await trigger.press('Enter');
  const warning = credentialSurface.getByText(labels.warning, { exact: true });
  await warning.waitFor();
  const dismiss = credentialSurface.getByRole('button', { name: labels.dismiss, exact: true });
  const confirm = credentialSurface.getByRole('button', { name: labels.confirm, exact: true });
  await assertKeyboardFocus(dismiss);
  assert.equal(await confirm.evaluate((element) => {
    const id = element.getAttribute('aria-describedby');
    return id ? document.getElementById(id)?.textContent?.trim() : null;
  }), labels.warning, 'the exact warning supplies the confirmation description');
  const openingStatus = fixture.wire.slice(opening).filter(({ route, status }) => route === '/admission/push/status' && status === 200);
  assert.ok(openingStatus.some(({ body }) => body?.state === 'unknown'), 'opening takes a fresh real unknown-owner reading');
  assert.deepEqual(appCredentialTraffic(fixture, opening), []);
  assert.equal(fixture.wire.slice(opening).some(({ route }) => route === '/admission/push/recover'), false);
  await guest.keyboard.press('Tab');
  await assertKeyboardFocus(confirm);
  await guest.keyboard.press('Shift+Tab');
  await assertKeyboardFocus(dismiss);
  return { trigger, warning, dismiss, confirm };
}

for (const surface of ['Header', 'Settings']) {
  for (const language of ['en', 'ru']) {
    test(`integrated admission: ${surface} ${language} keyboard warning preserves deliberate recovery`, { timeout: 40_000 }, async (t) => {
      await withPublicationBrowser(async (fixture) => {
        const { tab, wire, fixtureSubscription } = fixture;
        const guest = await fixture.appTab({ language });
        const labels = accountUi[language];
        const controls = await openAdmissionCredentials(guest, { language, surface });
        const submit = await fillAdmissionCredentials(controls, publicationIdentity.next, language);
        await bootstrapRequiredApp(tab);
        const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
        const freshSubscription = { ...fixtureSubscription, endpoint: `${fixtureSubscription.endpoint}_reconciled` };
        await installSharedPushRegistration(tab, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
        await installSharedPushRegistration(guest, null, freshSubscription.endpoint, undefined, freshSubscription);
        const held = await startHeldAppEnable(fixture, tab);
        const intercepted = deferFixture();
        const pulseUrl = '**/api/account/admission/push/effect';
        const losePresence = async (route) => {
          const body = route.request().postDataJSON();
          if (body?.action !== 'pulse' || body.segment !== held.status.segment) return route.fallback();
          intercepted.resolve();
          return route.fulfill({ status: 204 });
        };
        try {
          assert.equal((await appPushStatus(guest)).state, 'held');
          await exactAppLogout(tab, publicationIdentity.original, selected.generation);
          await tab.route(pulseUrl, losePresence);
          await waitForFixtureSignal(intercepted.promise, 'the exact held owner stops reaching the real server');
          fixture.advanceClock(1_501);
          const status = await appPushStatus(guest);
          assert.deepEqual([status.state, status.owner, status.segment], ['unknown', held.status.owner, held.status.segment]);
          const checkpoint = wire.length;
          const providerBefore = [...fixture.providerCalls];
          const retry = await watchAccountSubmission(controls, submit, language);
          const shown = await installOpenWarning(fixture, guest, controls, labels);
          if (surface === 'Header') {
            await guest.keyboard.press('Tab');
            await guest.keyboard.press('Tab');
            assert.equal(await controls.evaluate((element) => element.contains(document.activeElement)), true,
              `the Header modal retains focus after tabbing beyond the two warning actions: ${JSON.stringify(await appFocusSnapshot(guest))}`);
            await shown.dismiss.focus();
          }
          await shown.dismiss.press('Enter');
          await shown.warning.waitFor({ state: 'hidden' });
          await assertKeyboardFocus(shown.trigger);
          assert.equal(await retry.isEnabled(), true);
          assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
          assert.equal(wire.slice(checkpoint).some(({ route }) => route === '/admission/push/recover'), false);

          if (language === 'ru') {
            const reopened = await installOpenWarning(fixture, guest, controls, labels);
            const live = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) => {
              const body = response.request().postDataJSON();
              return body?.action === 'pulse' && body.segment === held.status.segment;
            });
            await tab.unroute(pulseUrl, losePresence);
            assert.equal((await live).status(), 204);
            await guest.keyboard.press('Tab');
            await reopened.confirm.press('Enter');
            await reopened.warning.waitFor({ state: 'hidden' });
            await assertKeyboardFocus(retry);
            assert.equal(wire.slice(checkpoint).some(({ route }) => route === '/admission/push/recover'), false,
              'a responding exact owner returns to Retry without quarantine');
            const terminal = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) =>
              response.request().postDataJSON()?.action === 'terminal' && response.request().postDataJSON()?.segment === held.status.segment);
            held.release();
            assert.equal((await terminal).status(), 204);
            assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
            assert.deepEqual(fixture.providerCalls, providerBefore);
            assert.deepEqual(appPushWrites(fixture, checkpoint), []);
            return;
          }

          const reopened = await installOpenWarning(fixture, guest, controls, labels);
          const confirming = wire.length;
          const recover = nextFixtureResponse(guest, '/admission/push/recover', 'POST');
          await guest.keyboard.press('Tab');
          await reopened.confirm.press('Enter');
          assert.equal((await recover).status(), 204);
          await reopened.warning.waitFor({ state: 'hidden' });
          const password = controls.getByLabel(labels.password, { exact: true });
          assert.equal(await password.inputValue(), '', 'the previous attempt cleared the password');
          await assertKeyboardFocus(password);
          const recoveryRows = wire.slice(checkpoint).filter(({ route }) => route === '/admission/push/recover');
          assert.equal(recoveryRows.length, 1);
          assert.deepEqual(recoveryRows[0].requestBody, { owner: held.status.owner, segment: held.status.segment });
          assert.ok(wire.slice(confirming).some(({ route, body, requestOrder }) => route === '/admission/push/status'
            && body?.state === 'unknown' && body.owner === held.status.owner && body.segment === held.status.segment
            && requestOrder < recoveryRows[0].requestOrder));
          assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
          assert.equal((await appPushStatus(guest)).state, 'paused');
          assert.deepEqual(appPushWrites(fixture, checkpoint), []);
          const newSelection = await appSignIn(fixture, guest, submit, publicationIdentity.next, language);
          assert.equal((await appPushStatus(guest)).terminal, false, 'quarantine persists without terminal native evidence');
          assert.deepEqual(appPushWrites(fixture, checkpoint), []);
          const oldBegin = wire.find(({ requestBody }) => requestBody?.action === 'begin'
            && requestBody.segment === held.status.segment);
          assert.ok(oldBegin?.permit, 'the stale-write probe uses the exact quarantined native owner');
          const probe = require('node:crypto').randomUUID();
          const installation = '/push/subscriptions/' + require('node:crypto').randomUUID();
          const binding = { 'x-timetag-account': encodeURIComponent(publicationIdentity.next.uid) };
          const missing = await browserAccountRequest(guest, installation, { method: 'GET', headers: binding });
          assert.equal(missing.status, 200);
          assert.equal(missing.body.state, 'missing');
          assert.deepEqual(await browserAccountRequest(guest, installation, {
            method: 'PUT', headers: {
              ...binding, 'x-timetag-session-generation': newSelection.generation, 'x-timetag-push-permit': oldBegin.permit,
              'idempotency-key': probe, 'x-timetag-fixture-probe': probe, 'content-type': 'application/json',
            },
            body: JSON.stringify({ consent: true, subscription: fixtureSubscription }),
          }), { status: 409, body: { error: 'invalid-push-permit' } });
          assert.equal(wire.filter(({ fixtureProbe }) => fixtureProbe === probe).length, 1);
          assert.deepEqual(await browserAccountRequest(guest, installation, { method: 'GET', headers: binding }), missing);
          if (surface === 'Settings') {
            await controls.getByRole('button', { name: 'Close settings', exact: true }).click();
          }
          const notificationSettings = await openNotificationSettings(guest);
          const pausedRetry = notificationSettings.getByRole('button', { name: 'Retry Web Push', exact: true });
          await pausedRetry.waitFor();
          const pausedDevice = await browserPushState(guest);
          await pausedRetry.click();
          assert.equal((await appPushStatus(guest)).state, 'paused');
          assert.deepEqual(await browserPushState(guest), pausedDevice);
          assert.deepEqual(appPushWrites(fixture, checkpoint), []);
          const reconciliation = nextFixtureResponse(guest, '/admission/push/reconcile', 'POST');
          const terminal = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) =>
            response.request().postDataJSON()?.action === 'terminal' && response.request().postDataJSON()?.segment === held.status.segment);
          held.release();
          assert.equal((await terminal).status(), 204);
          assert.equal((await reconciliation).status(), 204);
          const reconcileRows = wire.slice(checkpoint).filter(({ route, status }) => route === '/admission/push/reconcile' && status === 204);
          assert.equal(reconcileRows.length, 1);
          assert.equal(reconcileRows[0].requestGeneration, newSelection.generation);
          assert.deepEqual(reconcileRows[0].requestBody, {
            owner: held.status.owner, segment: held.status.segment,
            observation: { fingerprint: createHash('sha256').update(fixtureSubscription.endpoint).digest('hex') },
          });
          assert.deepEqual(appPushWrites(fixture, checkpoint), [], 'old completion and reconciliation do not opt in');
          const reconciledDevice = await browserPushState(guest);
          assert.equal(reconciledDevice.endpoint, fixtureSubscription.endpoint, 'reconciliation observes the old endpoint without replacing it');
          assert.deepEqual(reconciledDevice.consent, pausedDevice.consent, 'reconciliation does not create consent');
          assert.equal(reconciledDevice.subscribes, pausedDevice.subscribes);
          assert.equal(reconciledDevice.unsubscribes, pausedDevice.unsubscribes);
          const enable = notificationSettings.getByRole('button', { name: 'Enable Web Push', exact: true });
          await enable.click();
          await notificationSettings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          const puts = appSubscriptionPuts(fixture, checkpoint);
          assert.equal(puts.length, 1);
          assert.equal(puts[0].accountBinding, publicationIdentity.next.uid);
          assert.equal(puts[0].requestGeneration, newSelection.generation);
          assert.deepEqual(puts[0].requestBody, { consent: true, subscription: freshSubscription });
          const optedIn = await browserPushState(guest);
          assert.equal(optedIn.endpoint, freshSubscription.endpoint);
          assert.equal(optedIn.subscribes, reconciledDevice.subscribes + 1);
          assert.equal(optedIn.unsubscribes, reconciledDevice.unsubscribes + 1);
          assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
          t.diagnostic(`${surface}/${language} exact recovery and reconciliation observed; opt-in PUT after explicit Enable=1`);
        } finally {
          held.release();
          await tab.unroute(pulseUrl, losePresence);
        }
      }, requiredAppFixture);
    });
  }
}

test('integrated admission: Profile renews an expired browser binding after exact logout', { timeout: 35_000 }, async (t) => {
  const identity = publicationIdentity.original;
  const labels = accountUi.en;
  let renewal;
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire, context, fixtureSubscription } = fixture;
    await bootstrapRequiredApp(tab);
    const aliasIssue = wire.find(({ route, status }) => route === coldBootstrapRoute && status === 202);
    const alias = coldAdmissionCookie(fixture, aliasIssue);
    await assertColdJar(fixture, [alias]);
    assertColdState(fixture, 1, 1);
    const lifetime = aliasIssue.setCookies[0].match(/(?:^|;\s*)Max-Age=(\d+)(?:;|$)/i);
    assert.ok(lifetime, 'the initial alias has an ordinary cookie lifetime');
    fixture.advanceClock(Number(lifetime[1]) * 1_000 - 1_000);
    fixture.refreshPushHeartbeat();

    const selected = await establishAppOwner(fixture, tab, identity);
    const slot = await assertChromePublication(fixture, selected);
    assert.ok(slot.expires > Date.now() / 1_000 + 1, 'the selected slot has a later ordinary expiry');
    await installSharedPushRegistration(tab, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
    const settings = await openNotificationSettings(tab);
    const enableFrom = wire.length;
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    const device = await browserPushState(tab);
    assert.equal(device.endpoint, fixtureSubscription.endpoint);
    assert.deepEqual([device.subscribes, device.unsubscribes], [1, 0]);
    assert.equal(device.consent.length, 1);
    const [[consentKey, consentValue]] = device.consent;
    assert.equal(consentKey, 'timetag-web-push-installation');
    const installation = JSON.parse(consentValue);
    assert.equal(installation.accountId, identity.uid);
    assert.equal(installation.consent, true);
    const installationPath = '/push/subscriptions/' + installation.installationId;
    const puts = appSubscriptionPuts(fixture, enableFrom);
    assert.equal(puts.length, 1);
    assert.deepEqual([puts[0].route, puts[0].requestGeneration, puts[0].requestBody], [
      installationPath, selected.generation, { consent: true, subscription: fixtureSubscription },
    ]);
    const readInstallation = (page, generation) => browserAccountRequest(page, installationPath, {
      headers: { 'x-timetag-account': encodeURIComponent(identity.uid), 'x-timetag-session-generation': generation },
    });
    const active = await readInstallation(tab, selected.generation);
    assert.equal(active.status, 200);
    assert.equal(active.body.state, 'active');
    assert.ok(active.body.subscriptionVersion > 0);

    // Keep an exact native owner pending over an already installed endpoint.
    const generationHeader = { 'x-timetag-session-generation': selected.generation };
    const arm = await publicationPost(tab, '/admission/push/arm', { ...generationHeader, 'x-timetag-push-purpose': 'maintenance' });
    assert.equal(arm.status, 200);
    const { owner, permit } = arm.body;
    assert.ok(owner && permit);
    const segment = require('node:crypto').randomUUID();
    const report = (action, data = {}) => browserAccountRequest(tab, '/admission/push/effect', {
      method: 'POST', headers: { ...generationHeader, 'x-timetag-push-permit': permit, 'content-type': 'application/json' },
      body: JSON.stringify({ action, segment, ...data }),
    });
    const fingerprint = createHash('sha256').update(device.endpoint).digest('hex');
    assert.deepEqual(await report('begin', { kind: 'subscribe', observation: { fingerprint } }), { status: 200, body: { segment } });
    const native = await holdAppSubscribe(tab);
    const nativeReply = tab.evaluate(async () => {
      const { pushManager } = await navigator.serviceWorker.ready;
      return (await pushManager.subscribe()).endpoint;
    });
    nativeReply.catch(() => {});
    try {
      await waitForFixtureSignal(native.entered, 'the synthetic native call starts over the retained endpoint');
      const started = await report('started');
      assert.equal(started.status, 200);
      assert.ok(started.body.ack);
      assert.deepEqual(await report('pulse', { ack: started.body.ack }), emptyAccountReply);
      const held = { state: 'held', owner, segment, kind: 'subscribe', terminal: false };
      assert.deepEqual(await appPushStatus(tab), held);
      const checkpoint = wire.length;

      // Cross the signed alias expiry on the server clock and mirror Chrome's
      // eviction of that alias while leaving the newer HttpOnly slot intact.
      fixture.advanceClock(1_001);
      await context.clearCookies({ name: alias.name, domain: slot.domain, path: slot.path });
      await assertColdJar(fixture, []);
      const current = await publicationCurrent(fixture, tab, identity, selected);
      assert.equal(current.cookieValues[selected.name], selected.value);
      assert.ok(!Object.hasOwn(current.cookieValues, alias.name));
      await exactAppLogout(tab, identity, selected.generation);
      const guest = await fixture.appTab();
      await installSharedPushRegistration(guest, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
      const guestBefore = await browserPushState(guest);
      assert.deepEqual([guestBefore.endpoint, guestBefore.consent], [device.endpoint, device.consent]);
      const readback = await publicationCurrent(fixture, guest);
      assert.equal(readback.cookieValues[selected.name], selected.value, 'guest Current still sends the now-revoked slot');
      const logouts = wire.slice(checkpoint).filter(({ route }) => route === '/logout');
      assert.deepEqual(logouts.map(({ method, status, requestBody, setCookies }) => ({ method, status, requestBody, setCookies })), [{
        method: 'POST', status: 204, requestBody: { expectedAccountId: identity.uid, expectedSessionGeneration: selected.generation },
        setCookies: [],
      }]);

      const controls = await openAdmissionCredentials(guest, { surface: 'Settings' });
      const submit = await fillAdmissionCredentials(controls, identity);
      const retry = await watchAccountSubmission(controls, submit);
      const firstAttempt = wire.slice(checkpoint);
      const bootstraps = firstAttempt.filter(({ route }) => route === coldBootstrapRoute);
      assert.ok(bootstraps.length > 0, 'the explicit Profile attempt reaches the real bootstrap handler');
      const [issue] = bootstraps;
      assert.deepEqual([issue.method, issue.requestBody, issue.cookieValues[selected.name]], ['POST', null, selected.value]);
      assert.ok(!Object.hasOwn(issue.cookieValues, alias.name));
      renewal = { status: issue.status, error: issue.body?.error };
      const denied = firstAttempt.filter(({ route }) => route === '/admission/sign-in');
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(fixture.providerCalls, [['login', identity.uid]]);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      assert.deepEqual(await browserPushState(guest), guestBefore);
      assert.deepEqual(await browserPushState(tab), device);
      assert.equal(await controls.getByRole('button', { name: labels.recovery, exact: true }).count(), 0);
      if (issue.status !== 202) {
        assert.deepEqual(bootstraps.map(({ status, body }) => ({ status, body })), [coldScopeRequired]);
        assert.deepEqual(denied, [], 'the rejected bootstrap never reaches ticket preparation');
        t.diagnostic('Expired binding reproduced: selected Current 200, exact logout 204, guest Current 200, Profile bootstrap 409 invalid-admission-scope, credentials=0, remote writes=0');
        return;
      }

      const replacement = coldAdmissionCookie(fixture, issue);
      assert.notEqual(replacement.name, alias.name);
      assert.match(replacement.value.split('.')[1], /^[a-f0-9]{64}$/, 'the replacement is signed for an existing root');
      assert.deepEqual(bootstraps.map(({ status }) => status), [202, 204]);
      assert.equal(bootstraps[1].requestBody, null);
      assert.equal(bootstraps[1].cookieValues[replacement.name], replacement.value);
      await assertColdJar(fixture, [replacement]);
      assertColdState(fixture, 1, 1);
      assert.ok(denied.length > 0 && denied.every(({ status, body, requestBody }) =>
        status === 409 && body?.error === 'push-held' && !Object.hasOwn(body, 'ticket') && requestBody === null));
      assert.ok(bootstraps[1].headersOrder < denied[0].requestOrder);
      assert.deepEqual(await appPushStatus(guest), held);

      fixture.advanceClock(1_501);
      assert.deepEqual(await appPushStatus(guest), { ...held, state: 'unknown' });
      await fillAdmissionCredentials(controls, identity);
      await retry.evaluate((control, { working, retryLabel }) => {
        control.addEventListener('click', () => {
          const form = control.closest('form');
          const submittedAt = performance.now();
          const sample = { pendingAt: null, retryAt: null };
          window.admissionRetryDeadline = sample;
          // The button already says Retry at activation. Measure its return after pending.
          const observer = new MutationObserver(() => {
            const label = control.textContent.trim();
            if (label === working && form.getAttribute('aria-busy') === 'true') {
              sample.pendingAt ??= performance.now() - submittedAt;
            } else if (sample.pendingAt !== null && label === retryLabel
              && !control.disabled && control.getClientRects().length !== 0) {
              sample.retryAt = performance.now() - submittedAt;
              observer.disconnect();
            }
          });
          observer.observe(form, { subtree: true, childList: true, attributes: true, characterData: true });
        }, { capture: true, once: true });
      }, { working: labels.working, retryLabel: labels.retry });
      await retry.press('Enter');
      await guest.waitForFunction(() => window.admissionRetryDeadline?.retryAt != null);
      await retry.waitFor();
      assert.equal(await retry.isEnabled(), true);
      await controls.getByRole('alert').filter({ hasText: labels.unavailable }).waitFor();
      const elapsed = await guest.evaluate(() => window.admissionRetryDeadline);
      assert.ok(elapsed?.pendingAt != null && elapsed.pendingAt < 250, `pending begins with retry submission: ${JSON.stringify(elapsed)}`);
      // The service deadline is 2,500 ms. The observer allows two frames for the DOM update.
      assert.ok(elapsed.retryAt !== null && elapsed.retryAt <= 2_534, `Retry returned to the DOM at ${elapsed.retryAt} ms`);
      const warning = await installOpenWarning(fixture, guest, controls, labels);
      const recovered = nextFixtureResponse(guest, '/admission/push/recover', 'POST');
      await guest.keyboard.press('Tab');
      await warning.confirm.press('Enter');
      assert.equal((await recovered).status(), 204);
      await warning.warning.waitFor({ state: 'hidden' });
      const recoveries = wire.slice(checkpoint).filter(({ route }) => route === '/admission/push/recover');
      assert.deepEqual(recoveries.map(({ requestBody }) => requestBody), [{ owner, segment }]);
      const paused = { ...held, state: 'paused' };
      assert.deepEqual(await appPushStatus(guest), paused);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(fixture.providerCalls, [['login', identity.uid]]);

      const signedIn = await appSignIn(fixture, guest, submit, identity);
      assert.notEqual(signedIn.generation, selected.generation);
      assert.equal(signedIn.cookieValues[replacement.name], replacement.value);
      assertColdState(fixture, 1, 1);
      const tail = wire.slice(checkpoint);
      const ticketed = tail.filter(({ route, status }) => route === '/admission/sign-in' && status === 200);
      assert.equal(ticketed.length, 1);
      const [credential] = credentialWire(tail);
      assert.equal(credential.ticket, ticketed[0].body.ticket);
      assert.ok(recoveries[0].headersOrder < ticketed[0].requestOrder && ticketed[0].headersOrder < credential.requestOrder);
      assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
      assert.deepEqual(fixture.providerCalls, [['login', identity.uid], ['login', identity.uid]]);

      await controls.getByRole('button', { name: 'Close settings', exact: true }).click();
      const notifications = await openNotificationSettings(guest);
      await notifications.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      assert.deepEqual(await appPushStatus(guest), paused, 'Retry cannot lift a pause without exact terminal proof');
      assert.equal(await notifications.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0);
      assert.equal(await notifications.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
      assert.deepEqual(await readInstallation(guest, signedIn.generation), active);
      assert.deepEqual(await browserPushState(guest), guestBefore);
      assert.deepEqual(await browserPushState(tab), device);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      assert.equal(wire.slice(checkpoint).filter(({ requestBody }) => requestBody?.action === 'terminal' && requestBody.segment === segment).length, 0);
      t.diagnostic(`Profile renewed one root; live ticket denials=${denied.length}; warned recoveries=1; fresh Login/provider calls=1/1; pending native terminal reports=0; additional native mutations and remote writes=0`);
    } finally {
      native.release();
      assert.equal(await nativeReply, device.endpoint, 'the disposable native call releases against the original endpoint during cleanup');
    }
  }, { ...requiredAppFixture, signal: t.signal });
  assert.deepEqual(renewal, { status: 202, error: undefined }, 'Profile must issue a bound alias after exact logout with the old alias expired');
});

test('integrated admission: lost native start acknowledgement stays indeterminate with no recovery action', { timeout: 30_000 }, async () => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    const guest = await fixture.appTab();
    const surface = await openAdmissionCredentials(guest);
    const submit = await fillAdmissionCredentials(surface, publicationIdentity.next);
    await bootstrapRequiredApp(tab);
    const selected = await establishAppOwner(fixture, tab, publicationIdentity.original);
    const native = await holdAppSubscribe(tab);
    const reached = deferFixture();
    const release = deferFixture();
    await tab.exposeFunction('holdIntegratedStartedAcknowledgement', async () => {
      reached.resolve();
      await waitForFixtureSignal(release.promise, 'finish the withheld start acknowledgement');
    });
    await tab.evaluate(() => {
      const fetchNetwork = window.fetch.bind(window);
      const subscribeSegments = new Set();
      window.fetch = async (input, options) => {
        const response = await fetchNetwork(input, options);
        if (new URL(response.url).pathname !== '/api/account/admission/push/effect') return response;
        const body = JSON.parse(options.body);
        if (body.action === 'begin' && body.kind === 'subscribe') subscribeSegments.add(body.segment);
        if (body.action === 'started' && subscribeSegments.has(body.segment)) {
          const result = new Response(await response.clone().text(), { status: response.status, headers: response.headers });
          await window.holdIntegratedStartedAcknowledgement();
          return result;
        }
        return response;
      };
    });
    try {
      const settings = await openNotificationSettings(tab);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await waitForFixtureSignal(native.entered, 'actual app invokes the bounded synthetic native call');
      await waitForFixtureSignal(reached.promise, 'actual Account handler committed the started response before it was withheld');
      const indeterminate = await appPushStatus(guest);
      assert.equal(indeterminate.state, 'indeterminate');
      assert.equal(indeterminate.kind, 'subscribe');
      assert.ok(indeterminate.segment && indeterminate.owner);
      const observed = wire.filter(({ route, requestBody }) => route === '/admission/push/effect'
        && requestBody?.action === 'started' && requestBody.segment === indeterminate.segment);
      assert.equal(observed.length, 1);
      assert.equal(observed[0].status, 200);
      assert.ok(observed[0].body?.ack);
      await exactAppLogout(tab, publicationIdentity.original, selected.generation);
      fixture.advanceClock(5_000);
      const checkpoint = wire.length;
      await watchAccountSubmission(surface, submit);
      assert.deepEqual(await appPushStatus(guest), indeterminate);
      assert.ok(wire.slice(checkpoint).some(({ route, status, body }) => route === '/admission/sign-in' && status === 409 && body?.error === 'push-held'));
      assert.equal(await surface.getByRole('button', { name: accountUi.en.recovery, exact: true }).count(), 0);
      assert.equal(wire.some(({ requestBody }) => requestBody?.action === 'pulse' && requestBody.segment === indeterminate.segment), false);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
      assert.deepEqual(appPushWrites(fixture, checkpoint), []);
      const terminal = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) =>
        response.request().postDataJSON()?.action === 'terminal' && response.request().postDataJSON()?.segment === indeterminate.segment);
      native.release();
      release.resolve();
      assert.equal((await terminal).status(), 204);
      assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
    } finally {
      native.release();
      release.resolve();
    }
  }, requiredAppFixture);
});

for (const masked of [false, true]) {
  test(`integrated admission: late session headers ${masked ? 'mask the exact credential and require explicit sign-in' : 'leave the selected credential and account UI intact'}`, { timeout: 35_000 }, async () => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      await bootstrapRequiredApp(tab);
      const holdingTab = await fixture.appTab();
      await confirmPublication(fixture, '/login', publicationIdentity.original, tab);
      const delayed = await holdIssuingPublication(fixture, holdingTab, '/login', publicationIdentity.pending,
        await publicationTicket(holdingTab, '/login'));
      try {
        await retireAbsentPublication(fixture, tab, delayed.credential);
        let selected = await confirmPublication(fixture, '/login', publicationIdentity.next, tab);
        if (!masked) selected = await confirmPublication(fixture, '/login', publicationIdentity.next, tab);
        assert.equal(selected.name === delayed.credential.name, masked);
        const banner = tab.getByRole('banner');
        const launcher = appProfileLauncher(tab);
        await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
        await launcher.waitFor();
        await launcher.click();
        await tab.getByRole('menu', { name: 'Account', exact: true }).getByText(publicationIdentity.next.name, { exact: true }).waitFor();
        await tab.keyboard.press('Escape');
        const settingsButton = tab.getByRole('button', { name: 'Settings', exact: true });
        await settingsButton.click();
        const settings = tab.locator('#timetag-settings-panel');
        await settings.getByRole('navigation').getByRole('button', { name: 'Profile', exact: true }).click();
        const selectedProfile = settings.getByText(`Email: ${publicationIdentity.next.email}`, { exact: true });
        await selectedProfile.waitFor();
        const checkpoint = wire.length;
        const providerBefore = [...fixture.providerCalls];
        const browserBefore = await browserPushState(tab);
        const scopeBefore = (await fixture.cookies()).filter(({ name }) => !name.startsWith(publicationPrefix));
        const pushBefore = await appPushStatus(tab);

        assert.deepEqual(await delayed.release(), emptyAccountReply);
        await assertChromePublication(fixture, delayed.credential);
        assert.equal((await fixture.cookies()).some(({ name, value }) => name === selected.name && value === selected.value), !masked);
        const current = await publicationCurrent(fixture, tab, masked ? null : publicationIdentity.next,
          { generation: masked ? null : selected.generation, lost: masked });
        assert.ok(delayed.entry.headersOrder < current.requestOrder);
        const appCurrent = nextFixtureResponse(tab, '/current', 'GET', (response) =>
          response.request().headers()['x-timetag-session-contract'] === '1');
        await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
        const visibleRead = await appCurrent;
        assert.equal(await visibleRead.headerValue('x-timetag-session-state'), masked ? 'credential-lost' : null);
        if (masked) {
          await settings.getByText(accountUi.en.expired, { exact: true }).waitFor();
          await selectedProfile.waitFor({ state: 'hidden' });
          await banner.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
        } else {
          assert.equal(await visibleRead.headerValue('x-timetag-session-generation'), selected.generation);
          await selectedProfile.waitFor();
          await launcher.waitFor();
        }
        assert.equal(await settings.getByText(`Email: ${publicationIdentity.pending.email}`, { exact: true }).count(), 0);
        assert.deepEqual((await fixture.cookies()).filter(({ name }) => !name.startsWith(publicationPrefix)), scopeBefore);
        assert.deepEqual(await appPushStatus(tab), pushBefore, 'credential loss and stale cookie receipt preserve the Push scope state');
        assert.deepEqual(await browserPushState(tab), browserBefore);
        assert.deepEqual(appPushWrites(fixture, checkpoint), []);
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
        assert.deepEqual(fixture.providerCalls, providerBefore);
        if (masked) {
          const exactProof = await fixture.withReplayedJar(
            [...scopeBefore, { name: selected.name, value: selected.value, domain: '127.0.0.1',
              path: '/api/account', httpOnly: true, sameSite: 'Strict', secure: false }],
            (replay) => publicationCurrent(fixture, replay, publicationIdentity.next, selected));
          // Restoring the exact credential to an isolated jar proves the server retained the selected generation.
          assert.equal(exactProof?.generation, selected.generation);
          await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
          const header = await openAdmissionCredentials(tab);
          await header.getByText(accountUi.en.expired, { exact: true }).waitFor();
          await appSignIn(fixture, tab, await fillAdmissionCredentials(header, publicationIdentity.original), publicationIdentity.original);
          assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
          assert.deepEqual(appPushWrites(fixture, checkpoint), []);
        }
      } finally {
        // A completed hold is idempotent.
        await delayed.release().catch(() => {});
      }
    }, requiredAppFixture);
  });
}

function syntheticPublicationIdentity(label, verified = true) {
  return {
    uid: `publication-${label}-uid`, email: `publication-${label}@example.test`,
    password: availabilityCredentials.password, name: `Publication ${label}`, verified,
  };
}

const publicationIdentity = {
  original: syntheticPublicationIdentity('original'),
  pending: syntheticPublicationIdentity('pending'),
  next: syntheticPublicationIdentity('next'),
  registered: syntheticPublicationIdentity('registered', false),
};

function createPublicationProvider(origin, calls, errors, issuedLoginTokens, now, additionalIdentities, requests) {
  const { createFirebaseDevAuthService } = require('../../backend/auth/firebase-dev-service.cjs');
  const projectId = 'timetag-publication-fixture';
  const identities = new Map([...Object.values(publicationIdentity), ...additionalIdentities].map((identity) => [identity.email, identity]));
  const accounts = new Map([...identities].filter(([, identity]) => identity.verified));
  const tokens = new Map();

  function idTokenFor(identity) {
    const seconds = Math.floor(now() / 1_000);
    const claims = Buffer.from(JSON.stringify({
      aud: projectId, iss: `https://securetoken.google.com/${projectId}`, sub: identity.uid,
      user_id: identity.uid, auth_time: seconds, exp: seconds + publicationProviderTokenLifetimeMs / 1_000,
    })).toString('base64url');
    const token = `eyJhbGciOiJub25lIn0.${claims}.fixture`;
    tokens.set(token, identity);
    return token;
  }

  const service = createFirebaseDevAuthService({
    origin, projectId, webApiKey: 'synthetic-publication-key', now,
    async fetchImpl(input, init) {
      try {
        const url = new URL(input);
        assert.equal(url.origin, 'https://identitytoolkit.googleapis.com');
        assert.equal(init.method, 'POST');
        const operation = url.pathname.split('/').at(-1);
        requests?.push(operation);
        const payload = JSON.parse(init.body);
        if (operation === 'accounts:signInWithPassword' || operation === 'accounts:signUp') {
          const registering = operation === 'accounts:signUp';
          const identity = identities.get(payload.email);
          assert.ok(identity, 'provider work must name an explicitly submitted fixture identity');
          const password = !registering && payload.password === 'incorrect synthetic password' ? payload.password : identity.password;
          assert.deepEqual(payload, {
            email: identity.email, password, returnSecureToken: true,
            ...(registering ? { displayName: identity.name } : {}),
          });
          calls.push([registering ? 'register' : 'login', identity.uid]);
          if (registering) {
            if (accounts.has(identity.email)) return Response.json({ error: { message: 'EMAIL_EXISTS' } }, { status: 400 });
            accounts.set(identity.email, identity);
          } else if (password !== identity.password || !accounts.has(identity.email)) {
            return Response.json({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }, { status: 400 });
          }
          return Response.json({ idToken: idTokenFor(identity) });
        }
        const identity = tokens.get(payload.idToken);
        assert.ok(identity, 'the provider receives only an issued synthetic token');
        if (operation === 'accounts:lookup') {
          return Response.json({ users: [{
            localId: identity.uid, email: identity.email, emailVerified: identity.verified, displayName: identity.name,
            createdAt: '1', passwordUpdatedAt: '1',
          }] });
        }
        assert.equal(operation, 'accounts:sendOobCode');
        assert.deepEqual(payload, { requestType: 'VERIFY_EMAIL', idToken: payload.idToken });
        assert.equal(identity.verified, false);
        calls.push(['verify-request', identity.uid]);
        return Response.json({ email: identity.email });
      } catch (error) {
        errors.push(error);
        throw error;
      }
    },
  });
  return {
    ...service,
    async login(credentials) {
      const result = await service.login(credentials);
      if (result.state === 'authenticated') issuedLoginTokens.set(credentials.email, result.token);
      return result;
    },
  };
}

function publicationValues(cookies) {
  return Object.fromEntries(cookies.filter(({ name }) => name.startsWith(publicationPrefix)).map(({ name, value }) => [name, value]));
}

async function withPublicationBrowser(run, { providerNow, additionalIdentities = [], coldAdmission = false, application = false, signal } = {}) {
  const { createECDH, randomBytes } = require('node:crypto');
  const { once } = require('node:events');
  const fs = require('node:fs/promises');
  const { createServer } = require('node:http');
  const { tmpdir } = require('node:os');
  const path = require('node:path');
  const { handleAccountRequest, withAccountProofContext } = require('../../backend/auth/http.cjs');
  const { createAdmission, createBrowserAdmission, createPublication } = require('../../backend/auth/admission.cjs');
  const { createSqliteAdmissionStore, createSqlitePublicationStore } = require('../../backend/auth/admission-store.cjs');

  const tempRoot = await fs.realpath(tmpdir());
  const directory = await fs.mkdtemp(path.join(tempRoot, 'timetag-publication-chrome-'));
  assert.ok(!application || coldAdmission, 'the built app must negotiate a real browser scope');
  const databasePath = path.join(directory, application ? 'timetag-push.sqlite' : 'proof.sqlite');
  const secret = randomBytes(32).toString('base64url');
  const scope = coldAdmission ? null : secret;
  const wire = [];
  const providerCalls = [];
  const providerRequests = coldAdmission ? [] : undefined;
  const issuedLoginTokens = new Map();
  const fixtureErrors = [];
  const unexpectedOrigins = [];
  const requestFailures = [];
  const expectedFailures = [];
  const pageErrors = [];
  const holds = [];
  const usedSockets = new WeakSet();
  let origin, service, admissionStore, admission, publicationStore, publication, browserAdmission, browser, pushService, handlePush, fixtureSubscription;
  let closingBrowser;
  const closeBrowser = () => browser && (closingBrowser ??= browser.close());
  const stopPending = () => {
    for (const hold of holds) hold.release('drop');
    closeBrowser()?.catch((error) => fixtureErrors.push(error));
  };
  let nowMs = Math.floor(Date.now() / 1_000) * 1_000;
  const now = () => nowMs;
  let accountAdmissionMode = 'required';
  let wireOrder = 0;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const { method, url } = incoming;
      assert.ok(!usedSockets.has(incoming.socket), 'every request uses a fresh socket, including the one whose response is dropped');
      usedSockets.add(incoming.socket);
      outgoing.setHeader('connection', 'close');
      const asset = new URL(url, target.origin);
      if (application && method === 'GET' && (url === '/' || asset.pathname === '/icon.svg'
        || url.startsWith('/_next/') || url.startsWith('/icons/'))) {
        assert.equal(asset.origin, target.origin);
        const response = await fetch(asset, { redirect: 'error' });
        outgoing.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/octet-stream' });
        return outgoing.end(Buffer.from(await response.arrayBuffer()));
      }
      if (method === 'GET' && url === '/') {
        outgoing.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        return outgoing.end('<!doctype html><title>Account publication protocol fixture</title>');
      }
      if (method === 'POST' && url === '/fixture/scope') {
        assert.equal(coldAdmission, false, 'the cold jar cannot use the warm fixture seed');
        outgoing.writeHead(204, { 'set-cookie': `${publicationScopeCookie}=${scope}; Path=/api/account; HttpOnly; SameSite=Strict` });
        return outgoing.end();
      }
      if (method === 'GET' && url === '/favicon.ico') return outgoing.writeHead(204).end();
      assert.ok(url.startsWith('/api/account/'), `unexpected same-origin request: ${method} ${url}`);
      const route = url.slice('/api/account'.length);
      const hold = holds.find((candidate) => !candidate.claimed && candidate.route === route && method === 'POST');
      if (hold) hold.claimed = true;
      const cookieHeader = incoming.headers.cookie ?? '';
      const pairs = cookieHeader.split(/;\s*/).filter(Boolean);
      const cookies = Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
      const entry = {
        route, method, requestOrder: ++wireOrder, headersOrder: null, dropOrder: null,
        scoped: cookies[publicationScopeCookie] === scope, cookieValues: cookies, cookieBytes: Buffer.byteLength(cookieHeader),
      };
      wire.push(entry);
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = new Request(origin + url, {
        method, headers: incoming.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      entry.requestBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      entry.requestGeneration = request.headers.get('x-timetag-session-generation');
      entry.sessionContract = request.headers.get('x-timetag-session-contract');
      entry.ticket = request.headers.get('x-timetag-admission-ticket');
      entry.permit = request.headers.get('x-timetag-push-permit');
      entry.purpose = request.headers.get('x-timetag-push-purpose');
      entry.idempotencyKey = request.headers.get('idempotency-key');
      entry.pendingCreate = request.headers.get('x-timetag-pending-create');
      entry.accountBinding = request.headers.get('x-timetag-account');
      entry.fixtureProbe = request.headers.get('x-timetag-fixture-probe');
      const proof = coldAdmission ? { service, admission, publication, browserAdmission } : { service, admission, publication };
      if (application) Object.assign(proof, { subscriptionAdmission: true, mode: accountAdmissionMode, runtime: true, publicationStore });
      const response = await withAccountProofContext(proof, () => {
        if (application && route.startsWith('/push/')) return handlePush(request);
        return handleAccountRequest(request);
      });
      entry.status = response.status;
      entry.setCookies = response.headers.getSetCookie();
      entry.generation = response.headers.get('x-timetag-session-generation');
      entry.sessionState = response.headers.get('x-timetag-session-state');
      const headers = Object.fromEntries(response.headers);
      if (entry.setCookies.length) headers['set-cookie'] = entry.setCookies;
      const body = Buffer.from(await response.arrayBuffer());
      entry.body = body.length ? JSON.parse(body.toString('utf8')) : null;
      if (hold) {
        hold.reached(entry);
        if (await hold.released === 'drop') {
          assert.equal(outgoing.headersSent, false);
          entry.dropOrder = ++wireOrder;
          expectedFailures.push(`${method} ${url}`);
          incoming.socket.destroy();
          return;
        }
      }
      entry.headersOrder = ++wireOrder;
      outgoing.writeHead(response.status, headers);
      outgoing.end(body);
    } catch (error) {
      fixtureErrors.push(error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  // Chrome can repeat even a POST when a reused connection dies before its headers.
  server.maxRequestsPerSocket = 1;

  async function restoreAdmission() {
    assert.equal(admissionStore, undefined);
    admissionStore = createSqliteAdmissionStore({ databasePath });
    await admissionStore.initialize();
    admission = createAdmission({ store: admissionStore, now, ...(application && { authority: secret }) });
    if (coldAdmission && publicationStore) connectBrowserAdmission();
  }
  function connectBrowserAdmission() {
    browserAdmission = createBrowserAdmission({ store: admissionStore, publicationStore, authority: secret, now });
  }
  async function stopAdmission() {
    if (!admissionStore) return;
    await admissionStore.close();
    admissionStore = undefined;
    if (application) {
      admission = undefined;
      browserAdmission = undefined;
    }
  }
  function holdResponse(route) {
    const hold = { route, claimed: false };
    hold.ready = new Promise((resolve) => { hold.reached = resolve; });
    hold.released = new Promise((resolve) => { hold.release = resolve; });
    holds.push(hold);
    return hold;
  }

  try {
    signal?.addEventListener('abort', stopPending, { once: true });
    signal?.throwIfAborted();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    service = createPublicationProvider(origin, providerCalls, fixtureErrors, issuedLoginTokens, providerNow ?? now, additionalIdentities, providerRequests);
    await restoreAdmission();
    publicationStore = createSqlitePublicationStore({ databasePath });
    await publicationStore.initialize();
    publication = createPublication({ store: publicationStore, now, ...(application && { runtime: true }) });
    if (coldAdmission) {
      await admissionStore.provisionBrowserAuthority({ origin, authority: secret });
      connectBrowserAdmission();
    } else {
      await admissionStore.createScope({ origin, scope });
      await publicationStore.createScope({ origin, scope });
    }
    if (application) {
      const { createPushServiceForTest } = require('../../backend/push/service.cjs');
      const { createPushHttpHandler } = require('../../backend/push/http.cjs');
      pushService = createPushServiceForTest({ dataDir: directory, clock: now, sendPush: () => {
        throw new Error('the browser fixture must not send Push');
      } });
      pushService.heartbeat();
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      fixtureSubscription = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/timetag_synthetic_fixture_only',
        expirationTime: null,
        keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
      };
      handlePush = createPushHttpHandler({ service: {
        ...pushService,
        async getConfig() { return { enabled: true, applicationServerKey }; },
      } });
    }

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    signal?.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: 'block', ...(application && { locale: 'en-US' }) });
    async function newTab(cookieJar = context, options = {}) {
      const page = await cookieJar.newPage();
      if (application) page.setDefaultTimeout(5_000);
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('requestfailed', (request) => requestFailures.push({
        request: `${request.method()} ${new URL(request.url()).pathname}`, reason: request.failure()?.errorText,
      }));
      await page.route('**/*', (route) => {
        const requestOrigin = new URL(route.request().url()).origin;
        if (requestOrigin === origin) return route.fallback();
        unexpectedOrigins.push(requestOrigin);
        return route.abort();
      });
      if (!application || options.storageFault) await page.addInitScript(() => {
        Object.defineProperty(navigator, 'locks', { value: undefined });
        Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('fixture storage fault', 'InvalidStateError'); } });
        Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('fixture storage fault', 'SecurityError'); } });
      });
      if (application) {
        await page.addInitScript(installPushBrowserFixture, {
          permission: 'granted', withoutWebLocks: true, subscriptionValue: fixtureSubscription,
        });
        if (options.language === 'ru') await page.addInitScript(() => {
          Object.defineProperty(navigator, 'language', { value: 'ru-RU' });
          Object.defineProperty(navigator, 'languages', { value: ['ru-RU'] });
        });
        await page.route('**/api/account/sync', async (route) => {
          const request = route.request();
          const body = request.postDataJSON();
          assert.equal(request.method(), 'POST');
          assert.ok(Object.values(publicationIdentity).some(({ uid }) => uid === body.expectedUid));
          assert.equal(await request.headerValue('x-timetag-account'), encodeURIComponent(body.expectedUid));
          assert.deepEqual(body.operations, []);
          await route.fulfill({ json: { protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid,
            deviceId: body.deviceId, cursor: 'fixture-account-projection', changes: [], acknowledgements: [], conflicts: [], rejected: [] } });
        });
      }
      const current = application ? nextFixtureResponse(page, '/current', 'GET', (response) =>
        response.request().headers()['x-timetag-session-contract'] === '1') : null;
      current?.catch(() => {});
      await page.goto(origin, { waitUntil: 'load', timeout: 5_000 });
      if (current) {
        const response = await current;
        assert.equal(response.status(), 200, 'the built app reads real negotiated Current on first load');
        assert.equal(await response.headerValue('x-timetag-push-admission'), 'required');
        assert.ok(Object.hasOwn(await response.json(), 'account'));
        await page.locator('header [data-header-ready="true"]').waitFor();
      }
      return page;
    }
    const tab = await newTab();
    if (!application) assert.deepEqual(await tab.evaluate(() => {
      const errors = ['indexedDB', 'localStorage'].map((name) => {
        try { void window[name]; return null; } catch (error) { return error.name; }
      });
      return { errors, noLocks: navigator.locks === undefined, pushCapable: isSecureContext && Boolean(window.PushManager && navigator.serviceWorker) };
    }), { errors: ['InvalidStateError', 'SecurityError'], noLocks: true, pushCapable: true });
    if (!coldAdmission) {
      assert.equal(await tab.evaluate(async () => (await fetch('/fixture/scope', { method: 'POST' })).status), 204);
    }

    await run({
      tab, newTab, wire, providerCalls, service, issuedLoginTokens, stopAdmission, restoreAdmission, holdResponse, origin,
      ...(application ? { appTab: (options) => newTab(context, options), context, fixtureSubscription,
        refreshPushHeartbeat() { pushService.heartbeat(); },
        loseAdmissionMode() { accountAdmissionMode = null; },
      } : {}),
      ...(coldAdmission ? { providerRequests, coldState: () => readColdAdmissionState(databasePath, origin) } : {}),
      advanceClock(milliseconds) { nowMs += milliseconds; },
      publicationState: () => publicationStore.read({ origin, scope }),
      cookies: () => context.cookies(origin + '/api/account/current'),
      async withReplayedJar(cookies, callback) {
        const replay = await browser.newContext({ serviceWorkers: 'block', ...(application && { locale: 'en-US' }) });
        try {
          await replay.addCookies(cookies);
          return await callback(await newTab(replay));
        } finally { await replay.close(); }
      },
    });
    assert.ok(wire.length > 0 && wire.every((entry) => entry.headersOrder !== null || entry.dropOrder !== null),
      'each real response is delivered or deliberately dropped');
    if (coldAdmission) {
      assert.ok(wire.every(({ cookieValues }) => !Object.hasOwn(cookieValues, publicationScopeCookie)));
    } else {
      assert.ok(wire.every((entry) => entry.scoped), 'each real request carries the same seeded scope');
    }
    const allSlotNames = new Set(wire.flatMap(({ cookieValues, setCookies }) => [
      ...Object.keys(cookieValues).filter((name) => name.startsWith(publicationPrefix)),
      ...setCookies.filter((cookie) => cookie.startsWith(publicationPrefix)).map((cookie) => cookie.split('=', 1)[0]),
    ]));
    assert.ok(allSlotNames.size > 0 && allSlotNames.size <= 2);
    for (const entry of wire) {
      const issuing = (entry.route === '/login' && entry.status === 204) || (entry.route === '/register' && entry.status === 201);
      const bootstrapIssue = coldAdmission && entry.route === '/admission/bootstrap' && entry.status === 202;
      if (!issuing && !bootstrapIssue) assert.deepEqual(entry.setCookies, [], `${entry.method} ${entry.route} ${entry.status} must leave all slots intact`);
    }
    if (!coldAdmission) assert.ok(wire.every(({ cookieBytes }) => cookieBytes > 0 && cookieBytes <= 2_048));
    assert.deepEqual(unexpectedOrigins, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(fixtureErrors, []);
    assert.deepEqual(requestFailures.map(({ request }) => request), expectedFailures);
    for (const { reason } of requestFailures) assert.match(reason, /^net::ERR_(EMPTY_RESPONSE|CONNECTION_(CLOSED|RESET))$/);
  } finally {
    signal?.removeEventListener('abort', stopPending);
    for (const hold of holds) hold.release('drop');
    try {
      await closeBrowser();
    } finally {
      try {
        if (server.listening) {
          await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        }
      } finally {
        try {
          await stopAdmission();
        } finally {
          try {
            await publicationStore?.close();
          } finally {
            pushService?.close();
            service?.close();
            assert.equal(path.dirname(directory), tempRoot);
            await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          }
        }
      }
    }
  }
}

function publicationPost(page, route, headers) {
  return browserAccountRequest(page, route, { method: 'POST', headers });
}

function publicationPreparationRoute(route) {
  return route === '/login' ? '/admission/sign-in' : '/admission/register';
}

function publicationCredentials(route, identity, ticket, password = identity.password) {
  return {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-timetag-admission-ticket': ticket },
    body: JSON.stringify({ email: identity.email, password, ...(route === '/register' ? { name: identity.name } : {}) }),
  };
}

function assertPublicationTicket(response) {
  assert.equal(response.status, 200);
  assert.ok(typeof response.body?.ticket === 'string' && response.body.ticket.length > 0);
  return response.body.ticket;
}

async function publicationTicket(page, route) {
  return assertPublicationTicket(await publicationPost(page, publicationPreparationRoute(route)));
}

async function publicationCurrent(fixture, page, identity = null, { generation = null, lost = false, negotiated = true } = {}) {
  const probe = require('node:crypto').randomUUID();
  const response = await page.evaluate(async ({ negotiated, probe }) => {
    const result = await fetch('/api/account/current', {
      headers: { 'x-timetag-fixture-probe': probe, ...(negotiated && { 'x-timetag-session-contract': '1' }) },
      cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    return {
      status: result.status, body: await result.json(),
      generation: result.headers.get('x-timetag-session-generation'),
      state: result.headers.get('x-timetag-session-state'),
    };
  }, { negotiated, probe });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.account, identity && {
    id: identity.uid, email: identity.email, name: identity.name, emailVerified: identity.verified,
  });
  assert.equal(response.generation, generation);
  if (lost || !identity || !negotiated) assert.equal(response.state, lost ? 'credential-lost' : null);
  const entries = fixture.wire.filter(({ fixtureProbe }) => fixtureProbe === probe);
  assert.equal(entries.length, 1, 'the exact Current probe reached the real handler once');
  const [entry] = entries;
  assert.equal(entry.route, '/current');
  assert.deepEqual(entry.setCookies, [], 'Current cannot overwrite a session slot');
  return entry;
}

function publicationCookie(entry) {
  assert.equal(entry.setCookies.length, 1, 'every issuing reply writes exactly one cookie');
  const [pair, ...attributes] = entry.setCookies[0].split(/;\s*/);
  const separator = pair.indexOf('=');
  const name = pair.slice(0, separator);
  const value = pair.slice(separator + 1);
  assert.match(name, publicationNamePattern);
  assert.ok(value.length > 0);
  assert.ok(attributes.some((attribute) => /^HttpOnly$/i.test(attribute)));
  assert.ok(attributes.some((attribute) => /^Path=\/api\/account$/i.test(attribute)));
  assert.ok(attributes.some((attribute) => /^SameSite=Strict$/i.test(attribute)));
  assert.ok(!attributes.some((attribute) => /^Domain=/i.test(attribute)));
  assert.ok(!attributes.some((attribute) => /^Max-Age=0$/i.test(attribute)));
  assert.match(entry.generation ?? '', /^[0-9a-f]{64}$/);
  return { name, value, generation: entry.generation, entry };
}

async function assertChromePublication(fixture, credential) {
  const jar = await fixture.cookies();
  const cookie = jar.find(({ name }) => name === credential.name);
  assert.ok(cookie, 'Chrome must contain the slot delivered over HTTP');
  assert.equal(cookie.value, credential.value, 'Chrome contains the exact new credential, including across slot reuse');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.path, '/api/account');
  assert.equal(cookie.sameSite, 'Strict');
  assert.equal(cookie.domain, new URL(fixture.origin).hostname);
  assert.equal((await fixture.tab.evaluate(() => document.cookie)).includes(credential.name), false);
  assert.ok(jar.filter(({ name }) => name.startsWith(publicationPrefix)).length <= 2);
  return cookie;
}

function successfulPublicationReply(route) {
  return route === '/login' ? emptyAccountReply : { status: 201, body: { state: 'verification-requested' } };
}

async function confirmPublication(fixture, route, identity, submitter = fixture.tab, reader = submitter, ticket) {
  ticket ??= await publicationTicket(submitter, route);
  assert.deepEqual(await browserAccountRequest(submitter, route, publicationCredentials(route, identity, ticket)), successfulPublicationReply(route));
  const entries = fixture.wire.filter((entry) => entry.route === route && entry.ticket === ticket);
  assert.equal(entries.length, 1, 'one issuing request used the newly prepared ticket');
  const [entry] = entries;
  const credential = publicationCookie(entry);
  await assertChromePublication(fixture, credential);
  const readback = await publicationCurrent(fixture, reader, identity, credential);
  assert.equal(readback.cookieValues[credential.name], credential.value);
  assert.ok(entry.headersOrder < readback.requestOrder);
  return credential;
}

async function awaitingPublication(page) {
  const response = await publicationPost(page, '/admission/publication/status');
  assert.equal(response.status, 200);
  assert.ok(typeof response.body?.publication === 'string' && response.body.publication.length > 0);
  return response.body.publication;
}

function retirePublication(page, publication) {
  return publicationPost(page, '/admission/publication/retire', { 'x-timetag-publication': publication });
}

async function assertNoAwaitingPublication(page) {
  assert.deepEqual(await publicationPost(page, '/admission/publication/status'), { status: 200, body: { publication: null } });
}

async function retireAbsentPublication(fixture, page, credential) {
  const pending = await awaitingPublication(page);
  const status = fixture.wire.at(-1);
  assert.notEqual(status.cookieValues[credential.name], credential.value, 'the exact issued value was absent on the status request');
  assert.deepEqual(await retirePublication(page, pending), emptyAccountReply);
  const retired = fixture.wire.at(-1);
  assert.deepEqual(retired.setCookies, []);
  assert.equal(retired.generation, null);
  return { pending, retired };
}

async function holdPublicationRequest(fixture, page, route, options = { method: 'POST' }) {
  const hold = fixture.holdResponse(route);
  const result = page.evaluate(async ({ route, options }) => {
    let response;
    try {
      response = await fetch('/api/account' + route, { ...options, cache: 'no-store', signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      return { networkError: error.name };
    }
    const body = route === '/admission/bootstrap'
      ? await response.text()
      : response.status === 204 ? null : await response.json();
    return { status: response.status, body };
  }, { route, options });
  result.catch(() => {});
  const entry = await waitForFixtureSignal(hold.ready, `real ${route} handler prepared response`);
  assert.equal(entry.headersOrder, null);
  assert.equal(entry.dropOrder, null);
  return {
    entry,
    async release() {
      hold.release('deliver');
      const reply = await result;
      assert.ok(entry.headersOrder > entry.requestOrder);
      assert.equal(entry.dropOrder, null);
      return reply;
    },
    async drop() {
      hold.release('drop');
      assert.deepEqual(await result, { networkError: 'TypeError' });
      assert.equal(entry.headersOrder, null);
      assert.ok(entry.dropOrder > entry.requestOrder);
    },
  };
}

async function holdIssuingPublication(fixture, page, route, identity, ticket) {
  const held = await holdPublicationRequest(fixture, page, route, publicationCredentials(route, identity, ticket));
  assert.deepEqual({ status: held.entry.status, body: held.entry.body }, successfulPublicationReply(route));
  const credential = publicationCookie(held.entry);
  assert.notEqual(publicationValues(await fixture.cookies())[credential.name], credential.value, 'the held credential has not arrived at Chrome');
  return { ...held, credential };
}

function credentialWire(wire) {
  return wire.filter(({ method, route }) => method === 'POST' && (route === '/login' || route === '/register'));
}

const publicationPush = (page, action, permit) => publicationPost(page, '/admission/push/' + action,
  permit ? { 'x-timetag-push-permit': permit } : undefined);

async function startPublicationPush(page) {
  const reply = await publicationPush(page, 'arm');
  assert.equal(reply.status, 200);
  const { permit } = reply.body;
  assert.ok(typeof permit === 'string' && permit.length > 0);
  await page.evaluate(() => {
    const effect = { calls: 1, settled: false };
    effect.completion = new Promise((resolve) => { effect.release = resolve; }).then(() => { effect.settled = true; });
    window.publicationFixtureEffect = effect;
  });
  assert.deepEqual(await publicationPush(page, 'start', permit), emptyAccountReply);
  return permit;
}

function observePublicationPush(page) {
  return page.evaluate(() => {
    const { calls, settled } = window.publicationFixtureEffect;
    return { calls, settled };
  });
}

async function settlePublicationPush(page, permit) {
  assert.deepEqual(await observePublicationPush(page), { calls: 1, settled: false });
  await page.evaluate(async () => {
    window.publicationFixtureEffect.release();
    await window.publicationFixtureEffect.completion;
  });
  assert.deepEqual(await observePublicationPush(page), { calls: 1, settled: true });
  assert.deepEqual(await publicationPush(page, 'settle', permit), emptyAccountReply);
}

async function assertPublicationExclusion(fixture, page, expected = publicationPendingReply) {
  const calls = fixture.providerCalls.length;
  const credentials = credentialWire(fixture.wire).length;
  for (const route of ['/login', '/register']) {
    assert.deepEqual(await publicationPost(page, publicationPreparationRoute(route)), expected);
    assert.deepEqual(fixture.wire.at(-1).setCookies, []);
  }
  assert.equal(credentialWire(fixture.wire).length, credentials);
  assert.equal(fixture.providerCalls.length, calls);
}

async function assertPublicationScope(fixture, initialJar) {
  const scope = initialJar.find(({ name }) => name === publicationScopeCookie);
  assert.ok(scope);
  assert.deepEqual((await fixture.cookies()).find(({ name }) => name === publicationScopeCookie), scope);
  return scope;
}

function providerIssuanceCalls(route, identity) {
  return [[route.slice(1), identity.uid], ...(route === '/register' ? [['verify-request', identity.uid]] : [])];
}

for (const route of ['/login', '/register']) {
  const identity = route === '/login' ? publicationIdentity.pending : publicationIdentity.registered;

  test(`session publication protocol: ${route.slice(1)} cookie applied with acknowledgement lost`, { timeout: 35_000 }, async () => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const original = await confirmPublication(fixture, '/login', publicationIdentity.original);
      const ticket = await publicationTicket(tab, route);
      const calls = fixture.providerCalls.length;
      await assertPublicationExclusion(fixture, tab);
      assert.deepEqual(await publicationPush(tab, 'arm'), publicationPendingReply);
      assert.equal(fixture.providerCalls.length, calls);

      const responseObserved = tab.waitForResponse((response) => response.url() === fixture.origin + '/api/account' + route
        && response.request().method() === 'POST', { timeout: 5_000 });
      const [observed, acknowledgement] = await Promise.all([
        responseObserved,
        tab.evaluate(({ route, options }) => {
          // Drain the actual reply in the transport observer, leaving the initiating caller without its acknowledgement.
          window.publicationTransport = fetch('/api/account' + route, {
            ...options, cache: 'no-store', signal: AbortSignal.timeout(5_000),
          }).then(async (response) => ({
            status: response.status, body: response.status === 204 ? null : await response.json(),
          }));
          void window.publicationTransport.catch(() => {});
        }, { route, options: publicationCredentials(route, identity, ticket) }),
      ]);
      const expected = successfulPublicationReply(route);
      assert.equal(acknowledgement, undefined);
      assert.equal(observed.status(), expected.status);
      assert.deepEqual(await tab.evaluate(() => window.publicationTransport), expected);
      assert.equal(await observed.finished(), null);
      const credential = publicationCookie(wire.at(-1));
      await assertChromePublication(fixture, credential);
      assert.notEqual(credential.name, original.name);
      assert.notEqual(credential.generation, original.generation);

      const peer = await fixture.newTab();
      await assertPublicationExclusion(fixture, peer);
      assert.deepEqual(await publicationPush(peer, 'arm'), publicationPendingReply);
      const pending = await awaitingPublication(peer);
      assert.deepEqual(await retirePublication(peer, pending), { status: 409, body: { error: 'publication-present' } });
      assert.equal(wire.at(-1).cookieValues[credential.name], credential.value);
      // An unnegotiated read must still use the old selected session and leave this exact owner pending.
      await publicationCurrent(fixture, peer, publicationIdentity.original, { negotiated: false });
      assert.equal(await awaitingPublication(peer), pending);
      const readback = await publicationCurrent(fixture, peer, identity, credential);
      assert.equal(readback.cookieValues[credential.name], credential.value);
      assert.ok(credential.entry.headersOrder < readback.requestOrder);
      await assertNoAwaitingPublication(peer);
      await publicationCurrent(fixture, tab, identity, credential);
      const next = await confirmPublication(fixture, '/login', publicationIdentity.next, peer, tab);
      assert.notEqual(next.generation, credential.generation);
      assert.deepEqual(credentialWire(wire).map(({ route, status }) => [route, status]), [
        ['/login', 204], [route, expected.status], ['/login', 204],
      ]);
      assert.deepEqual(fixture.providerCalls, [
        ['login', publicationIdentity.original.uid], ...providerIssuanceCalls(route, identity), ['login', publicationIdentity.next.uid],
      ]);
    });
  });
}

for (const releaseOrder of [['/login', '/register'], ['/register', '/login']]) {
  test(`session publication protocol: release old ${releaseOrder[0].slice(1)} then ${releaseOrder[1].slice(1)} across two slot reuses`, { timeout: 40_000 }, async (t) => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const peer = await fixture.newTab();
      const selectedIdentity = publicationIdentity.next;
      const original = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const initialJar = await fixture.cookies();
      const old = new Map();
      for (const [route, identity] of [['/login', publicationIdentity.pending], ['/register', publicationIdentity.registered]]) {
        const held = await holdIssuingPublication(fixture, tab, route, identity, await publicationTicket(tab, route));
        assert.notEqual(held.credential.name, original.name);
        await assertPublicationExclusion(fixture, peer);
        const retirement = await retireAbsentPublication(fixture, peer, held.credential);
        assert.deepEqual(await retirePublication(peer, retirement.pending), { status: 409, body: { error: 'invalid-publication' } });
        old.set(route, { ...held, retirement });
      }

      const first = old.get(releaseOrder[0]);
      const second = old.get(releaseOrder[1]);
      assert.equal(first.credential.name, second.credential.name);
      const middle = await confirmPublication(fixture, '/login', selectedIdentity, peer);
      assert.equal(middle.name, first.credential.name);
      const intact = await confirmPublication(fixture, '/login', selectedIdentity, peer);
      assert.equal(intact.name, original.name);
      const intactReadback = wire.at(-1);
      assert.ok([...old.values()].every(({ entry }) => entry.headersOrder === null));
      assert.deepEqual(await first.release(), successfulPublicationReply(releaseOrder[0]));
      await assertChromePublication(fixture, first.credential);
      for (const reader of [peer, tab]) {
        const mixed = await publicationCurrent(fixture, reader, selectedIdentity, intact);
        assert.equal(mixed.cookieValues[intact.name], intact.value);
        assert.equal(mixed.cookieValues[first.credential.name], first.credential.value);
        assert.ok(intactReadback.headersOrder < first.entry.headersOrder && first.entry.headersOrder < mixed.requestOrder);
      }

      const displaced = await confirmPublication(fixture, '/login', selectedIdentity, peer);
      assert.equal(displaced.name, second.credential.name);
      assert.notEqual(displaced.value, second.credential.value);
      const displacedReadback = wire.at(-1);
      const beforeMask = await fixture.cookies();
      const permit = await startPublicationPush(peer);
      const persistedSelection = (await fixture.publicationState()).selected;
      assert.ok(persistedSelection);
      assert.deepEqual(await second.release(), successfulPublicationReply(releaseOrder[1]));
      const lateCookie = await assertChromePublication(fixture, second.credential);
      const masked = (await fixture.cookies()).find(({ name }) => name === displaced.name);
      assert.equal(masked.value, second.credential.value);
      assert.notEqual(masked.value, displaced.value);
      for (const reader of [tab, peer]) {
        const lossReadback = await publicationCurrent(fixture, reader, null, { lost: true });
        assert.equal(lossReadback.cookieValues[displaced.name], second.credential.value);
        assert.equal(lossReadback.cookieValues[intact.name], intact.value, 'the prior account credential is still on the wire');
        assert.ok(displacedReadback.headersOrder < second.entry.headersOrder && second.entry.headersOrder < lossReadback.requestOrder);
      }
      await publicationCurrent(fixture, peer, null, { negotiated: false });

      const scope = await assertPublicationScope(fixture, initialJar);
      const liveCookie = beforeMask.find(({ name, value }) => name === displaced.name && value === displaced.value);
      assert.ok(liveCookie);
      await fixture.withReplayedJar([scope, liveCookie], async (replay) => {
        const readback = await publicationCurrent(fixture, replay, selectedIdentity, displaced);
        assert.deepEqual(Object.keys(readback.cookieValues).sort(), [scope.name, liveCookie.name].sort());
        assert.equal(readback.cookieValues[liveCookie.name], liveCookie.value);
      });
      await fixture.withReplayedJar([scope], async (replay) => {
        const readback = await publicationCurrent(fixture, replay, null, { lost: true });
        assert.deepEqual(Object.keys(readback.cookieValues), [scope.name]);
      });
      await fixture.withReplayedJar([scope, lateCookie], async (replay) => {
        const readback = await publicationCurrent(fixture, replay, null, { lost: true });
        assert.deepEqual(Object.keys(readback.cookieValues).sort(), [scope.name, lateCookie.name].sort());
        assert.equal(readback.cookieValues[lateCookie.name], lateCookie.value);
      });
      assert.deepEqual((await fixture.publicationState()).selected, persistedSelection, 'absence and masking leave the newer server selection intact');
      assert.deepEqual(await observePublicationPush(peer), { calls: 1, settled: false });
      await assertPublicationExclusion(fixture, tab, { status: 409, body: { error: 'push-held' } });
      assert.deepEqual(credentialWire(wire).map(({ route }) => route), [
        '/login', '/login', '/register', '/login', '/login', '/login',
      ]);
      assert.deepEqual(fixture.providerCalls, [
        ['login', publicationIdentity.original.uid], ...providerIssuanceCalls('/login', publicationIdentity.pending),
        ...providerIssuanceCalls('/register', publicationIdentity.registered), ...Array.from({ length: 3 }, () => ['login', selectedIdentity.uid]),
      ]);
      await settlePublicationPush(peer, permit);
      const recovered = await confirmPublication(fixture, '/login', publicationIdentity.pending, peer, tab);
      assert.notEqual(recovered.generation, displaced.generation);
      assert.equal(credentialWire(wire).length, 7);
      assert.deepEqual(fixture.providerCalls.at(-1), ['login', publicationIdentity.pending.uid]);
      assert.equal(fixture.providerCalls.length, 8);
      assert.ok(old.get('/login').entry.requestOrder < old.get('/register').entry.requestOrder);
      assert.ok(first.entry.headersOrder < second.entry.headersOrder);
      assert.ok([...old.values()].every(({ entry, retirement }) => entry.requestOrder < retirement.retired.requestOrder
        && retirement.retired.headersOrder < middle.entry.requestOrder));
      await assertPublicationScope(fixture, initialJar);
      t.diagnostic(`late header order=${releaseOrder.join(',')}; jar slots=${Object.keys(publicationValues(await fixture.cookies())).length}; Cookie header peak=${Math.max(...wire.map(({ cookieBytes }) => cookieBytes))} bytes`);
    });
  });
}

test('session publication protocol: expired retired response is inert when the selected slot is intact', { timeout: 35_000 }, async () => {
  let providerTime = Math.floor(Date.now() / 1_000) * 1_000;
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire, service, issuedLoginTokens } = fixture;
    const peer = await fixture.newTab();
    await confirmPublication(fixture, '/login', publicationIdentity.original);
    const delayed = await holdIssuingPublication(fixture, tab, '/login', publicationIdentity.pending, await publicationTicket(tab, '/login'));
    const delayedToken = issuedLoginTokens.get(publicationIdentity.pending.email);
    assert.ok(delayedToken);
    assert.equal((await service.current(delayedToken)).account.id, publicationIdentity.pending.uid);
    await retireAbsentPublication(fixture, peer, delayed.credential);

    providerTime += publicationProviderTokenLifetimeMs / 2;
    await confirmPublication(fixture, '/login', publicationIdentity.next, peer);
    const selected = await confirmPublication(fixture, '/login', publicationIdentity.next, peer);
    assert.notEqual(selected.name, delayed.credential.name);
    const newerReadback = wire.at(-1);
    const selectedToken = issuedLoginTokens.get(publicationIdentity.next.email);
    assert.ok(selectedToken);
    providerTime += publicationProviderTokenLifetimeMs / 2 + 1_000;
    assert.equal((await service.current(delayedToken)).account, null);
    assert.equal((await service.current(selectedToken)).account.id, publicationIdentity.next.uid);

    assert.deepEqual(await delayed.release(), emptyAccountReply);
    await assertChromePublication(fixture, delayed.credential);
    const mixed = await publicationCurrent(fixture, peer, publicationIdentity.next, selected);
    assert.equal(mixed.cookieValues[selected.name], selected.value);
    assert.equal(mixed.cookieValues[delayed.credential.name], delayed.credential.value);
    assert.ok(newerReadback.headersOrder < delayed.entry.headersOrder && delayed.entry.headersOrder < mixed.requestOrder);
    await assertNoAwaitingPublication(peer);
    const recovered = await confirmPublication(fixture, '/login', publicationIdentity.pending, peer, tab);
    assert.notEqual(recovered.generation, selected.generation);
    assert.equal(credentialWire(wire).length, 5);
    assert.deepEqual(fixture.providerCalls.map(([, uid]) => uid), [
      publicationIdentity.original.uid, publicationIdentity.pending.uid, publicationIdentity.next.uid,
      publicationIdentity.next.uid, publicationIdentity.pending.uid,
    ]);
  }, { providerNow: () => providerTime });
});

for (const route of ['/login', '/register']) {
  const identity = route === '/login' ? publicationIdentity.pending : publicationIdentity.registered;

  test(`session publication protocol: ${route.slice(1)} lost preparation replies expire and fresh Retry succeeds`, { timeout: 60_000 }, async (t) => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const peer = await fixture.newTab();
      const original = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const steadyState = await fixture.publicationState();
      assert.ok(steadyState.selected && !steadyState.pending);
      const initialJar = await fixture.cookies();
      const preparation = publicationPreparationRoute(route);
      const dropped = [];
      const tickets = new Set();
      let peakStateBytes = 0;

      for (let index = 0; index < 12; index += 1) {
        const held = await holdPublicationRequest(fixture, tab, preparation);
        const ticket = assertPublicationTicket(held.entry);
        assert.ok(!tickets.has(ticket), 'each explicit preparation reserves a different ticket');
        tickets.add(ticket);
        assert.deepEqual(held.entry.setCookies, []);
        await held.drop();
        dropped.push(held.entry);
        fixture.advanceClock(publicationAdmissionLifetimeMs - 1);
        await assertPublicationExclusion(fixture, peer);
        assert.deepEqual(await publicationPush(peer, 'arm'), publicationPendingReply);
        const state = await fixture.publicationState();
        assert.deepEqual(state.selected, steadyState.selected);
        assert.ok(!state.pending, 'unconsumed reservations create no credential candidate');
        peakStateBytes = Math.max(peakStateBytes, Buffer.byteLength(JSON.stringify(state)));
        assert.deepEqual(await fixture.cookies(), initialJar);
        fixture.advanceClock(1);
      }
      assert.equal(credentialWire(wire).length, 1);
      assert.deepEqual(fixture.providerCalls, [['login', publicationIdentity.original.uid]]);
      assert.equal(dropped.length, 12);
      assert.ok(dropped.every(({ headersOrder, dropOrder }) => headersOrder === null && dropOrder > 0));

      // Model the isolated caller reaching its deadline. Integrated UI owns visible Retry and automatic dispatch behavior.
      const expired = await holdPublicationRequest(fixture, tab, preparation);
      const expiredTicket = assertPublicationTicket(expired.entry);
      await assertPublicationExclusion(fixture, peer);
      fixture.advanceClock(publicationAdmissionLifetimeMs);
      const next = await publicationTicket(peer, route);
      const successor = wire.at(-1);
      assert.notEqual(next, expiredTicket);
      assert.ok(!tickets.has(next));
      assert.deepEqual(await expired.release(), { status: 200, body: { ticket: expiredTicket } });
      assert.ok(expired.entry.requestOrder < successor.requestOrder && successor.headersOrder < expired.entry.headersOrder);
      assert.equal(credentialWire(wire).length, 1, 'late successful preparation has not caused a credential POST');
      assert.deepEqual(await browserAccountRequest(tab, route, publicationCredentials(route, identity, expiredTicket)), invalidPublicationTicket);
      assert.deepEqual(wire.at(-1).setCookies, []);
      assert.deepEqual(fixture.providerCalls, [['login', publicationIdentity.original.uid]]);
      await assertPublicationExclusion(fixture, tab);
      await publicationCurrent(fixture, tab, publicationIdentity.original, original);
      const recovered = await confirmPublication(fixture, route, identity, peer, tab, next);
      assert.notEqual(recovered.generation, original.generation);
      assert.deepEqual(credentialWire(wire).map(({ route, status }) => [route, status]), [
        ['/login', 204], [route, 409], [route, successfulPublicationReply(route).status],
      ]);
      assert.deepEqual(fixture.providerCalls, [['login', publicationIdentity.original.uid], ...providerIssuanceCalls(route, identity)]);
      assert.ok(peakStateBytes > 0 && peakStateBytes <= 2_048);
      await assertPublicationScope(fixture, initialJar);
      t.diagnostic(`lost preparations=${dropped.length}, publication state peak=${peakStateBytes} bytes`);
    });
  });

  test(`session publication protocol: 100 lost ${route.slice(1)} replies leave room for explicit Retry`, { timeout: 150_000 }, async (t) => {
    const registering = route === '/register';
    const batch = registering
      ? Array.from({ length: 100 }, (_, index) => syntheticPublicationIdentity(`lost-register-${index + 1}`, false))
      : Array.from({ length: 100 }, () => identity);
    const recoveryIdentity = registering ? syntheticPublicationIdentity('fresh-register', false) : publicationIdentity.next;
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const peer = await fixture.newTab();
      const original = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const initialJar = await fixture.cookies();
      const initialState = await fixture.publicationState();
      assert.ok(initialState.selected && !initialState.pending);
      const issued = [original];
      let peakStateCount = 0;
      let peakStateBytes = 0;

      for (const submitted of batch) {
        const held = await holdIssuingPublication(fixture, tab, route, submitted, await publicationTicket(tab, route));
        const credential = held.credential;
        issued.push(credential);
        assert.notEqual(credential.name, original.name);
        await held.drop();
        assert.deepEqual(await fixture.cookies(), initialJar, 'no cookie from a dropped reply reached Chrome');
        const state = await fixture.publicationState();
        assert.deepEqual(state.selected, initialState.selected);
        assert.ok(state.pending, 'a real cookie-issuing response made one pending candidate');
        assert.deepEqual(Object.keys(state).filter((key) => state[key] != null).sort(), ['pending', 'selected']);
        peakStateCount = Math.max(peakStateCount, Number(Boolean(state.selected)) + Number(Boolean(state.pending)));
        peakStateBytes = Math.max(peakStateBytes, Buffer.byteLength(JSON.stringify(state)));
        await publicationCurrent(fixture, peer, publicationIdentity.original, original);
        const retirement = await retireAbsentPublication(fixture, peer, credential);
        assert.ok(held.entry.dropOrder < retirement.retired.requestOrder);
        assert.deepEqual(await fixture.publicationState(), initialState, 'Retry discards only its absent candidate without retained history');
      }

      const expectedWork = [['login', publicationIdentity.original.uid], ...batch.flatMap((submitted) => providerIssuanceCalls(route, submitted))];
      const lostEntries = credentialWire(wire).slice(1);
      assert.equal(lostEntries.length, 100);
      assert.ok(lostEntries.every(({ status, headersOrder, dropOrder }) => status === successfulPublicationReply(route).status
        && headersOrder === null && dropOrder > 0));
      assert.deepEqual(fixture.providerCalls, expectedWork);
      if (registering) assert.equal(new Set(batch.map(({ uid }) => uid)).size, 100);
      assert.equal(peakStateCount, 2);
      assert.ok(peakStateBytes > 0 && peakStateBytes <= 2_048);

      const fresh = await confirmPublication(fixture, route, recoveryIdentity, peer, tab);
      issued.push(fresh);
      assert.equal(new Set(issued.map(({ name }) => name)).size, 2);
      assert.equal(new Set(issued.map(({ generation }) => generation)).size, 102);
      assert.equal(new Set(issued.map(({ value }) => value)).size, 102);
      assert.equal(Object.keys(publicationValues(await fixture.cookies())).length, 2);
      assert.deepEqual(fixture.providerCalls, [...expectedWork, ...providerIssuanceCalls(route, recoveryIdentity)]);
      if (registering) {
        const previous = batch[0];
        const ticket = await publicationTicket(peer, route);
        assert.deepEqual(await browserAccountRequest(peer, route, publicationCredentials(route, previous, ticket)), duplicatePublicationReply);
        assert.deepEqual(wire.at(-1).setCookies, []);
        assert.equal(wire.at(-1).generation, null);
        await assertNoAwaitingPublication(peer);
        await publicationCurrent(fixture, tab, recoveryIdentity, fresh);
        assert.deepEqual(fixture.providerCalls, [...expectedWork, ...providerIssuanceCalls(route, recoveryIdentity), ['register', previous.uid]]);
      }
      assert.equal(credentialWire(wire).length, registering ? 103 : 102);
      await assertPublicationScope(fixture, initialJar);
      t.diagnostic(`lost issuing replies=${lostEntries.length}; jar peak=2; state peak=${peakStateCount} records, ${peakStateBytes} bytes; Cookie header peak=${Math.max(...wire.map(({ cookieBytes }) => cookieBytes))} bytes`);
    }, { additionalIdentities: registering ? [...batch, recoveryIdentity] : [] });
  });

  test(`session publication protocol: terminal ${route.slice(1)} releases only its owner before delayed no-cookie reply`, { timeout: 40_000 }, async () => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const peer = await fixture.newTab();
      const registering = route === '/register';
      if (registering) await confirmPublication(fixture, route, identity, tab, peer);
      const original = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const selectedJar = await fixture.cookies();
      const ticket = await publicationTicket(tab, route);
      await assertPublicationExclusion(fixture, peer);
      assert.deepEqual(await publicationPush(peer, 'arm'), publicationPendingReply);
      const options = publicationCredentials(route, identity, ticket, registering ? identity.password : 'incorrect synthetic password');
      const terminal = await holdPublicationRequest(fixture, tab, route, options);
      const expected = registering ? duplicatePublicationReply : { status: 401, body: { error: 'invalid-credentials' } };
      assert.deepEqual({ status: terminal.entry.status, body: terminal.entry.body }, expected);
      assert.deepEqual(terminal.entry.setCookies, []);
      assert.equal(terminal.entry.generation, null);
      await assertNoAwaitingPublication(peer);
      await publicationCurrent(fixture, peer, publicationIdentity.original, original);
      const retry = await publicationTicket(peer, '/login');
      const successor = wire.at(-1);
      assert.notEqual(retry, ticket);
      assert.deepEqual(await terminal.release(), expected);
      assert.ok(terminal.entry.requestOrder < successor.requestOrder && successor.headersOrder < terminal.entry.headersOrder);
      assert.deepEqual(await fixture.cookies(), selectedJar);
      const callsBeforeReplay = [...fixture.providerCalls];
      assert.deepEqual(await browserAccountRequest(tab, route, options), invalidPublicationTicket);
      assert.deepEqual(wire.at(-1).setCookies, []);
      assert.deepEqual(fixture.providerCalls, callsBeforeReplay);
      await assertPublicationExclusion(fixture, tab);
      assert.deepEqual(await publicationPush(tab, 'arm'), publicationPendingReply);
      assert.deepEqual(fixture.providerCalls, [
        ...(registering ? providerIssuanceCalls(route, identity) : []),
        ['login', publicationIdentity.original.uid], [route.slice(1), identity.uid],
      ]);
      await publicationCurrent(fixture, tab, publicationIdentity.original, original);
      const recovered = await confirmPublication(fixture, '/login', publicationIdentity.next, peer, tab, retry);
      assert.notEqual(recovered.generation, original.generation);
      assert.deepEqual(credentialWire(wire).map(({ route, status }) => [route, status]), [
        ...(registering ? [['/register', 201]] : []), ['/login', 204], [route, expected.status], [route, 409], ['/login', 204],
      ]);
      assert.deepEqual(fixture.providerCalls, [...callsBeforeReplay, ['login', publicationIdentity.next.uid]]);
    });
  });
}

for (const held of [false, true]) {
  test(`session publication protocol: ${held ? 'H1' : 'H0'} Current and logout during admission outage`, { timeout: 40_000 }, async () => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire, service } = fixture;
      const peer = await fixture.newTab();
      const retired = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const late = await holdIssuingPublication(fixture, tab, '/login', publicationIdentity.pending, await publicationTicket(tab, '/login'));
      await retireAbsentPublication(fixture, peer, late.credential);
      const selected = await confirmPublication(fixture, '/login', publicationIdentity.next, peer, tab);
      const selectedToken = fixture.issuedLoginTokens.get(publicationIdentity.next.email);
      assert.ok(selectedToken);
      const savedJar = await fixture.cookies();
      await assertChromePublication(fixture, retired);
      await assertChromePublication(fixture, selected);
      assert.notEqual(selected.name, retired.name);
      assert.notEqual(selected.generation, retired.generation);

      const pushHeld = { status: 409, body: { error: 'push-held' } };
      const unavailable = { status: 503, body: { error: 'admission-unavailable' } };
      const permit = held ? await startPublicationPush(peer) : null;
      if (permit) await assertPublicationExclusion(fixture, tab, pushHeld);

      const outageStart = wire.length;
      await fixture.stopAdmission();
      const providerControl = await service.login(publicationIdentity.pending);
      assert.equal(providerControl.state, 'authenticated', 'the provider itself is healthy with admission disconnected');
      assert.equal((await service.current(providerControl.token)).account.id, publicationIdentity.pending.uid);
      assert.equal((await service.current(selectedToken)).account.id, publicationIdentity.next.uid);
      const readback = await publicationCurrent(fixture, peer, publicationIdentity.next, selected);
      assert.equal(readback.cookieValues[selected.name], selected.value);
      assert.equal(readback.cookieValues[retired.name], retired.value);
      await assertPublicationExclusion(fixture, tab, unavailable);
      assert.deepEqual(await publicationPush(tab, 'arm'), unavailable);
      assert.deepEqual(await browserAccountRequest(tab, '/logout', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedAccountId: publicationIdentity.next.uid, expectedSessionGeneration: selected.generation }),
      }), emptyAccountReply);
      const logout = wire.at(-1);
      assert.deepEqual(logout.setCookies, [], 'generation-specific revocation must leave Chrome slots untouched');
      assert.deepEqual(await fixture.cookies(), savedJar);
      assert.equal((await service.current(selectedToken)).account, null);
      assert.equal((await service.current(providerControl.token)).account.id, publicationIdentity.pending.uid);
      await publicationCurrent(fixture, peer);
      const assertOldJarSignedOut = () => fixture.withReplayedJar(savedJar, async (replay) => {
        const replayed = await publicationCurrent(fixture, replay);
        assert.equal(replayed.cookieValues[selected.name], selected.value);
        assert.equal(replayed.cookieValues[retired.name], retired.value);
      });
      await assertOldJarSignedOut();
      assert.deepEqual(await late.release(), emptyAccountReply);
      assert.ok(logout.headersOrder < late.entry.headersOrder);
      await assertChromePublication(fixture, late.credential);
      const lateReadback = await publicationCurrent(fixture, peer);
      assert.equal(lateReadback.cookieValues[late.credential.name], late.credential.value);
      assert.equal(lateReadback.cookieValues[retired.name], retired.value);
      assert.ok(late.entry.headersOrder < lateReadback.requestOrder);
      if (permit) assert.deepEqual(await observePublicationPush(peer), { calls: 1, settled: false });
      assert.equal(credentialWire(wire).length, 3, 'fault, logout and late delivery send no credential requests');

      await fixture.restoreAdmission();
      await assertOldJarSignedOut();
      if (permit) {
        await assertPublicationExclusion(fixture, tab, pushHeld);
        await settlePublicationPush(peer, permit);
      }
      assert.equal(credentialWire(wire).length, 3);
      const recovered = await confirmPublication(fixture, '/login', publicationIdentity.pending, tab, peer);
      assert.notEqual(recovered.generation, selected.generation);
      assert.deepEqual(wire.slice(outageStart).map(({ method, route, status }) => [method, route, status]), [
        ['GET', '/current', 200], ['POST', '/admission/sign-in', 503], ['POST', '/admission/register', 503],
        ['POST', '/admission/push/arm', 503], ['POST', '/logout', 204],
        ['GET', '/current', 200], ['GET', '/current', 200], ['GET', '/current', 200], ['GET', '/current', 200],
        ...(permit ? [['POST', '/admission/sign-in', 409], ['POST', '/admission/register', 409], ['POST', '/admission/push/settle', 204]] : []),
        ['POST', '/admission/sign-in', 200], ['POST', '/login', 204], ['GET', '/current', 200],
      ]);
      assert.deepEqual(fixture.providerCalls, [
        ['login', publicationIdentity.original.uid], ['login', publicationIdentity.pending.uid], ['login', publicationIdentity.next.uid],
        ['login', publicationIdentity.pending.uid], ['login', publicationIdentity.pending.uid],
      ], 'only the explicit healthy-provider control bypassed the real HTTP path');
      await assertPublicationScope(fixture, savedJar);
    });
  });
}


const coldBootstrapRoute = '/admission/bootstrap';
const coldCandidateReply = { status: 202, body: '' };
const coldConfirmedReply = { status: 204, body: '' };
const coldScopeRequired = { status: 409, body: { error: 'invalid-admission-scope' } };
const coldPushHeld = { status: 409, body: { error: 'push-held' } };

function readColdAdmissionState(databasePath, origin) {
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare(
      'SELECT '
      + '(SELECT count(*) FROM timetag_browser_admission_authorities WHERE origin = ?) AS authorities, '
      + '(SELECT count(*) FROM timetag_browser_admission_roots WHERE origin = ?) AS roots, '
      + '(SELECT count(*) FROM timetag_browser_admission_aliases WHERE origin = ?) AS aliases, '
      + '(SELECT count(*) FROM timetag_admission_proof_scopes WHERE origin = ?) AS scopes, '
      + '(SELECT count(*) FROM timetag_account_publications WHERE origin = ?) AS publications',
    ).get(origin, origin, origin, origin, origin);
  } finally {
    database.close();
  }
}

function assertColdState(fixture, roots, aliases) {
  assert.deepEqual({ ...fixture.coldState() }, { authorities: 1, roots, aliases, scopes: roots, publications: roots });
}

function coldAdmissionCookie(fixture, entry) {
  assert.equal(entry.method, 'POST');
  assert.equal(entry.route, coldBootstrapRoute);
  assert.equal(entry.status, 202);
  assert.equal(entry.body, null);
  assert.equal(entry.generation, null);
  assert.equal(entry.setCookies.length, 1);
  const [pair, ...attributes] = entry.setCookies[0].split(/;\s*/);
  const separator = pair.indexOf('=');
  assert.ok(separator > 0);
  const name = pair.slice(0, separator);
  const value = pair.slice(separator + 1);
  const originHash = createHash('sha256').update(fixture.origin).digest('hex').slice(0, 12);
  assert.match(name, new RegExp('^timetag_admission_' + originHash + '_.+$'));
  assert.ok(value.length > 0);
  assert.ok(attributes.some((attribute) => /^HttpOnly$/i.test(attribute)));
  assert.ok(attributes.some((attribute) => /^Path=\/api\/account$/i.test(attribute)));
  assert.ok(attributes.some((attribute) => /^SameSite=Strict$/i.test(attribute)));
  assert.ok(!attributes.some((attribute) => /^Domain=/i.test(attribute)));
  return { name, value };
}

function coldAdmissionValues(cookies) {
  return Object.fromEntries(cookies.filter(({ name }) => /^timetag_admission_[a-f0-9]{12}_/.test(name))
    .map(({ name, value }) => [name, value]));
}

async function assertColdJar(fixture, candidates) {
  const jar = await fixture.cookies();
  assert.deepEqual(coldAdmissionValues(jar), Object.fromEntries(candidates.map(({ name, value }) => [name, value])));
  for (const { name } of candidates) {
    const cookie = jar.find((item) => item.name === name);
    assert.deepEqual(
      { httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, path: cookie.path, domain: cookie.domain },
      { httpOnly: true, sameSite: 'Strict', path: '/api/account', domain: new URL(fixture.origin).hostname },
    );
  }
}

async function holdColdPair(fixture, peer) {
  assert.deepEqual(await fixture.cookies(), []);
  // Keep the first fetch in flight when the peer sends its request, before either tab can receive a cookie.
  const first = await holdPublicationRequest(fixture, fixture.tab, coldBootstrapRoute);
  const second = await holdPublicationRequest(fixture, peer, coldBootstrapRoute);
  for (const { entry } of [first, second]) {
    assert.equal(entry.cookieBytes, 0);
    assert.deepEqual(entry.cookieValues, {});
  }
  const candidates = [first, second].map(({ entry }) => coldAdmissionCookie(fixture, entry));
  assert.notEqual(candidates[0].name, candidates[1].name);
  assert.notEqual(candidates[0].value, candidates[1].value);
  assert.ok(first.entry.requestOrder < second.entry.requestOrder);
  assert.deepEqual(await fixture.cookies(), [], 'neither response reached the shared jar');
  return [first, second].map((hold, index) => ({ ...hold, cookie: candidates[index] }));
}

function coldBootstrap(page) {
  return page.evaluate(async (path) => {
    const response = await fetch('/api/account' + path, {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.text() };
  }, coldBootstrapRoute);
}

async function confirmColdAdmission(fixture, page, candidates) {
  assert.deepEqual(await coldBootstrap(page), coldConfirmedReply);
  const entry = fixture.wire.at(-1);
  assert.equal(entry.route, coldBootstrapRoute);
  for (const { name, value } of candidates) assert.equal(entry.cookieValues[name], value);
  assert.deepEqual(entry.setCookies, []);
  await assertColdJar(fixture, candidates);
  return entry;
}

async function assertColdAdmissionDenied(fixture, page) {
  await publicationCurrent(fixture, page, null, { negotiated: false });
  await assertPublicationExclusion(fixture, page, coldScopeRequired);
  assert.deepEqual(await publicationPush(page, 'arm'), coldScopeRequired);
  assert.deepEqual(fixture.providerRequests, []);
  assert.deepEqual(credentialWire(fixture.wire), []);
}

for (const firstIndex of [0, 1]) {
  const order = firstIndex === 0 ? 'request order' : 'reverse request order';
  test('cold admission: delayed candidate in ' + order + ' preserves the first held owner', { timeout: 40_000 }, async () => {
    await withPublicationBrowser(async (fixture) => {
      const { tab, wire } = fixture;
      const peer = await fixture.newTab();
      const initial = await holdColdPair(fixture, peer);
      assertColdState(fixture, 0, 0);
      await assertColdAdmissionDenied(fixture, peer);
      const first = initial[firstIndex];
      const delayed = initial[1 - firstIndex];
      assert.deepEqual(await first.release(), coldCandidateReply);
      assert.ok(initial.every(({ entry }) => entry.requestOrder < first.entry.headersOrder));
      await assertColdJar(fixture, [first.cookie]);
      await assertColdAdmissionDenied(fixture, peer);
      assertColdState(fixture, 0, 0);
      const confirmed = await confirmColdAdmission(fixture, peer, [first.cookie]);
      assertColdState(fixture, 1, 1);
      assert.deepEqual(fixture.providerRequests, []);
      assert.deepEqual(credentialWire(wire), []);

      const selected = await confirmPublication(fixture, '/login', publicationIdentity.original, tab, peer);
      const permit = await startPublicationPush(tab);
      const start = wire.at(-1);
      assert.equal(start.route, '/admission/push/start');
      assert.ok(confirmed.headersOrder < start.requestOrder);
      await assertPublicationExclusion(fixture, peer, coldPushHeld);
      assert.equal(delayed.entry.headersOrder, null);
      assert.deepEqual(await delayed.release(), coldCandidateReply);
      assert.ok(start.headersOrder < delayed.entry.headersOrder);
      const aliases = [first.cookie, delayed.cookie];
      await assertColdJar(fixture, aliases);
      const attached = await confirmColdAdmission(fixture, peer, aliases);
      assert.ok(delayed.entry.headersOrder < attached.requestOrder);
      assertColdState(fixture, 1, 2);

      await publicationCurrent(fixture, peer, publicationIdentity.original, selected);
      await assertPublicationExclusion(fixture, peer, coldPushHeld);
      assert.deepEqual(await observePublicationPush(tab), { calls: 1, settled: false });
      assert.deepEqual(fixture.providerCalls, [['login', publicationIdentity.original.uid]]);
      assert.equal(credentialWire(wire).length, 1);
      await settlePublicationPush(tab, permit);
      const next = await confirmPublication(fixture, '/login', publicationIdentity.next, peer, tab);
      assert.notEqual(next.generation, selected.generation);
      assert.deepEqual(fixture.providerCalls, [['login', publicationIdentity.original.uid], ['login', publicationIdentity.next.uid]]);
      assert.deepEqual(credentialWire(wire).map(({ status }) => status), [204, 204]);
      assertColdState(fixture, 1, 2);
    }, { coldAdmission: true });
  });
}

test('cold admission: dropped replies recover in a fresh attempt, with exact binding after reconnect', { timeout: 45_000 }, async () => {
  await withPublicationBrowser(async (fixture) => {
    const { tab, wire } = fixture;
    const peer = await fixture.newTab();
    const lost = await holdColdPair(fixture, peer);
    for (const hold of lost) await hold.drop();
    assert.deepEqual(await fixture.cookies(), []);
    assertColdState(fixture, 0, 0);
    await assertColdAdmissionDenied(fixture, peer);

    const fresh = await holdColdPair(fixture, peer);
    assert.ok(lost.every(({ entry }) => entry.dropOrder < fresh[0].entry.requestOrder));
    for (const hold of fresh) {
      assert.ok(lost.every(({ cookie }) => cookie.name !== hold.cookie.name && cookie.value !== hold.cookie.value));
      assert.deepEqual(await hold.release(), coldCandidateReply);
    }
    const received = fresh.map(({ cookie }) => cookie);
    await assertColdJar(fixture, received);
    assertColdState(fixture, 0, 0);
    await confirmColdAdmission(fixture, peer, received);
    assertColdState(fixture, 1, 2);
    assert.deepEqual(fixture.providerRequests, []);
    assert.deepEqual(credentialWire(wire), []);

    const identity = publicationIdentity.original;
    const selected = await confirmPublication(fixture, '/login', identity, tab, peer);
    const permit = await startPublicationPush(tab);
    await fixture.stopAdmission();
    await fixture.restoreAdmission();
    await assertPublicationExclusion(fixture, peer, coldPushHeld);
    for (const { name } of received) await tab.context().clearCookies({ name });
    assert.deepEqual(coldAdmissionValues(await fixture.cookies()), {});
    const readback = await publicationCurrent(fixture, peer, identity, selected);
    assert.deepEqual(readback.cookieValues, { [selected.name]: selected.value });
    await assertPublicationExclusion(fixture, peer, coldPushHeld);

    assert.deepEqual(await coldBootstrap(peer), coldCandidateReply);
    const replacement = coldAdmissionCookie(fixture, wire.at(-1));
    assert.ok(received.every(({ name, value }) => name !== replacement.name && value !== replacement.value));
    await assertColdJar(fixture, [replacement]);
    await confirmColdAdmission(fixture, peer, [replacement]);
    assert.equal(fixture.coldState().roots, 1, 'backfill preserves the original root');
    await publicationCurrent(fixture, peer, identity, selected);
    await assertPublicationExclusion(fixture, peer, coldPushHeld);

    await fixture.withReplayedJar([], async (other) => {
      const separate = { ...fixture, tab: other, cookies: () => other.context().cookies(fixture.origin + '/api/account/current') };
      assert.deepEqual(await separate.cookies(), []);
      assert.deepEqual(await coldBootstrap(other), coldCandidateReply);
      const otherCandidate = coldAdmissionCookie(separate, wire.at(-1));
      assert.equal(wire.at(-1).cookieBytes, 0);
      await confirmColdAdmission(separate, other, [otherCandidate]);

      fixture.advanceClock(1_000);
      const otherSelected = await confirmPublication(separate, '/login', identity);
      assert.notEqual(otherSelected.generation, selected.generation);
      assert.equal(fixture.coldState().roots, 2, 'the same account in a separate jar has its own root');
      const otherPermit = await startPublicationPush(other);
      await settlePublicationPush(other, otherPermit);
      await assertPublicationExclusion(fixture, peer, coldPushHeld);
      assert.deepEqual(await observePublicationPush(tab), { calls: 1, settled: false });
      assert.deepEqual(fixture.providerCalls, [['login', identity.uid], ['login', identity.uid]]);
    });
    await publicationCurrent(fixture, peer, identity, selected);
    assert.deepEqual(credentialWire(wire).map(({ status }) => status), [204, 204]);
    await settlePublicationPush(tab, permit);
    await confirmPublication(fixture, '/login', publicationIdentity.next, peer, tab);
    assert.deepEqual(fixture.providerCalls, [['login', identity.uid], ['login', identity.uid], ['login', publicationIdentity.next.uid]]);
    assert.deepEqual(credentialWire(wire).map(({ status }) => status), [204, 204, 204]);
  }, { coldAdmission: true });
});

async function failAppPushObservationAfterUnsubscribe(page, readMethod, holdNativeAcknowledgement) {
  await page.evaluate(async ({ readMethod, holdNativeAcknowledgement }) => {
    const workers = navigator.serviceWorker;
    const getRegistration = workers.getRegistration;
    const { pushManager } = await workers.ready;
    const getSubscription = pushManager.getSubscription;
    const originals = new Map();
    const state = { completed: 0, rejected: 0, observed: 0, fail: true };
    let releaseNative;
    const nativeAcknowledgement = new Promise((resolve) => { releaseNative = resolve; });
    const read = async (method, callback) => {
      if (method !== readMethod || !state.completed) return callback();
      if (state.fail) {
        state.rejected += 1;
        throw new DOMException('Synthetic transient browser observation failure', 'InvalidStateError');
      }
      const value = await callback();
      state.observed += 1;
      return value;
    };
    workers.getRegistration = (...args) => read('getRegistration', () => getRegistration.apply(workers, args));
    pushManager.getSubscription = (...args) => read('getSubscription', async () => {
      const subscription = await getSubscription.apply(pushManager, args);
      if (subscription && !originals.has(subscription)) {
        const unsubscribe = subscription.unsubscribe;
        originals.set(subscription, unsubscribe);
        subscription.unsubscribe = async (...args) => {
          const result = await unsubscribe.apply(subscription, args);
          if (result === true) {
            state.completed += 1;
            if (holdNativeAcknowledgement) await nativeAcknowledgement;
          }
          return result;
        };
      }
      return subscription;
    });
    window.postUnsubscribeObservation = {
      state,
      releaseNative,
      async endpoint() { return (await getSubscription.call(pushManager))?.endpoint ?? null; },
      restore() {
        releaseNative();
        workers.getRegistration = getRegistration;
        pushManager.getSubscription = getSubscription;
        for (const [subscription, unsubscribe] of originals) subscription.unsubscribe = unsubscribe;
        delete window.postUnsubscribeObservation;
      },
    };
  }, { readMethod, holdNativeAcknowledgement });
}

async function verifyLateQuarantinedObservation(fixture, { guest, controls, submit, original, held, begin, checkpoint, providerBefore, freshSubscription, t }) {
  const { tab, wire } = fixture;
  await exactAppLogout(tab, publicationIdentity.original, original.generation);
  // The fixture signs out through HTTP. Let the mounted tab observe that departure before recovery.
  const departedCurrent = nextFixtureResponse(tab, '/current', 'GET', (response) =>
    response.request().headers()['x-timetag-session-contract'] === '1');
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  const departed = await departedCurrent;
  assert.equal(departed.status(), 200);
  assert.equal(await departed.headerValue('x-timetag-session-generation'), null);
  assert.equal((await departed.json()).account, null);
  await tab.getByRole('banner').getByRole('button', { name: accountUi.en.guest, exact: true }).waitFor();
  fixture.advanceClock(1_501);
  assert.deepEqual(await appPushStatus(guest), { ...held, state: 'unknown' });
  const labels = accountUi.en;
  const warning = await installOpenWarning(fixture, guest, controls, labels);
  const recovery = nextFixtureResponse(guest, '/admission/push/recover', 'POST');
  await warning.confirm.press('Enter');
  const recovered = await recovery;
  assert.equal(recovered.status(), 204);
  assert.deepEqual(recovered.request().postDataJSON(), { owner: held.owner, segment: held.segment });
  await warning.warning.waitFor({ state: 'hidden' });
  const paused = { ...held, state: 'paused' };
  assert.deepEqual(await appPushStatus(guest), paused);
  assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
  assert.deepEqual(fixture.providerCalls, providerBefore);

  const selected = await appSignIn(fixture, guest, submit, publicationIdentity.next);
  const settings = await openNotificationSettings(guest);
  await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).waitFor();
  assert.deepEqual(await appPushStatus(guest), paused);
  const pausedDevice = await browserPushState(guest);
  assert.equal(pausedDevice.endpoint, null);
  const restored = wire.length;
  const terminalBody = { action: 'terminal', segment: held.segment, outcome: 'applied', observation: { fingerprint: null } };
  const oldTerminal = (response) => response.request().headers()['x-timetag-push-permit'] === begin.permit
    && response.request().postDataJSON()?.action === 'terminal'
    && response.request().postDataJSON()?.segment === held.segment;
  const first = nextFixtureResponse(tab, '/admission/push/effect', 'POST', oldTerminal);
  const reconciliation = nextFixtureResponse(guest, '/admission/push/reconcile', 'POST');
  await tab.evaluate(() => {
    window.postUnsubscribeObservation.state.fail = false;
    window.dispatchEvent(new Event('online'));
  });
  const report = await first;
  assert.equal(report.status(), 204);
  assert.deepEqual(report.request().postDataJSON(), terminalBody);
  await tab.waitForFunction(() => window.admissionSettlementFault.phases.replyStatus === 204);
  const observed = await tab.evaluate(() => window.postUnsubscribeObservation.state);
  assert.equal(observed.completed, 1);
  assert.ok(observed.observed > 0, 'the exact terminal report follows a recovered browser read');
  const reconcile = await reconciliation;
  assert.equal(reconcile.status(), 204);
  assert.equal(await reconcile.request().headerValue('x-timetag-session-generation'), selected.generation);
  assert.deepEqual(reconcile.request().postDataJSON(), { owner: held.owner, segment: held.segment, observation: { fingerprint: null } });
  const reconciled = { ...paused, state: 'reconciled', terminal: true };
  assert.deepEqual(await appPushStatus(guest), reconciled);
  assert.deepEqual(await browserPushState(guest), pausedDevice);
  assert.deepEqual(appPushWrites(fixture, restored), []);

  const successor = await holdAppSubscribe(guest);
  const enabling = wire.length;
  let successorPermit;
  let successorSettlement;
  try {
    const pulse = nextFixtureResponse(guest, '/admission/push/effect', 'POST', (response) =>
      response.request().postDataJSON()?.action === 'pulse');
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await waitForFixtureSignal(successor.entered, 'fresh explicit Enable enters its held native subscription');
    const initialPulse = await pulse;
    assert.equal(initialPulse.status(), 204);
    const grants = wire.slice(enabling).filter(({ route, purpose, status }) =>
      route === '/admission/push/arm' && purpose === 'enable' && status === 200);
    assert.equal(grants.length, 1);
    const [grant] = grants;
    successorPermit = grant.body.permit;
    assert.ok(successorPermit && successorPermit !== begin.permit);
    assert.ok(grant.body.owner && grant.body.owner !== held.owner);
    const successorSegment = initialPulse.request().postDataJSON().segment;
    assert.match(successorSegment, /^[0-9a-f-]{36}$/);
    assert.notEqual(successorSegment, held.segment);
    assert.equal(await initialPulse.request().headerValue('x-timetag-push-permit'), successorPermit);
    assert.ok(wire.slice(enabling).some(({ route, status, permit, requestBody }) =>
      route === '/admission/push/effect' && status === 200 && permit === successorPermit
      && requestBody?.action === 'begin' && requestBody.kind === 'subscribe' && requestBody.segment === successorSegment));
    assert.deepEqual(await appPushStatus(guest), reconciled);
    const whileHeld = await browserPushState(guest);
    assert.equal(whileHeld.endpoint, null);
    assert.equal(whileHeld.subscribes, pausedDevice.subscribes);
    const oldDeviceBeforeRetry = await browserPushState(tab);
    assert.equal(oldDeviceBeforeRetry.unsubscribes, 1);
    const lateStart = wire.length;
    assert.equal(wire.slice(restored, lateStart).filter(({ permit, requestBody }) =>
      permit === begin.permit && requestBody?.action === 'terminal').length, 1);
    const late = nextFixtureResponse(tab, '/admission/push/effect', 'POST', oldTerminal);
    await tab.evaluate(() => window.admissionSettlementFault.reconnect());
    const replay = await late;
    assert.equal(replay.status(), 204);
    assert.deepEqual(replay.request().postDataJSON(), terminalBody);
    assert.equal(await replay.finished(), null);
    const lateRows = wire.slice(lateStart).filter(({ route, permit, requestBody }) =>
      route === '/admission/push/effect' && permit === begin.permit && requestBody?.action === 'terminal');
    assert.equal(lateRows.length, 1);
    assert.ok(grant.requestOrder < lateRows[0].requestOrder);
    // Status prioritizes the quarantine. The exact successor's accepted pulse proves its hold survived.
    const pulseAfterReplay = await nextFixtureResponse(guest, '/admission/push/effect', 'POST', (response) => {
      const request = response.request();
      const body = request.postDataJSON();
      return body?.action === 'pulse' && body.segment === successorSegment
        && request.headers()['x-timetag-push-permit'] === successorPermit;
    });
    assert.equal(pulseAfterReplay.status(), 204);
    assert.ok(wire.slice(lateStart).some(({ permit, status, requestBody, requestOrder }) =>
      permit === successorPermit && status === 204 && requestBody?.action === 'pulse'
        && requestBody.segment === successorSegment && lateRows[0].headersOrder < requestOrder));
    assert.deepEqual(await appPushStatus(guest), reconciled);
    assert.deepEqual(await browserPushState(guest), whileHeld);
    assert.deepEqual(await browserPushState(tab), oldDeviceBeforeRetry);
    assert.deepEqual(appCredentialTraffic(fixture, restored), []);
    assert.deepEqual(appPushWrites(fixture, restored), []);
    successorSettlement = nextFixtureResponse(guest, '/admission/push/settle', 'POST', (response) =>
      response.request().headers()['x-timetag-push-permit'] === successorPermit);
  } finally {
    successor.release();
  }

  await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
  assert.equal((await successorSettlement).status(), 204);
  assert.deepEqual(await appPushStatus(guest), { state: 'idle' });
  const puts = appSubscriptionPuts(fixture, restored);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].permit, successorPermit);
  assert.equal(puts[0].accountBinding, encodeURIComponent(publicationIdentity.next.uid));
  assert.equal(puts[0].requestGeneration, selected.generation);
  assert.deepEqual(puts[0].requestBody, { consent: true, subscription: freshSubscription });
  const optedIn = await browserPushState(guest);
  assert.equal(optedIn.endpoint, freshSubscription.endpoint);
  assert.equal(optedIn.subscribes, pausedDevice.subscribes + 1);
  assert.equal(optedIn.unsubscribes, pausedDevice.unsubscribes);
  assert.deepEqual(appCredentialTraffic(fixture, restored), []);
  assert.equal(appCredentialTraffic(fixture, checkpoint).length, 1);
  assert.deepEqual(fixture.providerCalls, [...providerBefore, ['login', publicationIdentity.next.uid]]);
  t.diagnostic('warned recovery reconciled the committed terminal report before its retry; the exact held successor alone opted in');
}

for (const { readMethod, warned = false } of [
  { readMethod: 'getRegistration' },
  { readMethod: 'getSubscription' },
  { readMethod: 'getSubscription', warned: true },
]) {
  test('integrated admission: post-native observation recovers after ' + readMethod + ' rejects'
    + (warned ? ' with a successor held after warned quarantine' : ''),
    { timeout: 35_000 }, async (t) => {
      await withPublicationBrowser(async (fixture) => {
        const { tab, wire, fixtureSubscription } = fixture;
        const guest = await fixture.appTab();
        const freshSubscription = { ...fixtureSubscription, endpoint: fixtureSubscription.endpoint + '_after_observation' };
        await installSharedPushRegistration(tab, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
        await installSharedPushRegistration(guest, null, freshSubscription.endpoint, undefined, freshSubscription);
        const controls = await openAdmissionCredentials(guest);
        const submit = await fillAdmissionCredentials(controls, publicationIdentity.next);
        await bootstrapRequiredApp(tab);
        const original = await establishAppOwner(fixture, tab, publicationIdentity.original);
        const settings = await openNotificationSettings(tab);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
        await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
        const before = await browserPushState(tab);
        assert.equal(before.endpoint, fixtureSubscription.endpoint);
        assert.equal(before.subscribes, 1);
        assert.equal(before.unsubscribes, 0);
        assert.equal(before.consent.length, 1);
        const installation = '/push/subscriptions/' + JSON.parse(before.consent[0][1]).installationId;
        const checkpoint = wire.length;
        const providerBefore = [...fixture.providerCalls];
        await failAppPushObservationAfterUnsubscribe(tab, readMethod, warned);
        try {
          if (warned) await installSettlementTransportFault(tab,
            { kind: 'unsubscribe', action: 'terminal', loseReply: true, holdRetries: true });
          const pulse = warned ? nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) => {
            const body = response.request().postDataJSON();
            return body?.action === 'pulse' && wire.slice(checkpoint).some(({ requestBody }) =>
              requestBody?.action === 'begin' && requestBody.kind === 'unsubscribe' && requestBody.segment === body.segment);
          }) : null;
          await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
          if (pulse) {
            assert.equal((await pulse).status(), 204, 'the old native owner is confirmed before its observation rejects');
            await tab.evaluate(() => window.postUnsubscribeObservation.releaseNative());
          }
          await tab.waitForFunction(() => window.postUnsubscribeObservation.state.rejected > 0);
          const completed = await tab.evaluate(async () => {
            const fault = window.postUnsubscribeObservation;
            return { ...fault.state, endpoint: await fault.endpoint() };
          });
          assert.deepEqual({ ...completed, rejected: completed.rejected > 0 }, {
            completed: 1, rejected: true, observed: 0, fail: true, endpoint: null,
          }, 'the native result succeeded and the first follow-up observation rejected');
          const begins = wire.slice(checkpoint).filter(({ route, requestBody }) =>
            route === '/admission/push/effect' && requestBody?.action === 'begin' && requestBody.kind === 'unsubscribe');
          assert.equal(begins.length, 1);
          const [begin] = begins;
          assert.equal(begin.status, 200);
          const { segment } = begin.requestBody;
          const effectRows = () => wire.slice(checkpoint).filter(({ route, requestBody }) =>
            route === '/admission/push/effect' && requestBody?.segment === segment);
          const held = await appPushStatus(guest);
          assert.deepEqual({ segment: held.segment, kind: held.kind, terminal: held.terminal },
            { segment, kind: 'unsubscribe', terminal: false });
          assert.ok(['held', 'indeterminate'].includes(held.state));
          assert.equal(typeof held.owner, 'string');
          assert.equal(effectRows().some(({ requestBody }) => requestBody.action === 'terminal'), false,
            'a read error gives no authority to guess a terminal observation');
          const retry = await watchAccountSubmission(controls, submit);
          assert.ok(wire.slice(checkpoint).some(({ route, status, body }) =>
            route === '/admission/sign-in' && status === 409 && body?.error === 'push-held'));
          assert.deepEqual(await appPushStatus(guest), held);
          assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
          assert.deepEqual(fixture.providerCalls, providerBefore);
          assert.deepEqual(appPushWrites(fixture, checkpoint).filter(({ route }) => route.startsWith('/push/subscriptions/')).map(({ method, route, status }) => [method, route, status]),
            [['DELETE', installation, 204]], 'only the initial explicit withdrawal reaches the Push API');
          t.diagnostic(readMethod + ': native unsubscribe succeeded once, endpoint absent, observation rejected, exact hold protected a peer');
          if (warned) {
            await verifyLateQuarantinedObservation(fixture,
              { guest, controls, submit, original, held, begin, checkpoint, providerBefore, freshSubscription, t });
            return;
          }

          const restored = wire.length;
          const terminal = nextFixtureResponse(tab, '/admission/push/effect', 'POST', (response) => {
            const body = response.request().postDataJSON();
            return body?.action === 'terminal' && body.segment === segment;
          });
          const closed = nextFixtureResponse(tab, '/admission/push/settle', 'POST', (response) => response.status() === 204
            && response.request().headers()['x-timetag-push-permit'] === begin.permit);
          await tab.evaluate(() => {
            window.postUnsubscribeObservation.state.fail = false;
            window.dispatchEvent(new Event('online'));
          });
          const report = await terminal.catch(async (cause) => {
            const actual = await appPushStatus(guest);
            assert.notEqual(actual.segment, segment,
              'once the native read recovers, the mounted owner must observe again and report the exact terminal result');
            throw cause;
          });
          assert.equal(report.status(), 204);
          assert.equal(await report.request().headerValue('x-timetag-push-permit'), begin.permit);
          assert.deepEqual(report.request().postDataJSON(), {
            action: 'terminal', segment, outcome: 'applied', observation: { fingerprint: null },
          });
          assert.equal(await (await closed).finished(), null);
          const recovered = await tab.evaluate(() => window.postUnsubscribeObservation.state);
          assert.equal(recovered.completed, 1);
          assert.ok(recovered.observed > 0, 'terminal evidence followed a genuine recovered native read');
          assert.deepEqual(await appPushStatus(guest), { state: 'idle' });
          assert.equal(wire.slice(restored).some(({ purpose, requestBody }) =>
            purpose === 'enable' || purpose === 'retry' || requestBody?.action === 'begin'), false);
          assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
          assert.deepEqual(fixture.providerCalls, providerBefore);
          assert.deepEqual(appPushWrites(fixture, restored), []);
          const { endpoint, requests, workers, subscribes, unsubscribes } = await browserPushState(tab);
          assert.deepEqual({ endpoint, requests, workers, subscribes, unsubscribes }, {
            endpoint: null, requests: before.requests, workers: before.workers, subscribes: before.subscribes, unsubscribes: 1,
          });
          const selected = await appSignIn(fixture, guest, retry, publicationIdentity.next);
          const successor = await startHeldAppEnable(fixture, guest);
          try {
            assert.notEqual(successor.status.owner, held.owner);
            const recheck = wire.length;
            await tab.evaluate(() => window.dispatchEvent(new Event('online')));
            assert.deepEqual(await appPushStatus(tab), successor.status, 'rechecking the old document leaves the successor fenced');
            assert.equal(wire.slice(recheck).some(({ permit, route, requestBody }) =>
              permit === begin.permit && (route === '/admission/push/settle' || requestBody?.action === 'terminal')), false);
            assert.deepEqual(appPushWrites(fixture, restored), []);
          } finally {
            successor.release();
          }
          await successor.settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          const puts = appSubscriptionPuts(fixture, restored);
          assert.equal(puts.length, 1, 'only the successor’s explicit Enable opts in');
          assert.equal(puts[0].accountBinding, encodeURIComponent(publicationIdentity.next.uid));
          assert.equal(puts[0].requestGeneration, selected.generation);
          assert.deepEqual(puts[0].requestBody, { consent: true, subscription: freshSubscription });
          assert.equal((await browserPushState(guest)).endpoint, freshSubscription.endpoint);
          t.diagnostic(readMethod + ': the recovered owner settled once and left the successor’s exact fresh opt-in protected');
        } finally {
          if (!tab.isClosed()) await tab.evaluate(() => {
            window.admissionSettlementFault?.dispose();
            window.postUnsubscribeObservation?.restore();
          });
        }
      }, { ...requiredAppFixture, signal: t.signal });
    });
}


async function controlAppSubscriptionReply(page, { method, matchPath, sendToStore, beforeReply }) {
  const observed = deferFixture();
  const matcher = '**/api/account/push/subscriptions/*';
  let used = false;
  const handler = async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice('/api/account'.length);
    if (used || request.method() !== method || !matchPath(path)) return route.fallback();
    used = true;
    const headers = await request.allHeaders();
    const upstream = sendToStore ? await route.fetch({ maxRetries: 0 }) : null;
    if (beforeReply) {
      await beforeReply();
      await route.fulfill({ response: upstream });
    } else {
      await route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    }
    observed.resolve({ path, headers, upstream: upstream?.status() ?? null, body: request.postDataJSON() });
  };
  await page.route(matcher, handler);
  return { observed: observed.promise, restore: () => page.unroute(matcher, handler) };
}

async function startGuestPushCompensation(page, installationId, endpoint) {
  const fingerprint = createHash('sha256').update(endpoint).digest('hex');
  const segment = require('node:crypto').randomUUID();
  const effect = (body, permit) => browserAccountRequest(page, '/admission/push/effect', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(permit && { 'x-timetag-push-permit': permit }) },
    body: JSON.stringify(body),
  });
  const granted = await effect({ action: 'compensate', fingerprint, installationId });
  assert.equal(granted.status, 200, 'real admission grants compensation after the exact selected account departs');
  const { permit, owner } = granted.body;
  assert.ok(permit && owner);
  assert.deepEqual(await effect({ action: 'begin', kind: 'unsubscribe', segment, observation: { fingerprint } }, permit),
    { status: 200, body: { segment } });
  await page.evaluate(async (expected) => {
    const registration = await navigator.serviceWorker.getRegistration();
    const current = await registration?.pushManager.getSubscription();
    if (current?.endpoint !== expected) throw new Error('The compensation must release the exact synthetic endpoint');
    window.releaseCompensatedFixtureEndpoint = () => current.unsubscribe();
  }, endpoint);
  const started = await effect({ action: 'started', segment }, permit);
  assert.equal(started.status, 200);
  assert.ok(started.body.ack);
  assert.deepEqual(await effect({ action: 'pulse', segment, ack: started.body.ack }, permit), emptyAccountReply);
  return {
    owner, segment,
    async finish() {
      assert.equal(await page.evaluate(() => window.releaseCompensatedFixtureEndpoint()), true);
      assert.equal((await browserPushState(page)).endpoint, null);
      assert.deepEqual(await effect({ action: 'terminal', segment, outcome: 'applied', observation: { fingerprint: null } }, permit),
        emptyAccountReply);
    },
  };
}

for (const { label, committed, replacePending = false, failPendingRemoval = false } of [
  { label: 'retires the committed original PUT before opt-in', committed: true },
  { label: 'retires the missing original PUT before opt-in', committed: false },
  { label: 'preserves a replacement pending identity during retirement', committed: false, replacePending: true },
  { label: 'keeps withdrawal retryable after pending storage removal fails', committed: false, failPendingRemoval: true },
]) {
  test('integrated admission: compensated pending creation ' + label,
    { timeout: 40_000 }, async (t) => {
      await withPublicationBrowser(async (fixture) => {
        const { tab, wire, fixtureSubscription } = fixture;
        const identity = publicationIdentity.original;
        const guest = await fixture.appTab();
        const controls = await openAdmissionCredentials(guest);
        const submit = await fillAdmissionCredentials(controls, identity);
        await bootstrapRequiredApp(tab);
        const selected = await establishAppOwner(fixture, tab, identity);
        const freshSubscription = { ...fixtureSubscription, endpoint: fixtureSubscription.endpoint + '_after_compensation' };
        await installSharedPushRegistration(tab, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
        await installSharedPushRegistration(guest, null, freshSubscription.endpoint, undefined, freshSubscription);
        const settings = await openNotificationSettings(tab);
        const firstAttempt = wire.length;
        const putFault = await controlAppSubscriptionReply(tab, { method: 'PUT', matchPath: () => true, sendToStore: committed });
        let initial;
        try {
          await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
          initial = await waitForFixtureSignal(putFault.observed, 'the first explicit opt-in reaches the uncertain PUT boundary');
          await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).waitFor();
        } finally {
          await putFault.restore();
        }
        assert.match(initial.path, /^\/push\/subscriptions\/[0-9a-f-]{36}$/);
        const installationId = initial.path.split('/').at(-1);
        const originalKey = initial.headers['idempotency-key'];
        assert.ok(originalKey);
        assert.ok(initial.headers['x-timetag-push-permit']);
        assert.equal(initial.headers['x-timetag-account'], encodeURIComponent(identity.uid));
        assert.equal(initial.headers['x-timetag-session-generation'], selected.generation);
        assert.deepEqual(initial.body, { consent: true, subscription: fixtureSubscription });
        const originalPuts = appSubscriptionPuts(fixture, firstAttempt);
        assert.equal(originalPuts.length, committed ? 1 : 0);
        if (committed) {
          assert.equal(originalPuts[0].route, initial.path);
          assert.equal(originalPuts[0].status, initial.upstream);
          assert.ok(initial.upstream >= 200 && initial.upstream < 300);
        }
        const readInstallation = (page, generation, path = initial.path) => browserAccountRequest(page, path, {
          headers: { 'x-timetag-account': encodeURIComponent(identity.uid), 'x-timetag-session-generation': generation },
        });
        const originalRemote = await readInstallation(tab, selected.generation);
        assert.equal(originalRemote.status, 200);
        assert.equal(originalRemote.body.state, committed ? 'active' : 'missing');
        const pendingDevice = await browserPushState(tab);
        assert.equal(pendingDevice.endpoint, fixtureSubscription.endpoint);
        assert.equal(pendingDevice.subscribes, 1);
        assert.equal(pendingDevice.unsubscribes, 0);
        assert.equal(pendingDevice.consent.length, 1);
        const [[pendingStorageKey, pendingRecord]] = pendingDevice.consent;
        assert.match(pendingStorageKey, /^timetag-web-push-pending:/);
        assert.deepEqual({ installationId: JSON.parse(pendingRecord).installationId, idempotencyKey: JSON.parse(pendingRecord).idempotencyKey },
          { installationId, idempotencyKey: originalKey });
        assert.deepEqual(await appPushStatus(tab), { state: 'idle' });

        // The synthetic compensation owns this document after the real app produces the pending record.
        // It keeps the same cookie jar and browser endpoint without the former account's status poll.
        const compensationDocument = fixture.origin + '/fixture/guest-compensation';
        const serveCompensationDocument = (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Guest compensation fixture</title>' });
        await tab.route(compensationDocument, serveCompensationDocument);
        try {
          await tab.goto(compensationDocument, { waitUntil: 'load' });
        } finally {
          await tab.unroute(compensationDocument, serveCompensationDocument);
        }
        await installSharedPushRegistration(tab, null, fixtureSubscription.endpoint, undefined, fixtureSubscription);
        assert.deepEqual(await browserPushState(tab), { ...pendingDevice, subscribes: 0 },
          'the compensation document still sees the exact endpoint and pending identity');

        const recoveryStart = wire.length;
        const providerBefore = [...fixture.providerCalls];
        await exactAppLogout(tab, identity, selected.generation);
        await publicationCurrent(fixture, guest, null);
        const compensation = await startGuestPushCompensation(tab, installationId, fixtureSubscription.endpoint);
        const held = await appPushStatus(guest);
        assert.deepEqual([held.state, held.owner, held.segment, held.kind],
          ['held', compensation.owner, compensation.segment, 'unsubscribe']);
        fixture.advanceClock(1_501);
        const unknown = await appPushStatus(guest);
        assert.deepEqual([unknown.state, unknown.owner, unknown.segment], ['unknown', compensation.owner, compensation.segment]);
        await watchAccountSubmission(controls, submit);
        const warning = await installOpenWarning(fixture, guest, controls, accountUi.en);
        const recovery = nextFixtureResponse(guest, '/admission/push/recover', 'POST');
        await warning.confirm.press('Enter');
        const recovered = await recovery;
        assert.equal(recovered.status(), 204);
        assert.deepEqual(recovered.request().postDataJSON(), { owner: compensation.owner, segment: compensation.segment });
        await warning.warning.waitFor({ state: 'hidden' });
        assert.deepEqual(appCredentialTraffic(fixture, recoveryStart), []);
        assert.deepEqual(fixture.providerCalls, providerBefore);
        assert.deepEqual(appPushWrites(fixture, recoveryStart), []);
        assert.equal((await appPushStatus(guest)).state, 'paused');
        const returned = await appSignIn(fixture, guest, submit, identity);
        assert.notEqual(returned.generation, selected.generation, 'the returning owner has a new exact selection');
        const notifications = await openNotificationSettings(guest);
        await notifications.getByRole('button', { name: 'Retry Web Push', exact: true }).waitFor();
        const reconciliation = nextFixtureResponse(guest, '/admission/push/reconcile', 'POST');
        await compensation.finish();
        const reconcile = await reconciliation;
        assert.equal(reconcile.status(), 204);
        assert.deepEqual(reconcile.request().postDataJSON(),
          { owner: compensation.owner, segment: compensation.segment, observation: { fingerprint: null } });
        assert.equal(await reconcile.request().headerValue('x-timetag-session-generation'), returned.generation);
        assert.equal((await appPushStatus(guest)).state, 'reconciled');
        assert.equal((await browserPushState(tab)).unsubscribes, 1);
        const beforeEnable = await browserPushState(guest);
        assert.deepEqual(beforeEnable, { endpoint: null, consent: pendingDevice.consent, requests: 0, workers: 0,
          subscribes: 0, unsubscribes: 0 });
        assert.deepEqual(await readInstallation(guest, returned.generation), originalRemote,
          'the remote first-PUT outcome and local exact pending identity survive native compensation');
        assert.deepEqual(appPushWrites(fixture, recoveryStart), []);
        assert.equal(appCredentialTraffic(fixture, recoveryStart).length, 1);
        assert.deepEqual(fixture.providerCalls, [...providerBefore, ['login', identity.uid]]);
        t.diagnostic((committed ? 'committed' : 'missing') + ' first PUT: warned recovery reconciled exact native absence and preserved pending identity without opt-in');

        const enable = notifications.getByRole('button', { name: 'Enable Web Push', exact: true });
        const checkpoint = wire.length;
        const grantsAtNativeSubscribe = [];
        const exactDeletes = () => appPushWrites(fixture, checkpoint).filter(({ method, route }) =>
          method === 'DELETE' && route === initial.path);
        await guest.exposeFunction('recordCompensatedFreshSubscribe', () => {
          grantsAtNativeSubscribe.push(exactDeletes().filter(({ status, headersOrder }) => status === 204 && headersOrder !== null).length);
        });
        await guest.evaluate(async () => {
          const { pushManager } = await navigator.serviceWorker.ready;
          const subscribe = pushManager.subscribe;
          pushManager.subscribe = async (...args) => {
            await window.recordCompensatedFreshSubscribe();
            return subscribe.apply(pushManager, args);
          };
        });
        const deleteOptions = { method: 'DELETE', matchPath: (path) => path === initial.path, sendToStore: true };
        const expectExactDelete = (signal) => waitForFixtureSignal(signal, 'explicit Enable retires the original pending-create installation')
          .catch(() => assert.fail('the returning owner must send the exact pending-create DELETE after explicit Enable'));
        const expectEnableCancellation = () => nextFixtureResponse(guest, '/admission/push/cancel', 'POST', (response) => {
          const permit = response.request().headers()['x-timetag-push-permit'];
          return response.status() === 204 && permit
            && exactDeletes().some((deletion) => deletion.permit === permit && deletion.status === 204)
            && wire.slice(checkpoint).some(({ route, purpose, body, requestGeneration, status }) =>
              route === '/admission/push/arm' && purpose === 'enable' && body?.permit === permit
              && requestGeneration === returned.generation && status === 200);
        });
        const retryEnable = enable.or(notifications.getByRole('button', { name: 'Retry Web Push', exact: true }))
          .and(guest.locator(':enabled'));

        if (replacePending) {
          const { randomUUID } = require('node:crypto');
          const replacement = JSON.stringify({ ...JSON.parse(pendingRecord), installationId: randomUUID(), idempotencyKey: randomUUID() });
          const reply = await controlAppSubscriptionReply(guest, {
            ...deleteOptions,
            beforeReply: () => guest.evaluate(([key, value]) => localStorage.setItem(key, value), [pendingStorageKey, replacement]),
          });
          const cancelled = expectEnableCancellation();
          try {
            await enable.click();
            const completed = await expectExactDelete(reply.observed);
            assert.equal(completed.upstream, 204);
            assert.equal(completed.headers['idempotency-key'], 'withdraw-' + originalKey);
            assert.equal(completed.headers['x-timetag-pending-create'], '1');
            assert.equal(await (await cancelled).finished(), null);
            assert.deepEqual(await browserPushState(guest), { ...beforeEnable, consent: [[pendingStorageKey, replacement]] },
              'an acknowledgement for the old identity cannot erase or opt in the replacement');
            assert.deepEqual(appPushWrites(fixture, checkpoint).map(({ method, route }) => [method, route]), [['DELETE', initial.path]]);
            assert.equal((await readInstallation(guest, returned.generation)).body.state, 'inactive');
            assert.equal((await readInstallation(guest, returned.generation, '/push/subscriptions/' + JSON.parse(replacement).installationId))
              .body.state, 'missing');
            assert.deepEqual(grantsAtNativeSubscribe, []);
            assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
            t.diagnostic('the old DELETE and exact permit cancellation left the replacement pending identity untouched');
          } finally {
            await reply.restore();
          }
          return;
        }

        let withdrawalRetried = false;
        if (failPendingRemoval) {
          await guest.evaluate((pendingStorageKey) => {
            const removeItem = Storage.prototype.removeItem;
            const fault = {
              failures: 0,
              restore() { Storage.prototype.removeItem = removeItem; delete window.compensatedRemovalFault; },
            };
            Storage.prototype.removeItem = function (key) {
              if (this === localStorage && key === pendingStorageKey) {
                fault.failures += 1;
                throw new DOMException('Synthetic pending-removal failure', 'QuotaExceededError');
              }
              return removeItem.call(this, key);
            };
            window.compensatedRemovalFault = fault;
          }, pendingStorageKey);
          const deletion = nextFixtureResponse(guest, initial.path, 'DELETE');
          const cancelled = expectEnableCancellation();
          try {
            await enable.click();
            const reply = await expectExactDelete(deletion);
            assert.equal(reply.status(), 204);
            assert.equal(await reply.request().headerValue('idempotency-key'), 'withdraw-' + originalKey);
            await guest.waitForFunction(() => window.compensatedRemovalFault.failures > 0);
            assert.equal(await (await cancelled).finished(), null);
            await retryEnable.waitFor();
            assert.deepEqual(await browserPushState(guest), beforeEnable, 'a committed DELETE with failed storage removal preserves the exact pending identity');
            assert.deepEqual(appSubscriptionPuts(fixture, checkpoint), []);
            assert.deepEqual(grantsAtNativeSubscribe, []);
            assert.equal((await readInstallation(guest, returned.generation)).body.state, 'inactive');
            withdrawalRetried = true;
          } finally {
            if (!guest.isClosed()) await guest.evaluate(() => window.compensatedRemovalFault?.restore());
          }
        }

        const ambiguous = committed ? await controlAppSubscriptionReply(guest, deleteOptions) : null;
        try {
          if (!withdrawalRetried) await enable.click();
          if (ambiguous) {
            const failed = await expectExactDelete(ambiguous.observed);
            assert.equal(failed.upstream, 204, 'the store commits retirement while Chrome receives an ambiguous 503');
            assert.equal(failed.headers['idempotency-key'], 'withdraw-' + originalKey);
            assert.equal(failed.headers['x-timetag-pending-create'], '1');
            await retryEnable.waitFor();
            assert.deepEqual(await browserPushState(guest), beforeEnable, 'ambiguous acknowledgement retains the record and runs no native opt-in');
            assert.deepEqual(appSubscriptionPuts(fixture, checkpoint), []);
            assert.equal((await readInstallation(guest, returned.generation)).body.state, 'inactive');
            withdrawalRetried = true;
          }
        } finally {
          await ambiguous?.restore();
        }
        if (withdrawalRetried) await retryEnable.click();
        const enabled = notifications.getByText('Web Push is enabled on this device.', { exact: true });
        await enabled.waitFor().catch(() => {
          const deletes = appPushWrites(fixture, checkpoint).filter(({ method }) => method === 'DELETE');
          assert.ok(deletes.some(({ route }) => route === initial.path),
            'the returning owner must send the exact pending-create DELETE after explicit Enable');
          assert.fail('fresh explicit Enable must create new consent only after confirmed retirement');
        });
        const writes = appPushWrites(fixture, checkpoint);
        const subscriptionWrites = writes.filter(({ route }) => route.startsWith('/push/subscriptions/'));
        const [newPut] = subscriptionWrites.slice(-1);
        assert.ok(newPut);
        assert.equal(newPut.method, 'PUT');
        assert.notEqual(newPut.route, initial.path);
        assert.equal(newPut.accountBinding, encodeURIComponent(identity.uid));
        assert.equal(newPut.requestGeneration, returned.generation);
        assert.notEqual(newPut.idempotencyKey, originalKey);
        assert.deepEqual(newPut.requestBody, { consent: true, subscription: freshSubscription });
        const deletes = subscriptionWrites.slice(0, -1);
        assert.equal(deletes.length, withdrawalRetried ? 2 : 1);
        assert.deepEqual(grantsAtNativeSubscribe, [deletes.length], 'native subscribe starts after the server acknowledges the exact withdrawal');
        for (const deletion of deletes) {
          assert.equal(deletion.method, 'DELETE');
          assert.equal(deletion.route, initial.path);
          assert.equal(deletion.status, 204);
          assert.ok(deletion.headersOrder < newPut.requestOrder);
          assert.equal(deletion.accountBinding, encodeURIComponent(identity.uid));
          assert.equal(deletion.requestGeneration, returned.generation);
          assert.equal(deletion.idempotencyKey, 'withdraw-' + originalKey);
          assert.equal(deletion.pendingCreate, '1');
          assert.ok(deletion.permit);
          const grant = wire.find(({ body, headersOrder }) => body?.permit === deletion.permit && headersOrder < deletion.requestOrder);
          assert.ok(grant?.route.startsWith('/admission/push/'), 'each exact DELETE uses a real admission grant');
          assert.equal(grant.requestGeneration, returned.generation);
        }
        const retired = await readInstallation(guest, returned.generation);
        assert.equal(retired.status, 200);
        assert.equal(retired.body.state, 'inactive');
        assert.equal(retired.body.subscriptionVersion, committed ? originalRemote.body.subscriptionVersion + 1 : 1);
        const fresh = await readInstallation(guest, returned.generation, newPut.route);
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.state, 'active');
        const optedIn = await browserPushState(guest);
        assert.equal(optedIn.endpoint, freshSubscription.endpoint);
        assert.equal(optedIn.subscribes, 1);
        assert.equal(optedIn.unsubscribes, 0);
        assert.equal(optedIn.requests, beforeEnable.requests);
        assert.equal(optedIn.consent.length, 1);
        assert.equal(optedIn.consent.some(([key]) => key === pendingStorageKey), false);
        assert.deepEqual(appCredentialTraffic(fixture, checkpoint), []);
        t.diagnostic('fresh opt-in followed ' + deletes.length + ' exact acknowledged withdrawal(s) and preserved the browser counters');
      }, { ...requiredAppFixture, signal: t.signal });
    });
}
