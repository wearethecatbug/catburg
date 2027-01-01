const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const target = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || target.port === '3003' || target.username || target.password || target.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and cannot target :3003.');
}

const account = { id: 'e1b770a6-e2c8-43a0-ae78-cb090b6c9c10', name: 'Undo fixture', email: 'undo@example.test', emailVerified: true };

function task(id, title) {
  return {
    id, title, workspace: 'work', status: 'active', timerMode: 'duration',
    remainingSec: 1500, originalDurationSec: 1500, timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt: '2035-01-01T00:00:00.000Z', updatedAt: '2035-01-01T00:00:00.000Z',
  };
}

function responseFor(request, revision) {
  assert.equal(request.expectedUid, account.id, 'the sync envelope stays bound to the fixture account');
  assert.equal(typeof request.requestId, 'string', 'the sync envelope has an idempotency request id');
  return {
    protocolVersion: 1, requestId: request.requestId, expectedUid: account.id, deviceId: request.deviceId,
    cursor: `cursor-${revision}`,
    acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision })),
    changes: [], conflicts: [], rejected: [],
    ...(request.transferId ? { transferId: request.transferId } : {}),
  };
}

async function withAccountPage(run, seed, handleSync, { deferGuestTransfer = false, observePage, language = 'en', addTaskName = 'Add task', contextOptions } = {}) {
  const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true }
    : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', ...contextOptions });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const calls = [];
  const acknowledgements = [];
  const failures = [];
  const pageErrors = [];
  let revision = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => failures.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) await route.abort('blockedbyclient');
    else await route.continue();
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/account/current') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        account,
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: account.emailVerified === true },
      }) });
      return;
    }
    if (path === '/api/account/sync') {
      const body = request.postDataJSON();
      calls.push(body);
      revision += 1;
      const response = responseFor(body, revision);
      if (handleSync && await handleSync({ route, request: body, response, revision })) return;
      acknowledgements.push({ request: body, response });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  const guestTasks = Array.isArray(seed) ? seed : [seed];
  await page.addInitScript(({ snapshot, language }) => {
    localStorage.setItem('timetag-language', language);
    localStorage.setItem('timetag-tasks', JSON.stringify(snapshot));
  }, { snapshot: { formatVersion: 2, tasks: guestTasks, reminders: [], todos: [] }, language });
  try {
    await observePage?.(page);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: addTaskName, exact: true }).waitFor();
    if (guestTasks.length > 0) {
      const transfer = page.locator('dialog[aria-labelledby="timetag-sync-transfer-title"]');
      await transfer.waitFor({ state: 'visible' });
      await transfer.getByRole('button', { name: deferGuestTransfer ? /Later/ : /Move data/, exact: false }).click();
    }
    await run({ page, calls, acknowledgements, browserVersion: browser.version() });
    assert.deepEqual(failures, [], 'the isolated browser has no failed requests');
    assert.deepEqual(pageErrors, [], 'the isolated browser has no page errors');
  } finally {
    await context.close();
    await browser.close();
  }
}

async function deleteFromRow(page, title) {
  const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
  await row.hover();
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
}

async function markDoneFromRow(page, title) {
  const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
  await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
}

async function durableAcknowledgement(page, taskId, operationId, revision) {
  const state = await page.waitForFunction(({ uid, taskId: id, operationId: pendingOperationId, revision: expectedRevision }) => {
    const stored = localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`);
    if (!stored) return false;
    try {
      const durable = JSON.parse(stored);
      return durable.revisions?.[`task:${id}`] === expectedRevision
        && !durable.pending?.some((candidate) => candidate.operationId === pendingOperationId)
        && durable;
    } catch { return false; }
  }, { uid: account.id, taskId, operationId, revision }).then((handle) => handle.jsonValue());
  assert.equal(state.revisions[`task:${taskId}`], revision, 'the matching ACK revision is durably committed before Undo is offered');
  assert.equal(state.pending.some((candidate) => candidate.operationId === operationId), false,
    'the acknowledged original operation is no longer pending before Undo');
  return state;
}

async function waitWithin(promise, message) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), 6_000); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

test('ACKed deletion and ACKed lifecycle update retain a usable Undo with the acknowledged base revision', async (t) => {
  for (const scenario of [
    { name: 'deletion', title: 'ACK delete', mutate: deleteFromRow, expectedKind: 'delete' },
    { name: 'lifecycle change', title: 'ACK lifecycle', mutate: markDoneFromRow, expectedKind: 'upsert' },
  ]) {
    await t.test(scenario.name, async () => {
      const fixture = task(`task-${scenario.expectedKind}`, scenario.title);
      await withAccountPage(async ({ page, calls, acknowledgements }) => {
        const ack = page.waitForResponse((response) => {
          if (new URL(response.url()).pathname !== '/api/account/sync' || response.status() !== 200) return false;
          return response.request().postDataJSON().operations.some((operation) => operation.entity === 'task' && operation.entityId === fixture.id && operation.kind === scenario.expectedKind && (scenario.expectedKind !== 'upsert' || operation.payload?.status === 'done'));
        });
        await scenario.mutate(page, scenario.title);
        await ack;
        const acknowledged = calls.find((candidate) => candidate.operations.some((operation) => operation.entity === 'task' && operation.entityId === fixture.id && operation.kind === scenario.expectedKind && (scenario.expectedKind !== 'upsert' || operation.payload?.status === 'done')));
        assert.ok(acknowledged, 'the original local mutation reached the public sync API before Undo');
        const operation = acknowledged.operations.find((candidate) => candidate.entity === 'task' && candidate.entityId === fixture.id && candidate.kind === scenario.expectedKind);
        assert.ok(operation, 'the original local mutation reached the public sync API before Undo');
        const receipt = acknowledgements.find((candidate) => candidate.request === acknowledged);
        const acknowledgement = receipt?.response.acknowledgements.find((candidate) => candidate.operationId === operation.operationId
          && candidate.entityId === fixture.id);
        assert.ok(acknowledgement, 'the server response ACKs this exact original operation');
        const acknowledgementRevision = acknowledgement.revision;
        await durableAcknowledgement(page, fixture.id, operation.operationId, acknowledgementRevision);
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        await undo.waitFor();
        assert.equal(await undo.isDisabled(), false, 'the ACK-only projection must not invalidate Undo before its window expires');
        const undoAck = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync' && response.status() === 200
          && response.request().postDataJSON().operations.some((candidate) => candidate.entity === 'task' && candidate.entityId === fixture.id && candidate.kind === 'upsert' && candidate.baseRevision === acknowledgementRevision));
        await undo.click();
        await page.getByText(scenario.title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]').getByRole('button', { name: 'Mark as done', exact: true }).waitFor();
        await undoAck;
      }, fixture);
    });
  }
});

test('a running unrelated timer cannot invalidate Undo while the original deletion ACK is held', async () => {
  const original = task('task-held-delete', 'Held ACK delete');
  const unrelated = task('task-running-unrelated', 'Unrelated running timer');
  let releaseHeldAck;
  const release = new Promise((resolve) => { releaseHeldAck = resolve; });
  let held;
  let heldResolved;
  const heldRequest = new Promise((resolve) => { heldResolved = resolve; });
  let releaseResolved;
  const released = new Promise((resolve) => { releaseResolved = resolve; });

  await withAccountPage(async ({ page }) => {
    const unrelatedRow = page.getByText(unrelated.title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await unrelatedRow.getByRole('button', { name: 'Start timer', exact: true }).click();
    await unrelatedRow.getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
    const clock = unrelatedRow.locator('[class*="clock"]');
    const initialClock = await clock.textContent();
    await deleteFromRow(page, original.title);
    held = await waitWithin(heldRequest, 'the original deletion request did not reach the held ACK route');
    const originalOperation = held.request.operations.find((candidate) => candidate.entity === 'task'
      && candidate.entityId === original.id && candidate.kind === 'delete');
    assert.ok(originalOperation, 'the held request contains the original deletion');
    await page.waitForFunction(({ uid, operationId }) => {
      const stored = localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`);
      return Boolean(stored && JSON.parse(stored).pending?.some((candidate) => candidate.operationId === operationId));
    }, { uid: account.id, operationId: originalOperation.operationId });
    await page.waitForFunction(({ title, before }) => {
      const taskTitle = [...document.querySelectorAll('span')].find((element) => element.textContent === title);
      const timerRow = taskTitle?.closest('[data-timer-mode]');
      const clock = timerRow?.querySelector('[class*="clock"]');
      return Boolean(clock?.textContent && clock.textContent !== before);
    }, { title: unrelated.title, before: initialClock });

    releaseHeldAck();
    await waitWithin(released, 'the held deletion ACK was not released');
    const acknowledgement = held.response.acknowledgements.find((ack) => ack.operationId === originalOperation.operationId);
    assert.ok(acknowledgement, 'the delayed response ACKs the exact original deletion');
    await durableAcknowledgement(page, original.id, originalOperation.operationId, acknowledgement.revision);
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor();
    assert.equal(await undo.isDisabled(), false, 'unrelated running-timer ticks do not invalidate Undo');
    const undoAck = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync' && response.status() === 200
      && response.request().postDataJSON().operations.some((candidate) => candidate.entity === 'task' && candidate.entityId === original.id
        && candidate.kind === 'upsert' && candidate.baseRevision === acknowledgement.revision));
    await undo.click();
    await page.getByText(original.title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]')
      .getByRole('button', { name: 'Mark as done', exact: true }).waitFor();
    await undoAck;
    const afterUndoClock = await clock.textContent();
    await unrelatedRow.getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
    await page.waitForFunction(({ title, before }) => {
      const taskTitle = [...document.querySelectorAll('span')].find((element) => element.textContent === title);
      const timerRow = taskTitle?.closest('[data-timer-mode]');
      const timerClock = timerRow?.querySelector('[class*="clock"]');
      return Boolean(timerClock?.textContent && timerClock.textContent !== before);
    }, { title: unrelated.title, before: afterUndoClock });
  }, [original, unrelated], async ({ route, request, response }) => {
    if (!request.operations.some((candidate) => candidate.entity === 'task' && candidate.entityId === original.id && candidate.kind === 'delete')) return false;
    heldResolved({ request, response });
    await waitWithin(release, 'the test did not release the held deletion ACK');
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) });
    releaseResolved();
    return true;
  });
});

