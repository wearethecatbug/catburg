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

const english = { language: 'en', locale: 'en-US', addTask: 'Add task', profile: 'Profile', account: 'Account', editProfile: 'Edit profile' };
const russian = { language: 'ru', locale: 'ru-RU', addTask: 'Добавить задачу', profile: 'Профиль', account: 'Аккаунт', editProfile: 'Редактировать профиль' };
const currentPath = '/api/account/current';
const syncPath = '/api/account/sync';

async function withPage(t, run, {
  guestTasks, guestReminders = [], guestTodos = [], respondSync, durable = null, copy = english,
  viewport = { width: 1280, height: 800 }, expectedSyncConflicts,
}) {
  const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true }
    : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  const api = [];
  const responses = [];
  const errors = [];
  let consoleConflicts = 0;
  const label = (request) => {
    const url = new URL(request.url());
    return `${request.method()} ${url.pathname}${url.search}`;
  };
  try {
    const context = await browser.newContext({ viewport, locale: copy.locale, serviceWorkers: 'block' });
    try {
      const page = await observePage();
      async function observePage() {
        const page = await context.newPage();
        page.setDefaultTimeout(5_000);
        page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
        page.on('requestfailed', (request) => errors.push(`failed: ${label(request)} ${request.failure()?.errorText}`));
        page.on('console', (message) => {
          if (message.type() !== 'error' && message.type() !== 'warning') return;
          if (message.type() === 'error' && message.location().url === new URL(syncPath, target).href
            && message.text() === 'Failed to load resource: the server responded with a status of 409 (Conflict)') {
            consoleConflicts += 1;
          } else {
            errors.push(`console ${message.type()}: ${message.text()} (${message.location().url})`);
          }
        });
        page.on('response', (response) => {
          const request = response.request();
          const result = `${label(request)} ${response.status()}`;
          if (new URL(request.url()).pathname.startsWith('/api/')) responses.push(result);
          if (response.status() >= 400 && result !== `POST ${syncPath} 409`) errors.push(`HTTP: ${result}`);
        });
        return page;
      }
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== target.origin) {
          await route.abort('blockedbyclient');
        } else if (!url.pathname.startsWith('/api/')) {
          await route.continue();
        } else {
          const body = request.postDataJSON();
          api.push({ method: request.method(), path: url.pathname, query: url.search, body });
          let response;
          if (label(request) === `GET ${currentPath}`) {
            response = { account, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: true } };
          } else if (label(request) === `POST ${syncPath}`) {
            response = await respondSync(body, request);
          } else {
            response = { status: 404, body: {} };
          }
          await route.fulfill({ status: response.status ?? 200, json: response.body ?? response });
        }
      });
      await page.addInitScript(({ tasks, reminders, todos, language, state }) => {
        if (localStorage.getItem('timetag-browser-guest-fixture') === 'seeded') return;
        localStorage.setItem('timetag-language', language);
        localStorage.setItem('timetag-tasks', JSON.stringify({ formatVersion: 2, tasks, reminders, todos }));
        if (state) {
          localStorage.setItem('timetag-sync-device-v1', state.deviceId);
          localStorage.setItem(`timetag-sync-v1:${encodeURIComponent(state.uid)}`, JSON.stringify(state));
        }
        localStorage.setItem('timetag-browser-guest-fixture', 'seeded');
      }, { tasks: guestTasks, reminders: guestReminders, todos: guestTodos, language: copy.language, state: durable });
      const load = async (page, action) => {
        await action({ waitUntil: 'domcontentloaded' });
        await page.getByRole('textbox', { name: copy.addTask, exact: true }).waitFor();
      };
      const openPeer = async () => {
        const peer = await observePage();
        await load(peer, (options) => peer.goto(baseUrl, options));
        return peer;
      };
      await load(page, (options) => page.goto(baseUrl, options));
      await run({ page, api, openPeer, reload: () => load(page, (options) => page.reload(options)), verifyDiagnostics });
      verifyDiagnostics();
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
    const counts = {};
    for (const result of responses) counts[result] = (counts[result] ?? 0) + 1;
    t.diagnostic(`Chrome ${browser.version()}, ${copy.locale} ${viewport.width}x${viewport.height}`);
    t.diagnostic(`HTTP counts ${JSON.stringify(counts)}; exact 409 console resource errors ${consoleConflicts}; unexpected diagnostics ${JSON.stringify(errors)}`);
  }

  function verifyDiagnostics() {
    assert.ok(responses.includes(`GET ${currentPath} 200`), 'the verified synthetic account response was observed');
    assert.equal(responses.filter((result) => result === `POST ${syncPath} 409`).length, expectedSyncConflicts,
      'only the authored POST sync rejections return 409, with an empty query');
    assert.ok(consoleConflicts <= expectedSyncConflicts, 'each exact browser console resource error corresponds to an authored HTTP rejection');
    assert.deepEqual(errors, [], 'the isolated browser emitted no unexpected failed requests, HTTP errors, console messages or page errors');
  }
}

async function openProfile(page, copy = english) {
  const launcher = page.getByRole('button', { name: copy.profile, exact: true });
  await launcher.waitFor();
  await launcher.click();
  const menu = page.getByRole('menu', { name: copy.account, exact: true });
  await menu.waitFor();
  await menu.getByRole('menuitem', { name: copy.editProfile, exact: false }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  const tabs = settings.getByRole('tablist', { name: copy.profile, exact: true });
  await tabs.getByRole('tab', { name: copy.account, exact: true }).click();
  return settings;
}

const transferDialogSelector = 'dialog[aria-labelledby="timetag-sync-transfer-title"]';

async function transferDialog(page) {
  const dialog = page.locator(transferDialogSelector);
  await dialog.waitFor({ state: 'visible' });
  return dialog;
}

async function storedGuestSnapshot(page) {
  return page.evaluate(() => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    return JSON.parse(raw);
  });
}

async function storedTitles(page) {
  return (await storedGuestSnapshot(page)).tasks.map((item) => item.title).sort();
}

test('a later guest edit survives a RESYNC_REQUIRED transfer and Resume sends only the original consent snapshot', async (t) => {
  const original = task('guest-original', 'Original consent task');
  const transfers = [];
  let transferCalls = 0;
  await withPage(t, async ({ page, api }) => {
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
    expectedSyncConflicts: 1,
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      transfers.push(request);
      transferCalls += 1;
      if (transferCalls === 1) return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
      return syncSuccess(request);
    },
  });
});

test('ending an unfinished multi-batch move keeps unacknowledged records and permits a fresh transfer without reload', async (t) => {
  // A zero-ACK interruption is the boundary case for re-offering the still-local
  // guest data. Keep it in this provider-flow test so it shares the same UI and
  // transport isolation as the partial-ACK recovery below.
  const zeroAckTransfers = [];
  await withPage(t, async ({ page }) => {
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
    expectedSyncConflicts: 2,
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      zeroAckTransfers.push(request);
      return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
    },
  });

  const guestTasks = Array.from({ length: 101 }, (_, index) => task(`guest-${index + 1}`, `Guest ${index + 1}`));
  const transfers = [];
  let transferCalls = 0;
  await withPage(t, async ({ page }) => {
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
    expectedSyncConflicts: 2,
    async respondSync(request) {
      if (!request.transferId) return syncSuccess(request);
      transfers.push(request);
      transferCalls += 1;
      if (transferCalls === 2 || transferCalls === 3) return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
      return syncSuccess(request);
    },
  });
});

const expiryDevice = 'browser-expiry-device';
const expiredCursor = 'cursor-before-retention';
const expiredEditAt = '2026-11-01T12:00:00.000Z';
const baselineCursor = 'cursor-after-full-resync';
const keepTask = task('independent-account-task', 'Independent account task');
const collectionFor = { task: 'tasks', todo: 'todos', reminder: 'reminders', workspace: 'workspaceEntries' };
const durableKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;

const expiryEnglish = {
  ...english, dialog: 'Sync history expired', reopen: 'Review saved changes', create: 'Create copy', later: 'Later',
};
const expiryRussian = {
  ...russian, dialog: 'История синхронизации истекла', reopen: 'Проверить сохранённые изменения',
  chooseList: 'Список для связанных задач', move: 'Перенести задачи', later: 'Позже',
};

