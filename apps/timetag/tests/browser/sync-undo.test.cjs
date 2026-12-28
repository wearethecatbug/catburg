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

async function withAccountPage(run, seed, handleSync, { deferGuestTransfer = false } = {}) {
  const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true }
    : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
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
  await page.addInitScript((snapshot) => {
    localStorage.setItem('timetag-language', 'en');
    localStorage.setItem('timetag-tasks', JSON.stringify(snapshot));
  }, { formatVersion: 2, tasks: Array.isArray(seed) ? seed : [seed], reminders: [], todos: [] });
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    const transfer = page.locator('dialog[aria-labelledby="timetag-sync-transfer-title"]');
    await transfer.waitFor({ state: 'visible' });
    await transfer.getByRole('button', { name: deferGuestTransfer ? /Later/ : /Move data/, exact: false }).click();
    // The account fixture has either received the transfer ACK or retained its
    // guest copy after an explicit Later choice.  Neither surface may block
    // later account work.
    await run({ page, calls, acknowledgements });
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

test('a signed-in account describes guest-only backup scope and keeps manual ordering local', async () => {
  const guestOnlyTask = task('guest-only-backup-task', 'Guest-only backup task');
  const accountTasks = [
    task('account-backup-task-a', 'Account task excluded from guest backup'),
    task('account-backup-task-b', 'Second account task for local ordering'),
  ];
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
    await assert.doesNotReject(page.getByText(/(?:manual.*(?:order|sort).*(?:this (?:browser|device)|local only)|(?:this (?:browser|device)|local only).*manual.*(?:order|sort))/i).waitFor(),
      'the account-visible manual-order editor explains that its order is local to this browser or device');
  }, guestOnlyTask, undefined, { deferGuestTransfer: true });
});