test('a ticking timer stays local through an unrelated edit and displays a subsequent peer pause', async (t) => {
  const at = '2035-01-01T00:00:00.000Z';
  const a = { ...task('timer-a', 'Running account timer'), remainingSec: 60, originalDurationSec: 60 };
  const b = task('independent-b', 'Independent account task');
  const errors = [];
  const syncResponses = [];
  let peerPauseReady = false;
  let peerPauseSent;
  const observePage = (page) => {
    page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
    page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
    page.on('requestfailed', (request) => errors.push(`failed: ${request.method()} ${new URL(request.url()).pathname}`));
    page.on('response', (response) => {
      const url = new URL(response.url());
      const label = `${response.request().method()} ${url.pathname}${url.search} ${response.status()}`;
      if (url.origin === target.origin && url.pathname === '/api/account/sync') syncResponses.push(label);
      if (response.status() >= 400) errors.push(`HTTP: ${label}`);
    });
  };
  const isSyncPost = (response) => response.url() === new URL('/api/account/sync', target).href
    && response.request().method() === 'POST' && response.status() === 200;

  try {
    await withAccountPage(async ({ page, calls, acknowledgements }) => {
      const row = (title) => page.locator('[data-timer-mode]').filter({ has: page.getByText(title, { exact: true }) });
      const timer = row(a.title);
      const clock = (text) => timer.locator('[class*="clock"]').and(timer.getByText(text, { exact: true }));
      const independent = row(b.title);
      await page.waitForFunction(({ uid, ids }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
        return ids.every((id) => state?.revisions?.[`task:${id}`] > 0);
      }, { uid: account.id, ids: [a.id, b.id] });
      await page.locator('dialog[aria-labelledby="timetag-sync-transfer-title"]').waitFor({ state: 'hidden' });
      await clock('1:00').waitFor({ state: 'visible' });
      await independent.getByRole('button', { name: `Pin ${b.title}`, exact: true }).waitFor({ state: 'visible' });
      await page.clock.setFixedTime(new Date(at));

      const actAndCheckAck = async (id, fields, action) => {
        const [reply] = await Promise.all([
          page.waitForResponse((response) => isSyncPost(response) && response.request().postDataJSON().operations.some((operation) => (
            operation.entity === 'task' && operation.kind === 'upsert' && operation.entityId === id
            && Object.entries(fields).every(([field, expected]) => operation.payload[field] === expected)
          ))),
          action(),
        ]);
        const { requestId } = reply.request().postDataJSON();
        const receipt = acknowledgements.find((entry) => entry.request.requestId === requestId);
        assert.ok(receipt, 'the action reached the observed account sync route');
        const operation = receipt.request.operations.find((candidate) => candidate.entity === 'task' && candidate.entityId === id && candidate.kind === 'upsert');
        const ack = receipt.response.acknowledgements.find((candidate) => candidate.operationId === operation.operationId && candidate.entityId === id);
        assert.ok(ack, 'the intercepted server ACKs the exact operation');
        await durableAcknowledgement(page, id, operation.operationId, ack.revision);
      };

      await actAndCheckAck(a.id, { timerStatus: 'running', remainingSec: 60 },
        () => timer.getByRole('button', { name: 'Start timer', exact: true }).click());
      await timer.getByRole('button', { name: 'Pause timer', exact: true }).waitFor({ state: 'visible' });
      await clock('1:00').waitFor({ state: 'visible' });
      const from = calls.length;
      await page.clock.setFixedTime(new Date('2035-01-01T00:00:10.000Z'));
      await clock('0:50').waitFor({ state: 'visible' });

      await actAndCheckAck(b.id, { pinned: true, title: b.title },
        () => independent.getByRole('button', { name: `Pin ${b.title}`, exact: true }).click());
      await clock('0:50').waitFor({ state: 'visible' });
      await timer.getByRole('button', { name: 'Pause timer', exact: true }).waitFor({ state: 'visible' });

      const pull = (matches) => Promise.all([
        page.waitForResponse((response) => isSyncPost(response) && response.request().postDataJSON().operations.length === 0
          && matches(response.request().postDataJSON())),
        page.evaluate(() => window.dispatchEvent(new Event('online'))),
      ]).then(([reply]) => reply);
      peerPauseReady = true;
      const peerReply = await pull((request) => request.requestId === peerPauseSent?.requestId);
      const peer = (await peerReply.json()).changes.find((change) => change.entity === 'task' && change.entityId === a.id);
      assert.ok(peer, 'observed a concrete peer task change in the pull response');
      assert.deepEqual([peer.payload.timerStatus, peer.payload.remainingSec], ['paused', 37]);
      await timer.getByText('Paused', { exact: true }).waitFor({ state: 'visible' });
      await timer.getByRole('button', { name: 'Start timer', exact: true }).waitFor({ state: 'visible' });
      await clock('0:37').waitFor({ state: 'visible' });

      await page.clock.setFixedTime(new Date('2035-01-01T00:00:30.000Z'));
      const settled = await pull((request) => request.cursor === peerPauseSent.cursor);
      const settledResponse = await settled.json();
      await page.waitForFunction(({ uid, cursor }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
        return state?.cursor === cursor && state.pending.length === 0;
      }, { uid: account.id, cursor: settledResponse.cursor });
      await timer.getByText('Paused', { exact: true }).waitFor({ state: 'visible' });
      await clock('0:37').waitFor({ state: 'visible' });
      const operations = calls.slice(from).flatMap((request) => request.operations);
      assert.deepEqual(operations.map((operation) => [operation.entity, operation.kind, operation.entityId, operation.payload?.pinned]),
        [['task', 'upsert', b.id, true]], 'the visible tick and peer pause never enqueue an A upsert alongside B');
    }, [a, b], async ({ route, request, response, revision }) => {
      if (!peerPauseReady || peerPauseSent || request.operations.length !== 0) return false;
      const { reminders, ...payload } = a;
      peerPauseSent = { requestId: request.requestId, cursor: response.cursor };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        ...response,
        changes: [{ entity: 'task', entityId: a.id, revision, deleted: false, payload: {
          ...payload, timerStatus: 'paused', remainingSec: 37, updatedAt: '2035-01-01T00:00:10.000Z',
        } }],
      }) });
      return true;
    }, { observePage });
    assert.ok(syncResponses.length > 0, 'diagnostics observed sync responses from navigation through the terminal pull');
    assert.deepEqual([...new Set(syncResponses)], ['POST /api/account/sync 200']);
    assert.deepEqual(errors, [], 'no console, page, request or HTTP errors in the isolated scenario');
  } finally {
    t.diagnostic(`Sync responses (${syncResponses.length}): ${JSON.stringify(syncResponses)}`);
    t.diagnostic(`Console, page, request and HTTP errors (${errors.length}): ${JSON.stringify(errors)}`);
  }
});

test('an expired account Pomodoro projects a paused break and replays the durable phase command after reload', async (t) => {
  const a = {
    ...task('projected-pomodoro', 'Account Pomodoro'),
    timerMode: 'pomodoro', timerStatus: 'running', remainingSec: 10, originalDurationSec: 60,
    lastTimerUpdateAt: '2035-01-01T00:00:00.000Z',
    pomodoro: {
      cycles: 2, currentCycle: 0, isBreak: false, workDurationMin: 1, shortBreakMin: 2, longBreakMin: 3,
      autoStartBreakAfterFocus: false, autoStartFocusAfterBreak: false,
    },
  };
  const b = task('projected-pin', 'Account task to pin');
  const syncUrl = new URL('/api/account/sync', target).href;
  const storageKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const observed = [];
  const syncResponses = [];
  const errors = [];
  const unavailableConsole = [];
  let projectionRevision;
  let failedRequest;
  let releaseFailure;
  const holdFailure = new Promise((resolve) => { releaseFailure = resolve; });
  const isSyncPost = (response) => response.url() === syncUrl && response.request().method() === 'POST';
  const observePage = async (page) => {
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const location = message.location().url;
      if (location === syncUrl && /^Failed to load resource: the server responded with a status of 503 \(Service Unavailable\)$/.test(message.text())) {
        unavailableConsole.push(message.text());
      } else {
        errors.push(`console: ${message.text()} (${location})`);
      }
    });
    page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
    page.on('requestfailed', (request) => errors.push(`failed: ${request.method()} ${new URL(request.url()).pathname}`));
    page.on('response', (response) => {
      const url = new URL(response.url());
      const label = `${response.request().method()} ${url.pathname}${url.search} ${response.status()}`;
      if (isSyncPost(response)) syncResponses.push(label);
      if (response.status() >= 400 && !(isSyncPost(response) && response.status() === 503
        && response.request().postDataJSON().requestId === failedRequest?.requestId)) errors.push(`HTTP: ${label}`);
    });
    await page.clock.setFixedTime(new Date('2035-01-01T00:00:12.000Z'));
  };

  try {
    // With an empty guest fixture, bootstrap can create the phase while the sync response is held.
    await withAccountPage(async ({ page, acknowledgements }) => {
      try {
        const row = (title) => page.locator('[data-timer-mode]').filter({ has: page.getByText(title, { exact: true }) });
        const timer = row(a.title);
        const pin = row(b.title).getByRole('button', { name: `Pin ${b.title}`, exact: true });
        const paused = timer.getByRole('button', { name: 'Start timer', exact: true });
        const breakClock = timer.locator('[class*="clock"]').and(timer.getByText('02:00', { exact: true }));
        const breakLabel = timer.getByText('Break 1/2', { exact: true });
        await paused.waitFor({ state: 'visible' });
        await breakClock.waitFor({ state: 'visible' });
        await breakLabel.waitFor({ state: 'visible' });
        assert.ok(projectionRevision > 0, 'the running work phase came from an observed account sync response');
        await pin.click();
        await row(b.title).getByRole('button', { name: `Unpin ${b.title}`, exact: true }).waitFor({ state: 'visible' });

        const queued = await page.waitForFunction(({ key, id }) => {
          const state = JSON.parse(localStorage.getItem(key));
          const operations = state?.pending?.filter((operation) => operation.entityId === id);
          return operations?.length ? operations : false;
        }, { key: storageKey, id: a.id }).then((handle) => handle.jsonValue()).catch((error) => {
          if (error.name !== 'TimeoutError') throw error;
          assert.fail('Pin was applied while the visible paused break had no durable phase command');
        });
        assert.equal(queued.length, 1, 'the outbox has one logical phase command');
        const [phase] = queued;
        assert.equal(typeof phase.operationId, 'string');
        assert.ok(phase.operationId.length > 0);
        assert.equal(phase.baseRevision, projectionRevision, 'the command updates the projected work-phase revision');
        assert.deepEqual([phase.entity, phase.kind, phase.entityId], ['task', 'upsert', a.id]);
        const { id, title, timerMode, timerStatus, remainingSec, originalDurationSec, lastTimerUpdateAt, pomodoro } = phase.payload;
        assert.deepEqual({ id, title, timerMode, timerStatus, remainingSec, originalDurationSec, lastTimerUpdateAt, pomodoro }, {
          id: a.id, title: a.title, timerMode: 'pomodoro', timerStatus: 'paused', remainingSec: 120,
          originalDurationSec: 120, lastTimerUpdateAt: undefined, pomodoro: { ...a.pomodoro, isBreak: true, currentCycle: 1 },
        });

        const unavailable = page.waitForResponse((response) => isSyncPost(response) && response.status() === 503
          && response.request().postDataJSON().requestId === failedRequest?.requestId);
        releaseFailure();
        await (await unavailable).finished();
        const afterFailure = await page.evaluate(({ key, id }) => {
          const state = JSON.parse(localStorage.getItem(key));
          return state?.pending?.filter((operation) => operation.entityId === id);
        }, { key: storageKey, id: a.id });
        assert.deepEqual(afterFailure, [phase], 'the same phase command is durable after the failed response');

        const [reply] = await Promise.all([
          page.waitForResponse((response) => isSyncPost(response) && response.status() === 200
            && response.request().postDataJSON().operations.some((operation) => operation.entityId === a.id)),
          page.reload({ waitUntil: 'domcontentloaded' }),
        ]);
        const retry = reply.request().postDataJSON();
        assert.ok(failedRequest, 'the first phase attempt reached the unavailable transport');
        assert.deepEqual(failedRequest.operations.filter((operation) => operation.entityId === a.id), [phase]);
        assert.deepEqual(retry.operations.filter((operation) => operation.entityId === a.id), [phase],
          'reload reuses the durable operation ID and entire payload');
        const ack = (await reply.json()).acknowledgements.find((entry) => entry.operationId === phase.operationId);
        assert.ok(ack, 'the retried phase command was acknowledged');
        await durableAcknowledgement(page, a.id, phase.operationId, ack.revision);

        await page.waitForFunction(({ key, id, revision }) => {
          const state = JSON.parse(localStorage.getItem(key));
          return state?.revisions?.[`task:${id}`] > revision && state.pending.length === 0;
        }, { key: storageKey, id: b.id, revision: projectionRevision });
        const bOps = acknowledgements.flatMap(({ request }) => request.operations).filter((operation) => operation.entityId === b.id);
        assert.deepEqual(bOps.map((op) => [op.entity, op.kind, op.payload?.id, op.payload?.title, op.payload?.pinned]),
          [['task', 'upsert', b.id, b.title, true]], 'the independent Pin is acknowledged once');
        assert.deepEqual(observed.flatMap(({ operations }) => operations).filter((operation) => operation.entityId === a.id),
          [phase, phase], 'A has one logical command across both attempts');
        await paused.waitFor({ state: 'visible' });
        await breakClock.waitFor({ state: 'visible' });
        await breakLabel.waitFor({ state: 'visible' });
      } finally {
        releaseFailure();
      }
    }, [], async ({ route, request, response, revision }) => {
      observed.push(request);
      if (!projectionRevision && request.operations.length === 0) {
        projectionRevision = revision;
        const changes = [a, b].map(({ reminders, ...payload }) => ({
          entity: 'task', entityId: payload.id, revision, deleted: false, payload,
        }));
        await route.fulfill({ status: 200, json: { ...response, changes } });
        return true;
      }
      if (!failedRequest && request.operations.some((operation) => operation.entityId === a.id)) {
        failedRequest = request;
        await holdFailure;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
      return false;
    }, { observePage });
    assert.equal(syncResponses.filter((label) => label === 'POST /api/account/sync 503').length, 1);
    assert.ok(unavailableConsole.length <= 1, 'the intentional 503 causes at most one matching browser resource error');
    assert.deepEqual(errors, [], 'no unexpected console, page, request or HTTP errors');
  } finally {
    const operations = observed.map(({ operations: entries }) => entries.map(({ entityId, kind, payload }) => ({
      entityId, kind, timerStatus: payload?.timerStatus, pinned: payload?.pinned,
    })));
    t.diagnostic(`Account sync operations: ${JSON.stringify(operations)}`);
    t.diagnostic(`Sync responses: ${JSON.stringify(syncResponses)}`);
    t.diagnostic(`Intentional resource errors (${unavailableConsole.length}); unexpected errors: ${JSON.stringify(errors)}`);
  }
});