function accountRecord(entity, payload, revision) {
  if (entity === 'task') {
    const { reminders, ...wireTask } = payload;
    payload = wireTask;
  }
  return { entity, entityId: payload.id, revision, deleted: false, payload };
}

function recordKey({ entity, entityId }) {
  return `${entity}:${entityId}`;
}

async function accountState(page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key)), durableKey);
}

function containsLocalRecord(value, expected) {
  if (!value || typeof value !== 'object') return false;
  if (Object.entries(expected).every(([key, field]) => value[key] === field)) return true;
  return Object.values(value).some((part) => containsLocalRecord(part, expected));
}

async function withExpiredRecord(t, { entity, original, related = [], offlineTaskEdit, copy, viewport }, run) {
  const { remote: reminderRemote, ...localFields } = original;
  const old = {
    operationId: `expired-${entity}-operation`, entity, entityId: original.id, kind: 'upsert',
    baseRevision: 7, occurredAt: expiredEditAt,
    payload: reminderRemote ? { ...localFields, state: reminderRemote.state } : original,
  };
  const independent = accountRecord('task', keepTask, 40);
  const baseline = [independent, ...related];
  const localRelated = related.map((record) => offlineTaskEdit && recordKey(record) === recordKey(offlineTaskEdit)
    ? accountRecord('task', offlineTaskEdit.payload, offlineTaskEdit.baseRevision) : record);
  const localBaseline = [independent, ...localRelated];
  const remote = new Map(baseline.map((record) => [recordKey(record), record]));
  const snapshot = { formatVersion: 2, tasks: [], todos: [], reminders: [], workspaceEntries: [] };
  for (const record of [...localBaseline, { entity, payload: original }]) {
    snapshot[collectionFor[record.entity]].push(record.payload);
  }
  const pending = offlineTaskEdit ? [offlineTaskEdit, old] : [old];
  const durable = {
    version: 1, uid: account.id, generation: 1, deviceId: expiryDevice, cursor: expiredCursor,
    snapshot, revisions: { [recordKey(old)]: old.baseRevision, ...Object.fromEntries(localBaseline.map((record) => [recordKey(record), record.revision])) },
    pending, conflicts: [],
  };
  const calls = [];
  const accepted = [];
  let readRequestedTaskLifetime;
  let revision = 60;

  await withPage(t, async ({ page, reload, openPeer, verifyDiagnostics }) => {
    await page.waitForFunction(({ key, id }) => JSON.parse(localStorage.getItem(key))?.blockedOperationIds?.includes(id),
      { key: durableKey, id: old.operationId });
    assert.deepEqual(calls.slice(0, 3).map(({ cursor, operations }) => [cursor, operations]), [
      [expiredCursor, pending], [null, []], [baselineCursor, [old]],
    ], 'the expired edit reached the account boundary, a full read-only resync, and exactly one unchanged retry');
    if (offlineTaskEdit) assert.equal(readRequestedTaskLifetime, true, 'the full read requests current task lifetime evidence');
    assert.ok(calls.every(({ expectedUid, deviceId, transferId }) => expectedUid === account.id && deviceId === expiryDevice && !transferId),
      'the expiry path binds the same verified account and installation');
    verifyDiagnostics();
    t.diagnostic(`${entity}: stale request, null-cursor baseline and recordless retry reached for ${original.id}`);
    const dialog = page.getByRole('dialog', { name: copy.dialog, exact: true });
    const retained = async () => {
      const value = await accountState(page);
      assert.deepEqual(value.snapshot[collectionFor[entity]].find(({ id }) => id === original.id), original,
        'the complete unaccepted edit remains in the local account snapshot');
      assert.deepEqual(value.snapshot.tasks.filter(({ id }) => related.some((record) => record.entity === 'task' && record.entityId === id))
        .map(({ id, title, workspace }) => ({ id, title, workspace })).sort((a, b) => a.id.localeCompare(b.id)),
      localRelated.filter((record) => record.entity === 'task')
        .map(({ payload: { id, title, workspace } }) => ({ id, title, workspace }))
        .sort((a, b) => a.id.localeCompare(b.id)), 'linked tasks remain in their original local list before consent');
    };
    const noWrite = () => {
      assert.deepEqual(calls.slice(3).flatMap(({ operations }) => operations), [], 'no additional mutation request before explicit confirmation');
      assert.deepEqual([...remote.values()], baseline, 'read-only resync and deferred decisions leave the account data intact');
      assert.deepEqual(accepted, [], 'no mutation was accepted before explicit confirmation');
    };
    const reopenFromProfile = async () => {
      const settings = await openProfile(page, copy);
      const opener = settings.getByRole('button', { name: copy.reopen, exact: true });
      await opener.press('Enter');
      await dialog.waitFor();
      await dialog.locator(':focus').waitFor();
      return opener;
    };
    const confirm = async (action) => {
      const acknowledgement = page.waitForResponse((response) => response.url() === new URL(syncPath, target).href
        && response.request().method() === 'POST' && response.status() === 200
        && response.request().postDataJSON().operations.length > 0);
      await action();
      const response = await (await acknowledgement).json();
      assert.ok(response.acknowledgements.length > 0, 'a confirmed action received a real response from the synthetic transport');
      await dialog.waitFor({ state: 'hidden' });
    };
    const verifyReload = async (originalFields) => {
      const savedOperations = accepted.slice();
      assert.ok(savedOperations.length > 0, 'reload check starts after a confirmed account write');
      const firstCall = calls.length;
      const bootstrap = page.waitForResponse((response) => response.url() === new URL(syncPath, target).href
        && response.request().method() === 'POST' && response.status() === 200);
      await reload();
      const response = await (await bootstrap).json();
      await page.waitForFunction(({ key, cursor }) => JSON.parse(localStorage.getItem(key))?.cursor === cursor,
        { key: durableKey, cursor: response.cursor });
      assert.deepEqual(calls.slice(firstCall).flatMap(({ operations }) => operations), [], 'reload performs no duplicate recovery write or deletion');
      assert.deepEqual(accepted, savedOperations, 'reload preserves the acknowledged operation set');
      assert.equal(await dialog.isVisible(), false, 'the resolved prompt does not recur on reload');
      assert.ok(containsLocalRecord(await accountState(page), originalFields), 'the original edit remains on-device after acknowledgement and reload');
      assert.deepEqual(remote.get(recordKey(independent)), independent, 'the unrelated account task remains unchanged');
    };

    await retained();
    noWrite();
    await assert.doesNotReject(dialog.waitFor(), `a real recovery prompt must offer choices for the retained ${entity}`);
    await dialog.locator(':focus').waitFor();
    await run({ page, dialog, retained, noWrite, reopenFromProfile, confirm, verifyReload, accepted, remote, calls, openPeer, verifyDiagnostics });
    assert.ok(calls.every(({ expectedUid, deviceId, transferId }) => expectedUid === account.id && deviceId === expiryDevice && !transferId),
      'all subsequent recovery traffic stays in the same account and device scope');
  }, {
    durable, async respondSync(request, transportRequest) {
      calls.push(request);
      if (request.cursor === expiredCursor) return { status: 409, body: { code: 'RESYNC_REQUIRED', retryable: false } };
      if (request.cursor === null) {
        readRequestedTaskLifetime = await transportRequest.headerValue('X-TimeTag-Task-Lifetime') === '1';
        const records = [...remote.values()];
        const changes = readRequestedTaskLifetime ? records : records.map(({ firstLiveRevision, ...record }) => record);
        return { ...syncSuccess(request), cursor: baselineCursor, changes };
      }
      if (request.operations.some(({ entityId }) => entityId === original.id)) {
        return { status: 409, body: {
          ...syncSuccess(request), cursor: baselineCursor, acknowledgements: [],
          rejected: request.operations.map(({ operationId }) => ({ operationId, code: 'CONFLICT', retryable: false })),
        } };
      }
      const acknowledgements = request.operations.map((operation) => {
        const { operationId, entity, entityId, kind, payload } = operation;
        accepted.push(operation);
        revision += 1;
        if (kind === 'upsert') remote.set(recordKey(operation), accountRecord(entity, payload, revision));
        else remote.delete(recordKey(operation));
        return { operationId, entityId, revision };
      });
      return { ...syncSuccess(request), cursor: `expiry-ack-${calls.length}`, acknowledgements };
    }, guestTasks: [], copy, viewport, expectedSyncConflicts: 2,
  });
}

