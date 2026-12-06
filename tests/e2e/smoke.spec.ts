/**
 * Basic same-origin E2E smoke (F0 UI spike evidence, F1 sign-in gate).
 *
 * Verifies the delivered client shell loads from the API origin and
 * reaches the API same-origin (status indicator flips to online). The
 * shell's API status only renders inside the signed-in shell (F1), so
 * the smoke signs in first; the full account story lives in auth.spec.ts.
 */
import { test, expect } from '@playwright/test';
import { signIn } from './helpers.js';

test('shell loads and reaches the API on the same origin', async ({ page }) => {
  await signIn(page);

  await expect(page.getByRole('heading', { name: 'AI Command Center' })).toBeVisible();

  // The shell polls /api/v1/info same-origin; the status line must flip
  // from "Connecting…" to online.
  const status = page.getByTestId('api-status');
  await expect(status).toContainText('API online', { timeout: 15_000 });
});

test('health endpoint is served by the same origin', async ({ request }) => {
  const response = await request.get('/health');
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body).toMatchObject({ status: 'ok' });
});
