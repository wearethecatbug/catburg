const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

// Firebase browser coverage exercises the public TimeTag account contract only.
// It routes same-origin API calls to disposable responses and never contacts
// Firebase, a real mailbox, or a local account database.
const baseUrl = process.env.TIMETAG_E2E_URL;

if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable TimeTag browser target.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
  || origin.port === '3003'
  || origin.username
  || origin.password
  || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and must not target port 3003.');
}

const cloudCapabilities = { passwordReset: true };
const unverifiedAccount = {
  id: 'firebase-demo-user',
  name: 'Firebase fixture',
  email: 'firebase-profile@example.test',
  emailVerified: false,
};

function accountResponse(account, capabilities = cloudCapabilities) {
  return { account, ...(capabilities ? { capabilities } : {}) };
}

function responseKey(response) {
  const request = response.request();
  return `${request.method()} ${new URL(response.url()).pathname} ${response.status()}`;
}

async function withPage(run, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const errorResponses = [];
  const expectedResponses = new Map(options.expectedResponses ?? []);
  const seenExpectedResponses = new Map();

  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const status = message.text().match(/status of (\d{3})/u)?.[1];
    const location = message.location();
    const key = location.url && status ? `${new URL(location.url).pathname} ${status}` : null;
    if (key && [...expectedResponses.keys()].some((expected) => expected.endsWith(` ${status}`) && expected.includes(new URL(location.url).pathname))) return;
    if (!message.text().includes('/favicon.ico')) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  page.on('response', (response) => {
    if (response.status() < 400 || new URL(response.url()).pathname === '/favicon.ico') return;
    const key = responseKey(response);
    if (expectedResponses.has(key)) seenExpectedResponses.set(key, (seenExpectedResponses.get(key) ?? 0) + 1);
    else errorResponses.push(key);
  });

  try {
    await run({ page, context });
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(errorResponses, [], `unexpected HTTP responses: ${errorResponses.join('\n')}`);
    assert.deepEqual(seenExpectedResponses, expectedResponses, 'expected HTTP failures retain exact method, path, status, and count');
  } finally {
    await context.close();
    await browser.close();
  }
}

async function waitForHeader(page) {
  await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
}

async function openSettingsProfile(page) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitForHeader(page);
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  const dialog = page.locator('#timetag-settings-panel');
  for (let attempt = 0; attempt < 3 && !await dialog.isVisible(); attempt += 1) {
    await settings.click();
    await dialog.waitFor({ state: 'visible', timeout: 1000 }).catch(() => undefined);
  }
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  await dialog.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Profile', exact: true }).click();
  await assert.doesNotReject(dialog.getByRole('tablist', { name: 'Profile', exact: true }).waitFor());
  return dialog;
}

async function openHeaderSignIn(page) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitForHeader(page);
  const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
  await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
  await launcher.click();
  const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  assert.equal(await page.getByRole('menu', { name: 'Account', exact: true }).count(), 0, 'desktop guest sign in opens the existing dialog directly');
  return dialog;
}

function recoveryButton(surface) {
  return surface.getByRole('button', { name: 'Forgot password?', exact: true });
}

async function openRecovery(surface) {
  const button = recoveryButton(surface);
  await assert.doesNotReject(button.waitFor());
  await button.click();
  await assert.doesNotReject(surface.getByRole('button', { name: 'Send reset instructions', exact: true }).waitFor());
  const email = surface.getByLabel('Email', { exact: true });
  await email.evaluate((element) => new Promise((resolve) => requestAnimationFrame(() => resolve(element === document.activeElement))));
  assert.equal(await email.evaluate((element) => document.activeElement === element), true, 'opening recovery transfers focus to the email field');
  return email;
}

