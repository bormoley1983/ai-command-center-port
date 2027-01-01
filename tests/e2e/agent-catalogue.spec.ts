import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signIn } from './helpers.js';

async function openCatalogue(page: Page) {
  await page.getByTestId('view-catalogue').click();
  await expect(page.getByTestId('agent-catalogue-panel')).toBeVisible();
}

test.describe('S15 agent catalogue', () => {
  test('create template persists across reload (server-authoritative)', async ({ page }) => {
    const name = `Catalogue ${randomUUID().slice(0, 8)}`;
    await signIn(page);
    await openCatalogue(page);
    await page.getByTestId('new-template-name').fill(name);
    await page.getByTestId('new-template-role').fill('review');
    await page.getByTestId('new-template-guidance').fill('Be strict');
    await page.getByTestId('add-agent').click();
    await expect(page.getByTestId('edit-name')).toHaveValue(name);
    await page.reload();
    await expect(page.getByTestId('shell-header')).toBeVisible();
    await openCatalogue(page);
    await expect(page.getByText(name)).toBeVisible();
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`catalogue axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await openCatalogue(page);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="agent-catalogue-panel"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
