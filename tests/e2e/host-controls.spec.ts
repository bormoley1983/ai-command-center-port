import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers.js';

async function openLoadedHostPanel(page: Page) {
  await page.getByTestId('view-preferences').click();
  await expect(page.getByTestId('host-panel')).toBeVisible();
  // Wait for populated data, not just the mounted section.
  await expect(page.getByTestId('host-status')).toBeVisible();
  await expect(
    page.locator('[data-testid="host-panel"] [data-testid^="release-"]').first(),
  ).toBeVisible();
  await expect(page.getByTestId('host-refresh')).toBeEnabled();
}

/** Click Refresh only after registering waiters for both GETs; assert both
 * actually re-fetched and no mutation was issued. */
async function refreshAndProve(page: Page) {
  const statusResponse = page.waitForResponse(
    (r) => r.url().includes('/api/v1/host/status') && r.request().method() === 'GET',
  );
  const releasesResponse = page.waitForResponse(
    (r) => r.url().includes('/api/v1/host/releases') && r.request().method() === 'GET',
  );
  const methods: string[] = [];
  const onRequest = (r: { url: () => string; method: () => string }) => {
    if (r.url().includes('/api/v1/host/')) {
      methods.push(r.method());
    }
  };
  page.on('request', onRequest);
  try {
    await page.getByTestId('host-refresh').click();
    expect((await statusResponse).ok()).toBe(true);
    expect((await releasesResponse).ok()).toBe(true);
    await expect(page.getByTestId('host-status')).toBeVisible();
    expect(methods.length).toBeGreaterThanOrEqual(2);
    expect(methods.filter((m) => m !== 'GET')).toEqual([]);
  } finally {
    page.off('request', onRequest);
  }
}

test.describe('S17 host controls and release history', () => {
  test('signed-in user sees gated host controls, browser/host separation, dated releases', async ({
    page,
  }) => {
    await signIn(page);
    await openLoadedHostPanel(page);
    await expect(page.getByTestId('host-status')).toContainText('Loopback only');
    await expect(page.getByTestId('host-status')).toContainText('LAN not enabled');
    const restart = page.getByTestId('host-restart-service');
    await expect(restart).toBeDisabled();
    await expect(page.locator('#host-restart-service-reason')).toContainText('R1');
    await expect(page.getByTestId('browser-only-note')).toContainText('does not change the host');
    const release = page.locator('[data-testid="host-panel"] [data-testid^="release-"]').first();
    await expect(release).toContainText(/\d{4}-\d{2}-\d{2}/);
    await refreshAndProve(page);
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`host controls axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await openLoadedHostPanel(page);
      // Focus must land on the Refresh control specifically, not merely
      // somewhere visible. Tab from the top of the document.
      await page.evaluate(() => document.body.focus());
      let focusedRefresh = false;
      for (let i = 0; i < 30 && !focusedRefresh; i += 1) {
        await page.keyboard.press('Tab');
        focusedRefresh = await page.evaluate(
          () => document.activeElement?.getAttribute('data-testid') === 'host-refresh',
        );
      }
      expect(focusedRefresh).toBe(true);
      // Keyboard activation must actually re-fetch.
      const statusResponse = page.waitForResponse(
        (r) => r.url().includes('/api/v1/host/status') && r.request().method() === 'GET',
      );
      await page.keyboard.press('Enter');
      expect((await statusResponse).ok()).toBe(true);
      await expect(page.getByTestId('host-status')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="host-panel"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