test('Firebase recovery is neutral for known and unknown addresses in Settings', async () => {
  await withPage(async ({ page }) => {
    const resetPayloads = [];
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse(null)),
    }));
    await page.route('**/api/account/password/reset', async (route) => {
      resetPayloads.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'accepted' }) });
    });

    const settings = await openSettingsProfile(page);
    const email = await openRecovery(settings);
    const notice = settings.getByRole('status');

    await email.fill('known@example.test');
    await settings.getByRole('button', { name: 'Send reset instructions', exact: true }).click();
    await assert.doesNotReject(notice.waitFor());
    const knownNotice = await notice.innerText();

    await settings.getByRole('button', { name: 'Back to sign in', exact: true }).click();
    const emailAfterBack = settings.getByLabel('Email', { exact: true });
    assert.equal(await emailAfterBack.inputValue(), 'known@example.test', 'recovery preserves the typed address when returning to sign-in');
    await recoveryButton(settings).click();
    await settings.getByLabel('Email', { exact: true }).fill('unknown@example.test');
    await settings.getByRole('button', { name: 'Send reset instructions', exact: true }).click();
    await assert.doesNotReject(notice.waitFor());
    const unknownNotice = await notice.innerText();

    assert.deepEqual(resetPayloads, [{ email: 'known@example.test' }, { email: 'unknown@example.test' }], 'each recovery request contains only its entered email');
    assert.equal(knownNotice, unknownNotice, 'known and unknown addresses receive the same user-visible recovery result');
    assert.equal(/known@example\.test|unknown@example\.test|account exists|no account/iu.test(knownNotice), false, 'neutral recovery feedback discloses neither address nor account existence');
  });
});

test('Firebase recovery is keyboard reachable in the header account dialog and remains absent in local mode', async () => {
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', async (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse(null, null)),
    }));
    const settings = await openSettingsProfile(page);
    await assert.doesNotReject(settings.getByRole('tab', { name: 'Sign in', exact: true }).waitFor());
    assert.equal(await recoveryButton(settings).count(), 0, 'local account mode keeps Firebase recovery hidden in Settings');

    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await assert.doesNotReject(settings.waitFor({ state: 'hidden' }));
    const localLauncher = page.getByRole('button', { name: 'Open profile', exact: true });
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await localLauncher.elementHandle());
    await localLauncher.click();
    const localDialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
    await assert.doesNotReject(localDialog.waitFor());
    assert.equal(await page.getByRole('menu', { name: 'Account', exact: true }).count(), 0, 'local desktop guest sign in does not retain the superseded Account menu');
    await assert.doesNotReject(localDialog.getByRole('tab', { name: 'Sign in', exact: true }).waitFor());
    assert.equal(await recoveryButton(localDialog).count(), 0, 'local account mode keeps Firebase recovery hidden in the account dialog');
  });

  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse(null)),
    }));
    await page.addInitScript(() => {
      window.addEventListener('DOMContentLoaded', () => {
        // Observe immediately so the opening dialog's own focus work cannot hide a race.
        const observer = new MutationObserver(() => {
          const dialog = document.querySelector('dialog[open]');
          const recovery = [...(dialog?.querySelectorAll('button') ?? [])]
            .find((button) => button.textContent?.trim() === 'Forgot password?');
          if (!recovery) return;

          observer.disconnect();
          recovery.focus();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            window.__timetagRecoveryFocus = document.activeElement === recovery;
          }));
        });
        observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      }, { once: true });
    });

    const dialog = await openHeaderSignIn(page);
    const recovery = recoveryButton(dialog);
    await assert.doesNotReject(recovery.waitFor({ state: 'visible' }));
    await page.waitForFunction(() => typeof window.__timetagRecoveryFocus === 'boolean');
    assert.equal(await page.evaluate(() => window.__timetagRecoveryFocus), true,
      'Forgot password keeps focus through two frames after the header dialog opens');
    await page.keyboard.press('Enter');
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Send reset instructions', exact: true }).waitFor());
    const email = dialog.getByLabel('Email', { exact: true });
    assert.equal(await email.evaluate((element) => document.activeElement === element), true, 'keyboard recovery entry focuses email in the header modal');
  });
});