test('an expired To-do stays local with Later and its reopened Copy sends one new item', async (t) => {
  const original = { id: 'expired-todo', title: 'Send the saved checklist', createdAt: expiredEditAt, updatedAt: expiredEditAt, completedAt: null };
  const copy = expiryEnglish;
  await withExpiredRecord(t, { entity: 'todo', original, copy }, async ({ page, dialog, retained, noWrite, reopenFromProfile, confirm, verifyReload, accepted, remote }) => {
    await dialog.getByText(original.title, { exact: false }).waitFor();
    const create = dialog.getByRole('button', { name: copy.create, exact: true });
    const later = dialog.getByRole('button', { name: copy.later, exact: true });
    assert.equal(await create.isEnabled(), true);
    await later.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: copy.profile, exact: true }).and(page.locator(':focus')).waitFor();
    await retained();
    noWrite();

    await reopenFromProfile();
    await dialog.getByText(original.title, { exact: false }).waitFor();
    noWrite();
    await confirm(() => create.press('Enter'));
    assert.equal(accepted.length, 1);
    const [operation] = accepted;
    assert.deepEqual([operation.entity, operation.kind, operation.baseRevision], ['todo', 'upsert', null]);
    assert.notEqual(operation.entityId, original.id);
    assert.deepEqual([operation.payload.id, operation.payload.title, operation.payload.completedAt], [operation.entityId, original.title, null]);
    assert.equal(remote.has(`todo:${original.id}`), false, 'the expired server identity is not recreated');
    await verifyReload({ id: original.id, title: original.title });
  });
});

test('an expired enabled reminder stays local with Later and reopens to create one disabled copy', async (t) => {
  const original = {
    id: 'expired-reminder', title: 'Review the saved reminder', enabled: true, kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2035-01-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2035-01-02T09:00:00.000Z' },
    remote: { state: 'active' },
  };
  const copy = expiryEnglish;
  await withExpiredRecord(t, { entity: 'reminder', original, copy }, async ({ page, dialog, retained, noWrite, reopenFromProfile, confirm, verifyReload, accepted, remote }) => {
    await dialog.getByText(original.title, { exact: false }).waitFor();
    const create = dialog.getByRole('button', { name: copy.create, exact: true });
    const later = dialog.getByRole('button', { name: copy.later, exact: true });
    assert.equal(await create.isEnabled(), true);
    await later.click();
    await dialog.waitFor({ state: 'hidden' });
    await retained();
    noWrite();

    const opener = await reopenFromProfile();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await opener.and(page.locator(':focus')).waitFor();
    await retained();
    noWrite();

    await opener.press('Enter');
    await dialog.getByText(original.title, { exact: false }).waitFor();
    await confirm(() => create.click());
    assert.equal(accepted.length, 1);
    const [operation] = accepted;
    assert.deepEqual([operation.entity, operation.kind, operation.baseRevision], ['reminder', 'upsert', null]);
    assert.notEqual(operation.entityId, original.id);
    assert.deepEqual([operation.payload.id, operation.payload.title, operation.payload.enabled], [operation.entityId, original.title, false]);
    assert.deepEqual(operation.payload.schedule, original.schedule);
    assert.equal(remote.has(`reminder:${original.id}`), false, 'the original reminder is never recreated on the account');
    await verifyReload({ id: original.id, title: original.title, enabled: true });
  });
});

test('compact Russian workspace recovery shows linked tasks and only moves them after a fresh explicit choice', async (t) => {
  const original = { id: 'expired-workspace', label: 'Локальный список с утраченным журналом изменений' };
  const firstList = { id: 'another-list', label: 'Другой существующий список' };
  const destination = { id: 'existing-target', label: 'Существующий список для длинных названий, которыми пользуется команда при планировании каждой новой недели' };
  const linked = [task('linked-one', 'Связанная задача перед переносом'), task('linked-two', 'Вторая связанная задача перед переносом')]
    .map((item) => ({ ...item, workspace: original.id }));
  const related = [accountRecord('workspace', firstList, 41), accountRecord('workspace', destination, 42),
    ...linked.map((item, index) => accountRecord('task', item, 43 + index))];
  const copy = expiryRussian;
  await withExpiredRecord(t, { entity: 'workspace', original, related, copy, viewport: { width: 360, height: 740 } },
    async ({ page, dialog, retained, noWrite, reopenFromProfile, confirm, verifyReload, accepted, remote }) => {
      const prepare = async () => {
        await dialog.getByText(original.label, { exact: false }).waitFor();
        for (const item of linked) await dialog.getByText(item.title, { exact: true }).waitFor();
        const picker = dialog.getByRole('combobox', { name: copy.chooseList, exact: true });
        const move = dialog.getByRole('button', { name: copy.move, exact: true });
        assert.equal(await picker.inputValue(), '', 'opening recovery never preselects a destination');
        assert.equal(await move.isEnabled(), false, 'confirmation is disabled until a destination is explicitly chosen');
        assert.ok(await dialog.evaluate((element) => {
          const { left, right } = element.getBoundingClientRect();
          return left >= 0 && right <= document.documentElement.clientWidth && element.scrollWidth <= element.clientWidth + 1;
        }), 'the recovery dialog with long list labels fits the compact viewport horizontally');
        return { picker, move };
      };
      await prepare();
      noWrite();
      await dialog.getByRole('button', { name: copy.later, exact: true }).press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      await retained();
      noWrite();

      const opener = await reopenFromProfile();
      const first = await prepare();
      await first.picker.selectOption({ label: firstList.label });
      assert.equal(await first.move.isEnabled(), true);
      noWrite();
      await first.move.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await opener.and(page.locator(':focus')).waitFor();
      await retained();
      noWrite();

      await opener.press('Enter');
      const second = await prepare();
      await second.picker.selectOption({ label: destination.label });
      assert.equal(await second.picker.inputValue(), destination.id);
      assert.equal(await second.move.isEnabled(), true);
      await second.picker.focus();
      await page.keyboard.press('Tab');
      await dialog.locator(':focus').waitFor();
      assert.equal(await second.picker.and(page.locator(':focus')).count(), 0, 'Tab advances from the selected destination within the modal');
      noWrite();
      await confirm(() => second.move.press('Enter'));
      assert.deepEqual(accepted.map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload.title, payload.workspace]).sort(),
        linked.map(({ id, title }) => ['task', id, 'upsert', title, destination.id]).sort(), 'one write per linked task targets only the chosen existing list');
      assert.deepEqual([...remote.values()].filter(({ entity }) => entity === 'workspace'), related.filter(({ entity }) => entity === 'workspace'),
        'neither a new workspace nor an update or deletion of either existing list is sent');
      await verifyReload({ id: original.id, label: original.label });
    });
});

function partialWorkspaceRecovery(copy) {
  const original = { id: 'expired-partial-list', label: 'Previous agenda list' };
  const destination = { id: 'partial-recovery-target', label: 'Next agenda list' };
  const eligible = { ...task('eligible-linked-task', copy.eligible), workspace: original.id };
  const retained = { ...task('restored-linked-task', copy.retained), workspace: original.id, updatedAt: expiredEditAt };
  const offlineTaskEdit = {
    operationId: 'obsolete-offline-task-edit', entity: 'task', entityId: retained.id, kind: 'upsert',
    baseRevision: 43, occurredAt: expiredEditAt, payload: accountRecord('task', retained, 43).payload,
  };
  const restored = {
    ...accountRecord('task', { ...retained, title: copy.restored, workspace: destination.id }, 49), firstLiveRevision: 48,
  };
  const related = [accountRecord('workspace', destination, 42), accountRecord('task', eligible, 44), restored];
  return { original, destination, eligible, retained, offlineTaskEdit, restored, related };
}

