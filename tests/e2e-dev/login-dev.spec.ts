/**
 * Dev-mode browser check (F1 review finding 3).
 *
 * Signs in through the Vite dev server (`npm run dev:client`, port
 * 5173), which proxies /api to the backend — the flow the main suite's
 * compiled-server run does not cover. Before the proxy fix
 * (changeOrigin: false) the backend saw the rewritten Host against the
 * browser's Vite Origin and refused the login POST with 403
 * invalid_origin, so this check is the regression test for the dev
 * flow as a whole.
 *
 * The account comes from the shared globalSetup (tests/e2e/global-
 * setup.ts) via tests/e2e/helpers.ts — same per-run throwaway database
 * the backend webServer was started with.
 */
import { test, expect } from '@playwright/test';
import { readE2eAccount } from '../e2e/helpers.js';

test('signs in through the Vite dev-server proxy', async ({ page }) => {
  const account = readE2eAccount();

  // First load through the dev server transforms the client modules —
  // generous timeout for the initial compile.
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 30_000 });

  await page.getByTestId('login-username').fill(account.username);
  await page.getByTestId('login-password').fill(account.phrase);
  await page.getByTestId('login-submit').click();

  // The login POST travels /api -> Vite proxy -> backend. With the
  // rewritten Host it would come back 403 invalid_origin and the form
  // would show the generic error instead of the shell.
  await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('signed-in-as')).toContainText(account.username);
});
