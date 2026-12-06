/**
 * Board + retry spike E2E (F0 review item 11).
 *
 * Runs the synthetic board prototype through Playwright against the
 * COMPILED server (webServer: npm run build && npm start) and asserts:
 * - the representative board interaction works (K6: cards as buttons);
 * - a failed request followed by retry recovers visibly (K8);
 * - the retry re-sends the SAME request identity (K4) and resolves to
 *   exactly one logical update;
 * - all requests use the app origin (same-origin delivery).
 */
import { test, expect, type Request } from '@playwright/test';
import { signIn } from './helpers.js';

interface SyncRequestRecord {
  url: string;
  requestId: string;
}

test('representative interaction: clicking a card moves it between columns', async ({ page }) => {
  await signIn(page);

  const card = page.getByTestId('card-card-1');
  await expect(card).toBeVisible();
  // Starts in Backlog.
  await expect(page.getByTestId('column-Backlog').getByTestId('card-card-1')).toBeVisible();

  await card.click();
  // Moved to Done.
  await expect(page.getByTestId('column-Done').getByTestId('card-card-1')).toBeVisible();
  await expect(page.getByTestId('column-Backlog').getByTestId('card-card-1')).toHaveCount(0);
});

test('failed request + retry: same identity, one logical update, same origin', async ({ page }) => {
  const syncRequests: SyncRequestRecord[] = [];
  page.on('request', (request: Request) => {
    if (request.url().includes('/api/v1/spike/sync')) {
      const body = JSON.parse(request.postData() ?? '{}') as { requestId?: string };
      syncRequests.push({ url: request.url(), requestId: body.requestId ?? '' });
    }
  });

  await signIn(page);

  // First attempt: the spike endpoint deterministically fails it.
  await page.getByTestId('sync-button').click();
  const errorStrip = page.getByTestId('sync-error');
  await expect(errorStrip).toBeVisible({ timeout: 10_000 });
  await expect(errorStrip).toContainText('retryable');

  // Retry: the SAME request identity is re-sent.
  await page.getByTestId('retry-button').click();
  await expect(page.getByTestId('sync-status')).toContainText('Synced', { timeout: 10_000 });

  // Visible recovery + exactly one logical update.
  await expect(page.getByTestId('sync-count')).toContainText('Applied updates: 1');

  // Stable request identity: both attempts carried the same requestId.
  expect(syncRequests).toHaveLength(2);
  expect(syncRequests[0].requestId).toBeTruthy();
  expect(syncRequests[1].requestId).toBe(syncRequests[0].requestId);

  // Same-origin delivery: every request went to the app origin.
  const origin = new URL(page.url()).origin;
  for (const record of syncRequests) {
    expect(new URL(record.url).origin).toBe(origin);
  }
});