for (const copy of [
  { ...expiryEnglish, chooseList: 'List for linked tasks', move: 'Move tasks', stay: 'Will stay on this device',
    all: 'All', taskOptions: 'Task options', taskActions: 'Task actions',
    markDone: 'Mark as done', saved: 'Saved on this device',
    eligible: 'Prepare the next agenda', retained: 'Offline edits to the old agenda', restored: 'Agenda restored on another device' },
  { ...expiryRussian, stay: 'Останутся на этом устройстве',
    all: 'Все', taskOptions: 'Действия с задачей', taskActions: 'Действия с задачей',
    markDone: 'Отметить выполненной', saved: 'Сохранено на этом устройстве',
    eligible: 'Подготовить новую повестку', retained: 'Локальные правки к старой повестке', restored: 'Повестка восстановлена на другом устройстве' },
]) {
  test(`${copy.locale} workspace recovery explains which task stays local and moves only the eligible task`, async (t) => {
    const { original, destination, eligible, retained, offlineTaskEdit, restored, related } = partialWorkspaceRecovery(copy);
    const viewport = { width: 360, height: 740 };

    await withExpiredRecord(t, { entity: 'workspace', original, related, offlineTaskEdit, copy, viewport },
      async ({ page, dialog, noWrite, verifyReload, accepted, remote, calls, verifyDiagnostics }) => {
        assert.equal((await accountState(page)).revisions[recordKey(restored)], restored.revision,
          'the full read imported the newer account revision for the same identity');
        assert.ok(offlineTaskEdit.baseRevision < restored.firstLiveRevision, 'the held edit predates the restored lifetime');
        const eligibleTitle = dialog.getByText(copy.eligible, { exact: true });
        const retainedTitle = dialog.getByText(copy.retained, { exact: true });
        await eligibleTitle.waitFor();
        await retainedTitle.waitFor();
        assert.equal(await dialog.getByText(copy.restored, { exact: true }).count(), 0,
          'the local disclosure must identify the offline edit by its own title');

        const offeredList = dialog.getByRole('list').filter({ has: page.getByText(copy.eligible, { exact: true }) });
        const retainedList = dialog.getByRole('list').filter({ has: page.getByText(copy.retained, { exact: true }) });
        const heading = dialog.getByRole('heading', { name: copy.stay, exact: true });
        const headingVisible = await heading.isVisible();
        const headingAssociated = headingVisible && await retainedList.count() === 1 && await retainedList.evaluate((list, headingText) => {
          const headings = [...list.closest('dialog').querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')];
          const disclosure = headings.find((item) => item.textContent.trim() === headingText);
          if (!disclosure) return false;
          const labelIds = list.getAttribute('aria-labelledby')?.split(/\s+/) ?? [];
          return Boolean(disclosure.id && labelIds.includes(disclosure.id)) || disclosure.nextElementSibling === list
            || (list.parentElement.contains(disclosure) && list.parentElement.querySelectorAll('ul,ol,[role="list"]').length === 1);
        }, copy.stay);
        const offeredItems = await offeredList.getByRole('listitem').allTextContents();
        const retainedItems = await retainedList.getByRole('listitem').allTextContents();
        const picker = dialog.getByRole('combobox', { name: copy.chooseList, exact: true });
        const move = dialog.getByRole('button', { name: copy.move, exact: true });
        assert.equal(await picker.inputValue(), '', 'the existing destination starts unselected');
        assert.equal(await move.isEnabled(), false, 'the move requires a destination');
        noWrite();
        await picker.selectOption({ label: destination.label });
        assert.equal(await picker.inputValue(), destination.id);
        assert.equal(await move.isEnabled(), true);
        noWrite();
        const beforeConfirmation = calls.length;

        const error = dialog.getByRole('alert');
        const [outcome] = await Promise.all([
          Promise.race([
            page.waitForResponse((response) => response.url() === new URL(syncPath, target).href
              && response.request().method() === 'POST' && response.status() === 200
              && response.request().postDataJSON().operations.length > 0)
              .then(async (response) => ({ acknowledgements: (await response.json()).acknowledgements })),
            error.waitFor().then(async () => ({ refused: await error.innerText() })),
          ]),
          move.press('Enter'),
        ]);
        const writes = calls.slice(beforeConfirmation).flatMap(({ operations }) => operations);
        const summary = ({ entity, entityId, kind, baseRevision, payload }) => [entity, entityId, kind, baseRevision, payload?.title, payload?.workspace];
        const actual = { headingVisible, headingAssociated, offeredItems, retainedItems, refused: outcome.refused ?? null,
          writes: writes.map(summary), accepted: accepted.map(summary) };
        const expectedWrite = ['task', eligible.id, 'upsert', 44, copy.eligible, destination.id];
        const retainedFields = { id: retained.id, title: copy.retained, workspace: original.id };
        assert.ok(containsLocalRecord(await accountState(page), retainedFields), 'the offline edit remains on this device after the action');
        assert.deepEqual(remote.get(recordKey(restored)), restored, 'the restored account version is untouched');
        assert.deepEqual([...remote.values()].filter(({ entity }) => entity === 'workspace'), related.filter(({ entity }) => entity === 'workspace'),
          'the expired list is never recreated and the destination is unchanged');
        verifyDiagnostics();
        t.diagnostic(`Submitted the selected destination after checking zero writes: ${JSON.stringify(actual)}`);
        assert.deepEqual(actual, { headingVisible: true, headingAssociated: true, offeredItems: [copy.eligible], retainedItems: [copy.retained],
          refused: null, writes: [expectedWrite], accepted: [expectedWrite] }, 'the dialog separates the two tasks and confirmation sends only the eligible one');
        assert.deepEqual(outcome.acknowledgements, [{ operationId: writes[0].operationId, entityId: eligible.id, revision: remote.get(recordKey(writes[0])).revision }]);
        await dialog.waitFor({ state: 'hidden' });

        const visibleVersions = async () => {
          const all = page.getByRole('tab', { name: copy.all, exact: true });
          await all.click();
          await all.and(page.locator('[aria-selected="true"]')).waitFor();
          const taskRow = (title) => page.locator('[data-timer-mode]').filter({ has: page.getByText(title, { exact: true }) });
          await taskRow(copy.eligible).getByText(destination.label, { exact: true }).waitFor();
          const restoredRow = taskRow(copy.restored);
          const restoredVisible = await restoredRow.getByText(copy.restored, { exact: true }).isVisible();
          let restoredEditable = false;
          if (restoredVisible) {
            await restoredRow.getByRole('button', { name: copy.taskOptions, exact: true }).click();
            const actions = page.getByRole('dialog', { name: copy.taskActions, exact: true });
            await actions.waitFor({ state: 'visible' });
            const done = actions.getByRole('button', { name: copy.markDone, exact: true });
            restoredEditable = await done.isVisible() && await done.isEnabled();
            await page.keyboard.press('Escape');
            await actions.waitFor({ state: 'hidden' });
          }
          const obsoleteRows = await taskRow(copy.retained).count();

          const settings = await openProfile(page, copy);
          const accountPanel = settings.getByRole('tabpanel', { name: copy.account, exact: true });
          await accountPanel.getByText(account.email, { exact: false }).waitFor();
          const savedHeading = accountPanel.getByRole('heading', { name: copy.saved, exact: true });
          const savedGroup = savedHeading.locator('xpath=ancestor::*[self::section or @role="group" or @role="region"][1]')
            .filter({ hasNot: page.getByText(account.email, { exact: false }) });
          const profileDraftVisible = await savedGroup.getByText(copy.retained, { exact: true }).isVisible();
          const profileEditingControls = profileDraftVisible ? await savedGroup.locator(
            ':is(button, input:not([readonly]), textarea:not([readonly]), select, [contenteditable="true"], [role="button"], [role="textbox"]:not([aria-readonly="true"]), [role="combobox"], [role="checkbox"], [role="switch"]):visible',
          ).count() : null;
          return { restoredVisible, restoredEditable, obsoleteRows, profileDraftVisible, profileEditingControls };
        };

        const afterConfirmation = await visibleVersions();
        await verifyReload(retainedFields);
        const afterReload = await visibleVersions();
        assert.deepEqual(calls.slice(beforeConfirmation).flatMap(({ operations }) => operations), writes,
          'viewing All and the Profile draft before and after reload adds no account writes');
        assert.deepEqual(accepted, writes, 'the eligible task remains the only acknowledged write');
        verifyDiagnostics();
        const expectedVersions = { restoredVisible: true, restoredEditable: true, obsoleteRows: 0,
          profileDraftVisible: true, profileEditingControls: 0 };
        t.diagnostic(`All and Profile reached after confirmation and reload: ${JSON.stringify({ afterConfirmation, afterReload })}`);
        assert.deepEqual({ afterConfirmation, afterReload }, { afterConfirmation: expectedVersions, afterReload: expectedVersions },
          'All shows the editable restored account task and Profile shows the obsolete draft as read-only');
      });
  });
}

test('a stale tab pin stays in the read-only workspace draft without offering a copy after reload', async (t) => {
  const copy = {
    ...expiryEnglish, eligible: 'Prepare the next agenda', retained: 'Offline edits to the old agenda',
    restored: 'Agenda restored on another device',
  };
  const { original, destination, eligible, retained, offlineTaskEdit, restored, related } = partialWorkspaceRecovery(copy);
  const viewport = { width: 360, height: 740 };
  await withExpiredRecord(t, { entity: 'workspace', original, related, offlineTaskEdit, copy, viewport },
    async ({ page, dialog, openPeer, noWrite, confirm, calls, accepted, remote, verifyDiagnostics }) => {
      const peer = await openPeer();
      const peerRecovery = peer.getByRole('dialog', { name: copy.dialog, exact: true });
      await peerRecovery.getByText(copy.retained, { exact: true }).waitFor();
      await peerRecovery.getByRole('button', { name: copy.later, exact: true }).click();
      await peerRecovery.waitFor({ state: 'hidden' });

      const selectAll = async () => {
        const all = peer.getByRole('tab', { name: 'All', exact: true });
        await all.click();
        await all.and(peer.locator('[aria-selected="true"]')).waitFor();
      };
      const row = (title) => peer.locator('[data-timer-mode]').filter({ has: peer.getByText(title, { exact: true }) });
      const actions = peer.getByRole('dialog', { name: 'Task actions', exact: true });
      await selectAll();
      await row(copy.retained).getByRole('button', { name: 'Task options', exact: true }).click();
      const pin = actions.getByRole('button', { name: 'Pin task', exact: true });
      await pin.waitFor({ state: 'visible' });
      assert.equal(await pin.isEnabled(), true, 'the peer has a stale, unpinned task open before the other tab confirms');

      await dialog.getByRole('combobox', { name: 'List for linked tasks', exact: true }).selectOption(destination.id);
      noWrite();
      const beforeConfirmation = calls.length;
      await confirm(() => dialog.getByRole('button', { name: 'Move tasks', exact: true }).press('Enter'));
      const writes = calls.slice(beforeConfirmation).flatMap(({ operations }) => operations);
      assert.deepEqual(writes.map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload.workspace]), [
        ['task', eligible.id, 'upsert', destination.id],
      ], 'tab A writes only the explicitly selected linked-task move');
      assert.deepEqual(accepted, writes, 'the only attempted operation received an acknowledgement');
      assert.equal(await row(copy.retained).isVisible(), true, 'tab B still displays the obsolete task after the acknowledgement');
      await pin.click();
      t.diagnostic('Tab A acknowledged the move while tab B still displayed the obsolete task; tab B clicked Pin task.');

      const legacyDialog = peer.getByRole('dialog', { name: 'Saved task history expired', exact: true });
      const copyAction = legacyDialog.getByRole('button', { name: 'Create copy', exact: true });
      const observeVersions = async () => {
        await row(copy.restored).waitFor();
        const automaticCopy = await copyAction.isVisible();
        if (await legacyDialog.isVisible()) {
          await legacyDialog.getByRole('button', { name: 'Later', exact: true }).click();
          await legacyDialog.waitFor({ state: 'hidden' });
        }
        await row(copy.restored).getByRole('button', { name: 'Task options', exact: true }).click();
        const done = actions.getByRole('button', { name: 'Mark as done', exact: true });
        await done.waitFor();
        const restoredEditable = await done.isEnabled();
        await peer.keyboard.press('Escape');
        await actions.waitFor({ state: 'hidden' });

        const settings = await openProfile(peer);
        const panel = settings.getByRole('tabpanel', { name: 'Account', exact: true });
        await panel.getByText(account.email, { exact: false }).waitFor();
        const draft = panel.getByRole('region', { name: 'Saved on this device', exact: true })
          .getByRole('listitem').filter({ has: peer.getByText(copy.retained, { exact: true }) });
        const draftText = await draft.isVisible() ? await draft.innerText() : null;
        const editingControls = draftText === null ? null : await draft.locator(
          ':is(button, input:not([readonly]), textarea:not([readonly]), select, [contenteditable="true"], [role="button"], [role="textbox"]:not([aria-readonly="true"]), [role="combobox"], [role="checkbox"], [role="switch"]):visible',
        ).count();
        const reviewTask = panel.getByRole('button', { name: 'Review saved task', exact: true });
        const reviewTaskOffered = await reviewTask.isVisible();
        let reopenedCopy = false;
        if (reviewTaskOffered) {
          await reviewTask.click();
          await legacyDialog.waitFor();
          reopenedCopy = await copyAction.isVisible();
          await legacyDialog.getByRole('button', { name: 'Later', exact: true }).click();
          await legacyDialog.waitFor({ state: 'hidden' });
        }
        const savedPin = containsLocalRecord(await accountState(peer),
          { id: retained.id, title: retained.title, workspace: original.id, pinned: true });
        return { draftText, editingControls, restoredEditable, obsoleteRows: await row(copy.retained).count(),
          savedPin, automaticCopy, reviewTaskOffered, reopenedCopy };
      };
      const beforeReload = await observeVersions();

      const bootstrap = peer.waitForResponse((response) => response.url() === new URL(syncPath, target).href
        && response.request().method() === 'POST' && response.status() === 200
        && response.request().postDataJSON().operations.length === 0);
      await peer.reload({ waitUntil: 'domcontentloaded' });
      const { cursor } = await (await bootstrap).json();
      await peer.waitForFunction(({ key, cursor }) => JSON.parse(localStorage.getItem(key))?.cursor === cursor,
        { key: durableKey, cursor });
      const automaticPrompt = await legacyDialog.isVisible();
      if (automaticPrompt) {
        await legacyDialog.getByRole('button', { name: 'Later', exact: true }).click();
        await legacyDialog.waitFor({ state: 'hidden' });
      }
      await selectAll();
      const afterReload = await observeVersions();
      t.diagnostic('Before and after the peer reload pull: ' + JSON.stringify({ beforeReload, automaticPrompt, afterReload }));
      assert.deepEqual(calls.slice(beforeConfirmation).flatMap(({ operations }) => operations), writes,
        'pinning, viewing the draft, and the observed read-only reload pull send zero unconfirmed operations');
      assert.deepEqual(accepted, writes);
      assert.deepEqual(remote.get(recordKey(restored)), restored, 'the restored account task is unchanged');
      verifyDiagnostics();

      const expected = { draftVisible: true, pinned: true, editingControls: 0, restoredEditable: true, obsoleteRows: 0,
        savedPin: true, automaticCopy: false, reviewTaskOffered: false, reopenedCopy: false };
      const summarize = ({ draftText, ...observed }) =>
        ({ ...observed, draftVisible: draftText !== null, pinned: /\bPinned\b/.test(draftText ?? '') });
      assert.deepEqual({ beforeReload: summarize(beforeReload), automaticPrompt, afterReload: summarize(afterReload) },
        { beforeReload: expected, automaticPrompt: false, afterReload: expected },
        'Profile shows the pinned, read-only local draft without a legacy Copy offer, and the restored task remains editable');
    });
});