test('Firebase recovery exposes a usable retry state for quota and source failures', async () => {
  for (const status of [429, 503]) {
    await withPage(async ({ page }) => {
      let resetCalls = 0;
      await page.route('**/api/account/current', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(accountResponse(null)),
      }));
      await page.route('**/api/account/password/reset', async (route) => {
        resetCalls += 1;
        await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
      });
      const settings = await openSettingsProfile(page);
      await openRecovery(settings);
      await settings.getByLabel('Email', { exact: true }).fill(`retry-${status}@example.test`);
      await settings.getByRole('button', { name: 'Send reset instructions', exact: true }).click();
      await assert.doesNotReject(settings.getByRole('alert').waitFor());
      const retry = settings.getByRole('button', { name: 'Send reset instructions', exact: true });
      assert.equal(await retry.isDisabled(), false, `HTTP ${status} restores a direct recovery retry`);
      assert.equal(resetCalls, 1, `HTTP ${status} issues one recovery request per click`);
    }, {
      expectedResponses: [[`POST /api/account/password/reset ${status}`, 1]],
    });
  }
});

async function installManagedRegistrationFixture(page, state = 'verification-requested') {
  const accountUrl = `${origin.origin}/api/account`;
  const currentUrl = `${accountUrl}/current`;
  const registerUrl = `${accountUrl}/register`;
  const pushStatusUrl = `${accountUrl}/admission/push/status`;
  const generationHeader = 'x-timetag-session-generation';
  const contractHeader = 'x-timetag-session-contract';
  const generation = 'a'.repeat(64);
  const ticket = Buffer.alloc(32, 1).toString('base64url');
  const modeHeaders = {
    'cache-control': 'no-store',
    'x-timetag-push-admission': 'required',
    'x-timetag-registration-mode': 'managed',
  };
  let prepared = false;
  let registrationDispatched = false;
  let registrationReceived = false;

  // Unmatched API calls must fail the browser diagnostics without reaching a live handler.
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin.origin && request.method() === 'GET' && !url.pathname.startsWith('/api/')) {
      return route.continue();
    }
    return route.abort();
  });

  await page.route(currentUrl, async (route) => {
    const request = route.request();
    assert.equal(request.method(), 'GET');
    const current = registrationReceived ? unverifiedAccount : null;
    const negotiated = await request.headerValue(contractHeader) === '1';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: negotiated ? {
        ...modeHeaders,
        ...(current ? { [generationHeader]: generation } : {}),
      } : { 'cache-control': 'no-store' },
      body: JSON.stringify(accountResponse(current)),
    });
  });
  // The disposable fixture models a confirmed admission scope. Cookie issuance
  // and publication are covered separately through the real Account handlers.
  await page.route(`${accountUrl}/admission/bootstrap`, async (route) => {
    assert.equal(route.request().method(), 'POST');
    assert.equal(route.request().postData(), null);
    await route.fulfill({ status: 204, headers: modeHeaders });
  });
  await page.route(`${accountUrl}/admission/register`, async (route) => {
    assert.equal(route.request().method(), 'POST');
    assert.equal(route.request().postData(), null);
    assert.equal(prepared, false, 'one registration submission prepares one ticket');
    prepared = true;
    await route.fulfill({ status: 200, headers: { 'cache-control': 'no-store' }, json: { ticket } });
  });
  await page.route(registerUrl, async (route) => {
    const request = route.request();
    assert.equal(request.method(), 'POST');
    assert.equal(prepared, true, 'managed registration prepares before sending credentials');
    assert.equal(await request.headerValue('x-timetag-admission-ticket'), ticket);
    assert.equal(registrationDispatched, false, 'one registration submission sends credentials once');
    const { name, email } = request.postDataJSON();
    assert.deepEqual({ name, email }, { name: unverifiedAccount.name, email: unverifiedAccount.email });
    registrationDispatched = true;
    await route.fulfill({ status: 201, headers: { 'cache-control': 'no-store', [generationHeader]: generation }, json: { state } });
  });

  // A fresh browser scope has no pending Push effect after the Current readback.
  await page.route(pushStatusUrl, async (route) => {
    assert.equal(route.request().method(), 'POST');
    assert.equal(route.request().postData(), null);
    await route.fulfill({ status: 200, headers: { 'cache-control': 'no-store' }, json: { state: 'idle' } });
  });

  return async (submitButton) => {
    const [registration, current] = await Promise.all([
      page.waitForResponse((response) => {
        if (response.url() !== registerUrl || response.request().method() !== 'POST' || response.status() !== 201) return false;
        registrationReceived = true;
        return true;
      }),
      page.waitForResponse(async (response) => response.url() === currentUrl
        && response.request().method() === 'GET' && response.status() === 200
        && await response.request().headerValue(contractHeader) === '1'
        && await response.headerValue(generationHeader) === generation),
      submitButton.click(),
    ]);
    assert.equal(await registration.headerValue(generationHeader), await current.headerValue(generationHeader),
      'negotiated Current reads back the generation issued for this registration');
    assert.deepEqual((await current.json()).account, unverifiedAccount);
  };
}