async function observeCompactRetryDock(page, dock, status) {
  const tools = page.getByRole('navigation', { name: dock.name, exact: true });
  const more = tools.getByRole('button', { name: dock.more, exact: true });
  const sheet = page.getByRole('dialog', { name: dock.more, exact: true });
  await tools.getByRole('button', { name: dock.sort }).focus();
  await page.keyboard.press('Tab');
  const { keyboardFocused, paintedOutline, ring } = await more.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    const width = parseFloat(style.outlineWidth);
    const outward = Math.max(0, width + parseFloat(style.outlineOffset));
    return {
      keyboardFocused: document.activeElement === button && button.matches(':focus-visible'),
      paintedOutline: width > 0 && !['none', 'hidden'].includes(style.outlineStyle)
        && !['transparent', 'rgba(0, 0, 0, 0)'].includes(style.outlineColor),
      ring: { left: bounds.left - outward, top: bounds.top - outward, right: bounds.right + outward, bottom: bounds.bottom + outward },
    };
  });
  const notice = await status.boundingBox();
  assert.ok(notice, 'the sync status is still rendered when the dock button has keyboard focus');
  const ringClearOfStatus = ring.right <= notice.x || ring.left >= notice.x + notice.width
    || ring.bottom <= notice.y || ring.top >= notice.y + notice.height;
  const bounds = await more.boundingBox();
  assert.ok(bounds, 'the compact More control is rendered');
  assert.equal(await sheet.isVisible(), false, 'the compact actions sheet starts closed');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  const pointerOpenedSheet = await sheet.waitFor({ state: 'visible', timeout: 1_500 }).then(() => true, (error) => {
    if (error.name !== 'TimeoutError') throw error;
    return false;
  });
  if (pointerOpenedSheet) {
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
  }
  return { keyboardFocused, paintedOutline, ringClearOfStatus, pointerOpenedSheet };
}