async function checkTaskVersionConflict(t, { id, pendingId, localTitle, accountTitle = localTitle, localList, accountList = localList }) {
  const placementOnly = localList.id !== accountList.id;
  const local = { ...task(id, localTitle), workspace: localList.id };
  const accountVersion = accountRecord('task', { ...local, title: accountTitle, workspace: accountList.id }, 72);
  const workspaces = placementOnly ? [localList, accountList] : [localList];
  const lists = workspaces.map((workspace, index) => accountRecord('workspace', workspace, 70 - index));
  const pending = {
    operationId: pendingId, entity: 'task', entityId: local.id, kind: 'upsert',
    baseRevision: 71, occurredAt: local.updatedAt, payload: accountRecord('task', local, 71).payload,
  };
  const durable = {
    version: 1, uid: account.id, generation: 1, deviceId: 'browser-version-choice', cursor: 'confirmed-placement',
    snapshot: { formatVersion: 2, tasks: [local], todos: [], reminders: [], workspaceEntries: workspaces },
    revisions: { [recordKey(pending)]: pending.baseRevision, ...Object.fromEntries(lists.map((list) => [recordKey(list), list.revision])) },
    pending: [pending], conflicts: [],
  };
  let serverRecord = accountVersion;
  const writes = [];
  const accepted = [];

  await withPage(t, async ({ page, verifyDiagnostics }) => {
    const dialog = page.getByRole('dialog', { name: 'Choose which version to keep', exact: true });
    await dialog.waitFor();
    const deviceVersion = dialog.getByText(`This device: ${local.title}`, { exact: false });
    const otherVersion = dialog.getByText(`Account version: ${accountVersion.payload.title}`, { exact: false });
    await deviceVersion.waitFor();
    await otherVersion.waitFor();
    const summaries = placementOnly ? [await deviceVersion.innerText(), await otherVersion.innerText()] : [];
    assert.equal(await dialog.getByRole('button', { name: 'Keep account version', exact: true }).isEnabled(), true);
    assert.deepEqual(writes, [pending], 'the only attempted write is the stale device edit');
    assert.deepEqual(accepted, [], 'no account write is accepted before explicit choice');
    assert.deepEqual(serverRecord, accountVersion, 'the independent account version survives the conflict');
    verifyDiagnostics();

    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.url() === new URL(syncPath, target).href
        && candidate.request().method() === 'POST' && candidate.status() === 200
        && candidate.request().postDataJSON().operations.length > 0),
      dialog.getByRole('button', { name: 'Keep this device version', exact: true }).click(),
    ]);
    const [operation] = accepted;
    assert.equal(accepted.length, 1, 'explicit selection writes one task version');
    assert.equal(writes.length, 2, 'the rejected edit and confirmed choice are the only attempted writes');
    assert.deepEqual([operation.entity, operation.entityId, operation.kind, operation.baseRevision],
      ['task', local.id, 'upsert', accountVersion.revision]);
    assert.deepEqual([serverRecord.payload.title, serverRecord.payload.workspace], [local.title, localList.id]);
    assert.deepEqual((await response.json()).acknowledgements,
      [{ operationId: operation.operationId, entityId: local.id, revision: serverRecord.revision }]);
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('tab', { name: localList.label, exact: true }).click();
    await page.getByText(local.title, { exact: true }).waitFor();
    if (placementOnly) {
      verifyDiagnostics();
      t.diagnostic(`The placement conflict reached both version summaries ${JSON.stringify(summaries)}. Explicit device choice ACKed one upsert to ${serverRecord.payload.workspace}.`);
      assert.deepEqual(summaries.map((summary) => workspaces.filter(({ label }) => summary.includes(label)).map(({ label }) => label)),
        [[localList.label], [accountList.label]], 'each version summary shows its own visible list name');
      assert.ok(summaries.every((summary) => workspaces.every(({ id: workspaceId }) => !summary.includes(workspaceId))),
        'the version summaries hide opaque list IDs');
    } else {
      assert.equal(await page.getByText(accountVersion.payload.title, { exact: true }).count(), 0);
      t.diagnostic('The correlated 409 reached the version dialog. Choosing the device title updated the original task in the confirmed list.');
    }
  }, {
    durable, guestTasks: [], viewport: { width: 360, height: 740 }, expectedSyncConflicts: 1,
    respondSync(request) {
      const result = syncSuccess(request);
      if (!request.operations.length) {
        return { ...result, changes: request.cursor === null ? [...lists, serverRecord] : [] };
      }
      assert.equal(request.transferId, undefined);
      assert.equal(request.deviceId, durable.deviceId);
      const [operation] = request.operations;
      assert.equal(request.operations.length, 1);
      assert.deepEqual([operation.entity, operation.entityId, operation.kind], ['task', local.id, 'upsert']);
      writes.push(operation);
      const { operationId, entityId, baseRevision } = operation;
      if (baseRevision !== serverRecord.revision) {
        return { status: 409, body: { ...result, cursor: request.cursor, acknowledgements: [],
          conflicts: [{ operationId, entityId, baseRevision, serverRecord }] } };
      }
      accepted.push(operation);
      serverRecord = accountRecord('task', operation.payload, serverRecord.revision + 1);
      return { ...result, acknowledgements: [{ operationId, entityId, revision: serverRecord.revision }] };
    },
  });
}

