import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { signIn } from './helpers.js';

const WIDTHS = [1440, 768, 390, 320];

for (const width of WIDTHS) {
  test(`Back restores view and keyboard focus at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await page.getByTestId('view-preferences').click();
    await expect(page.getByTestId('preferences-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/view=preferences/);
    await page.getByTestId('view-metrics').click();
    await expect(page.getByTestId('view-metrics')).toHaveAttribute('aria-pressed', 'true');
    await page.goBack();
    await expect(page.getByTestId('view-preferences')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('preferences-panel')).toBeVisible();
    await expect(page.getByTestId('view-preferences')).toBeFocused();
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations).toEqual([]);
  });
}

test('direct load: query deep link and hash fallback; URL privacy', async ({ page }) => {
  await signIn(page);
  await page.goto('/?view=preferences');
  await expect(page.getByTestId('preferences-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/view=preferences/);
  await page.goto('about:blank');
  await page.goto('/#view=operations');
  await expect(page.getByTestId('coordinator-panel')).toBeVisible({ timeout: 15_000 });
  await page.goto('/?view=board&goal=secret&password=x&path=%2Fhome%2Fuser&cardId=1');
  await expect(page.getByTestId('view-board')).toHaveAttribute('aria-pressed', 'true');
  expect(page.url()).not.toMatch(/goal|password|%2Fhome/);
});