test('a signed-in deadline edit shows localized sync recovery until its automatic retry is acknowledged', async (t) => {
  const syncUrl = new URL('/api/account/sync', target).href;
  const storageKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const targetAt = '2035-01-01T00:20:00.000Z';
  const scenarios = [
    {
      language: 'en', locale: 'en-US', width: 1280, title: 'Account deadline',
      addTask: 'Add task', options: 'Task options', edit: 'Edit deadline', date: 'Deadline date and time',
      dateInput: '2035-01-01T00:20:00', save: 'Save', retry: 'Sync retry',
      recoveryText: /changes.*waiting.*sync.*retrying automatically/i,
      storageWarning: /Changes could not be saved/,
    },
    {
      language: 'ru', locale: 'ru-RU', width: 390, title: 'Задача со сроком',
      addTask: 'Добавить задачу', options: 'Действия с задачей', edit: 'Изменить срок', date: 'Дата и время',
      dateInput: '01.01.2035 00:20:00', save: 'Сохранить', retry: 'Повтор синхронизации',
      recoveryText: /изменения.*ждут.*синхронизации.*повторим автоматически/i,
      storageWarning: /Не удалось сохранить изменения/,
      dock: { name: 'Инструменты задач', sort: /^Сортировка:/, more: 'Ещё' },
    },
  ];
  scenarios.push(
    { ...scenarios[0], emptyRefresh: { saveWhileHeld: true, timing: 'during the held empty foreground refresh' } },
    { ...scenarios[0], emptyRefresh: { saveWhileHeld: false, timing: 'after the empty foreground refresh returns 503' } },
  );

  for (const scenario of scenarios) {
    const timing = scenario.emptyRefresh ? ` with an edit queued ${scenario.emptyRefresh.timing}` : '';
    await t.test(`${scenario.locale} at ${scenario.width}px${timing}`, async (t) => {
      const fixture = {
        ...task(`sync-retry-${scenario.language}`, scenario.title),
        timerMode: 'deadline', remainingSec: 600, originalDurationSec: 600,
        targetAt: '2035-01-01T00:10:00.000Z',
      };
      const expectedFailure = { code: 'UNAVAILABLE', retryable: true };
      const errors = [];
      const responses = [];
      const attempts = [];
      const checkpoints = [];
      let dockObservation;
      let recoveryObservation;
      let resourceErrors = 0;
      let bootRevision;
      let rejectedRequest;
      let refreshArmed = false;
      let refreshReached;
      let releaseRefresh;
      let retryReached;
      let releaseRetry;
      let retryRequest;
      const heldRefresh = new Promise((resolve) => { refreshReached = resolve; });
      const refreshRelease = new Promise((resolve) => { releaseRefresh = resolve; });
      const heldRetry = new Promise((resolve) => { retryReached = resolve; });
      const retryRelease = new Promise((resolve) => { releaseRetry = resolve; });
      const isSyncPost = (response) => response.url() === syncUrl && response.request().method() === 'POST';

      const observePage = async (page) => {
        page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
        page.on('requestfailed', (request) => errors.push(`failed: ${request.method()} ${request.url()} ${request.failure()?.errorText}`));
        page.on('console', (message) => {
          if (message.type() !== 'error') return;
          if (message.location().url === syncUrl
            && message.text() === 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)') {
            resourceErrors++;
          } else {
            errors.push(`console: ${message.text()} (${message.location().url})`);
          }
        });
        page.on('response', (response) => {
          const url = new URL(response.url());
          const label = `${response.request().method()} ${url.pathname}${url.search} ${response.status()}`;
          if (url.pathname.startsWith('/api/')) responses.push(label);
          if (response.status() >= 400 && !(isSyncPost(response) && response.status() === 503
            && response.request().postDataJSON().requestId === rejectedRequest?.requestId)) {
            errors.push(`HTTP: ${label}`);
          }
        });
        await page.route('**/*', (route) => new URL(route.request().url()).origin === target.origin
          ? route.fallback() : route.abort('blockedbyclient'));
        await page.clock.setFixedTime(new Date('2035-01-01T00:00:00.000Z'));
      };

      try {
        await withAccountPage(async ({ page, calls, acknowledgements, browserVersion }) => {
          checkpoints.push(`Chrome ${browserVersion}`);
          const composer = page.getByRole('textbox', { name: scenario.addTask, exact: true });
          const row = page.locator('[data-timer-mode="deadline"]').filter({ has: page.getByText(fixture.title, { exact: true }) });
          const status = page.getByRole('status', { name: scenario.retry, exact: true });
          const recoveryStatus = status.filter({ hasText: scenario.recoveryText });
          const editor = page.getByRole('dialog', { name: scenario.edit, exact: true });
          const syncDialogs = page.locator('dialog[open][aria-labelledby="timetag-sync-transfer-title"], dialog[open][aria-labelledby="timetag-sync-conflicts-title"]');
          const clock = (text) => row.getByText(text, { exact: true });
          const readPending = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.pending, storageKey);
          const assertOrdinaryAccountSurface = async () => {
            assert.equal(await syncDialogs.count(), 0, 'transfer and conflict dialogs stay closed during the ordinary edit');
            assert.equal(await page.getByRole('alert').filter({ hasText: scenario.storageWarning }).count(), 0,
              'healthy storage does not show the separate local save alert');
          };

          try {
            await clock('10:00').waitFor({ state: 'visible' });
            assert.ok(bootRevision > 0, 'the existing deadline came from an observed signed-in pull');
            assert.deepEqual(await readPending(), [], 'the account starts with a healthy empty queue');
            await assertOrdinaryAccountSurface();
            assert.equal(await status.count(), 0, 'healthy sync starts without a retry status');
            await row.getByRole('button', { name: scenario.options, exact: true }).click();
            const editMenuItem = page.getByRole('menuitem', { name: scenario.edit, exact: true });
            const editSheetButton = page.getByRole('dialog').getByRole('button', { name: scenario.edit, exact: true });
            await editMenuItem.or(editSheetButton).click();
            await editor.getByRole('textbox', { name: scenario.date, exact: true }).fill(scenario.dateInput);

            const save = editor.getByRole('button', { name: scenario.save, exact: true });
            const waitForUnavailable = () => page.waitForResponse((response) => isSyncPost(response) && response.status() === 503
              && response.request().postDataJSON().requestId === rejectedRequest?.requestId);
            let queuedDuringRefresh;
            let refreshStart;
            if (scenario.emptyRefresh) {
              const { saveWhileHeld } = scenario.emptyRefresh;
              const failRefresh = async () => {
                const unavailable = waitForUnavailable();
                releaseRefresh();
                assert.deepEqual(await (await unavailable).json(), expectedFailure);
              };
              refreshStart = calls.length;
              refreshArmed = true;
              assert.deepEqual(await page.evaluate(() => [document.visibilityState, navigator.onLine]), ['visible', true]);
              await page.evaluate(() => window.dispatchEvent(new Event('online')));
              const refresh = await waitWithin(heldRefresh, 'the foreground refresh did not reach the held sync route');
              assert.equal(refresh.transferId, undefined, 'the foreground refresh is an ordinary account pull');
              assert.deepEqual(refresh.operations, [], 'the foreground refresh begins with an empty operation batch');
              if (!saveWhileHeld) {
                await failRefresh();
                assert.deepEqual(await readPending(), [], 'the 503 arrives before any local edit is queued');
                assert.equal(await status.count(), 0, 'no pending edit means no retry notice for unsynced changes');
              }
              await save.click();
              await editor.waitFor({ state: 'hidden' });
              await clock('20:00').waitFor({ state: 'visible' });
              const pending = await page.waitForFunction(({ key, id, target }) => {
                const state = JSON.parse(localStorage.getItem(key));
                return state?.pending?.find((candidate) => candidate.entity === 'task' && candidate.entityId === id
                  && candidate.kind === 'upsert' && candidate.payload?.targetAt === target);
              }, { key: storageKey, id: fixture.id, target: targetAt });
              queuedDuringRefresh = await pending.jsonValue();
              assert.deepEqual(calls.slice(refreshStart), [refresh], 'saving the edit cannot bypass the in-flight pull or the ensuing backoff');
              if (saveWhileHeld) {
                assert.equal(await status.count(), 0, 'a healthy request still in flight has no retry status');
                checkpoints.push('the edit became durable after the empty pull started and before its 503');
                await failRefresh();
              } else {
                checkpoints.push('the 503 arrived with an empty queue, then the edit became durable before retry');
              }
            } else {
              const [unavailable] = await Promise.all([waitForUnavailable(), save.click()]);
              assert.deepEqual(await unavailable.json(), expectedFailure);
            }
            await editor.waitFor({ state: 'hidden' });
            await clock('20:00').waitFor({ state: 'visible' });
            if (!scenario.emptyRefresh) {
              assert.equal(attempts[0].operations.length, 1, 'the rejected request carries exactly the ordinary edit');
            }
            const operation = queuedDuringRefresh ?? attempts[0].operations[0];
            assert.deepEqual([operation.entity, operation.entityId, operation.kind, operation.baseRevision, operation.payload?.targetAt],
              ['task', fixture.id, 'upsert', bootRevision, targetAt]);
            assert.equal(typeof operation.operationId, 'string');
            assert.ok(operation.operationId.length, 'the pending edit has an operation ID');
            assert.deepEqual(await readPending(), [operation], '503 leaves the edited deadline durably pending');
            await assertOrdinaryAccountSurface();
            assert.equal(responses.filter((label) => label === 'POST /api/account/sync 503').length, 1);
            assert.deepEqual(errors, [], 'the 503 is the only error when recovery becomes observable');
            checkpoints.push('the exact POST returned 503, the edited countdown is visible, and its operation is durable');
            let visibleDuringBackoff;
            if (scenario.emptyRefresh) {
              // Keep the connected history running through ACK even if the status is missing.
              visibleDuringBackoff = await recoveryStatus.waitFor({ state: 'visible', timeout: 4_000 })
                .then(() => !retryRequest, (error) => {
                  if (error.name !== 'TimeoutError') throw error;
                  return false;
                });
            } else {
              await assert.doesNotReject(status.waitFor({ state: 'visible', timeout: 4_000 }),
                `the 503 exposes a visible “${scenario.retry}” status in the main app`);
              await recoveryStatus.waitFor({ state: 'visible' });
            }

            const retry = await waitWithin(heldRetry, 'the automatic retry did not reach the held sync route');
            assert.deepEqual(retry.operations, [operation], 'the automatic retry resends the same operation ID and edit');
            assert.equal(acknowledgements.flatMap(({ request }) => request.operations).length, 0, 'the retry response is still held');
            const visibleDuringRetry = await recoveryStatus.isVisible();
            if (scenario.emptyRefresh) {
              assert.deepEqual(calls.slice(refreshStart), [rejectedRequest, retry], 'only the automatic retry starts after the empty pull fails');
              recoveryObservation = { visibleDuringBackoff, visibleDuringRetry };
              checkpoints.push(`empty-pull retry status: ${JSON.stringify(recoveryObservation)}`);
            } else {
              assert.equal(await status.isVisible(), true, 'recovery stays visible until the retry is acknowledged');
              assert.equal(visibleDuringRetry, true, 'localized retry copy remains visible');
              const bounds = await status.boundingBox();
              assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= scenario.width
                && bounds.y >= 0 && bounds.y + bounds.height <= 800, 'retry status fits inside the viewport');
            }
            assert.equal(await composer.isEnabled(), true, 'the task composer remains usable during recovery');
            assert.equal(await clock('20:00').isVisible(), true, 'the edited deadline remains visible while retry is held');
            assert.deepEqual(await readPending(), [operation], 'the same edit stays queued while the response is held');
            await assertOrdinaryAccountSurface();
            checkpoints.push('held retry carries the original operation and the edit is still pending');
            if (scenario.dock) {
              dockObservation = await observeCompactRetryDock(page, scenario.dock, status);
              checkpoints.push(`compact dock during held retry: ${JSON.stringify(dockObservation)}`);
            }

            const [success] = await Promise.all([
              page.waitForResponse((response) => isSyncPost(response) && response.status() === 200
                && response.request().postDataJSON().requestId === retry.requestId),
              releaseRetry(),
            ]);
            const ack = await success.json();
            assert.deepEqual(ack.acknowledgements.map(({ operationId, entityId }) => [operationId, entityId]),
              [[operation.operationId, fixture.id]], 'the 200 acknowledges the one edited operation');
            await page.waitForFunction(({ key, cursor }) => {
              const state = JSON.parse(localStorage.getItem(key));
              return state?.cursor === cursor && state.pending.length === 0;
            }, { key: storageKey, cursor: ack.cursor });
            await status.waitFor({ state: 'hidden' });
            assert.equal(await page.getByText(scenario.recoveryText).isVisible(), false, 'the recovery message clears with the queue');
            assert.equal(await clock('20:00').isVisible(), true, 'the edited deadline remains visible after ACK');
            await assertOrdinaryAccountSurface();
            if (scenario.emptyRefresh) {
              const [nextPull] = await Promise.all([
                page.waitForResponse((response) => isSyncPost(response) && response.status() === 200
                  && response.request().postDataJSON().requestId !== retry.requestId),
                page.evaluate(() => window.dispatchEvent(new Event('online'))),
              ]);
              assert.deepEqual(nextPull.request().postDataJSON().operations, [], 'the first foreground pull after ACK never resends the edit');
              assert.deepEqual(attempts.flatMap(({ operations }) => operations), [operation],
                'the empty pull contained no edit, and only the automatic retry submitted the queued operation');
            } else {
              assert.deepEqual(attempts.flatMap(({ operations }) => operations), [operation, operation],
                'there is one rejected attempt and one automatic retry for this edit');
            }
            assert.deepEqual(acknowledgements.flatMap(({ request }) => request.operations), [operation],
              'the fixture accepts the edit once');
            checkpoints.push('matching 200 drained the queue and cleared the retry status while retaining the edit');
          } finally {
            releaseRefresh();
            releaseRetry();
          }
        }, [], async ({ route, request, response, revision }) => {
          assert.equal(route.request().url(), syncUrl, 'the fixture handles the exact public sync path without a query');
          assert.equal(route.request().method(), 'POST');
          if (request.operations.length === 0) {
            if (bootRevision) {
              if (!refreshArmed || rejectedRequest) return false;
              rejectedRequest = request;
              refreshReached(request);
              await refreshRelease;
              await route.fulfill({ status: 503, json: expectedFailure });
              return true;
            }
            bootRevision = revision;
            const { reminders, ...payload } = fixture;
            await route.fulfill({ status: 200, json: {
              ...response, changes: [{ entity: 'task', entityId: fixture.id, revision, deleted: false, payload }],
            } });
            return true;
          }
          attempts.push(request);
          if (!scenario.emptyRefresh && attempts.length === 1) {
            rejectedRequest = request;
            await route.fulfill({ status: 503, json: expectedFailure });
            return true;
          }
          if (attempts.length === (scenario.emptyRefresh ? 1 : 2)) {
            retryRequest = request;
            retryReached(request);
            await retryRelease;
          }
          return false;
        }, {
          observePage, language: scenario.language, addTaskName: scenario.addTask,
          contextOptions: { viewport: { width: scenario.width, height: 800 }, locale: scenario.locale, timezoneId: 'UTC', serviceWorkers: 'block' },
        });
        assert.equal(responses.filter((label) => label === 'POST /api/account/sync 503').length, 1,
          'the only expected HTTP error is this scenario’s one controlled sync 503');
        assert.ok(resourceErrors <= 1, 'the controlled 503 allows at most one matching Chrome resource error');
        assert.deepEqual(errors, [], 'no unexpected console, page, request or HTTP errors');
        if (scenario.emptyRefresh) {
          assert.deepEqual(recoveryObservation, { visibleDuringBackoff: true, visibleDuringRetry: true },
            'the named recovery status appears in backoff and remains visible during the held retry of an edit queued behind an empty pull');
        }
        if (scenario.dock) {
          assert.deepEqual(dockObservation, {
            keyboardFocused: true, paintedOutline: true, ringClearOfStatus: true, pointerOpenedSheet: true,
          }, 'the compact More control has an unobscured keyboard focus ring and opens its sheet on a real pointer click while retry is held');
        }
      } finally {
        t.diagnostic(`Reached: ${JSON.stringify(checkpoints)}`);
        t.diagnostic(`API responses: ${JSON.stringify(responses)}`);
        t.diagnostic(`Mutation attempts: ${JSON.stringify(attempts.map(({ requestId, operations }) => ({
          requestId, operations: operations.map(({ operationId, entity, entityId, kind, baseRevision, payload }) => ({
            operationId, entity, entityId, kind, baseRevision, targetAt: payload?.targetAt,
          })),
        })))}`);
        t.diagnostic(`Expected 503 console resource errors: ${resourceErrors}; unexpected diagnostics: ${JSON.stringify(errors)}`);
      }
    });
  }
});