test('compact sync conflict shows both titles and keeps the chosen version in the confirmed list', async (t) => {
  await checkTaskVersionConflict(t, {
    id: 'task-with-divergent-titles', pendingId: 'stale-title-edit',
    localTitle: 'Title saved on this device', accountTitle: 'Title changed on another device',
    localList: { id: 'confirmed-list', label: 'Confirmed list' },
  });
});

test('compact placement-only sync conflict shows both list names and writes the chosen placement', async (t) => {
  await checkTaskVersionConflict(t, {
    id: 'task-with-divergent-placement', pendingId: 'stale-placement-edit', localTitle: 'Plan the next release',
    localList: { id: 'ws-7f2c6d90', label: 'Release planning for the next product launch' },
    accountList: { id: 'ws-af15e4b7', label: 'Customer feedback for the next round of updates' },
  });
});

const reminderChoiceEnglish = {
  ...english, choose: 'Choose a task', noSelection: 'Select an account task', resume: 'Finish agreed move', later: 'Later',
};
const reminderChoiceRussian = {
  ...russian, choose: 'Выберите задачу', noSelection: 'Выберите задачу аккаунта', resume: 'Завершить согласованный перенос', later: 'Позже',
};

function interruptedReminderMove({ duplicateTitle = false } = {}) {
  const guest = task('shared-task', 'Guest version before Keep Both');
  const original = task(guest.id, 'Original account task');
  const chosen = task('possible-copy-one', 'First possible destination');
  const other = task('possible-copy-two', 'Second possible destination');
  const localReminder = {
    id: 'guest-linked-reminder', title: 'Guest reminder waiting for a task', taskId: guest.id,
    enabled: false, kind: 'scheduled',
    schedule: { cadence: 'once', localDate: '2035-01-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2035-01-02T09:00:00.000Z' },
    remote: { state: 'cancelled' },
  };
  const eveningGuest = task('evening-shared-task', 'Evening guest task');
  const eveningReminder = {
    ...localReminder, id: 'guest-evening-reminder', taskId: eveningGuest.id,
    schedule: { ...localReminder.schedule, localTime: '18:30', nextOccurrenceAt: '2035-01-02T18:30:00.000Z' },
  };
  // The legacy cleanup digest uses the original guest value, including its old task ID.
  const { remote: { state }, ...wireReminder } = localReminder;
  const existingReminder = accountRecord('reminder', { ...wireReminder, state, id: 'account-original-reminder', title: 'Existing account reminder' }, 44);
  const todo = (id, title) => ({ id, title, createdAt: guest.createdAt, updatedAt: guest.updatedAt, completedAt: null });
  const unchanged = todo('unchanged-todo', 'Already moved To-do');
  const consented = todo('edited-todo', 'To-do before local edit');
  const edited = { ...consented, title: 'To-do edited after consent', updatedAt: '2035-01-01T01:00:00.000Z' };
  const fresh = todo('new-todo', 'To-do added after consent');
  const rootTransferId = 'browser-interrupted-reminder-consent';
  const operation = (operationId, entity, payload) => ({
    operationId, entity, entityId: payload.id, kind: 'upsert', baseRevision: null, occurredAt: guest.updatedAt, payload,
  });
  const acceptedTodos = [operation('unchanged-todo-move', 'todo', unchanged), operation('edited-todo-move', 'todo', consented)];
  const oldReminder = operation('rejected-reminder-move', 'reminder', { ...wireReminder, state });
  const pendingReminders = [oldReminder];
  const guestTasks = [guest];
  const guestReminders = [localReminder];
  if (duplicateTitle) {
    const { remote: { state }, ...wireEveningReminder } = eveningReminder;
    pendingReminders.push(operation('rejected-evening-reminder-move', 'reminder', { ...wireEveningReminder, state }));
    guestTasks.push(eveningGuest);
    guestReminders.push(eveningReminder);
  }
  const acknowledged = acceptedTodos.map(({ entity, entityId, operationId }, index) => ({ entity, entityId, operationId, revision: 45 + index }));
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const cleanupDigests = [...acceptedTodos, ...pendingReminders].map(({ entity, entityId, operationId, payload }) => ({
    entity, entityId, operationId, digest: digest(entity === 'reminder' ? guestReminders.find((reminder) => reminder.id === entityId) : payload),
  }));
  const workspaceEntries = [{ id: 'work', label: 'Work' }, { id: 'home', label: 'Home' }];
  const records = [accountRecord('task', original, 41), accountRecord('task', chosen, 42),
    accountRecord('task', other, 43), existingReminder, accountRecord('todo', unchanged, 45), accountRecord('todo', consented, 46)];
  const guestSnapshot = { formatVersion: 2, tasks: guestTasks, reminders: guestReminders, todos: [unchanged, edited, fresh] };
  const durable = {
    version: 1, uid: account.id, generation: 1, deviceId: 'browser-interrupted-reminder-device', cursor: 'cursor-before-reminder-choice',
    snapshot: { formatVersion: 2, tasks: [original, chosen, other], reminders: [{ ...localReminder, id: existingReminder.entityId, title: existingReminder.payload.title }],
      todos: [unchanged, consented], workspaceEntries },
    revisions: Object.fromEntries(records.map((record) => [recordKey(record), record.revision])),
    pending: [], conflicts: [],
    // A previous client persisted a partial ACK and dropped the conflicting task row after Keep Both.
    // The old envelope has no consent-scoped evidence tying either live destination to that row.
    guestTransfer: {
      rootTransferId, generation: 1, nextBatch: 1, acknowledgements: acknowledged, cleanupDigests,
      sourceDigest: digest({ ...guestSnapshot, todos: [unchanged, consented], workspaceEntries }),
      batches: [
        { transferId: `${rootTransferId}-1`, operations: acceptedTodos },
        { transferId: `${rootTransferId}-2`, operations: pendingReminders },
      ],
    },
  };
  return { chosen, other, oldReminder, localReminder, acknowledged, rootTransferId, guestSnapshot, durable, records, edited, fresh, pendingReminders };
}

