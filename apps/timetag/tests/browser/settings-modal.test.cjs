const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

// Run against a local TimeTag URL. The caller supplies Playwright and Chrome;
// neither browser automation dependency is part of the app's dependency set.
const baseUrl = process.env.TIMETAG_E2E_URL;

if (!baseUrl) {
  throw new Error('TIMETAG_E2E_URL must name the disposable local TimeTag server to test.');
}

async function withPage(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openSettings(page) {
  const trigger = page.getByRole('button', { name: 'Settings' });
  await trigger.click();
  const dialog = page.locator('#timetag-settings-panel');
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  return { dialog, trigger };
}

async function afterAnimationFrames(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test('Settings is a centered native modal with retained controls', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);

    const modalState = await dialog.evaluate((element) => ({
      isNativeDialog: element instanceof HTMLDialogElement,
      isOpen: element.open,
      isModal: element.matches(':modal'),
      accessibleName: element.getAttribute('aria-label'),
    }));
    assert.equal(modalState.isNativeDialog, true);
    assert.equal(modalState.isOpen, true);
    assert.equal(modalState.isModal, true);
    assert.equal(modalState.accessibleName, 'Planner settings');

    await assert.doesNotReject(dialog.getByRole('heading', { name: 'Settings' }).waitFor());
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Close settings' }).waitFor());
    await assert.doesNotReject(dialog.getByLabel('Task spacing').waitFor());
    await assert.doesNotReject(dialog.getByLabel('Default duration').waitFor());
    await assert.doesNotReject(dialog.getByRole('heading', { name: 'Workspaces' }).waitFor());

    const geometry = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        centerDeltaX: Math.abs(rect.left + (rect.width / 2) - (window.innerWidth / 2)),
        centerDeltaY: Math.abs(rect.top + (rect.height / 2) - (window.innerHeight / 2)),
        fitsViewport: rect.top >= 0 && rect.left >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      };
    });
    assert.ok(geometry.centerDeltaX < 4, 'dialog must be horizontally centered, delta ' + geometry.centerDeltaX);
    assert.ok(geometry.centerDeltaY < 4, 'dialog must be vertically centered, delta ' + geometry.centerDeltaY);
    assert.equal(geometry.fitsViewport, true);
  });
});

test('Settings dismissal restores trigger and protects the planner shortcuts', async () => {
  await withPage(async (page) => {
    const taskInput = page.getByLabel('Add a new task');
    const searchInput = page.getByLabel('Search tasks');
    await taskInput.fill('Draft preserved by Settings');
    await searchInput.fill('Search preserved by Settings');

    const { dialog, trigger } = await openSettings(page);

    await page.keyboard.press('Control+k');
    assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true);
    assert.equal(await searchInput.evaluate((element) => document.activeElement === element), false);
    assert.equal(await searchInput.inputValue(), 'Search preserved by Settings');
    assert.equal(await taskInput.inputValue(), 'Draft preserved by Settings');

    await page.keyboard.press('Control+n');
    assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true);
    assert.equal(await taskInput.evaluate((element) => document.activeElement === element), false);
    assert.equal(await searchInput.inputValue(), 'Search preserved by Settings');
    assert.equal(await taskInput.inputValue(), 'Draft preserved by Settings');

    await page.keyboard.press('Escape');
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);

    await page.keyboard.press('Control+k');
    assert.equal(await searchInput.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Control+n');
    assert.equal(await taskInput.evaluate((element) => document.activeElement === element), true);
  });
});