test('a signed-in account describes guest-only backup scope and account-wide manual ordering', async () => {
  const guestOnlyTask = task('guest-only-backup-task', 'Guest-only backup task');
  const accountTasks = [
    task('account-backup-task-a', 'Account task excluded from guest backup'),
    task('account-backup-task-b', 'Second account task for local ordering'),
  ];
  const orderIds = [];
  let orderRevision = 0;
  await withAccountPage(async ({ page }) => {
    const composer = page.getByRole('textbox', { name: 'Add task', exact: true });
    for (const entry of accountTasks) {
      await composer.fill(entry.title);
      await composer.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      await page.getByText(entry.title, { exact: true }).waitFor();
    }
    assert.equal(await page.getByText(guestOnlyTask.title, { exact: true }).count(), 0,
      'Later opens the account projection without displaying the retained guest task as an account task');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('section#timetag-settings-panel[aria-label="Settings"]');
    await settings.waitFor({ state: 'visible' });
    await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
      .getByRole('button', { name: 'Data & backup', exact: true }).click();
    await settings.getByRole('tab', { name: 'Backup', exact: true }).click();
    const backup = settings.getByRole('tabpanel', { name: 'Backup', exact: true });
    const backupDisclosure = await backup.innerText();
    assert.match(backupDisclosure,
      /Account data is not included in portable files\. A file contains only the separate local guest copy, device settings, and sounds in this browser\./,
      'before download, Backup says that this retained guest copy excludes account data');

    const download = backup.getByRole('button', { name: 'Download TimeTag backup (.json)', exact: true });
    assert.equal(await download.isDisabled(), false,
      'a retained guest copy always offers an available portable backup download');
    const pendingDownload = page.waitForEvent('download');
    await download.click();
    const stream = await (await pendingDownload).createReadStream();
    assert.ok(stream, 'an enabled guest backup produces a readable local download');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const exported = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.deepEqual(exported.planner.tasks.tasks.map((entry) => entry.id), [guestOnlyTask.id],
      'a portable guest backup retains exactly the deferred guest task and no account task');

    await settings.getByRole('tab', { name: 'Sync', exact: true }).click();
    assert.doesNotMatch(await settings.getByRole('tabpanel', { name: 'Sync', exact: true }).innerText(), /on this device only/i,
      'a signed-in account is not presented as account-wide device-only storage');
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();

    const sort = page.getByRole('button', { name: /^Sort(?: tasks)?:/ });
    await sort.click();
    const sortMenu = page.getByRole('menu');
    await sortMenu.waitFor();
    await sortMenu.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    await sort.click();
    await sortMenu.waitFor();
    await sortMenu.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();
    await assert.doesNotReject(page.getByText(/(?=.*(?:manual order|my order))(?=.*(?:sync|across))(?=.*(?:account|devices))/i).waitFor(),
      'the account-visible manual-order editor explains that its order syncs across devices for the account');
  }, guestOnlyTask, ({ request, response, route }) => {
    for (const operation of request.operations) {
      if (operation.entity === 'task' && operation.kind === 'upsert' && !orderIds.includes(operation.entityId)) {
        orderIds.unshift(operation.entityId);
        orderRevision += 1;
      }
    }
    if (route.request().headers()['x-timetag-task-order'] === '1') {
      response.taskOrder = { version: 1, page: { revision: orderRevision, initialized: false, ids: [...orderIds], nextOffset: null } };
    }
    return false;
  }, { deferGuestTransfer: true });
});

const interactionTime = '2035-01-01T01:00:00.000Z';

async function withInteractionPage(t, tasks, run) {
  const syncUrl = new URL('/api/account/sync', target).href;
  const accounts = new Map([[account.id, new Map()]]);
  let current = account;
  let revision = 0;
  let expireCursor = false;
  let holdAck;
  let nextPull;
  const operations = [];
  const acknowledgedOperations = new Map();
  const diagnostics = [];
  const errors = [];
  let expiredResponses = 0;
  const put = (records, entry, entity = 'task', recordRevision = ++revision) => {
    const { reminders, ...payload } = entry;
    const record = { entity, entityId: entry.id, revision: recordRevision, deleted: false, payload };
    records.set(`${entity}:${entry.id}`, record);
    return record;
  };
  for (const entry of tasks) put(accounts.get(account.id), entry);

  const observePage = async (page) => {
    await page.clock.setFixedTime(new Date(interactionTime));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (expireCursor && message.location().url === syncUrl
        && /^Failed to load resource: the server responded with a status of 409 \(Conflict\)$/.test(message.text())) {
        expiredResponses++;
      } else errors.push(`console: ${message.text()}`);
    });
    page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
    page.on('requestfailed', (request) => errors.push(`failed: ${request.method()} ${new URL(request.url()).pathname}`));
    page.on('response', (response) => {
      const url = new URL(response.url());
      const label = `${response.request().method()} ${url.pathname}${url.search} ${response.status()}`;
      if (url.pathname === '/api/account/sync' || url.pathname === '/api/account/current') diagnostics.push(label);
      if (response.status() >= 400 && !(expireCursor && response.url() === syncUrl
        && response.request().method() === 'POST' && response.status() === 409)) errors.push(`HTTP: ${label}`);
    });
    await page.route('**/*', (route) => new URL(route.request().url()).origin === target.origin
      ? route.fallback() : route.abort('blockedbyclient'));
    await page.route(new URL('/api/account/current', target).href, async (route) => {
      assert.equal(route.request().method(), 'GET');
      await route.fulfill({ json: {
        account: current,
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: true },
      } });
    });
    await page.route(syncUrl, async (route) => {
      assert.equal(route.request().method(), 'POST');
      const request = route.request().postDataJSON();
      const records = accounts.get(request.expectedUid);
      assert.ok(records, 'every request belongs to one of the synthetic accounts');
      const { requestId, expectedUid, deviceId, cursor } = request;
      let changes = cursor === null ? [...records.values()] : [];
      if (nextPull && expectedUid === current.id && request.operations.length === 0 && cursor !== null) {
        const respond = nextPull;
        nextPull = undefined;
        if (respond.expire) {
          await route.fulfill({ status: 409, json: { code: 'RESYNC_REQUIRED', retryable: false } });
          return;
        }
        changes = respond.changes;
      }
      const acknowledgements = request.operations.map((operation) => {
        assert.equal(expectedUid, current.id, 'only the current account receives task mutations');
        assert.ok(['task', 'todo', 'reminder'].includes(operation.entity), 'the fixture handles only its task, To-do and reminder scenarios');
        const prior = acknowledgedOperations.get(operation.operationId);
        if (prior) {
          assert.deepEqual({ expectedUid, deviceId, operation }, prior.command,
            'an idempotent retry has the same account, device and operation');
          return prior.acknowledgement;
        }
        const operationRevision = ++revision;
        operations.push(operation);
        if (operation.kind === 'upsert') put(records, operation.payload, operation.entity, operationRevision);
        else {
          assert.equal(operation.kind, 'delete');
          records.delete(`${operation.entity}:${operation.entityId}`);
        }
        const acknowledgement = { operationId: operation.operationId, entityId: operation.entityId, revision: operationRevision };
        acknowledgedOperations.set(operation.operationId, { command: { expectedUid, deviceId, operation }, acknowledgement });
        return acknowledgement;
      });
      if (holdAck && request.operations.some(holdAck.matches)) {
        const { release, reached } = holdAck;
        holdAck = undefined;
        reached({ request, acknowledgements });
        await release;
      }
      await route.fulfill({ json: {
        protocolVersion: 1, requestId, expectedUid, deviceId, cursor: `interaction-${++revision}`,
        acknowledgements, changes, conflicts: [], rejected: [],
      } });
    });
  };

  try {
    await withAccountPage(async ({ page }) => {
      const row = (title) => page.locator('[data-timer-mode]').filter({ has: page.getByText(title, { exact: true }) });
      const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
      const checkbox = (title) => row(title).getByRole('checkbox', { name: `Select ${title}`, exact: true });
      const undo = page.getByRole('button', { name: 'Undo', exact: true });
      const view = page.getByRole('button', { name: 'View completed tasks', exact: true });
      const reply = (matches, status = 200, tab = page) => tab.waitForResponse((response) => response.url() === syncUrl
        && response.request().method() === 'POST' && response.status() === status && matches(response.request().postDataJSON()));
      const settle = async (response, allowLaterCursor = false) => {
        const body = await response.json();
        await page.waitForFunction(({ uid, cursor, allowLaterCursor }) => {
          const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
          const reached = state?.cursor === cursor || (allowLaterCursor && state?.cursor?.startsWith('interaction-')
            && Number(state.cursor.slice('interaction-'.length)) > Number(cursor.slice('interaction-'.length)));
          return reached && state.pending.length === 0;
        }, { uid: body.expectedUid, cursor: body.cursor, allowLaterCursor });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        return body;
      };
      const online = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
      const pull = async ({ update = [], updateTodos = [], remove = [], repeatDeletion = [], full = false } = {}) => {
        const records = accounts.get(current.id);
        const changes = [...update.map((entry) => put(records, entry)), ...updateTodos.map((entry) => put(records, entry, 'todo'))];
        for (const id of remove) {
          assert.equal(records.delete(`task:${id}`), true, 'the removed fixture task was previously live');
          changes.push({ entity: 'task', entityId: id, revision: ++revision, deleted: true });
        }
        for (const id of repeatDeletion) {
          assert.equal(records.has(`task:${id}`), false, 'a newer peer tombstone leaves the task absent');
          changes.push({ entity: 'task', entityId: id, revision: ++revision, deleted: true });
        }
        const pullForOwner = (request) => request.expectedUid === current.id && request.operations.length === 0;
        nextPull = { changes, expire: full };
        if (full) {
          expireCursor = true;
          const expired = reply((request) => pullForOwner(request) && request.cursor !== null, 409);
          const bootstrap = reply((request) => pullForOwner(request) && request.cursor === null);
          await online();
          const rejection = await expired;
          assert.equal((await rejection.json()).code, 'RESYNC_REQUIRED');
          const body = await settle(await bootstrap);
          assert.deepEqual(body.changes.map(({ entity, entityId }) => `${entity}:${entityId}`).sort(), [...records.keys()].sort(),
            'the null-cursor response supplies the entire current account dataset');
          return body;
        }
        const pending = reply((request) => pullForOwner(request) && request.cursor !== null);
        await online();
        const body = await settle(await pending);
        assert.deepEqual(body.changes, changes, 'the observed pull delivers exactly the scheduled peer changes');
        return body;
      };
      const select = async (...titles) => {
        await page.getByRole('button', { name: 'Select', exact: true }).click();
        for (const title of titles) await checkbox(title).check();
        assert.match(await selection.innerText(), new RegExp(`^${titles.length} / \\d+ selected`));
      };
      const selected = async (title) => {
        const control = checkbox(title);
        return await control.count() === 1 && await control.isChecked();
      };
      const mutate = async (matches, action, beforeAck) => {
        let release;
        let reached;
        let followingReply;
        let allowLaterCursor;
        if (beforeAck) {
          const held = new Promise((resolve) => { release = resolve; });
          reached = new Promise((resolve) => { holdAck = { matches, release: held, reached: resolve }; });
        }
        const ack = reply((request) => request.operations.some(matches));
        try {
          await action();
          if (beforeAck) {
            const held = await waitWithin(reached, 'the local operation has not reached the held ACK');
            ({ followingReply, allowLaterCursor } = await beforeAck(held) ?? {});
          }
        } finally {
          release?.();
        }
        const response = await ack;
        const operation = response.request().postDataJSON().operations.find(matches);
        const body = await response.json();
        await settle(followingReply ? await followingReply : response, allowLaterCursor);
        const receipt = body.acknowledgements.find(({ operationId }) => operationId === operation.operationId);
        assert.ok(receipt, 'the exact local operation was acknowledged');
        assert.deepEqual(body.changes, [], 'the local ACK contains no peer changes');
        return { operation, revision: receipt.revision };
      };
      const complete = async (entry, beforeAck) => {
        const result = await mutate((op) => op.entityId === entry.id && op.kind === 'upsert' && op.payload.status === 'done',
          () => markDoneFromRow(page, entry.title), beforeAck);
        await undo.waitFor({ state: 'visible' });
        return result.revision;
      };
      const restore = async (entry, baseRevision) => {
        assert.equal(await undo.isEnabled(), true, 'the valid Undo remains actionable before expiration');
        const matches = ({ entityId, kind, payload }) => entityId === entry.id && kind === 'upsert' && payload.status === 'active';
        const pending = reply((request) => request.operations.some(matches));
        await undo.click();
        const response = await pending;
        const operation = response.request().postDataJSON().operations.find(matches);
        assert.deepEqual([operation.baseRevision, operation.payload.title], [baseRevision, entry.title]);
        await settle(response);
        await page.getByRole('button', { name: /^Active \d+$/ }).click();
        await page.getByRole('button', { name: /^Active \d+$/, pressed: true }).waitFor();
        await row(entry.title).waitFor();
        return operation;
      };
      const switchAccount = async (owner, entries) => {
        const records = new Map();
        for (const entry of entries) put(records, entry);
        accounts.set(owner.id, records);
        await page.getByRole('button', { name: 'Profile', exact: true }).click();
        await page.getByRole('menu', { name: 'Account', exact: true }).getByText(current.name, { exact: true }).waitFor();
        current = owner;
        const bootstrap = reply((request) => request.expectedUid === owner.id && request.cursor === null);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const response = await bootstrap;
        assert.deepEqual(response.request().postDataJSON().operations, [], 'the new account opens with a pull and no prior writes');
        await settle(response);
      };

      for (const entry of tasks.filter(({ status }) => status === 'active')) {
        await row(entry.title).getByRole('button', { name: 'Mark as done', exact: true }).waitFor();
      }
      const openPeer = async () => {
        const peer = await page.context().newPage();
        peer.setDefaultTimeout(6_000);
        await observePage(peer);
        return peer;
      };
      await run({ page, row, selection, selected, select, undo, view, pull, mutate, complete, restore, switchAccount, operations, openPeer, reply });
      assert.ok(diagnostics.includes('GET /api/account/current 200') && diagnostics.includes('POST /api/account/sync 200'));
      assert.equal(diagnostics.filter((line) => line === 'POST /api/account/sync 409').length, Number(expireCursor));
      assert.ok(expiredResponses <= Number(expireCursor), 'at most one resource error corresponds to the deliberate expired cursor');
      assert.deepEqual(errors, [], 'no unexpected diagnostics');
    }, [], undefined, { observePage });
  } finally {
    t.diagnostic(`Account responses: ${JSON.stringify(diagnostics)}`);
    t.diagnostic(`Unexpected diagnostics: ${JSON.stringify(errors)}`);
  }
}

