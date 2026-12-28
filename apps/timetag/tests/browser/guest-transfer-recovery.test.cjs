const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable TimeTag browser target.');
const target = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || target.port === '3003' || target.username || target.password || target.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and cannot target :3003.');
}

const account = { id: 'c7c4fb88-80ad-4b5c-94b9-7ddd5ad343b9', name: 'Recovery browser account', email: 'recovery@example.test', emailVerified: true };

function task(id, title) {
  return {
    id, title, workspace: 'work', status: 'active', timerMode: 'duration',
    remainingSec: 1500, originalDurationSec: 1500, timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt: '2035-01-01T00:00:00.000Z', updatedAt: '2035-01-01T00:00:00.000Z',
  };
}

function syncSuccess(request) {
  assert.equal(request.expectedUid, account.id, 'the transfer envelope binds the verified account');
  assert.equal(typeof request.requestId, 'string');
  assert.equal(typeof request.deviceId, 'string');
  assert.ok(Object.hasOwn(request, 'cursor'), 'the transfer envelope includes its cursor');
  return {
    protocolVersion: 1,
    requestId: request.requestId,
    expectedUid: request.expectedUid,
    deviceId: request.deviceId,
    cursor: `cursor-${request.requestId}`,
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    changes: [], conflicts: [], rejected: [],
    ...(request.transferId ? { transferId: request.transferId } : {}),
  };
}

