const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003') throw new Error('Use an isolated loopback TimeTag server.');

async function withPage(run, viewport = { width: 1280, height: 800 }, initScript) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  if (initScript) await page.addInitScript(initScript);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('favicon.ico')) errors.push(message.text()); });
  await page.route('**/api/account/current', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally { await context.close(); await browser.close(); }
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  await page.getByText(title, { exact: true }).waitFor();
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

async function pinTask(page, title) {
  const row = await addTask(page, title);
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  const desktopPin = page.getByRole('menuitem', { name: 'Pin task', exact: true });
  if (await desktopPin.isVisible()) {
    await desktopPin.click();
  } else {
    const compactActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await compactActions.getByRole('button', { name: 'Pin task', exact: true }).click();
  }
  const pinnedToggle = page.getByRole('button', { name: /^Pinned · 1$/ });
  if (await pinnedToggle.getAttribute('aria-expanded') === 'false') await pinnedToggle.click();
  const pinned = page.locator('#timetag-pinned-panel');
  await pinned.waitFor();
  return pinned;
}

async function openListsSettings(page) {
  const directTrigger = page.getByRole('button', { name: 'Settings', exact: true });
  if (await directTrigger.isVisible()) {
    await directTrigger.click();
  } else {
    await page.getByRole('button', { name: /^(Open profile|Profile)$/ }).click();
    const accountMenu = page.getByRole('menu', { name: 'Account', exact: true });
    await accountMenu.waitFor({ state: 'visible' });
    await accountMenu.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  }
  const dialog = page.locator('section#timetag-settings-panel[aria-label="Settings"]');
  await dialog.waitFor({ state: 'visible' });
  const navigation = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
  if (await navigation.isVisible())
    await navigation.getByRole('button', { name: 'Lists', exact: true }).click();
  else {
    const allSections = dialog.getByRole('button', { name: 'All sections', exact: true });
    if (await allSections.isVisible()) await allSections.click();
    await dialog.getByRole('button', { name: 'Lists', exact: true }).click();
  }
  return dialog;
}

async function createListFromSettings(dialog, label) {
  const name = dialog.getByRole('textbox', { name: 'List name', exact: true });
  await name.fill(label);
  await dialog.getByRole('button', { name: 'Create list', exact: true }).click();
}

function workspaceRow(dialog, label) {
  return dialog.getByRole('listitem').filter({ hasText: label });
}

function installWorkspaceFailureProbe() {
  const workspaceKey = 'timetag-workspaces';
  const nativeSetItem = Storage.prototype.setItem;
  let rejectWorkspaceWrites = false;

  Storage.prototype.setItem = function setItem(key, value) {
    if (rejectWorkspaceWrites && key === workspaceKey)
      throw new DOMException('workspace storage unavailable', 'QuotaExceededError');
    return nativeSetItem.call(this, key, value);
  };

  window.__timetagWorkspaceFailureProbe = {
    deny() { rejectWorkspaceWrites = true; },
    allow() { rejectWorkspaceWrites = false; },
    writeEntries(entries) { nativeSetItem.call(window.localStorage, workspaceKey, JSON.stringify(entries)); },
  };
}

function paintedStyle(element) {
  const style = getComputedStyle(element);
  return [style.backgroundColor, style.borderColor, style.color, style.boxShadow, style.opacity].join('|');
}

async function waitForPaint(page, locator, expected, changed) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const current = await locator.evaluate(paintedStyle);
    if ((changed && current !== expected) || (!changed && current === expected)) return current;
    await page.waitForTimeout(25);
  }
  assert.fail(changed ? 'hover paint did not differ from neutral paint' : 'pointer leave did not restore neutral paint');
}

async function assertVisibleSvg(locator, message) {
  const svg = locator.locator('svg[aria-hidden="true"]').first();
  assert.ok(await svg.count() > 0, `${message} exposes an SVG`);
  const metrics = await svg.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const painted = element.getBBox();
    return { width: rect.width, height: rect.height, opacity: Number(style.opacity), display: style.display, paintedWidth: painted.width, paintedHeight: painted.height };
  });
  assert.ok(metrics.width > 0 && metrics.height > 0 && metrics.opacity > 0 && metrics.display !== 'none', `${message} is visibly rendered`);
  assert.ok(metrics.paintedWidth > 0 && metrics.paintedHeight > 0, `${message} contains painted SVG geometry`);
}