test('singleton View, selection and valid Undo survive account projection updates', async (t) => {
  for (const source of ['own ACK and empty pull', 'unrelated peer edit', 'same-account full resync']) {
    await t.test(source, async (t) => {
      const focus = task('focus', 'Completed from this device');
      const other = { ...task('other', 'Other completed task'), status: 'done' };
      const peer = task('peer', 'Independent peer task');
      await withInteractionPage(t, [focus, other, peer], async ({ row, view, select, selected, pull, complete, restore }) => {
        const openSelectedView = async () => {
          await view.click();
          await row(focus.title).waitFor();
          assert.equal(await row(other.title).count(), 0, 'another completed task establishes that this View is a singleton');
          await select(focus.title);
        };
        const revision = await complete(focus, source === 'own ACK and empty pull' ? openSelectedView : undefined);
        if (source === 'own ACK and empty pull') {
          assert.deepEqual({ selected: await selected(focus.title), otherVisible: await row(other.title).count() },
            { selected: true, otherVisible: 0 }, 'the own ACK preserves the selected singleton before the separate pull');
        } else await openSelectedView();
        const changes = await pull({
          update: source === 'own ACK and empty pull' ? [] : [{ ...peer, title: 'Independent edit from another device' }],
          full: source === 'same-account full resync',
        });
        if (source === 'own ACK and empty pull') assert.deepEqual(changes.changes, [], 'the second response is a genuinely empty pull');
        assert.deepEqual({ selected: await selected(focus.title), otherVisible: await row(other.title).count() },
          { selected: true, otherVisible: 0 }, `${source} preserves the selected singleton View`);
        const validUndo = await restore(focus, revision);
        assert.throws(() => assertNoStaleUndo([validUndo], focus), { code: 'ERR_ASSERTION' },
          'the stale-action oracle rejects a real emitted restore for its protected target');
      });
    });
  }
});

function assertNoStaleUndo(operations, protectedTask) {
  assert.deepEqual(operations.filter(({ entityId }) => entityId === protectedTask.id), [],
    'an old Undo emits no mutation for a task superseded by the peer');
}

test('peer edits preserve selection and deletions prune only their targets', async (t) => {
  for (const source of ['peer edit', 'peer delete', 'full resync']) {
    await t.test(source, async (t) => {
      const full = source === 'full resync';
      const removed = task('selected-to-remove', 'Selected task to remove');
      const survivor = task('selected-survivor', 'Selected task to keep');
      const peer = task('independent-edit', 'Independent edit before');
      const edited = { ...peer, title: 'Independent edit after' };
      await withInteractionPage(t, [removed, survivor, peer], async ({ row, selected, select, pull, selection }) => {
        await select(removed.title, survivor.title);
        if (source === 'peer edit') {
          await pull({ update: [edited] });
          await row(edited.title).waitFor();
          assert.deepEqual([await selected(removed.title), await selected(survivor.title), await selected(edited.title)],
            [true, true, false], 'an unrelated peer edit leaves both selected rows selected');
          return;
        }
        await pull({ remove: [removed.id], update: [edited], full });
        await row(removed.title).waitFor({ state: 'hidden' });
        await row(edited.title).waitFor();
        assert.match(await selection.innerText(), /^1 \/ 2 selected/, 'only the removed row leaves selection');
        assert.deepEqual([await selected(survivor.title), await selected(edited.title)], [true, false]);
      });
    });
  }
});

test('stale Undo cannot replace a newer peer payload or reopen the task', async (t) => {
  for (const full of [false, true]) {
    await t.test(full ? 'full resync supersedes Undo and View' : 'peer edit supersedes Undo', async (t) => {
      const focus = task('superseded', 'Local completion to supersede');
      const peer = { ...focus, title: 'Newer peer version', status: full ? 'archived' : 'done', updatedAt: '2035-01-01T02:00:00.000Z' };
      const other = { ...task('completed-control', 'Unaffected completed task'), status: 'done' };
      await withInteractionPage(t, [focus, other], async ({ row, view, undo, complete, select, selected, pull, operations }) => {
        await complete(focus);
        assert.equal(await undo.isEnabled(), true, 'the exact old action was usable before the peer update');
        await view.click();
        await row(focus.title).waitFor();
        assert.equal(await row(other.title).count(), 0, 'the original singleton View is established');
        await select(focus.title);
        await pull({ update: [peer], full });
        const beforeAttempt = operations.length;
        if (await undo.isVisible() && await undo.isEnabled()) await undo.click();
        await pull();
        assertNoStaleUndo(operations.slice(beforeAttempt), focus);
        assert.equal(await row(focus.title).count(), 0, 'the pre-edit local task never reappears after the Undo attempt');
        if (full) {
          await row(other.title).waitFor();
          assert.equal(await row(peer.title).count(), 0, 'an archived task leaves the completed View');
          assert.equal(await view.isVisible() && await view.isEnabled(), false, 'the old completed View action is invalid');
          assert.equal(await selected(other.title), false, 'selection does not move to the fallback completed row');
        } else {
          await row(peer.title).waitFor();
          assert.equal(await row(peer.title).getByRole('button', { name: 'Mark as done', exact: true }).count(), 0,
            'the newer peer task remains completed');
        }
      });
    });
  }
});

test('receipt from a deleted task cannot restore over a peer recreation of its key', async (t) => {
  const original = task('deleted-key', 'Task deleted on this device');
  const recreated = { ...original, title: 'Task recreated on another device', createdAt: '2035-01-01T02:00:00.000Z' };
  await withInteractionPage(t, [original], async ({ page, row, undo, mutate, pull, operations }) => {
    await mutate(({ entityId, kind }) => entityId === original.id && kind === 'delete', () => deleteFromRow(page, original.title));
    await row(original.title).waitFor({ state: 'hidden' });
    await undo.waitFor();
    assert.equal(await undo.isEnabled(), true, 'the ACKed deletion is undoable before any peer recreation');
    await pull({ update: [recreated] });
    await row(recreated.title).waitFor();
    const beforeAttempt = operations.length;
    if (await undo.isVisible() && await undo.isEnabled()) await undo.click();
    await pull();
    assertNoStaleUndo(operations.slice(beforeAttempt), original);
    assert.equal(await row(recreated.title).count(), 1);
    assert.equal(await row(original.title).count(), 0);
  });
});

