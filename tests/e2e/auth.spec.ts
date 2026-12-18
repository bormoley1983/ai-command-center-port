/**
 * M0-01 browser story (F1): sign in from the login form, use the
 * signed-in shell, keep the session across a reload, sign out — against
 * the COMPILED server with the account provisioned by global-setup.ts.
 *
 * The API-level half of M0-01 (fresh install -> no_account probe, host
 * setup + second-setup rejection, reset revoking sessions while rows
 * survive, invalid cookie/origin/host refusal) lives in
 * tests/integration/m0-01-acceptance.test.ts; the first-run panel and
 * session-error views are covered by the jsdom client tests.
 */
import { test, expect } from '@playwright/test';
import { readE2eAccount, signIn } from './helpers.js';

test('signs in through the login form into the signed-in shell', async ({ page }) => {
  const account = readE2eAccount();
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });

  await page.getByTestId('login-username').fill(account.username);
  await page.getByTestId('login-password').fill(account.phrase);
  await page.getByTestId('login-submit').click();

  await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('signed-in-as')).toContainText(account.username);
  // The F2 board is the shell's content. On an EMPTY board database the
  // registration panel is the empty state; when the board spec already
  // registered a project (shared per-run database, parallel workers)
  // the project picker takes its place — both prove the board rendered.
  await expect(page.getByTestId('board')).toBeVisible();
  await expect(
    page.getByTestId('registration-panel').or(page.getByTestId('project-select')),
  ).toBeVisible();
});

test('shows a generic error for a wrong sign-in value and stays signed out', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });

  await page.getByTestId('login-username').fill(readE2eAccount().username);
  await page.getByTestId('login-password').fill('definitely-not-the-value');

  // The per-account login limiter counts in-flight RESERVATIONS toward
  // its cap (bounding concurrent credential hashing), so a burst of
  // parallel workers' successful sign-ins can answer ANY login attempt
  // for the account with 429 "Too many sign-in attempts" — correct
  // product behavior (the signIn helper waits it out the same way), but
  // it would mask the negative assertion below. Tolerate it with a
  // bounded wait-and-resubmit keyed on the ACTUAL response (the DOM
  // error keeps its previous text while a resubmission is in flight, so
  // text polling would race). A 429 is refused BEFORE verification and
  // records no failure; the terminal wrong-password attempt records
  // exactly one (any later successful sign-in clears the account
  // window).
  const MAX_ATTEMPTS = 6;
  for (let attempt = 0; ; attempt += 1) {
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url().includes('/api/v1/session') && response.request().method() === 'POST',
    );
    await page.getByTestId('login-submit').click();
    const response = await responsePromise;
    if (response.status() !== 429) {
      break; // terminal response — the contract assertions below judge it
    }
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(`sign-in stayed rate-limited (429) after ${MAX_ATTEMPTS + 1} attempts`);
    }
    // Wait out the limiter window (the form keeps its values), then
    // resubmit with the SAME credential.
    await page.waitForTimeout(3_000);
  }

  const error = page.getByTestId('login-error');
  await expect(error).toBeVisible({ timeout: 15_000 });
  // Generic by contract: one fixed message for every credential failure
  // (the indistinguishability of wrong-username vs wrong-password is
  // asserted at the API level in tests/integration/auth-routes.test.ts).
  await expect(error).toContainText(/invalid username or password/i);
  await expect(page.getByTestId('shell-header')).toHaveCount(0);
});

test('keeps the session across a reload', async ({ page }) => {
  await signIn(page);
  await page.reload();
  await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 15_000 });
});

test('signs out back to the login form and stays signed out', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('logout-button').click();
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('shell-header')).toHaveCount(0);

  // The session cookie is gone: a fresh navigation stays signed out.
  await page.reload();
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
});

test('first-run setup is styled and reflows at 320 CSS pixels', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 560 });
  await page.route('**/api/v1/session', (route) =>
    route.fulfill({ json: { status: 'no_account' } }),
  );
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'No account yet' });
  await expect(panel.getByText('npm run account:setup', { exact: true })).toBeVisible();
  await expect(panel).toHaveCSS('background-color', 'rgb(25, 27, 35)');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 17, 22)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