test('full-row workspace creation selects the new workspace and composer Options retains it for the created task', async () => {
  await withPage(async page => {
    const tablist = page.getByRole('tablist', { name: 'Lists', exact: true });
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home']);
    const addWorkspace = page.getByRole('button', { name: 'Add list', exact: true });
    await addWorkspace.click();
    const name = page.getByRole('textbox', { name: 'List name', exact: true });
    await name.press('Enter');
    assert.equal(await name.evaluate((element) => document.activeElement === element), true, 'an empty workspace name keeps focus in its editable row');
    await page.keyboard.press('Escape');
    assert.equal(await addWorkspace.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to the add-workspace trigger');

    await addWorkspace.click();
    await name.fill('Studio');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const tab = page.getByRole('tab', { name: 'Studio', exact: true });
    assert.equal(await tab.getAttribute('aria-selected'), 'true', 'new workspace is selected through its complete row');
    await page.waitForFunction((element) => document.activeElement === element, await tab.elementHandle());
    assert.equal(await tab.evaluate((element) => document.activeElement === element), true, 'Create moves focus to the new workspace tab');
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home', 'Studio'], 'creating a workspace retains the default workspace tabs');

    await page.getByRole('button', { name: 'Show options', exact: true }).click();
    const options = page.locator('#task-composer-details');
    const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Studio', exact: true }).click();
    assert.match(await workspace.textContent(), /Studio/, 'the Options panel retains the selected workspace');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill('Studio task');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    await page.getByText('Studio task', { exact: true }).waitFor();
  });
});

test('Settings keeps a custom list ID through rename and rolls back durable list mutations before retrying', async () => {
  await withPage(async page => {
    const lists = await openListsSettings(page);
    await createListFromSettings(lists, 'Client notes');
    await workspaceRow(lists, 'Client notes').waitFor();
    await lists.getByRole('button', { name: 'All sections', exact: true }).click();
    await lists.getByRole('button', { name: 'Back to tasks', exact: true }).click();

    const original = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces'))
      .find((entry) => entry.label === 'Client notes'));
    assert.ok(original?.id, 'Settings creates a durable custom list registry entry');
    assert.equal(await page.getByRole('tab', { name: 'Client notes', exact: true }).getAttribute('aria-selected'), 'true', 'creating through Settings selects the new list');
    await pinTask(page, 'Client notes membership fixture');

    const renameSettings = await openListsSettings(page);
    const originalRow = workspaceRow(renameSettings, 'Client notes');
    await originalRow.getByRole('button', { name: 'Rename list', exact: true }).click();
    const renameInput = renameSettings.getByRole('textbox', { name: 'Rename the “Client notes” list', exact: true });
    await renameInput.fill('Client archive');
    await renameSettings.getByRole('button', { name: 'Save name', exact: true }).click();
    await workspaceRow(renameSettings, 'Client archive').waitFor();
    const collisionInput = renameSettings.getByRole('textbox', { name: 'List name', exact: true });
    await collisionInput.fill(' work ');
    await renameSettings.getByRole('button', { name: 'Create list', exact: true }).click();
    await renameSettings.getByRole('alert').waitFor();
    assert.equal(await collisionInput.getAttribute('aria-invalid'), 'true', 'an invalid create exposes its invalid state to assistive technology');
    assert.equal(await collisionInput.getAttribute('aria-describedby'), 'timetag-workspace-create-error', 'an invalid create describes its field-level error');
    await page.waitForFunction((element) => document.activeElement === element, await collisionInput.elementHandle());
    assert.equal(await collisionInput.evaluate((element) => document.activeElement === element), true, 'an invalid create keeps focus in the field that needs correction');
    await collisionInput.fill('  CLIENT ARCHIVE  ');
    await renameSettings.getByRole('button', { name: 'Create list', exact: true }).click();
    await renameSettings.getByText('A list with a similar name already exists.', { exact: true }).waitFor();
    await renameSettings.getByRole('button', { name: 'All sections', exact: true }).click();
    await renameSettings.getByRole('button', { name: 'Back to tasks', exact: true }).click();

    const renamed = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces'))
      .find((entry) => entry.label === 'Client archive'));
    assert.equal(renamed?.id, original.id, 'rename changes only the label, never the custom list ID');
    assert.equal(await page.getByRole('tab', { name: 'Client archive', exact: true }).getAttribute('aria-selected'), 'true', 'the active tab remains selected after rename');

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await page.getByRole('tab', { name: 'Client archive', exact: true }).click();
    await page.getByLabel('Matching tasks', { exact: true }).getByText('Client notes membership fixture', { exact: true }).waitFor();
    const persistedPinned = page.getByRole('button', { name: /^Pinned · 1$/ });
    if (await persistedPinned.getAttribute('aria-expanded') === 'false') await persistedPinned.click();
    await page.locator('#timetag-pinned-panel').getByRole('heading', { name: 'Client notes membership fixture', exact: true }).waitFor();

    const failureSettings = await openListsSettings(page);
    await page.evaluate(() => window.__timetagWorkspaceFailureProbe.deny());
    await createListFromSettings(failureSettings, 'Retry list');
    await failureSettings.getByText('Couldn’t save this list. Try again.', { exact: true }).waitFor();
    assert.equal(await workspaceRow(failureSettings, 'Retry list').count(), 0, 'a failed create never adds a phantom settings row');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces')).some((entry) => entry.label === 'Retry list')), false, 'a failed create never publishes a phantom registry entry');

    await page.evaluate(() => {
      const entries = JSON.parse(localStorage.getItem('timetag-workspaces'));
      window.__timetagWorkspaceFailureProbe.writeEntries([...entries, { id: 'fresh-registry', label: 'Fresh registry' }]);
      window.__timetagWorkspaceFailureProbe.allow();
    });
    await failureSettings.getByRole('button', { name: 'Retry', exact: true }).click();
    await workspaceRow(failureSettings, 'Retry list').waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces')).map((entry) => entry.label)), ['Work', 'Home', 'Client archive', 'Fresh registry', 'Retry list'], 'Retry re-reads the latest durable registry instead of overwriting another update');

    const retryRow = workspaceRow(failureSettings, 'Retry list');
    await retryRow.getByRole('button', { name: 'Rename list', exact: true }).click();
    const retryRenameInput = failureSettings.getByRole('textbox', { name: 'Rename the “Retry list” list', exact: true });
    await retryRenameInput.fill('client archive');
    await failureSettings.getByRole('button', { name: 'Save name', exact: true }).click();
    await failureSettings.getByText('A list with a similar name already exists.', { exact: true }).waitFor();
    const renameErrorId = await retryRenameInput.getAttribute('aria-describedby');
    assert.equal(await retryRenameInput.getAttribute('aria-invalid'), 'true', 'an invalid rename exposes its invalid state to assistive technology');
    assert.ok(renameErrorId, 'an invalid rename points to its field-level error');
    await failureSettings.locator(`#${renameErrorId}`).getByText('A list with a similar name already exists.', { exact: true }).waitFor();
    await page.waitForFunction((element) => document.activeElement === element, await retryRenameInput.elementHandle());
    assert.equal(await retryRenameInput.evaluate((element) => document.activeElement === element), true, 'an invalid rename keeps focus in the field that needs correction');
    await retryRenameInput.fill('Retried rename');
    await page.evaluate(() => window.__timetagWorkspaceFailureProbe.deny());
    await failureSettings.getByRole('button', { name: 'Save name', exact: true }).click();
    await failureSettings.getByText('Couldn’t save this list. Try again.', { exact: true }).waitFor();
    await workspaceRow(failureSettings, 'Retry list').waitFor();
    assert.equal(await workspaceRow(failureSettings, 'Retried rename').count(), 0, 'a failed rename retains the prior durable label');
    await page.evaluate(() => window.__timetagWorkspaceFailureProbe.allow());
    await failureSettings.getByRole('button', { name: 'Retry', exact: true }).click();
    const freshRenameInput = failureSettings.getByRole('textbox', { name: 'Rename the “Retry list” list', exact: true });
    await freshRenameInput.waitFor();
    assert.equal(await freshRenameInput.inputValue(), 'Retry list', 'Retry reopens rename from the current durable label instead of replaying a stale proposal');
    await freshRenameInput.fill('Retried rename');
    await failureSettings.getByRole('button', { name: 'Save name', exact: true }).click();
    await workspaceRow(failureSettings, 'Retried rename').waitFor();

    const retryId = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces'))
      .find((entry) => entry.label === 'Retried rename').id);
    const renamedRetryRow = workspaceRow(failureSettings, 'Retried rename');
    await renamedRetryRow.getByRole('button', { name: 'Rename list', exact: true }).click();
    const staleRenameInput = failureSettings.getByRole('textbox', { name: 'Rename the “Retried rename” list', exact: true });
    await staleRenameInput.fill('Stale overwrite');
    await page.evaluate((id) => {
      const entries = JSON.parse(localStorage.getItem('timetag-workspaces'));
      window.__timetagWorkspaceFailureProbe.writeEntries(entries.map((entry) => entry.id === id ? { ...entry, label: 'Peer replacement' } : entry));
    }, retryId);
    await failureSettings.getByRole('button', { name: 'Save name', exact: true }).click();
    await failureSettings.getByText('Couldn’t save this list. Try again.', { exact: true }).waitFor();
    assert.equal(await page.evaluate((id) => JSON.parse(localStorage.getItem('timetag-workspaces'))
      .find((entry) => entry.id === id).label, retryId), 'Peer replacement', 'a same-ID peer replacement is never overwritten by a stale rename target');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces'))
      .some((entry) => entry.label === 'Stale overwrite')), false, 'a stale rename target fails closed without a durable write');

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    const refreshedSettings = await openListsSettings(page);
    const peerReplacementRow = workspaceRow(refreshedSettings, 'Peer replacement');
    await peerReplacementRow.waitFor();
    await page.evaluate(() => window.__timetagWorkspaceFailureProbe.deny());
    page.once('dialog', dialog => dialog.accept());
    await peerReplacementRow.getByRole('button', { name: /^Remove/ }).click();
    await refreshedSettings.getByText('Couldn’t save this list. Try again.', { exact: true }).waitFor();
    await workspaceRow(refreshedSettings, 'Peer replacement').waitFor();
    await page.evaluate(() => window.__timetagWorkspaceFailureProbe.allow());
    page.once('dialog', dialog => dialog.accept());
    await refreshedSettings.getByRole('button', { name: 'Retry', exact: true }).click();
    await workspaceRow(refreshedSettings, 'Peer replacement').waitFor({ state: 'detached' });
  }, { width: 390, height: 740 }, installWorkspaceFailureProbe);
});

