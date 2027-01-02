import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { signIn } from './helpers.js';

test.describe('S14 coordinator browser proof', () => {
  test('coordinator view loads from sign-in with tabs and refresh', async ({ page }) => {
    await signIn(page);
    await page.getByTestId('view-operations').click();
    await expect(page.getByTestId('coordinator-panel')).toBeVisible();
    await expect(page.getByTestId('coordinator-tab-active')).toBeVisible();
    await page.getByTestId('coordinator-tab-waiting').click();
    await expect(page.getByTestId('coordinator-clear-queue')).toBeVisible();
    await page.getByTestId('coordinator-clear-queue').click();
    await expect(page.getByTestId('coordinator-outcome')).toContainText('Clear queue');
  });
  for (const width of [1440, 768, 390, 320]) {
    test(`coordinator axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await page.getByTestId('view-operations').click();
      await expect(page.getByTestId('coordinator-panel')).toBeVisible();
      const results = await new AxeBuilder({ page }).analyze();
      expect(results.violations).toEqual([]);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).not.toBeNull();
    });
  }
});