test('Firebase registration enters pending account state and resend binds to the active session only', async () => {
  await withPage(async ({ page }) => {
    const submitRegistration = await installManagedRegistrationFixture(page);
    const resendPayloads = [];
    await page.route('**/api/account/verification/request', async (route) => {
      resendPayloads.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'accepted' }) });
    });

    const settings = await openSettingsProfile(page);
    const access = settings.getByRole('tablist', { name: 'Open profile', exact: true });
    await access.getByRole('tab', { name: 'Sign up', exact: true }).click();
    await settings.getByLabel('Name', { exact: true }).fill(unverifiedAccount.name);
    await settings.getByLabel('Email', { exact: true }).fill(unverifiedAccount.email);
    await settings.getByLabel('Password', { exact: true }).fill('firebase-test-password');
    await submitRegistration(settings.getByRole('button', { name: 'Create account', exact: true }));
    await assert.doesNotReject(settings.getByText('Email not yet verified', { exact: true }).waitFor());
    const resend = settings.getByRole('button', { name: 'Send verification email again', exact: true });
    await assert.doesNotReject(resend.waitFor());
    await resend.click();
    await assert.doesNotReject(settings.getByRole('status').last().waitFor());
    assert.equal(resendPayloads.length, 1, 'pending Firebase account sends one explicit resend request');
    assert.deepEqual(resendPayloads[0], { expectedAccountId: unverifiedAccount.id }, 'signed-in resend names only the active account that the server must confirm from its session');
  });
});

test('Firebase resend accepts a replacement session after its displayed account becomes stale', async () => {
  await withPage(async ({ page }) => {
    const replacement = {
      id: 'firebase-replacement-user',
      name: 'Replacement fixture',
      email: 'replacement-profile@example.test',
      emailVerified: true,
    };
    let current = unverifiedAccount;
    let resendCalls = 0;
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse(current)),
    }));
    await page.route('**/api/account/verification/request', async (route) => {
      resendCalls += 1;
      assert.deepEqual(route.request().postDataJSON(), { expectedAccountId: unverifiedAccount.id }, 'the stale request still identifies only the account originally displayed');
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'session-changed' }) });
    });

    const settings = await openSettingsProfile(page);
    await assert.doesNotReject(settings.getByRole('button', { name: 'Send verification email again', exact: true }).waitFor());
    current = replacement;
    await settings.getByRole('button', { name: 'Send verification email again', exact: true }).click();

    await assert.doesNotReject(settings.getByText(`Email: ${replacement.email}`, { exact: true }).waitFor());
    await assert.doesNotReject(settings.getByText('Email verified', { exact: true }).waitFor());
    assert.equal(await settings.getByRole('alert').filter({ hasText: 'Your session expired. Sign in again.' }).count(), 0, 'a valid replacement session is not reported as expired');
    assert.equal(await settings.getByRole('button', { name: 'Send verification email again', exact: true }).count(), 0, 'the verified replacement account has no resend control');
    assert.equal(resendCalls, 1, 'a stale resend is not retried automatically for the replacement account');
  }, {
    expectedResponses: [['POST /api/account/verification/request 401', 1]],
  });
});