async function withPage(run, { guestTasks, respondSync }) {
  const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true }
    : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const api = [];
  const failures = [];
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => failures.push(`${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText ?? 'unknown'}`));
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) await route.abort('blockedbyclient');
    else await route.continue();
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const body = request.postDataJSON?.() ?? null;
    api.push({ method: request.method(), path: url.pathname, body });
    if (url.pathname === '/api/account/current') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        account,
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: account.emailVerified === true },
      }) });
      return;
    }
    if (url.pathname === '/api/account/sync') {
      const response = await respondSync(body);
      await route.fulfill({ status: response.status ?? 200, contentType: 'application/json', body: JSON.stringify(response.body ?? response) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
  await page.addInitScript((tasks) => {
    if (localStorage.getItem('timetag-browser-guest-fixture') === 'seeded') return;
    localStorage.setItem('timetag-language', 'en');
    localStorage.setItem('timetag-tasks', JSON.stringify({ formatVersion: 2, tasks, reminders: [], todos: [] }));
    localStorage.setItem('timetag-browser-guest-fixture', 'seeded');
  }, guestTasks);
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    await run({ page, api });
    assert.deepEqual(failures, [], 'the isolated browser made no failed requests');
    assert.deepEqual(pageErrors, [], 'the isolated browser emitted no page errors');
    assert.equal(api.every((entry) => entry.path === '/api/account/current' || entry.path === '/api/account/sync'), true, `every intercepted API request is an expected account route: ${api.map((entry) => entry.path).join(', ')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openProfile(page) {
  const launcher = page.getByRole('button', { name: 'Profile', exact: true });
  await launcher.waitFor();
  await launcher.click();
  const menu = page.getByRole('menu', { name: 'Account', exact: true });
  await menu.waitFor();
  await menu.getByRole('menuitem', { name: /Edit profile/, exact: false }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  const tabs = settings.getByRole('tablist', { name: 'Profile', exact: true });
  await tabs.getByRole('tab', { name: 'Account', exact: true }).click();
  return settings;
}

async function transferDialog(page) {
  const dialog = page.locator('dialog[aria-labelledby="timetag-sync-transfer-title"]');
  await dialog.waitFor({ state: 'visible' });
  return dialog;
}

async function storedTitles(page) {
  return page.evaluate(() => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    return JSON.parse(raw).tasks.map((item) => item.title).sort();
  });
}

test('a later guest edit survives a RESYNC_REQUIRED transfer and Resume sends only the original consent snapshot', async () => {
  const original = task('guest-original', 'Original consent task');
  const transfers = [];
  let transferCalls = 0;
  await withPage(async ({ page, api }) => {
    let dialog = await transferDialog(page);
    const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync' && response.status() === 409);
    await dialog.getByRole('button', { name: /Move/, exact: false }).click();
    await rejected;
    await dialog.getByRole('button', { name: 'Later', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.evaluate((later) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const key = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      const snapshot = JSON.parse(localStorage.getItem(key));
      snapshot.tasks.push(later);
      localStorage.setItem(key, JSON.stringify(snapshot));
    }, task('guest-later', 'Later guest label'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();

    const reloadedSettings = await openProfile(page);
    await reloadedSettings.getByRole('button', { name: 'Finish agreed move', exact: true }).click();
    dialog = await transferDialog(page);
    await dialog.getByRole('button', { name: 'Finish agreed move', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await storedTitles(page), ['Later guest label'], 'only the ACKed original guest record is cleaned after Resume');
    assert.equal(transfers.length, 2, 'Resume emits exactly one additional transfer request');
    assert.deepEqual(transfers[0].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), ['guest-original'], 'the original consent snapshot is uploaded first');
    assert.deepEqual(transfers[1].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), ['guest-original'], 'Resume does not silently include the later guest edit');
    assert.equal(await page.getByText('Could not finish this move', { exact: true }).count(), 0, 'the stale interruption receipt is not left visible after successful Resume');
    assert.equal(api.filter((entry) => entry.path === '/api/account/sync').length >= 2, true, 'both transfer requests passed through the intercepted public sync route');
  }, {
    guestTasks: [original],
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      transfers.push(request);
      transferCalls += 1;
      if (transferCalls === 1) return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
      return syncSuccess(request);
    },
  });
});

test('ending an unfinished multi-batch move keeps unacknowledged records and permits a fresh transfer without reload', async () => {
  // A zero-ACK interruption is the boundary case for re-offering the still-local
  // guest data. Keep it in this provider-flow test so it shares the same UI and
  // transport isolation as the partial-ACK recovery below.
  const zeroAckTransfers = [];
  await withPage(async ({ page }) => {
    let dialog = await transferDialog(page);
    await dialog.getByRole('button', { name: /Move/, exact: false }).click();
    await dialog.getByRole('button', { name: 'Try again', exact: true }).waitFor();
    const repeatedRejection = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync' && response.status() === 409);
    await dialog.getByRole('button', { name: 'Try again', exact: true }).click();
    await repeatedRejection;
    await dialog.getByRole('button', { name: 'End unfinished move', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(zeroAckTransfers.length, 2, 'ending a zero-ACK move sends no hidden retry');
    const settings = await openProfile(page);
    await settings.getByRole('button', { name: 'Move guest data', exact: true }).waitFor();
    assert.deepEqual(await storedTitles(page), ['Zero ACK guest'], 'a zero-ACK end re-offers the still-local guest data without reload');
  }, {
    guestTasks: [task('zero-ack', 'Zero ACK guest')],
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      zeroAckTransfers.push(request);
      return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
    },
  });

  const guestTasks = Array.from({ length: 101 }, (_, index) => task(`guest-${index + 1}`, `Guest ${index + 1}`));
  const transfers = [];
  let transferCalls = 0;
  await withPage(async ({ page }) => {
    let dialog = await transferDialog(page);
    await dialog.getByRole('button', { name: /Move/, exact: false }).click();
    await dialog.getByRole('button', { name: 'Try again', exact: true }).waitFor();
    const secondRejection = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync' && response.status() === 409);
    await dialog.getByRole('button', { name: 'Try again', exact: true }).click();
    await secondRejection;
    await dialog.getByRole('button', { name: 'End unfinished move', exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'End unfinished move', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await storedTitles(page)).length, 101, 'End performs no hidden cleanup before the user explicitly confirms receipt cleanup');
    assert.equal((await storedTitles(page)).includes('Guest 101'), true, 'the unacknowledged task remains local');

    const settings = await openProfile(page);
    await settings.getByRole('button', { name: 'Move guest data', exact: true }).click();
    dialog = await transferDialog(page);
    await dialog.getByRole('button', { name: 'Finish moving data', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await storedTitles(page), ['Guest 101'], 'explicit cleanup removes only the prior ACKed task subset');

    await settings.getByRole('button', { name: 'Move guest data', exact: true }).click();
    dialog = await transferDialog(page);
    await dialog.getByRole('button', { name: 'Move data', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await storedTitles(page), [], 'a fresh explicit move cleans the remaining unacknowledged record');
    assert.equal(transfers.length, 4, 'ending the first move never causes an extra retry after the explicitly repeated Resume; only the explicit fresh move sends again');
    assert.deepEqual(transfers[0].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), guestTasks.slice(0, 100).map((item) => item.id), 'the acknowledged first batch contains exactly the first 100 task identities');
    assert.deepEqual(transfers[1].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), ['guest-101'], 'the failed second batch contains the unacknowledged task identity');
    assert.deepEqual(transfers[2].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), ['guest-101'], 'the explicit repeated Resume contains the same unacknowledged task identity');
    assert.deepEqual(transfers[3].operations.filter((operation) => operation.entity === 'task').map((operation) => operation.entityId), ['guest-101'], 'the fresh move transfers the retained task identity only');
    assert.notEqual(transfers[3].transferId, transfers[1].transferId, 'the explicit fresh move uses a new transfer identity');
  }, {
    guestTasks,
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      transfers.push(request);
      transferCalls += 1;
      if (transferCalls === 2 || transferCalls === 3) return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
      return syncSuccess(request);
    },
  });
});
