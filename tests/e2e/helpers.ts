/**
 * E2E helpers (F1): read the provisioned account and sign in through
 * the real UI. Every spec starts from a fresh browser context, so each
 * one signs in on its own (successful sign-ins do not count against the
 * login rate limiter).
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { E2E_ACCOUNT_FILE } from './paths.js';

export interface E2eAccount {
  username: string;
  /** The runtime-generated sign-in value (see global-setup.ts). */
  phrase: string;
}

/** Reads the account provisioned by global-setup.ts. */
export function readE2eAccount(): E2eAccount {
  return JSON.parse(readFileSync(E2E_ACCOUNT_FILE, 'utf8')) as E2eAccount;
}

/**
 * Signs in through the login form and waits for the signed-in shell.
 * Navigates to the app first (the session probe decides the view).
 *
 * The suite signs in as ONE user from parallel workers; the F1
 * per-account rate limiter counts in-flight RESERVATIONS toward its
 * cap (bounding concurrent credential hashing), so a burst of
 * simultaneous sign-ins can answer 429 "Too many sign-in attempts".
 * That is correct product behavior — the helper waits it out (bounded)
 * and resubmits, exactly as a real client would. CI runs the suite
 * with workers: 1 (no burst); the retry only ever fires locally.
 */
export async function signIn(page: Page): Promise<void> {
  const account = readE2eAccount();
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('login-username').fill(account.username);
  await page.getByTestId('login-password').fill(account.phrase);
  await page.getByTestId('login-submit').click();
  const MAX_ATTEMPTS = 6;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 15_000 });
      break;
    } catch (error) {
      const alert = page.getByRole('alert');
      const alertText =
        (await alert.count()) > 0 ? ((await alert.first().textContent()) ?? '') : '';
      const rateLimited = alertText.includes('Too many');
      if (!rateLimited || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
      // Wait out the limiter window (the form keeps its values), then
      // resubmit with the SAME credential.
      await page.waitForTimeout(3_000);
      await page.getByTestId('login-submit').click();
    }
  }
  await expect(page.getByTestId('signed-in-as')).toContainText(account.username);
  // D6c restores the shared account's last safe screen on sign-in; a
  // previous test may have left it on Metrics/Preferences, hiding the
  // Board. Land deterministically on the Board (specs that want
  // another view click its nav button explicitly).
  await page.getByTestId('view-board').click();
  await expect(page.getByTestId('board-view')).toBeVisible({ timeout: 15_000 });
}

/**
 * Ensures a project whose alias starts with `prefix` is registered AND
 * selected; returns its alias.
 *
 * Why prefix-based (not index-0): the suite shares ONE throwaway
 * database across spec files running in parallel workers — another
 * file's project may be first in the picker, so index-0 selection is
 * NOT deterministic (it broke board.spec's git-badge assertion when
 * runs.spec registered first). The registration panel only exists on
 * an EMPTY board; when the board is populated the form stays reachable
 * via "Add project" (F2 review finding 1), so the helper never
 * dead-ends. Retry-safe: an existing option with the prefix is simply
 * selected (by label).
 */
async function selectProjectByLabel(
  page: Page,
  picker: ReturnType<Page['getByTestId']>,
  label: string,
): Promise<void> {
  // An in-flight stale loadProjects response can reset the selection
  // to list[0] after selectOption; re-select until the selection is
  // stable (selected label matches after a settle wait).
  await expect
    .poll(
      async () => {
        await picker.selectOption({ label });
        await page.waitForTimeout(750);
        return (await picker.locator('option:checked').textContent())?.trim();
      },
      { timeout: 15_000, intervals: [250] },
    )
    .toBe(label);
}

export async function ensureProjectWithPrefix(
  page: Page,
  prefix: string,
  rootPath: string,
): Promise<string> {
  const panel = page.getByTestId('registration-panel');
  if (!(await panel.isVisible())) {
    // A prior test may have persisted a last-safe-screen (e.g.
    // preferences) server-side; start from the board explicitly.
    const boardTab = page.getByTestId('view-board');
    if (!(await boardTab.isVisible().catch(() => false))) {
      await page.waitForTimeout(500);
    }
    if ((await boardTab.getAttribute('aria-pressed')) !== 'true') {
      await boardTab.press('Enter');
    }
    // A populated board: look for an existing option with our prefix.
    const picker = page.getByTestId('project-select');
    await expect(picker).toBeVisible({ timeout: 15_000 });
    const labels = await picker
      .locator('option')
      .evaluateAll((options) => options.map((option) => (option.textContent ?? '').trim()));
    const existing = labels.find((label) => label.startsWith(prefix));
    if (existing !== undefined) {
      await selectProjectByLabel(page, picker, existing);
      return existing;
    }
    // No fixture with our prefix yet: register via the Add-project form.
    await page.getByTestId('add-project-button').click();
    await expect(panel).toBeVisible({ timeout: 15_000 });
  }
  const alias = `${prefix}${randomUUID().slice(0, 8)}`;
  await page.getByTestId('reg-path').fill(rootPath);
  await page.getByTestId('reg-alias').fill(alias);
  await page.getByTestId('register-button').click();
  // Registration only adds the option; it does not reliably select it
  // (CI: the previously selected project stayed active and subsequent
  // card creation landed in the wrong project). Select by label and
  // wait until it is the active selection.
  const picker = page.getByTestId('project-select');
  await expect(picker).toBeVisible({ timeout: 15_000 });
  await selectProjectByLabel(page, picker, alias);
  return alias;
}