test('Settings rejects labels that normalize to the synthetic All list and permits a corrected custom list', async () => {
  await withPage(async page => {
    await page.getByRole('tab', { name: 'Work', exact: true }).click();
    const lists = await openListsSettings(page);
    const name = lists.getByRole('textbox', { name: 'List name', exact: true });

    await createListFromSettings(lists, 'All!');
    await lists.getByText('“All” is used for the tab that shows every task.', { exact: true }).waitFor();
    assert.equal(await name.getAttribute('aria-invalid'), 'true', 'a label that normalizes to All exposes the existing localized validation state');
    await page.waitForFunction((element) => document.activeElement === element, await name.elementHandle());
    assert.equal(await name.evaluate((element) => document.activeElement === element), true, 'the rejected synthetic All label keeps focus in the correction field');
    assert.equal(await workspaceRow(lists, 'All!').count(), 0, 'the rejected synthetic All label never creates a settings row');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces') ?? '[]').some((entry) => entry.id === 'all' || entry.label === 'All!')), false, 'the rejected synthetic All label never persists an aggregate registry entry');
    await lists.getByRole('button', { name: 'Close settings', exact: true }).click();
    assert.equal(await page.getByRole('tab', { name: 'Work', exact: true }).getAttribute('aria-selected'), 'true', 'rejecting the synthetic All identifier retains the prior selected list');

    const retryLists = await openListsSettings(page);
    await createListFromSettings(retryLists, 'Focus lane');
    await workspaceRow(retryLists, 'Focus lane').waitFor();
    await retryLists.getByRole('button', { name: 'Close settings', exact: true }).click();
    assert.equal(await page.getByRole('tab', { name: 'Focus lane', exact: true }).getAttribute('aria-selected'), 'true', 'a valid corrected list still creates and selects normally after reserved-name validation');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces')).some((entry) => entry.label === 'Focus lane' && entry.id !== 'all')), true, 'the corrected custom list persists with a non-aggregate identifier');
  });
});