async function withInterruptedReminderMove(t, copy, run, options) {
  const seed = interruptedReminderMove(options);
  const { durable, guestSnapshot, rootTransferId, acknowledged, records } = seed;
  const remote = new Map(records.map((record) => [recordKey(record), record]));
  const writes = [];
  const accepted = [];
  const releaseAcknowledgement = Promise.withResolvers();
  let holdAcknowledgement = false;
  let deletedTask;

  await withPage(t, async ({ page, api, openPeer, reload, verifyDiagnostics }) => {
    const dialog = await transferDialog(page);
    const resume = dialog.getByRole('button', { name: copy.resume, exact: true });
    await resume.waitFor();
    assert.ok(api.some(({ method, path, query, body }) => method === 'POST' && path === syncPath && query === ''
      && body.expectedUid === account.id && body.deviceId === durable.deviceId && body.operations.length === 0),
    'the observed app has pulled the same synthetic account before showing Resume');

    const receipt = async () => {
      const state = await accountState(page);
      return { partial: state.guestTransfer?.acknowledgements, completed: state.completedTransfers ?? [], completedRoots: state.completedTransferIds ?? [] };
    };
    const beforeReceipt = { partial: acknowledged, completed: [], completedRoots: [] };
    const assertNoWrite = async () => {
      assert.deepEqual(writes, [], 'no mutation was attempted');
      assert.deepEqual(accepted, [], 'no new write was acknowledged');
      assert.deepEqual(await receipt(), beforeReceipt, 'opening, selection, dismissal, or stale choice does not advance receipts');
      assert.deepEqual(await storedGuestSnapshot(page), guestSnapshot, 'no guest record leaves storage before its permitted cleanup');
      assert.deepEqual([...remote.values()], records.map((record) => record.entityId === deletedTask?.entityId ? deletedTask : record),
        'existing account rows and reminder linkage are unchanged by the choice');
      verifyDiagnostics();
    };
    await assertNoWrite();
    t.diagnostic('Observed read-only account pull, pending Resume, unchanged prior ACKs, and intact guest snapshot.');

    const choice = dialog.getByRole('combobox', { name: copy.choose, exact: true });
    const assertChoiceAvailable = async () => {
      assert.equal(await choice.isVisible(), true, `Resume asks which task to link using the accessible label “${copy.choose}”`);
      const liveNames = await choice.getByRole('option').allTextContents();
      assert.ok(liveNames.includes(seed.chosen.title) && liveNames.includes(seed.other.title), 'the choices identify the live account tasks by visible names');
      assert.equal(await choice.inputValue(), '', 'an ambiguous reminder has no preselected destination');
      assert.equal(await resume.isEnabled(), false, 'Resume cannot submit an unresolved reminder');
    };
    const selectDestination = async () => {
      await assertChoiceAvailable();
      await choice.selectOption({ label: seed.chosen.title });
      assert.deepEqual(await choice.locator('option:checked').allTextContents(), [seed.chosen.title]);
      assert.equal(await resume.isEnabled(), true, 'selection makes the explicit Resume action available');
      await assertNoWrite();
    };
    const makeDestinationStale = async () => {
      deletedTask = { entity: 'task', entityId: seed.chosen.id, revision: 80, deleted: true };
      remote.set(recordKey(deletedTask), deletedTask);
      await openPeer();
      await page.waitForFunction(({ key, id, revision }) => {
        const state = JSON.parse(localStorage.getItem(key));
        return state?.revisions[`task:${id}`] === revision && !state.snapshot.tasks.some((task) => task.id === id);
      }, { key: durableKey, id: deletedTask.entityId, revision: deletedTask.revision });
    };
    const reloadAfterPull = async () => {
      const [response] = await Promise.all([
        page.waitForResponse((response) => response.url() === new URL(syncPath, target).href && response.status() === 200
          && response.request().method() === 'POST' && response.request().postDataJSON().operations.length === 0),
        reload(),
      ]);
      const { cursor } = await response.json();
      await page.waitForFunction(({ key, cursor }) => JSON.parse(localStorage.getItem(key))?.cursor === cursor,
        { key: durableKey, cursor });
    };
    const confirm = async () => {
      holdAcknowledgement = true;
      try {
        const [request] = await Promise.all([
          page.waitForRequest((request) => request.url() === new URL(syncPath, target).href
            && request.method() === 'POST' && request.postDataJSON().operations.length > 0),
          resume.press('Enter'),
        ]);
        assert.deepEqual(await storedGuestSnapshot(page), guestSnapshot, 'the request in flight does not authorize cleanup');
        assert.deepEqual(await receipt(), beforeReceipt, 'a selected destination and sent request do not constitute a server ACK');
        return request.postDataJSON();
      } finally {
        releaseAcknowledgement.resolve();
      }
    };
    await run({ page, dialog, resume, reloadAfterPull, choice, selectDestination, assertNoWrite, makeDestinationStale,
      confirm, receipt, writes, remote, accepted, seed, verifyDiagnostics });
  }, {
    guestTasks: guestSnapshot.tasks, guestReminders: guestSnapshot.reminders, guestTodos: guestSnapshot.todos,
    durable, copy, viewport: copy.language === 'ru' ? { width: 360, height: 740 } : { width: 1280, height: 800 },
    expectedSyncConflicts: 0,
    async respondSync(request) {
      const response = syncSuccess(request);
      if (!request.operations.length) return { ...response, changes: deletedTask ? [deletedTask] : [] };
      writes.push(request);
      if (holdAcknowledgement) await releaseAcknowledgement.promise;
      const acknowledgements = request.operations.map((operation, index) => {
        const { entity, entityId, operationId, payload, kind } = operation;
        const revision = 90 + index;
        remote.set(recordKey(operation), kind === 'delete' ? { entity, entityId, revision, deleted: true } : accountRecord(entity, payload, revision));
        accepted.push(operation);
        return { operationId, entityId, revision };
      });
      return { ...response, acknowledgements };
    },
  });
}

