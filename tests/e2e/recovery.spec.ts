/**
 * F6-5 / M0-11 browser gap (partial): RecoveryPanel in a real browser —
 * keyboard-only activation of the refresh control and narrow-viewport
 * layout, against the compiled server. This exercises the panel's
 * empty/ready state; per-path recovery evidence in a browser still
 * requires a seeded in-flight operation and remains an open M0-11 item.
 * jsdom focus/activation tests (tests/unit/recovery-panel.test.tsx)
 * are interim evidence for the rest.
 */
import { test, expect } from '@playwright/test';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-recovery-');
});

test.afterEach(() => {
  sandbox.cleanup();
});

async function ensureProjectSelected(page: import('@playwright/test').Page): Promise<void> {
  const project = createNonGitProject(sandbox, 1);
  await ensureProjectWithPrefix(page, 'e2e-recovery-', project.path);
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
}

test('recovery panel renders and its refresh control is keyboard-operable', async ({ page }) => {
  await signIn(page);
  await ensureProjectSelected(page);

  const panel = page.getByTestId('recovery-panel');
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('recovery-summary')).toBeVisible({ timeout: 15_000 });

  const refresh = panel.getByRole('button', { name: 'Refresh recovery status' });
  // Keyboard-only navigation: Tab from the top of the page until the
  // refresh control is focused — no programmatic focus().
  await page.keyboard.press('Tab');
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el instanceof HTMLButtonElement ? el.textContent?.trim() : null;
    });
    if (focused === 'Refresh recovery status') {
      break;
    }
    if (attempt === 59) {
      throw new Error('Refresh recovery status not reached via Tab navigation');
    }
    await page.keyboard.press('Tab');
  }
  await expect(refresh).toBeFocused();
  // Enter must issue a fresh project-scoped recovery GET; a disconnected
  // refresh handler fails this wait instead of passing on stale UI.
  const refreshResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/recovery?projectId=') &&
      response.request().method() === 'GET',
    { timeout: 15_000 },
  );
  await page.keyboard.press('Enter');
  expect((await refreshResponse).status()).toBe(200);
  await expect(page.getByTestId('recovery-summary')).toBeVisible({ timeout: 15_000 });
});

test('recovery panel has no horizontal overflow at a 360px viewport', async ({ page }) => {
  await signIn(page);
  await ensureProjectSelected(page);
  await expect(page.getByTestId('recovery-panel')).toBeVisible({ timeout: 15_000 });

  await page.setViewportSize({ width: 360, height: 720 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByTestId('recovery-panel')).toBeVisible();
  await expect(
    page.getByTestId('recovery-panel').getByRole('button', { name: 'Refresh recovery status' }),
  ).toBeVisible();
});
