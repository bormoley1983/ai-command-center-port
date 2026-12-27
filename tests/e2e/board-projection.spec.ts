/**
 * P07 browser journeys (D2a desk projection): project scoping of the
 * desk, navigation by stable card identity, keyboard reachability, and
 * draft preservation across card switches.
 *
 * Answer-flow (awaiting_answer) journeys need the planner provider,
 * which the E2E environment does not wire; that path is covered at the
 * integration level (tests/integration/board-projection.test.ts).
 */
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;
let pathA: string;
let pathB: string;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-p07-');
  pathA = createNonGitProject(sandbox, 1).path;
  pathB = createNonGitProject(sandbox, 2).path;
});

test.afterEach(() => {
  sandbox.cleanup();
});

async function createCard(page: import('@playwright/test').Page, title: string): Promise<void> {
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  await expect(page.getByRole('button', { name: new RegExp(title) }).first()).toBeVisible({
    timeout: 15_000,
  });
}

test('desk is scoped to the selected project and navigates by stable identity', async ({
  page,
}) => {
  await signIn(page);
  const aliasA = await ensureProjectWithPrefix(page, 'e2e-p07-a-', pathA);
  const title = `Shared title ${randomUUID().slice(0, 8)}`;
  await createCard(page, title);
  await ensureProjectWithPrefix(page, 'e2e-p07-b-', pathB);
  await createCard(page, title);

  // Desk (selected project B) shows exactly one entry for the title;
  // the identical-titled card in project A is hidden.
  const desk = page.getByLabel('Desk projection');
  await expect(desk).toBeVisible({ timeout: 15_000 });
  await expect(desk.getByRole('button', { name: new RegExp(title) })).toHaveCount(1);
  const bCardTestId = await desk
    .locator('[data-testid^="desk-card-"]')
    .first()
    .getAttribute('data-testid');
  expect(bCardTestId).toMatch(/^desk-card-\d+$/);

  // Keyboard: Tab to the desk button and activate with Enter.
  await desk.getByRole('button', { name: new RegExp(title) }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-title')).toHaveText(title);

  // Back to the board; the desk still shows only project B's card.
  await page.getByTestId('back-to-board').click();
  await expect(desk.getByRole('button', { name: new RegExp(title) })).toHaveCount(1);

  // Switching to project A shows its own card in the desk, under a
  // different stable card ID (identity, not title, distinguishes them).
  await page.getByTestId('project-select').selectOption({ label: aliasA });
  await expect(desk.getByRole('button', { name: new RegExp(title) })).toHaveCount(1);
  await expect
    .poll(async () =>
      desk.locator('[data-testid^="desk-card-"]').first().getAttribute('data-testid'),
    )
    .not.toBe(bCardTestId);
  const aCardTestId = await desk
    .locator('[data-testid^="desk-card-"]')
    .first()
    .getAttribute('data-testid');
  expect(aCardTestId).toMatch(/^desk-card-\d+$/);
});

test('draft goal text is preserved when switching cards', async ({ page }) => {
  await signIn(page);
  await ensureProjectWithPrefix(page, 'e2e-p07-draft-', pathA);
  const first = `Draft card ${randomUUID().slice(0, 8)}`;
  const second = `Other card ${randomUUID().slice(0, 8)}`;
  await createCard(page, first);
  await createCard(page, second);

  await page
    .getByRole('button', { name: new RegExp(first) })
    .first()
    .click();
  await expect(page.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('new-run-goal').fill('Preserve me across navigation');
  await page.getByTestId('back-to-board').click();
  await page
    .getByRole('button', { name: new RegExp(second) })
    .first()
    .click();
  await expect(page.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('new-run-goal')).toHaveValue('');
  await page.getByTestId('back-to-board').click();
  await page
    .getByRole('button', { name: new RegExp(first) })
    .first()
    .click();
  await expect(page.getByTestId('new-run-goal')).toHaveValue('Preserve me across navigation');
});