test('filter applies immediately, exposes count and close separately, while search and Pinned remain usable on a narrow viewport', async () => {
  await withPage(async page => {
    await addTask(page, 'Duration list task');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filters = page.getByRole('dialog', { name: 'Filter', exact: true });
    await filters.waitFor();
    const mode = filters.getByRole('button', { name: /^Modes:/ });
    const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
    const reminders = filters.getByRole('combobox', { name: 'Reminders', exact: true });
    const [modeBox, timeLeftBox, remindersBox] = await Promise.all([mode.boundingBox(), timeLeft.boundingBox(), reminders.boundingBox()]);
    assert.ok(modeBox && timeLeftBox && remindersBox, 'the compact filter fields are measurable');
    assert.ok(Math.abs(modeBox.y - timeLeftBox.y) <= 2 && remindersBox.y >= modeBox.y + modeBox.height,
      'compact filters keep Modes and Time left in their first row and place Reminders beneath them');
    assert.ok(modeBox.x < timeLeftBox.x && remindersBox.width >= modeBox.width + timeLeftBox.width - 4,
      'compact Reminders spans the filter width below the two first-row fields');
    const compactChecks = filters.getByRole('checkbox');
    assert.equal(await compactChecks.count(), 3, 'compact filters retain their three stacked checks');
    const compactCheckBoxes = await Promise.all((await compactChecks.all()).map((check) => check.boundingBox()));
    assert.ok(compactCheckBoxes.every(Boolean) && compactCheckBoxes[0].y >= remindersBox.y + remindersBox.height
      && compactCheckBoxes.slice(1).every((box, index) => box.y > compactCheckBoxes[index].y),
    'compact filters stack their checks below the full-width Reminders field');
    await mode.click();
    const modeMenu = page.getByRole('menu');
    const timerMode = modeMenu.getByRole('menuitemcheckbox', { name: 'Timer', exact: true });
    await timerMode.click();
    const showResults = filters.getByRole('button', { name: 'Show 1 task', exact: true });
    await assert.doesNotReject(showResults.waitFor(), 'filter count reflects the single matching task');
    const showResultsBox = await showResults.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(timeLeftBox && showResultsBox && viewport, 'filter fields and the result action remain measurable on a narrow viewport');
    assert.equal(Math.round(timeLeftBox.height), 44, 'Time left retains the shared 44px compact field height');
    assert.equal(Math.round(showResultsBox.height), 44, 'Show results retains the shared 44px compact action height');
    const showResultsBottom = showResultsBox.y + showResultsBox.height;
    assert.ok(showResultsBottom <= viewport.height && showResultsBottom >= viewport.height - 96, 'Show results stays in the filter footer near the visible viewport edge');
    await timerMode.focus();
    await page.keyboard.press('Tab');
    await modeMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await timeLeft.elementHandle());
    assert.equal(await timeLeft.evaluate((element) => document.activeElement === element), true, 'forward Tab from a Modes menu item closes the portal menu and reaches Time left');

    await mode.click();
    await modeMenu.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await modeMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await mode.elementHandle());
    assert.equal(await mode.evaluate((element) => document.activeElement === element), true, 'Escape closes the Mode menu and restores its trigger focus');
    await filters.getByRole('button', { name: 'Close filters', exact: true }).click();
    await filters.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search tasks', exact: true }).fill('Duration list');
    await page.getByText('Duration list task', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await page.getByRole('button', { name: 'Collapse search', exact: true }).click();

    const row = page.getByText('Duration list task', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await sheet.getByRole('button', { name: 'Pin task', exact: true }).click();
    const pinnedToggle = page.getByRole('button', { name: /^Pinned · 1$/ });
    if (await pinnedToggle.getAttribute('aria-expanded') === 'false') await pinnedToggle.click();
    const pinned = page.locator('#timetag-pinned-panel');
    await pinned.waitFor();
    assert.match(await pinned.textContent(), /Duration list task/);
  }, { width: 390, height: 740 });
});