test('Settings does not let queued focus restore overwrite a newer caller focus', async () => {
  await withPage(async (page) => {
    const focusedSettingsControl = await page.evaluate(() => {
      const trigger = document.querySelector('button[aria-controls="timetag-settings-panel"]');
      const spacing = document.querySelector('select[aria-label="Task spacing"]');
      if (!(trigger instanceof HTMLButtonElement) || !(spacing instanceof HTMLSelectElement)) return false;
      trigger.click();
      spacing.focus();
      return document.activeElement === spacing;
    });
    assert.equal(focusedSettingsControl, true);

    const dialog = page.locator('#timetag-settings-panel');
    const spacing = dialog.getByLabel('Task spacing');
    await afterAnimationFrames(page);
    assert.equal(await spacing.evaluate((element) => document.activeElement === element), true);

    const focusedSearch = await page.evaluate(() => {
      const close = document.querySelector('#timetag-settings-panel [aria-label="Close settings"]');
      const search = document.querySelector('input[aria-label="Search tasks"]');
      if (!(close instanceof HTMLButtonElement) || !(search instanceof HTMLInputElement)) return false;
      close.click();
      search.focus();
      return document.activeElement === search;
    });
    assert.equal(focusedSearch, true);
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    const search = page.getByLabel('Search tasks');
    await afterAnimationFrames(page);
    assert.equal(await search.evaluate((element) => document.activeElement === element), true);
  });
});

test('Settings keeps Tab and Shift+Tab within its first and last controls', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);
    const close = dialog.getByRole('button', { name: 'Close settings' });
    const spacing = dialog.getByLabel('Task spacing');
    const duration = dialog.getByLabel('Default duration');
    const removeWork = dialog.getByRole('button', { name: 'Remove workspace Work' });
    const removeHome = dialog.getByRole('button', { name: 'Remove workspace Home' });

    await close.focus();
    await page.keyboard.press('Tab');
    assert.equal(await spacing.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Tab');
    assert.equal(await duration.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Tab');
    assert.equal(await removeWork.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Tab');
    assert.equal(await removeHome.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Tab');
    assert.equal(await close.evaluate((element) => document.activeElement === element), true);

    await page.keyboard.press('Shift+Tab');
    assert.equal(await removeHome.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await removeWork.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await duration.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await spacing.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await close.evaluate((element) => document.activeElement === element), true);
  });
});

test('Settings wraps focus after workspace removal leaves only its heading', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);
    const workspaces = dialog.getByRole('heading', { name: 'Workspaces' });

    page.once('dialog', (confirmation) => confirmation.accept());
    await dialog.getByRole('button', { name: 'Remove workspace Work' }).click();
    await page.waitForFunction((heading) => document.activeElement === document.getElementById(heading), 'timetag-settings-workspaces');

    page.once('dialog', (confirmation) => confirmation.accept());
    await dialog.getByRole('button', { name: 'Remove workspace Home' }).click();
    await page.waitForFunction((heading) => document.activeElement === document.getElementById(heading), 'timetag-settings-workspaces');
    assert.equal(await workspaces.evaluate((element) => document.activeElement === element), true);

    const close = dialog.getByRole('button', { name: 'Close settings' });
    const duration = dialog.getByLabel('Default duration');
    await page.keyboard.press('Tab');
    assert.equal(await close.evaluate((element) => document.activeElement === element), true);

    // The heading uses tabIndex=-1 so removal can announce its result. It is
    // not part of the normal reverse Tab sequence, whose last control is Timer.
    await page.keyboard.press('Shift+Tab');
    assert.equal(await duration.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Tab');
    assert.equal(await close.evaluate((element) => document.activeElement === element), true);
  });
});

test('Settings ignores inside clicks and only accepts a completed backdrop gesture', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);
    const spacing = dialog.getByLabel('Task spacing');
    await spacing.click();
    assert.equal(await dialog.isVisible(), true);

    const box = await dialog.boundingBox();
    assert.ok(box, 'settings dialog needs a rendered box');
    await page.mouse.move(2, 2);
    await page.mouse.down();
    await page.mouse.move(box.x + (box.width / 2), box.y + (box.height / 2));
    await page.mouse.up();
    assert.equal(await dialog.isVisible(), true);

    await page.mouse.click(2, 2);
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
  });
});
