/**
 * S10 Workspace recovery (Task 8): empty project offers Create task;
 * a project that returns 404 routes to the next authorised project
 * with stale content cleared. From sign-in, with axe at four widths.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

let sandbox: Sandbox;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-s10-');
});

test.afterEach(() => {
  sandbox.cleanup();
});

async function registerProject(page: Page, marker: string): Promise<string> {
  const seed = ([...marker].reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 7) % 900) + 100;
  const fixture = createNonGitProject(sandbox, seed);
  const alias = `e2e-s10-${marker}-${randomUUID().slice(0, 8)}`;
  const panel = page.getByTestId('registration-panel');
  if (!(await panel.isVisible())) {
    await page.getByTestId('add-project-button').click();
    await expect(panel).toBeVisible({ timeout: 15_000 });
  }
  await page.getByTestId('reg-path').fill(fixture.path);
  await page.getByTestId('reg-alias').fill(alias);
  await page.getByTestId('register-button').click();
  await expect(page.getByTestId('project-select')).toBeVisible({ timeout: 15_000 });
  await selectByAlias(page, alias);
  return alias;
}

async function selectByAlias(page: Page, alias: string): Promise<void> {
  await expect
    .poll(
      async () => {
        await page.getByTestId('project-select').selectOption({ label: alias });
        await page.waitForTimeout(400);
        return (
          await page.getByTestId('project-select').locator('option:checked').textContent()
        )?.trim();
      },
      { timeout: 15_000, intervals: [250] },
    )
    .toBe(alias);
  await expect(page.getByTestId('project-root')).toBeVisible({ timeout: 15_000 });
}

test('empty workspace offers Create task and creates the first card', async ({ page }) => {
  await signIn(page);
  await registerProject(page, 's10-empty');
  await expect(page.getByTestId('no-cards')).toContainText('No cards yet');
  await page.getByTestId('empty-create-task').click();
  await expect(page.getByTestId('new-title')).toBeFocused();
  const title = `S10 first ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) }),
  ).toBeVisible({
    timeout: 15_000,
  });
});

test('missing project routes to next authorised project, stale content cleared', async ({
  page,
}) => {
  await signIn(page);
  const aliasA = await registerProject(page, 's10-a');
  const titleA = `S10 keep ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(titleA);
  await page.getByTestId('create-card-button').click();
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(titleA) }),
  ).toBeVisible({
    timeout: 15_000,
  });
  const aliasB = await registerProject(page, 's10-b');
  const bId = await page
    .getByTestId('project-select')
    .locator('option:checked')
    .getAttribute('value');
  expect(bId).toBeTruthy();
  const aId = await page
    .getByTestId('project-select')
    .locator(`option:has-text("${aliasA}")`)
    .getAttribute('value');
  const titleB = `S10 stale ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(titleB);
  await page.getByTestId('create-card-button').click();
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(titleB) }),
  ).toBeVisible({ timeout: 15_000 });
  // B disappears server-side: detail 404s and the list no longer includes it.
  let gone = false;
  await page.route(`**/api/v1/projects/${bId}`, async (route) => {
    if (!gone || route.request().method() !== 'GET') {
      return route.continue();
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'not_found',
        message: 'Project not found',
        correlationId: 's10',
        retryable: false,
      }),
    });
  });
  await page.route('**/api/v1/projects', async (route) => {
    if (
      !gone ||
      route.request().method() !== 'GET' ||
      new URL(route.request().url()).pathname !== '/api/v1/projects'
    ) {
      return route.continue();
    }
    const response = await route.fetch();
    const body = (await response.json()) as { projects: Array<{ id: number | string }> };
    const remaining = body.projects.filter((p) => String(p.id) !== String(bId));
    remaining.sort((x, y) =>
      String(x.id) === String(aId) ? -1 : String(y.id) === String(aId) ? 1 : 0,
    );
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ projects: remaining }),
    });
  });
  gone = true;
  const probe = await page.evaluate(
    async (id: string | null) => (await fetch(`/api/v1/projects/${String(id)}`)).status,
    bId,
  );
  expect(probe, 'detail route should 404 for the missing project').toBe(404);
  // B is already selected from registration; move to A first so the
  // B selection fires a change, then select B once (polling would
  // re-select B and clear the notice).
  await page.getByTestId('project-select').selectOption({ label: aliasA });
  await page.waitForTimeout(500);
  await page.getByTestId('project-select').selectOption({ label: aliasB });
  await expect(page.getByTestId('missing-project-recovery')).toContainText('no longer available', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('project-select').locator('option:checked')).toHaveText(aliasA, {
    timeout: 15_000,
  });
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(titleB) }),
  ).toHaveCount(0);
  await expect(page.getByTestId('project-select')).toBeFocused({ timeout: 15_000 });
  await expect(page.getByTestId('error-strip')).toHaveCount(0);
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(titleA) }),
  ).toBeVisible();
  expect(aliasA).toBeTruthy();
});

for (const width of [1440, 768, 390, 320]) {
  test(`empty project axe + keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await registerProject(page, `s10-axe-${width}`);
    await expect(page.getByTestId('empty-create-task')).toBeVisible({ timeout: 15_000 });
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations).toEqual([]);
    await page.getByTestId('empty-create-task').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('new-title')).toBeFocused();
  });
}