test('Firebase resend shows session expiration only after the authoritative refresh is signed out', async () => {
  await withPage(async ({ page }) => {
    let current = unverifiedAccount;
    let resendCalls = 0;
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse(current)),
    }));
    await page.route('**/api/account/verification/request', async (route) => {
      resendCalls += 1;
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'session-changed' }) });
    });

    const settings = await openSettingsProfile(page);
    await assert.doesNotReject(settings.getByRole('button', { name: 'Send verification email again', exact: true }).waitFor());
    current = null;
    await settings.getByRole('button', { name: 'Send verification email again', exact: true }).click();

    await assert.doesNotReject(settings.getByRole('alert').filter({ hasText: 'Your session expired. Sign in again.' }).waitFor());
    await assert.doesNotReject(settings.getByRole('button', { name: 'Sign in', exact: true }).waitFor());
    assert.equal(resendCalls, 1, 'a stale resend is not retried after the session ends');
  }, {
    expectedResponses: [['POST /api/account/verification/request 401', 1]],
  });
});

test('header registration keeps delivery feedback visible until the person closes the account dialog', async (t) => {
  for (const [state, role, deliveryText] of [
    ['verification-requested', 'status', 'A verification email has been sent.'],
    ['verification-unavailable', 'alert', /verification email/i],
  ]) {
    await t.test(state, async () => {
      await withPage(async ({ page }) => {
        const submitRegistration = await installManagedRegistrationFixture(page, state);

        const dialog = await openHeaderSignIn(page);
        await dialog.getByRole('tab', { name: 'Sign up', exact: true }).click();
        await dialog.getByLabel('Name', { exact: true }).fill(unverifiedAccount.name);
        await dialog.getByLabel('Email', { exact: true }).fill(unverifiedAccount.email);
        await dialog.getByLabel('Password', { exact: true }).fill('firebase-modal-test-password');
        await submitRegistration(dialog.getByRole('button', { name: 'Create account', exact: true }));

        const deliveryNotice = dialog.getByRole(role).filter({ hasText: deliveryText });
        await assert.doesNotReject(deliveryNotice.waitFor());
        assert.equal(await deliveryNotice.isVisible(), true, `${state} exposes its delivery result rather than a transient loading status`);
        assert.equal(await dialog.isVisible(), true, `${state} leaves delivery feedback visible instead of closing the modal`);
        await dialog.getByRole('button', { name: 'Close account dialog', exact: true }).click();
        await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
      });
    });
  }
});

test('verified refresh removes Firebase resend and preserves approved compact geometry', async () => {
  await withPage(async ({ page }) => {
    let verified = false;
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountResponse({ ...unverifiedAccount, emailVerified: verified })),
    }));
    const settings = await openSettingsProfile(page);
    await assert.doesNotReject(settings.getByRole('button', { name: 'Send verification email again', exact: true }).waitFor());

    verified = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await assert.doesNotReject(settings.getByText('Email verified', { exact: true }).waitFor());
    assert.equal(await settings.getByRole('button', { name: 'Send verification email again', exact: true }).count(), 0, 'an authoritative verified refresh hides resend');

    await page.setViewportSize({ width: 430, height: 850 });
    const layout = await settings.evaluate((scope) => {
      const tab = scope.querySelector('#timetag-profile-account-tab');
      const status = scope.querySelector('[role="status"]');
      if (!(tab instanceof HTMLElement) || !(status instanceof HTMLElement)) return null;
      const tabStyle = getComputedStyle(tab);
      const bounds = (element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, right: box.right, height: box.height };
      };
      return {
        viewport: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        tab: bounds(tab),
        status: bounds(status),
        underline: tabStyle.borderBottomWidth,
      };
    });
    assert.ok(layout, 'Profile exposes Account controls at compact width');
    assert.equal(layout.documentWidth, layout.viewport, 'Firebase Profile creates no horizontal overflow at 430px');
    assert.ok(layout.tab.left >= 0 && layout.tab.right <= layout.viewport, 'Account tab remains within the compact viewport');
    assert.equal(layout.underline, '2px', 'approved Profile selection underline stays two pixels wide');
  });
});