test('desktop results announce one concise count only while a search or filter limits the list', async () => {
  await withPage(async page => {
    await addTask(page, 'Concise count evidence');
    assert.equal(await page.getByText(/^Found \d+ of \d+$/, { exact: false }).count(), 0, 'an unrestricted desktop list does not repeat a result count beside status and heading');

    const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    await search.fill('Concise count evidence');
    const resultCounts = page.getByText('Found 1 of 1', { exact: true });
    await page.waitForFunction(() => [...document.querySelectorAll('[role="status"]')].some((element) => element.textContent === 'Found 1 of 1' && element.checkVisibility()));
    assert.equal(await resultCounts.count(), 1, 'a constrained desktop list exposes one concise result count');
    assert.equal(await page.getByText(/^Matching:/).count(), 0, 'the superseded verbose matching counter is absent');

    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await page.waitForFunction(() => ![...document.querySelectorAll('[role="status"]')].some((element) => element.textContent === 'Found 1 of 1' && element.checkVisibility()));
  }, { width: 1248, height: 900 });
});

test('filtering away an inline reminder retains its dirty draft until explicit Cancel permits another task', async () => {
  await withPage(async page => {
    const visibleRow = await addTask(page, 'Reminder next task');
    const hiddenRow = await addTask(page, 'Reminder draft task');
    await hiddenRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    const title = editor.getByLabel('What would you like to remember?', { exact: true });
    const editorRow = editor.locator('xpath=ancestor::div[contains(@class, "reminderEditorRow")]');
    await assert.doesNotReject(editorRow.waitFor(), 'the inline editor has its own persistent list row');
    assert.equal(await Promise.all([hiddenRow.elementHandle(), editorRow.elementHandle(), visibleRow.elementHandle()]).then(async ([rowA, draftRow, rowB]) => page.evaluate(([a, editorHost, b]) => a.parentElement === editorHost.parentElement && b.parentElement === editorHost.parentElement && a.nextElementSibling === editorHost && editorHost.nextElementSibling === b, [rowA, draftRow, rowB])), true, 'the native list DOM order is task A, its editor, then task B');
    const editorClose = editorRow.getByRole('button').first();
    await editorClose.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await hiddenRow.evaluate((row) => row.contains(document.activeElement)), true, 'reverse Tab from the editor reaches task A, not task B');
    await page.keyboard.press('Tab');
    assert.equal(await editorClose.evaluate((button) => document.activeElement === button), true, 'forward Tab returns from task A to its editor before task B');
    await title.fill('Draft that becomes filtered');

    const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    await search.fill('Reminder next task');
    await hiddenRow.waitFor({ state: 'detached' });
    await assert.doesNotReject(editor.waitFor(), 'the hidden task keeps its editor mounted rather than discarding an unsaved draft');
    assert.equal(await title.inputValue(), 'Draft that becomes filtered', 'filtering preserves all dirty reminder fields');
    assert.equal(await search.evaluate((element) => document.activeElement === element), true, 'preserving a hidden draft keeps keyboard focus in the search field');

    await visibleRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    await page.waitForFunction((element) => document.activeElement === element, await title.elementHandle());
    assert.equal(await title.inputValue(), 'Draft that becomes filtered', 'another task action resumes the retained draft instead of silently replacing it');

    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    await visibleRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    const visibleEditor = page.getByRole('form', { name: 'New reminder', exact: true });
    await assert.doesNotReject(visibleEditor.waitFor(), 'after an explicit discard, a different visible task can open its editor');
    assert.equal(await visibleEditor.getByLabel('What would you like to remember?', { exact: true }).inputValue(), 'Reminder next task', 'a different task starts from its own task-derived reminder title, without leaking A’s draft');
  });
});