for (const copy of [reminderChoiceEnglish, reminderChoiceRussian]) {
  test(`${copy.locale} interrupted guest reminder requires a task choice and explicit Resume`, async (t) => {
    await withInterruptedReminderMove(t, copy, async ({ page, dialog, reloadAfterPull, selectDestination, confirm, receipt, writes, accepted, remote, seed, verifyDiagnostics }) => {
      await selectDestination();
      const attempt = await confirm();
      assert.equal(attempt.expectedUid, account.id);
      assert.equal(typeof attempt.transferId, 'string', 'the write uses the consented transfer path');
      assert.deepEqual(attempt.operations.map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload.taskId]), [
        ['reminder', seed.localReminder.id, 'upsert', seed.chosen.id],
      ], 'explicit Resume attempts one reminder write to the selected task, with no replay of the rejected link or earlier operations');
      assert.notDeepEqual(attempt.operations[0], seed.oldReminder);
      await dialog.waitFor({ state: 'hidden' });
      const after = await storedGuestSnapshot(page);
      assert.deepEqual(after.reminders, [seed.localReminder], 'cleanup retains the original local reminder together with its unacknowledged guest task');
      assert.deepEqual(after.todos, [seed.edited, seed.fresh], 'cleanup removes the previously acknowledged unchanged row and retains the edited and new rows');
      assert.deepEqual(after.tasks, seed.guestSnapshot.tasks, 'cleanup does not remove the unrelated unacknowledged guest task');
      assert.deepEqual(await receipt(), { partial: undefined, completed: [], completedRoots: [seed.rootTransferId] },
        'completion stays bound to the original consent root and its cleanup receipt is consumed');
      await reloadAfterPull();
      assert.deepEqual(await storedGuestSnapshot(page), after, 'the acknowledged cleanup and retained local rows survive reload');
      assert.deepEqual(writes, [attempt], 'opening, selecting, and reloading do not resend the reminder');
      assert.deepEqual(accepted, attempt.operations, 'the targeted write received the only acknowledgement in this browser session');
      assert.deepEqual([...remote.values()], [...seed.records, accountRecord('reminder', attempt.operations[0].payload, 90)],
        'the server fixture contains exactly one imported reminder and preserves all existing account records and links');
      verifyDiagnostics();
    });
  });
}

test('dismissing the interrupted reminder choice retains the guest reminder and prior receipts', async (t) => {
  await withInterruptedReminderMove(t, reminderChoiceEnglish, async ({ page, dialog, reloadAfterPull, assertNoWrite }) => {
    await dialog.getByRole('button', { name: reminderChoiceEnglish.later, exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await reloadAfterPull();
    const settings = await openProfile(page);
    await settings.getByRole('button', { name: reminderChoiceEnglish.resume, exact: true }).click();
    await dialog.waitFor();
    await assertNoWrite();
    t.diagnostic('Later closed the dialog. After reload, reopening the agreed move still retained the reminder and prior ACKs.');
  });
});

test('a selected reminder destination deleted by another tab cannot be used on Resume', async (t) => {
  await withInterruptedReminderMove(t, reminderChoiceRussian, async ({ dialog, resume, choice, selectDestination, makeDestinationStale, assertNoWrite, reloadAfterPull, seed }) => {
    await selectDestination();
    await makeDestinationStale();
    t.diagnostic('The selected task was live at selection. A peer pull persisted its deletion before the Resume action.');
    if (await resume.count() && await resume.isEnabled()) await resume.press('Enter');
    await Promise.race([
      dialog.waitFor({ state: 'hidden' }),
      choice.getByRole('option', { name: seed.chosen.title, exact: true }).waitFor({ state: 'detached' }),
      resume.locator('xpath=self::*[@disabled]').waitFor({ state: 'attached' }),
      dialog.getByRole('alert').waitFor(),
    ]);
    await assertNoWrite();
    await reloadAfterPull();
    await assertNoWrite();
  });
});

async function readReminderChooserPrompts(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
      nodeId: root.nodeId, selector: `${transferDialogSelector} select`,
    });
    return await Promise.all(nodeIds.map(async (nodeId) => {
      const { nodes: [chooser] } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
      return { role: chooser.role?.value, name: chooser.name?.value, description: chooser.description?.value };
    }));
  } finally {
    await cdp.detach();
  }
}

for (const copy of [reminderChoiceEnglish, reminderChoiceRussian]) {
  test(`${copy.locale} same-title guest reminders can be identified and linked independently`, async (t) => {
    await withInterruptedReminderMove(t, copy, async ({ page, dialog, resume, assertNoWrite, confirm, writes, accepted, remote, seed }) => {
      const choices = dialog.getByRole('combobox');
      assert.equal(await choices.count(), 2, 'the interrupted move asks about both guest reminders');
      for (const choice of await choices.all()) {
        assert.equal(await choice.inputValue(), '', 'an ambiguous reminder starts without a chosen destination');
        assert.deepEqual(await choice.locator('option[value=""]').allTextContents(), [copy.noSelection], 'the blank option is localized');
      }
      assert.equal(await resume.isEnabled(), false, 'the transfer cannot resume until both choices are made');

      const prompts = await readReminderChooserPrompts(page);
      assert.deepEqual(prompts.map(({ role }) => role), ['combobox', 'combobox'], 'both task choosers are in the Chromium accessibility tree');
      const assignments = [
        { reminder: seed.pendingReminders[0], context: /Guest version before Keep Both|\b0?9:00\b/i, destination: seed.chosen },
        { reminder: seed.pendingReminders[1], context: /Evening guest task|\b18:30\b|\b0?6:30\s*p\.?m\.?\b/i, destination: seed.other },
      ];
      const visible = await Promise.all(assignments.map(({ context }) => dialog.getByText(context).filter({ visible: true }).count()));
      const matchingChoices = assignments.map(({ context }) => prompts.flatMap(({ name, description }, index) =>
        context.test(`${name ?? ''} ${description ?? ''}`) ? [index] : []));
      t.diagnostic(`Source contexts visible: ${JSON.stringify(visible)}; Chromium chooser prompts: ${JSON.stringify(prompts)}`);
      assert.deepEqual({ visible: visible.map(Boolean), distinguishable: matchingChoices.every((matches) => matches.length === 1)
        && matchingChoices[0][0] !== matchingChoices[1][0] }, { visible: [true, true], distinguishable: true },
      'each same-title reminder has its own visible source context and a matching accessible chooser prompt');

      for (const [index, { destination }] of assignments.entries()) {
        const choice = choices.nth(matchingChoices[index][0]);
        await choice.selectOption({ label: destination.title });
        assert.deepEqual(await choice.locator('option:checked').allTextContents(), [destination.title]);
        assert.equal(await resume.isEnabled(), index === assignments.length - 1, 'one source choice cannot resolve the other');
        await assertNoWrite();
      }

      await confirm();
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(writes.every(({ expectedUid, transferId }) => expectedUid === account.id && typeof transferId === 'string'),
        'the writes belong to the account and its agreed transfer');
      const operations = writes.flatMap((request) => request.operations);
      const links = operations.map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload.taskId]).sort();
      assert.deepEqual(links, assignments.map(({ reminder, destination }) => ['reminder', reminder.entityId, 'upsert', destination.id]).sort(),
        'explicit Resume writes each reminder once with its own chosen task');
      for (const { reminder, destination } of assignments) {
        const operation = operations.find(({ entityId }) => entityId === reminder.entityId);
        assert.deepEqual(operation.payload, { ...reminder.payload, taskId: destination.id }, 'relinking preserves the same reminder and schedule');
        assert.notEqual(operation.operationId, reminder.operationId, 'the rejected original operation is not replayed');
      }
      assert.deepEqual(accepted, operations, 'the synthetic transport acknowledged only the two selected reminder writes');
      assert.equal(remote.size, seed.records.length + assignments.length, 'the result adds exactly two account reminders');
      for (const record of seed.records) assert.deepEqual(remote.get(recordKey(record)), record, 'existing account records and links are unchanged');
    }, { duplicateTitle: true });
  });
}
