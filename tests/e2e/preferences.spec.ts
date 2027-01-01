import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signIn } from './helpers.js';

async function openPreferences(page: Page) {
  await page.getByTestId('view-preferences').click();
  await expect(page.getByTestId('preferences-panel')).toBeVisible();
}

test.describe('S17 preferences browser proof', () => {
  test('persisted preferences survive reload and sign-in', async ({ page }) => {
    const suffix = randomUUID().slice(0, 8);
    const displayName = `Pref ${suffix}`;
    const replyName = `s17-${suffix}`;
    await signIn(page);
    await openPreferences(page);
    await page.getByTestId('display-name').fill(displayName);
    await page.getByTestId('save-profile').click();
    await expect(page.getByTestId('identity-preview')).toContainText(displayName);
    await page.getByTestId('reply-name').fill(replyName);
    await page.getByTestId('reply-text').fill(`hello ${suffix}`);
    await page.getByTestId('save-reply').click();
    await expect(page.getByText(`${replyName}: hello ${suffix}`)).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('shell-header')).toBeVisible();
    await openPreferences(page);
    await expect(page.getByTestId('display-name')).toHaveValue(displayName);
    await expect(page.getByText(`${replyName}: hello ${suffix}`)).toBeVisible();
    await page.getByTestId('logout-button').click();
    await expect(page.getByTestId('login-form')).toBeVisible();
    await signIn(page);
    await openPreferences(page);
    await expect(page.getByTestId('display-name')).toHaveValue(displayName);
    await expect(page.getByText(`${replyName}: hello ${suffix}`)).toBeVisible();
  });

  test('duplicate submit suppressed', async ({ page }) => {
    const suffix = randomUUID().slice(0, 8);
    let posts = 0;
    await page.route('**/api/v1/preferences/saved-replies', async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        await page.waitForTimeout(600);
      }
      await route.continue();
    });
    await signIn(page);
    await openPreferences(page);
    await page.getByTestId('reply-name').fill(`dup-${suffix}`);
    await page.getByTestId('reply-text').fill('once only');
    const save = page.getByTestId('save-reply');
    await save.click();
    await expect(save).toBeDisabled();
    await save.click({ force: true }).catch(() => undefined);
    await expect(page.getByText(`dup-${suffix}: once only`)).toBeVisible();
    expect(posts).toBe(1);
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`preferences axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await openPreferences(page);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="preferences-panel"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