test('Task options uses a horizontal ellipsis and retains keyboard access through its compact sheet and desktop menu', async () => {
  for (const width of [373, 1136]) {
    await withPage(async page => {
      const title = `Ellipsis ${width}`;
      const row = await addTask(page, title);
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const glyph = options.locator('svg');
      const bounds = await glyph.evaluate((element) => {
        const { width: paintedWidth, height: paintedHeight } = element.getBBox();
        return { paintedWidth, paintedHeight };
      });
      assert.ok(bounds.paintedWidth > 0 && bounds.paintedHeight > 0, 'Task options exposes a painted SVG glyph');
      assert.ok(bounds.paintedWidth > bounds.paintedHeight, 'Task options uses a horizontal rather than vertical ellipsis glyph');

      await options.focus();
      await page.keyboard.press('Enter');
      const overlay = width <= 480
        ? page.getByRole('dialog', { name: 'Task actions', exact: true })
        : page.getByRole('menu');
      await overlay.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'hidden' });
      await page.waitForFunction((element) => document.activeElement === element, await options.elementHandle());
      assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to Task options from its ' + (width <= 480 ? 'compact action sheet' : 'desktop menu'));
    }, { width, height: 800 });
  }
});

test('pinned Start gives visible hover feedback without mutating the timer and restores its neutral state', async () => {
  await withPage(async page => {
    const pinned = await pinTask(page, 'Pinned hover task');
    const primary = pinned.getByRole('button', { name: /^(Start|Pause)$/ });
    await primary.waitFor();
    if (await primary.getByText('Pause', { exact: true }).count()) {
      await primary.click();
    }
    const start = pinned.getByRole('button', { name: 'Start', exact: true });
    await start.waitFor();
    assert.equal(await start.isEnabled(), true, 'the pinned primary Start control is enabled');
    await page.mouse.move(0, 0);
    await page.waitForFunction((element) => !element.matches(':hover'), await start.elementHandle());
    const neutral = await start.evaluate(paintedStyle);
    await start.hover();
    await page.waitForFunction((element) => element.matches(':hover'), await start.elementHandle());
    const hovered = await waitForPaint(page, start, neutral, true);
    assert.notEqual(hovered, neutral, 'hover supplies visible theme-aware feedback rather than silently retaining the neutral paint');
    assert.equal(await start.getByText('Start', { exact: true }).count(), 1, 'hover does not change the primary action to Pause');

    await page.mouse.move(0, 0);
    await page.waitForFunction((element) => !element.matches(':hover'), await start.elementHandle());
    assert.equal(await waitForPaint(page, start, neutral, false), neutral, 'pointer leave restores the neutral Start paint');
    assert.equal(await start.isEnabled(), true, 'hover does not disable the primary Start control');
  }, { width: 1136, height: 800 });
});