test('a pin receipt cannot undo a newer peer revision with the same visible value', async (t) => {
  const entry = task('pin-peer', 'Same pin value from the peer');
  await withInteractionPage(t, [entry], async ({ row, undo, mutate, pull, operations }) => {
    const pin = row(entry.title).getByRole('button', { name: `Pin ${entry.title}`, exact: true });
    const unpin = row(entry.title).getByRole('button', { name: `Unpin ${entry.title}`, exact: true });
    const acknowledged = await mutate(({ entityId, kind, payload }) => entityId === entry.id && kind === 'upsert' && payload.pinned === true,
      () => pin.click());
    await unpin.waitFor();
    await undo.waitFor();
    assert.equal(await undo.isEnabled(), true, 'the ACKed pin originally has a usable Undo');
    const { changes: [peerRevision] } = await pull({ update: [acknowledged.operation.payload] });
    assert.ok(peerRevision.revision > acknowledged.revision, 'the peer sends a newer version');
    assert.deepEqual(peerRevision.payload, acknowledged.operation.payload, 'the newer version retains the exact visible payload');
    const beforeAttempt = operations.length;
    if (await undo.isVisible() && await undo.isEnabled()) await undo.click();
    assert.equal(await unpin.isVisible(), true, 'the pin from the newer revision stays applied');
    await pull();
    assertNoStaleUndo(operations.slice(beforeAttempt), entry);
  });
});

test('a superseded To-do receipt cannot overwrite a newer completed item', async (t) => {
  const todo = { id: 'peer-todo', title: 'Local To-do', createdAt: interactionTime, updatedAt: interactionTime, completedAt: null };
  await withInteractionPage(t, [task('todo-companion', 'Independent account task')], async ({ page, undo, mutate, pull, operations }) => {
    const navigation = page.getByRole('navigation', { name: 'Planner sections', exact: true });
    await navigation.getByRole('button', { name: 'To-do', exact: true }).click();
    await pull({ updateTodos: [todo] });
    const complete = page.getByRole('checkbox', { name: `Mark ${todo.title} as done`, exact: true });
    const { operation } = await mutate((op) => op.entity === 'todo' && op.entityId === todo.id && op.kind === 'upsert'
      && typeof op.payload.completedAt === 'string', () => complete.click());
    const completed = page.locator('summary').filter({ hasText: /^Completed · 1$/ });
    await completed.click();
    const list = page.getByRole('list', { name: 'Completed to-dos', exact: true });
    await list.getByRole('button', { name: todo.title, exact: true }).waitFor();
    await undo.waitFor();
    assert.equal(await undo.isEnabled(), true, 'the exact To-do completion is undoable before the peer change');
    const peer = { ...operation.payload, title: 'To-do renamed by the peer', updatedAt: '2035-01-01T02:00:00.000Z' };
    await pull({ updateTodos: [peer] });
    await list.getByRole('button', { name: peer.title, exact: true }).waitFor();
    const beforeAttempt = operations.length;
    if (await undo.isVisible() && await undo.isEnabled()) await undo.click();
    await pull();
    assertNoStaleUndo(operations.slice(beforeAttempt), todo);
    assert.equal(await list.getByRole('button', { name: peer.title, exact: true }).count(), 1);
    assert.equal(await page.getByRole('button', { name: todo.title, exact: true }).count(), 0);
  });
});

test('account replacement clears old selection, singleton View and Undo even when a task key overlaps', async (t) => {
  const prior = task('same-key', 'Prior account task');
  const next = { ...task(prior.id, 'Other account task with the same key'), status: 'done' };
  const unique = task('prior-only', 'Only in prior account');
  const other = { ...task('other-only', 'Only in other account'), status: 'done' };
  const owner = { ...account, id: 'c698bbf9-fc97-44de-ab22-56afcbb10262', name: 'Other Undo fixture', email: 'other-undo@example.test' };
  await withInteractionPage(t, [prior, unique], async ({ page, row, view, undo, selected, select, complete, switchAccount, operations }) => {
    await complete(prior);
    assert.equal(await undo.isEnabled(), true);
    await view.click();
    await row(prior.title).waitFor();
    await select(prior.title);
    const beforeSwitch = operations.length;
    await switchAccount(owner, [next, other]);
    await page.keyboard.press('Escape');
    await row(next.title).waitFor();
    await row(other.title).waitFor();
    assert.deepEqual([await row(prior.title).count(), await row(unique.title).count()], [0, 0]);
    assert.equal(await selected(next.title), false, 'the same key in the new account is never selected by the old interaction');
    assert.equal(await undo.isVisible() && await undo.isEnabled(), false, 'the old Undo cannot act for the new account');
    assert.equal(await view.isVisible() && await view.isEnabled(), false, 'the old View action cannot target the other account');
    assert.deepEqual(operations.slice(beforeSwitch), [], 'switching accounts emits no prior-account task mutation');
  });
});

test('account replacement clears unsaved drafts and cannot submit them to the new account', async (t) => {
  const owner = { ...account, id: '41bd3b95-63b7-473e-8fa0-f625ae82feba', name: 'Draft destination fixture', email: 'draft-destination@example.test' };
  for (const { section, entity, field } of [
    { section: 'Tasks', entity: 'task', field: 'Add task' },
    { section: 'To-do', entity: 'todo', field: 'Add to-do' },
    { section: 'Reminders', entity: 'reminder', field: 'What would you like to remember?' },
  ]) {
    await t.test(section, async (t) => {
      const source = task('draft-source', 'Only in the draft source account');
      const destination = task(source.id, 'Only in the draft destination account');
      const draft = `Unsubmitted source ${section} draft`;
      await withInteractionPage(t, [source], async ({ page, row, switchAccount, pull, operations, reply }) => {
        const nav = page.getByRole('navigation', { name: 'Planner sections', exact: true });
        const editor = page.getByRole('form', { name: 'New reminder', exact: true });
        const newReminder = page.getByRole('button', { name: 'New reminder', exact: true });
        await nav.getByRole('button', { name: section, exact: true }).click();
        if (entity === 'reminder') await newReminder.click();
        const input = entity === 'reminder' ? editor.getByLabel(field, { exact: true })
          : page.getByRole('textbox', { name: field, exact: true });
        await input.fill(draft);
        if (entity === 'reminder') {
          await editor.getByLabel('Date', { exact: true }).fill('2035-01-02');
          await editor.getByLabel('Time', { exact: true }).fill('17:43');
        }
        await pull();
        assert.equal(await input.inputValue(), draft, 'the unsaved draft survives a pull in its original account');
        assert.deepEqual(operations, [], 'forming the original draft has emitted no write');

        await switchAccount(owner, [destination]);
        await page.keyboard.press('Escape');
        const inheritedEditor = entity === 'reminder' && await editor.isVisible();
        if (entity === 'reminder' && !inheritedEditor) await newReminder.click();
        const inheritedTitle = await input.inputValue();
        const inheritedSchedule = entity === 'reminder' && (
          await editor.getByLabel('Date', { exact: true }).inputValue() === '2035-01-02'
          || await editor.getByLabel('Time', { exact: true }).inputValue() === '17:43');
        if (inheritedTitle === draft) {
          const leaked = reply((request) => request.expectedUid === owner.id && request.operations.some((operation) => (
            operation.entity === entity && operation.kind === 'upsert' && operation.payload.title === draft)));
          if (entity === 'reminder') await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
          else await input.press('Enter');
          await leaked;
        }
        const afterAttempt = await pull();
        assert.equal(afterAttempt.expectedUid, owner.id, 'the request monitor reaches a pull in the destination account');
        await nav.getByRole('button', { name: 'Tasks', exact: true }).click();
        await row(destination.title).waitFor();
        assert.equal(await row(source.title).count(), 0, 'the destination shows its own record even when the task key overlaps');
        assert.deepEqual({ inheritedEditor, inheritedTitle, inheritedSchedule, writes: operations.map(({ entity, payload }) => [entity, payload?.title]) },
          { inheritedEditor: false, inheritedTitle: '', inheritedSchedule: false, writes: [] },
          'the new account has no draft or mutation from the old account');
      });
    });
  }
});

test('a second tab acknowledging the same pending completion preserves the origin tab View and Undo', async (t) => {
  const focus = task('shared-completion', 'Completed by the origin tab');
  const other = { ...task('shared-other-completion', 'Other completed task in both tabs'), status: 'done' };
  const unrelated = task('shared-independent-edit', 'Unrelated timer changed by the origin tab');
  await withInteractionPage(t, [focus, other, unrelated], async ({ page, row, undo, view, complete, restore, openPeer, reply, operations }) => {
    const peer = await openPeer();
    await peer.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await peer.getByRole('button', { name: 'Mark as done', exact: true }).first().waitFor();

    let beforeLateAck;
    const revision = await complete(focus, async ({ request, acknowledgements: [receipt] }) => {
      assert.deepEqual(request.operations.map(({ entityId, payload }) => [entityId, payload.status]), [[focus.id, 'done']]);
      const [done] = request.operations;
      const durableDone = await page.waitForFunction(({ uid, operationId }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
        return state?.pending.find((operation) => operation.operationId === operationId);
      }, { uid: account.id, operationId: done.operationId }).then((handle) => handle.jsonValue());
      assert.deepEqual(durableDone, done, 'tab A stores the exact operation that tab B can restore');
      await view.waitFor({ state: 'visible' });
      await undo.waitFor({ state: 'visible' });
      assert.deepEqual([await view.isEnabled(), await undo.isEnabled()], [true, true]);

      const replay = reply(({ operations }) => operations.some(({ operationId }) => operationId === done.operationId), 200, peer);
      await peer.reload({ waitUntil: 'domcontentloaded' });
      const confirmation = await replay;
      const replayRequest = confirmation.request().postDataJSON();
      assert.equal(replayRequest.deviceId, request.deviceId, 'both tabs use the same sync device');
      assert.equal(replayRequest.expectedUid, request.expectedUid, 'both tabs sync the same account');
      assert.deepEqual(replayRequest.operations, [done], 'tab B resends exactly A’s pending completion');
      assert.deepEqual((await confirmation.json()).acknowledgements, [receipt], 'the duplicate confirms the same operation and revision');
      await durableAcknowledgement(peer, focus.id, done.operationId, receipt.revision);
      // Return to A while its receipt is live so the render waits and clicks use foreground frames.
      await page.bringToFront();
      assert.deepEqual([await view.isEnabled(), await undo.isEnabled()], [true, true],
        'A still has both original actions before its unrelated edit folds in B’s confirmation');

      await row(unrelated.title).getByRole('button', { name: 'Start timer', exact: true }).click();
      await row(unrelated.title).getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
      await page.waitForFunction(({ uid, focusId, unrelatedId, operationId, revision }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
        return state?.revisions[`task:${focusId}`] === revision
          && !state.pending.some((operation) => operation.operationId === operationId)
          && state.pending.some(({ entityId, payload }) => entityId === unrelatedId && payload.timerStatus === 'running');
      }, { uid: account.id, focusId: focus.id, unrelatedId: unrelated.id, operationId: done.operationId, revision: receipt.revision });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(operations.map(({ operationId }) => operationId), [done.operationId],
        'only the original completion reached the fixture before A’s held response is released');
      beforeLateAck = { view: await view.isEnabled(), undo: await undo.isEnabled() };
      t.diagnostic(`Tab B confirmed completion revision ${receipt.revision} before tab A saved its unrelated timer edit. Actions before the late response: ${JSON.stringify(beforeLateAck)}`);
      return { followingReply: reply(({ operations }) => operations.some(({ entityId, payload }) => (
        entityId === unrelated.id && payload?.timerStatus === 'running'))) };
    });

    const afterLateAck = { view: await view.isEnabled(), undo: await undo.isEnabled() };
    t.diagnostic(`Actions after the late response: ${JSON.stringify(afterLateAck)}`);
    assert.deepEqual({ beforeLateAck, afterLateAck }, { beforeLateAck: { view: true, undo: true }, afterLateAck: { view: true, undo: true } },
      'the exact completion revision keeps both actions usable through the canonical merge and the late ACK');
    await view.click();
    await row(focus.title).waitFor();
    assert.equal(await row(other.title).count(), 0, 'View still targets only the task completed by this action');
    const restored = await restore(focus, revision);
    await row(unrelated.title).getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
    t.diagnostic(`View opened only ${focus.id}; Undo restored it from base revision ${restored.baseRevision} while the unrelated timer kept running.`);
  });
});

