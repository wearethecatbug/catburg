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

async function withAccountPage(run, seed) {
  const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true }
    : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const calls = [];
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
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account }) });
      return;
    }
    if (path === '/api/account/sync') {
      const body = request.postDataJSON();
      calls.push(body);
      revision += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(responseFor(body, revision)) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.addInitScript((snapshot) => {
    localStorage.setItem('timetag-language', 'en');
    localStorage.setItem('timetag-tasks', JSON.stringify(snapshot));
  }, { formatVersion: 2, tasks: [seed], reminders: [], todos: [] });
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    const transfer = page.locator('dialog[aria-labelledby="timetag-sync-transfer-title"]');
    await transfer.waitFor({ state: 'visible' });
    await transfer.getByRole('button', { name: /Move data/, exact: false }).click();
    // The account fixture has now received the transfer ACK.  The dialog may
    // remain open for receipt cleanup; that UI must not block later sync work.
    await run({ page, calls });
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

async function durableRevision(page, taskId) {
  await page.waitForFunction(({ uid, taskId: id }) => {
    const stored = localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`);
    if (!stored) return false;
    try {
      const revision = JSON.parse(stored).revisions?.[`task:${id}`];
      return Number.isSafeInteger(revision) && revision > 0;
    } catch { return false; }
  }, { uid: account.id, taskId });
  return page.evaluate(({ uid, taskId: id }) => JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`)).revisions[`task:${id}`], { uid: account.id, taskId });
}

test('ACKed deletion and ACKed lifecycle update retain a usable Undo with the acknowledged base revision', async (t) => {
  for (const scenario of [
    { name: 'deletion', title: 'ACK delete', mutate: deleteFromRow, expectedKind: 'delete' },
    { name: 'lifecycle change', title: 'ACK lifecycle', mutate: markDoneFromRow, expectedKind: 'upsert' },
  ]) {
    await t.test(scenario.name, async () => {
      const fixture = task(`task-${scenario.expectedKind}`, scenario.title);
      await withAccountPage(async ({ page, calls }) => {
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
        const acknowledgementRevision = await durableRevision(page, fixture.id);
        assert.equal(acknowledgementRevision, calls.indexOf(acknowledged) + 1, 'the ACK revision is durably committed before Undo is offered');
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