test('Modes keeps its labelled full-width menu, glyphs, and forward Tab path across desktop and compact widths', async () => {
  for (const width of [1136, 672, 390, 320]) {
    await withPage(async page => {
      await page.getByRole('button', { name: 'Filter', exact: true }).click();
      const filters = width <= 640
        ? page.getByRole('dialog', { name: 'Filter', exact: true })
        : page.getByRole('region', { name: 'Task filters', exact: true });
      const mode = filters.getByRole('button', { name: /^Modes:/ });
      await assertVisibleSvg(mode, `Modes chevron at ${width}px`);
      await mode.click();
      const menu = page.getByRole('menu');
      await menu.waitFor({ state: 'visible' });
      const [triggerBox, menuBox] = await Promise.all([mode.boundingBox(), menu.boundingBox()]);
      assert.ok(triggerBox && menuBox, `Modes trigger and popup are measurable at ${width}px`);
      assert.ok(Math.abs(menuBox.width - triggerBox.width) <= 2, `Modes popup matches its trigger width at ${width}px`);
      const allModes = menu.getByRole('menuitem', { name: 'All modes', exact: true });
      const allModesTextBox = await allModes.getByText('All modes', { exact: true }).boundingBox();
      assert.ok(allModesTextBox && allModesTextBox.x - menuBox.x >= 8, `All modes keeps an 8px-or-greater inline inset at ${width}px`);
      const timer = menu.getByRole('menuitemcheckbox', { name: 'Timer', exact: true });
      assert.equal(await timer.getAttribute('aria-checked'), 'false', `Timer begins unchecked at ${width}px`);
      const timerCheckbox = timer.locator('span').first();
      const timerCheckboxMetrics = await timerCheckbox.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return { width: rect.width, height: rect.height, borderWidth: Number.parseFloat(style.borderTopWidth) };
      });
      assert.ok(timerCheckboxMetrics.width >= 12 && timerCheckboxMetrics.height >= 12 && timerCheckboxMetrics.borderWidth >= 1, `Timer has a visible unchecked square at ${width}px`);
      await assertVisibleSvg(allModes, `All modes selected check at ${width}px`);

      if (width === 390) {
        await timer.focus();
        await page.keyboard.press('Tab');
        await menu.waitFor({ state: 'hidden' });
        const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
        await page.waitForFunction((element) => document.activeElement === element, await timeLeft.elementHandle());
        assert.equal(await timeLeft.evaluate((element) => document.activeElement === element), true, 'forward Tab retains the established Mode-menu to Time-left focus path');
        await mode.click();
        await menu.waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await mode.evaluate((element) => document.activeElement === element), true, 'Escape retains the established Mode-menu focus restoration');
        await mode.click();
        await menu.waitFor({ state: 'visible' });
        await timer.focus();
        await page.keyboard.press('Shift+Tab');
        await menu.waitFor({ state: 'hidden' });
        const closeFilters = filters.getByRole('button', { name: 'Close filters', exact: true });
        await page.waitForFunction((element) => document.activeElement === element, await closeFilters.elementHandle());
        assert.equal(await closeFilters.evaluate((element) => document.activeElement === element), true, 'reverse Tab from a compact Modes item restores the Close filters control');
      }

      if (width === 1136) {
        await timer.focus();
        await page.keyboard.press('Shift+Tab');
        await menu.waitFor({ state: 'hidden' });
        const filterTrigger = page.getByRole('button', { name: 'Filter', exact: true });
        await page.waitForFunction((element) => document.activeElement === element, await filterTrigger.elementHandle());
        assert.equal(await filterTrigger.evaluate((element) => document.activeElement === element), true, 'reverse Tab from a desktop Modes item restores the Filter trigger');
      }

      if (width === 672) {
        await timer.click();
        assert.equal(await timer.getAttribute('aria-checked'), 'true', 'selecting Timer updates its checkbox state');
        await assertVisibleSvg(timer, 'Selected Timer check');
      }
    }, { width, height: 800 });
  }
});

