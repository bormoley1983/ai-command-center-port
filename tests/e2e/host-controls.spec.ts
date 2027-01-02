import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { signIn } from './helpers.js';

test.describe('S17 host controls and release history', () => {
  test('signed-in user sees gated host controls, browser/host separation, dated releases', async ({
    page,
  }) => {
    await signIn(page);
    await page.getByTestId('view-preferences').click();
    await expect(page.getByTestId('host-panel')).toBeVisible();
    await expect(page.getByTestId('host-status')).toContainText('Loopback only');
    await expect(page.getByTestId('host-status')).toContainText('LAN not enabled');
    const restart = page.getByTestId('host-restart-service');
    await expect(restart).toBeDisabled();
    await expect(page.locator('#host-restart-service-reason')).toContainText('R1');
    await expect(page.getByTestId('browser-only-note')).toContainText('does not change the host');
    await expect(page.getByTestId('host-refresh')).toBeEnabled();
    await page.getByTestId('host-refresh').click();
    await expect(page.getByTestId('host-status')).toBeVisible();
    const release = page.locator('[data-testid="host-panel"] [data-testid^="release-"]').first();
    await expect(release).toBeVisible();
    await expect(release).toContainText(/\d{4}-\d{2}-\d{2}/);
    // Browser-only refresh must not issue host mutations.
    const methods: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/v1/host/')) {
        methods.push(r.method());
      }
    });
    await page.getByTestId('host-refresh').click();
    await expect(page.getByTestId('host-status')).toBeVisible();
    expect(methods.filter((m) => m !== 'GET')).toEqual([]);
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`host controls axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await page.getByTestId('view-preferences').click();
      await expect(page.getByTestId('host-panel')).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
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