test('a second tab acknowledging a deferred delete preserves only the current Undo', async (t) => {
  const cases = [
    { name: 'materialized delete remains undoable' },
    { name: 'newer peer version supersedes the delete', superseded: true },
    { name: 'materialized delete remains undoable with create ACK first', releaseFirst: true },
    { name: 'same-value newer peer tombstone with create ACK first', releaseFirst: true, superseded: true },
  ];
  for (const { name, releaseFirst = false, superseded = false } of cases) {
    await t.test(name, async (t) => {
      const title = 'Created and deleted before its ACK';
      const unrelated = task('deferred-delete-companion', 'Unrelated timer during deferred delete');
      await withInteractionPage(t, [unrelated], async ({ page, row, undo, mutate, restore, pull, openPeer, reply, operations }) => {
        const peer = await openPeer();
        await peer.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await peer.getByText(unrelated.title, { exact: true }).waitFor();
        await page.bringToFront();
        const composer = page.getByRole('textbox', { name: 'Add task', exact: true });
        const matchesCreate = ({ entity, kind, baseRevision, payload }) => entity === 'task' && kind === 'upsert'
          && baseRevision === null && payload.title === title;
        let created;
        let deletionRevision;
        let materializedDeleteId;
        let beganDeletion;
        let canonicalUndo;
        const elapsed = () => Math.round(performance.now() - beganDeletion);

        await mutate(matchesCreate, async () => {
          await composer.fill(title);
          await composer.press('Enter');
        }, async ({ request, acknowledgements: [createAck] }) => {
          const [create] = request.operations;
          assert.equal(request.operations.length, 1, 'the held response is for the new task alone');
          assert.equal(create.operationId, createAck.operationId);
          created = create.payload;
          const taskId = create.entityId;
          beganDeletion = performance.now();
          await deleteFromRow(page, title);
          await row(title).waitFor({ state: 'hidden' });
          await undo.waitFor({ state: 'visible' });
          assert.equal(await undo.isEnabled(), true, 'the originating pre-ACK delete initially offers Undo');
          const deferred = await page.waitForFunction(({ uid, taskId, operationId }) => {
            const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
            const intent = state?.deferredDeletes?.find((entry) => entry.creationOperationId === operationId);
            return intent && state.pending.some((entry) => entry.operationId === operationId)
              && !state.pending.some((entry) => entry.entityId === taskId && entry.kind === 'delete') && intent;
          }, { uid: account.id, taskId, operationId: create.operationId }).then((handle) => handle.jsonValue());
          assert.deepEqual([deferred.entity, deferred.entityId], ['task', taskId], 'the intent is durably tied to the in-flight create');

          const replay = reply(({ operations }) => operations.some(({ operationId }) => operationId === create.operationId), 200, peer);
          const materialized = reply(({ operations }) => operations.some(({ entity, entityId, kind }) => (
            entity === 'task' && entityId === taskId && kind === 'delete')), 200, peer);
          await peer.reload({ waitUntil: 'domcontentloaded' });
          const confirmation = await replay;
          const replayRequest = confirmation.request().postDataJSON();
          assert.deepEqual([replayRequest.expectedUid, replayRequest.deviceId, replayRequest.operations],
            [request.expectedUid, request.deviceId, [create]], 'B restores exactly A’s create for the same account and device');
          assert.deepEqual((await confirmation.json()).acknowledgements, [createAck]);
          const deleteResponse = await materialized;
          const deleteRequest = deleteResponse.request().postDataJSON();
          const [deleteOperation] = deleteRequest.operations;
          materializedDeleteId = deleteOperation.operationId;
          assert.equal(deleteRequest.operations.length, 1);
          assert.deepEqual([deleteRequest.expectedUid, deleteRequest.deviceId, deleteOperation.entityId, deleteOperation.kind, deleteOperation.baseRevision],
            [request.expectedUid, request.deviceId, taskId, 'delete', createAck.revision]);
          assert.notEqual(deleteOperation.operationId, create.operationId, 'materialization sends a distinct deletion of the acknowledged create');
          const [deleteAck] = (await deleteResponse.json()).acknowledgements;
          deletionRevision = deleteAck.revision;
          assert.deepEqual([deleteAck.operationId, deleteAck.entityId], [deleteOperation.operationId, taskId]);
          assert.ok(deletionRevision > createAck.revision);
          const durable = await durableAcknowledgement(peer, taskId, deleteOperation.operationId, deletionRevision);
          assert.deepEqual(durable.creationAcknowledgements.find(({ operationId }) => operationId === create.operationId), {
            operationId: create.operationId, entity: 'task', entityId: taskId, revision: createAck.revision,
            materializedDeleteOperationId: deleteOperation.operationId,
          }, 'shared storage links the origin’s create to the materialized delete');
          await page.bringToFront();
          assert.equal(await undo.isEnabled(), true, 'A retains the receipt before its canonical save');

          if (releaseFirst) {
            assert.deepEqual(operations.map(({ operationId }) => operationId), [create.operationId, deleteOperation.operationId],
              'B confirmed the deletion while A still holds the create response and has made no unrelated write');
            t.diagnostic(`B confirmed create r${createAck.revision} and delete r${deletionRevision} before A received its create ACK.`);
            // A second delete could advance the cursor before the test observes the create ACK save.
            // Wait for the queue to settle so the count and Undo assertions capture that outcome.
            return { allowLaterCursor: true };
          }

          const startTimer = row(unrelated.title).getByRole('button', { name: 'Start timer', exact: true });
          const matchesTimer = ({ operations }) => operations.some(({ entityId, payload }) => (
            entityId === unrelated.id && payload?.timerStatus === 'running'));
          await startTimer.click();
          await page.waitForFunction(({ uid, taskId, companionId, revision }) => {
            const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`));
            return state?.revisions[`task:${taskId}`] === revision
              && !state.snapshot.tasks.some(({ id }) => id === taskId)
              && state.pending.some(({ entityId, payload }) => entityId === companionId && payload?.timerStatus === 'running');
          }, { uid: account.id, taskId, companionId: unrelated.id, revision: deletionRevision });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.deepEqual(operations.map(({ operationId }) => operationId), [create.operationId, deleteOperation.operationId],
            'B’s materialized delete is acknowledged while A’s original response still holds the unrelated write in the outbox');
          assert.equal(await row(title).count(), 0, 'A’s canonical projection retains the deletion');
          assert.equal(await undo.isVisible(), true, 'the deletion toast is present at the canonical projection');
          canonicalUndo = await undo.isEnabled();
          t.diagnostic(`B confirmed create r${createAck.revision} and delete r${deletionRevision}. A merged the tombstone after ${elapsed()} ms with Undo enabled=${canonicalUndo}.`);
          return { followingReply: reply(matchesTimer) };
        });

        assert.equal(await undo.isVisible(), true, 'the deletion toast is still present after A’s late response');
        const afterLateAck = await undo.isEnabled();
        if (releaseFirst) {
          const deleteIds = operations.filter(({ entityId, kind }) => entityId === created.id && kind === 'delete')
            .map(({ operationId }) => operationId);
          assert.equal(await row(title).count(), 0, 'the late create ACK leaves the task absent');
          t.diagnostic(`After A’s create ACK at ${elapsed()} ms, Undo enabled=${afterLateAck}; materialized delete count=${deleteIds.length}.`);
          if (superseded) {
            const { changes: [peerVersion] } = await pull({ repeatDeletion: [created.id] });
            assert.ok(peerVersion.revision > deletionRevision, 'the peer sends a newer tombstone for the same key');
            assert.equal(await row(title).count(), 0, 'the newer tombstone leaves the same task absent');
            assert.equal(await undo.isVisible(), true, 'the stale control reaches the same toast before expiry');
            const staleUndo = await undo.isEnabled();
            const beforeAttempt = operations.length;
            if (staleUndo) await undo.click();
            await pull();
            assertNoStaleUndo(operations.slice(beforeAttempt), created);
            t.diagnostic(`Same-value peer tombstone r${peerVersion.revision}; Undo enabled=${staleUndo}; zero restore writes.`);
            assert.equal(staleUndo, false, 'the same-value newer peer tombstone disables Undo');
          }
          assert.deepEqual({ deleteIds, undoEnabled: afterLateAck }, { deleteIds: [materializedDeleteId], undoEnabled: true },
            'the two create ACKs produce one materialized deletion and preserve Undo before any unrelated write');
          if (!superseded) {
            const restored = await restore(created, deletionRevision);
            assert.equal(restored.entityId, created.id);
            t.diagnostic(`Undo restored the deleted task from tombstone r${restored.baseRevision} before any unrelated write.`);
          }
          return;
        }
        if (superseded) {
          const newer = { ...created, title: 'Restored by the peer', updatedAt: '2035-01-01T02:00:00.000Z' };
          const { changes: [peerVersion] } = await pull({ update: [newer] });
          assert.ok(peerVersion.revision > deletionRevision, 'the peer replaces the same key at a newer revision');
          await row(newer.title).waitFor();
          assert.equal(await undo.isVisible(), true, 'the stale control reaches the same toast before expiry');
          const staleUndo = await undo.isEnabled();
          const beforeAttempt = operations.length;
          if (staleUndo) await undo.click();
          await pull();
          assertNoStaleUndo(operations.slice(beforeAttempt), created);
          assert.deepEqual([await row(newer.title).count(), await row(title).count()], [1, 0]);
          t.diagnostic(`Peer r${peerVersion.revision} preserved its version and emitted no restore, with Undo enabled=${staleUndo}.`);
          assert.equal(staleUndo, false, 'Undo must be disabled after the newer peer revision');
        }
        assert.deepEqual([canonicalUndo, afterLateAck], [true, true],
          'the exact materialized delete keeps Undo enabled through the canonical save and late create ACK');
        if (!superseded) {
          const restored = await restore(created, deletionRevision);
          assert.equal(restored.entityId, created.id);
          await row(unrelated.title).getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
          t.diagnostic(`Undo restored the deleted task from tombstone r${restored.baseRevision} while the unrelated timer kept running.`);
        }
      });
    });
  }
});