test('desktop filters keep all fields, conditional low-time intervals, and a concise footer visible', async () => {
  await withPage(async page => {
    await addTask(page, 'Filter restoration task');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filters = page.getByRole('region', { name: 'Task filters', exact: true });
    const modes = filters.getByRole('button', { name: /^Modes:/ });
    const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
    const reminders = filters.getByRole('combobox', { name: 'Reminders', exact: true });
    const [modesBox, timeLeftBox, remindersBox] = await Promise.all([modes.boundingBox(), timeLeft.boundingBox(), reminders.boundingBox()]);
    assert.ok(modesBox && timeLeftBox && remindersBox, 'all three desktop filter fields are measurable');
    assert.ok(Math.abs(modesBox.y - timeLeftBox.y) <= 2 && Math.abs(timeLeftBox.y - remindersBox.y) <= 2,
      'desktop filters keep Modes, Time left, and Reminders in one row');
    assert.ok(Math.abs(modesBox.width - timeLeftBox.width) <= 2 && Math.abs(timeLeftBox.width - remindersBox.width) <= 2,
      'desktop filters give their three fields equal widths');
    const checks = filters.getByRole('checkbox');
    assert.equal(await checks.count(), 3, 'desktop filters render exactly three checks immediately below their fields');
    const checkBoxes = await Promise.all((await checks.all()).map((check) => check.boundingBox()));
    assert.ok(checkBoxes.every(Boolean) && checkBoxes.every((box) => box.y >= modesBox.y + modesBox.height),
      'the desktop checks remain below the field row');
    assert.equal(await filters.getByRole('button', { name: 'Show extra filters', exact: true }).count(), 0, 'desktop filters have no extra-filter disclosure');
    assert.equal(await filters.getByRole('heading').count(), 0, 'desktop filters do not repeat a filter title');
    assert.equal(await filters.getByRole('button', { name: 'Close filters', exact: true }).count(), 0, 'desktop filters do not repeat the compact close control');

    const lowTime = filters.getByRole('checkbox', { name: 'Running low on time or expired', exact: true });
    assert.equal(await filters.getByRole('combobox', { name: 'How far ahead to look', exact: true }).count(), 0, 'the low-time interval is absent until its check is selected');
    await lowTime.check();
    const ahead = filters.getByRole('combobox', { name: 'How far ahead to look', exact: true });
    await ahead.click();
    const intervalChoices = page.getByRole('listbox', { name: 'How far ahead to look', exact: true });
    await intervalChoices.waitFor({ state: 'visible' });
    const intervalDigits = (await intervalChoices.getByRole('option').allTextContents()).map((text) => text.replace(/\D/g, ''));
    assert.deepEqual(intervalDigits, ['5', '10', '30'], 'only 5, 10, and 30 minute low-time intervals are available');
    await page.keyboard.press('Escape');
    await intervalChoices.waitFor({ state: 'hidden' });
    await lowTime.uncheck();
    assert.equal(await ahead.count(), 0, 'clearing the low-time check removes its interval control');

    await assertVisibleSvg(timeLeft, 'Time-left clock trigger');
    await timeLeft.click();
    const timeChoices = page.getByRole('listbox', { name: 'Time left', exact: true });
    await timeChoices.waitFor({ state: 'visible' });
    await timeChoices.getByText('Minutes left', { exact: true }).waitFor();
    await timeChoices.getByText('Percent remaining', { exact: true }).waitFor();
    await timeChoices.getByRole('option', { name: 'Time is up', exact: true }).click();
    await timeLeft.click();
    await timeChoices.waitFor({ state: 'visible' });
    const selectedTime = timeChoices.getByRole('option', { name: 'Time is up', selected: true });
    await selectedTime.waitFor();
    await assertVisibleSvg(selectedTime, 'Selected time-left check');
    await page.keyboard.press('Escape');

    await assertVisibleSvg(reminders, 'Reminders bell trigger');
    assert.equal(await filters.getByText('Urgency levels', { exact: true }).count(), 0, 'extra filters no longer render a duplicate standalone Urgency levels row');
    await reminders.click();
    const reminderChoices = page.getByRole('listbox', { name: 'Reminders', exact: true });
    await reminderChoices.getByRole('option', { name: 'No reminders', exact: true }).click();
    assert.equal(await filters.getByRole('button', { name: 'Reset filters', exact: true }).isEnabled(), true, 'selecting real time and reminder filters enables Reset');
    const reset = filters.getByRole('button', { name: 'Reset filters', exact: true });
    const showTasks = filters.getByRole('button', { name: /^Show tasks · \d+$/, exact: true });
    const [resetBox, showTasksBox] = await Promise.all([reset.boundingBox(), showTasks.boundingBox()]);
    assert.ok(resetBox && showTasksBox && resetBox.x < showTasksBox.x, 'the desktop footer orders Reset filters before Show tasks and its count');
    assert.ok(Math.abs((showTasksBox.y + showTasksBox.height / 2) - (checkBoxes[0].y + checkBoxes[0].height / 2)) <= 3,
      'the desktop footer action stays aligned to the filter checks');
    await filters.getByRole('button', { name: 'Reset filters', exact: true }).click();
    assert.equal(await page.getByText(/^Found \d+ of \d+$/, { exact: false }).count(), 0, 'Reset removes the redundant unfiltered result count');
    assert.match(await timeLeft.innerText(), /^Any$/, 'Reset restores the short Time-left choice beneath its field caption');
    assert.match(await reminders.innerText(), /Any reminders/, 'Reset restores the Reminder choice');
    await showTasks.click();
    await filters.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await page.keyboard.press('Escape');
    await filters.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await page.getByRole('button', { name: 'Filter', exact: true }).elementHandle());
    assert.equal(await page.getByRole('button', { name: 'Filter', exact: true }).evaluate((element) => document.activeElement === element), true, 'Escape restores the desktop Filter trigger after closing filters');
  }, { width: 1136, height: 820 });
});
