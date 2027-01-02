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

test('boot / produces a single deterministic entry (no replace-then-push)', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('view-board')).toHaveAttribute('aria-pressed', 'true');
  const length = await page.evaluate(() => window.history.length);
  await page.waitForTimeout(1_500);
  expect(await page.evaluate(() => window.history.length)).toBe(length);
  expect(page.url()).toMatch(/view=board/);
});

test('card -> Preferences -> Board reveals the board list, not the card', async ({ page }) => {
  const { ensureProjectWithPrefix } = await import('./helpers.js');
  const { createSandbox, createNonGitProject } = await import('../fixtures/harness.js');
  const sandbox = createSandbox('e2e-nav-tab-');
  try {
    await signIn(page);
    await ensureProjectWithPrefix(page, 'nav-tab-', createNonGitProject(sandbox, 1).path);
    await page.getByTestId('new-title').fill('NavTabCard');
    await page.getByTestId('create-card-button').click();
    const card = page.getByTestId('board').locator('button', { hasText: 'NavTabCard' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.click();
    await expect(page).toHaveURL(/view=card/);
    await page.getByTestId('view-preferences').click();
    await expect(page.getByTestId('preferences-panel')).toBeVisible();
    await page.getByTestId('view-board').click();
    await expect(page).toHaveURL(/view=board/);
    await expect(card).toBeVisible();
    await expect(page.getByTestId('card-detail-title')).toHaveCount(0);
  } finally {
    sandbox.cleanup();
  }
});

test('legacy filter-only boot selects Metrics and keeps filters', async ({ page }) => {
  await signIn(page);
  await page.goto('/?from=2026-01-01&to=2026-01-31');
  await expect(page.getByTestId('view-metrics')).toHaveAttribute('aria-pressed', 'true', {
    timeout: 15_000,
  });
  await expect(page).toHaveURL(/from=2026-01-01/);
  expect(page.url()).not.toMatch(/view=board/);
});

test('keyboard focus on a card then scroll is captured for Back', async ({ page }) => {
  const { ensureProjectWithPrefix } = await import('./helpers.js');
  const { createSandbox, createNonGitProject } = await import('../fixtures/harness.js');
  const sandbox = createSandbox('e2e-nav-focus-');
  try {
    await signIn(page);
    await ensureProjectWithPrefix(page, 'nav-focus-', createNonGitProject(sandbox, 1).path);
    await page.getByTestId('new-title').fill('NavFocusCard');
    await page.getByTestId('create-card-button').click();
    const card = page.getByTestId('board').locator('button', { hasText: 'NavFocusCard' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.focus();
    await page.evaluate(() => window.scrollTo(0, 180));
    // Prove a non-zero offset exists before activation; click without
    // waiting for a frame so the synchronous capture must save it.
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await card.click();
    await expect(page).toHaveURL(/view=card/);
    await page.goBack();
    await expect(page).toHaveURL(/view=board/);
    await expect(card).toBeFocused({ timeout: 15_000 });
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  } finally {
    sandbox.cleanup();
  }
});

test('scrolled list to card: Back restores list position and focus (sequential widths)', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { ensureProjectWithPrefix } = await import('./helpers.js');
  const { createSandbox, createNonGitProject } = await import('../fixtures/harness.js');
  const sandbox = createSandbox('e2e-nav-deep-');
  const projectPaths = WIDTHS.map((_, i) => createNonGitProject(sandbox, i + 1).path);
  try {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 600 });
      if (width === WIDTHS[0]) {
        await signIn(page);
      } else {
        await page.goto('/');
        await expect(page.getByTestId('view-board')).toBeVisible({ timeout: 15_000 });
      }
      await ensureProjectWithPrefix(
        page,
        `nav-deep-${width}-`,
        projectPaths[WIDTHS.indexOf(width)] ?? '',
      );
      const title = `NavDeepCard-${width}`;
      await page.getByTestId('new-title').fill(title);
      await page.getByTestId('create-card-button').click();
      const card = page.getByTestId('board').locator('button', { hasText: title }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await page.evaluate(() => window.scrollTo(0, 240));
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await card.click();
      await expect(page).toHaveURL(/view=card/);
      await page.goBack();
      await expect(page).toHaveURL(/view=board/);
      await expect(card).toBeFocused({ timeout: 15_000 });
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    }
  } finally {
    sandbox.cleanup();
  }
});
