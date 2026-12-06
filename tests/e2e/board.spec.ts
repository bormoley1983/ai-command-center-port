/**
 * M0-02 browser story (F2): register a real Git fixture (staged/
 * modified/untracked shape) through the UI, drive a card + attempt, and
 * verify the keyboard and narrow-viewport exit criteria — against the
 * COMPILED server (global-setup provisions the account).
 *
 * The suite shares one throwaway database across spec files and runs
 * fully parallel, so:
 * - this file is SERIAL (tests share the registered-project state);
 * - registration is tolerant: the panel only exists on an EMPTY board
 *   (first attempt / fresh database); on retries or later tests the
 *   helper selects the existing project instead;
 * - aliases carry a random suffix so re-runs never collide.
 *
 * Duplicate-alias/overlap rejection and event-reconnect ordering are
 * covered at the API level (tests/integration/m0-02-acceptance.test.ts,
 * board-routes.test.ts) and in jsdom (board.test.tsx) — the UI's
 * registration panel is transient (empty state only), so those paths
 * cannot be re-driven through the browser once a project exists.
 */
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signIn } from './helpers.js';
import {
  createGitProject,
  createNonGitProject,
  createSandbox,
  gitAvailable,
  type GitProjectFixture,
  type Sandbox,
} from '../fixtures/harness.js';

// Serial: the tests build on shared registered-project state.
test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;
let gitProject: GitProjectFixture;

test.beforeEach(() => {
  expect(gitAvailable(), 'E2E board story needs a usable git executable').toBe(true);
  sandbox = createSandbox('e2e-board-');
  gitProject = createGitProject(sandbox);
});

test.afterEach(() => {
  sandbox.cleanup();
});

/**
 * Ensures a project is selected: registers the Git fixture through the
 * form when the board is empty (fresh database / first attempt), else
 * selects the existing project (retry / later tests in this file).
 * Returns the SELECTED project's alias (retry-safe: the retry path
 * discovers it from the picker instead of assuming a registration).
 */
async function ensureGitProjectSelected(page: import('@playwright/test').Page): Promise<string> {
  const panel = page.getByTestId('registration-panel');
  const picker = page.getByTestId('project-select');
  if (await panel.isVisible()) {
    const alias = `e2e-git-${randomUUID().slice(0, 8)}`;
    await page.getByTestId('reg-path').fill(gitProject.path);
    await page.getByTestId('reg-alias').fill(alias);
    await page.getByTestId('register-button').click();
    await expect(picker).toBeVisible({ timeout: 15_000 });
  } else {
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await picker.selectOption({ index: 0 });
  }
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
  // The selected project's alias (picker option label).
  const selectedId = await picker.inputValue();
  const option = picker.locator(`option[value="${selectedId}"]`);
  return ((await option.textContent()) ?? '').trim();
}

test('registers a Git fixture AND a non-Git directory through the UI (F2 review finding 1)', async ({
  page,
}) => {
  await signIn(page);
  const gitAlias = await ensureGitProjectSelected(page);

  // The registered fixture is the selected project; the strategy strip
  // recognises it as a Git repository.
  await expect(page.getByTestId('git-badge')).toHaveText('Git repository');
  await expect(page.getByTestId('project-root')).toContainText('e2e-board-');
  // The presented exclusions cover .git (the fixture's version-control
  // metadata is excluded from any future snapshot scope).
  await expect(page.getByTestId('exclusions')).toContainText('.git');

  // A SECOND workspace registers through the Add project action — no
  // API detour (F2 review finding 1: the form must stay reachable).
  const nonGit = createNonGitProject(sandbox, 3);
  await page.getByTestId('add-project-button').click();
  await expect(page.getByTestId('registration-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('reg-path').fill(nonGit.path);
  await page.getByTestId('reg-alias').fill(`e2e-plain-${randomUUID().slice(0, 8)}`);
  await page.getByTestId('register-button').click();

  // The freshly registered project is selected; the strip recognises it
  // as non-Git.
  await expect(page.getByTestId('project-root')).toContainText('non-git-3', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('git-badge')).toHaveText('Not a Git repository');

  // Switching back to the Git fixture restores its strategy (both
  // registrations coexist in the picker).
  await page.getByTestId('project-select').selectOption({ label: gitAlias });
  await expect(page.getByTestId('git-badge')).toHaveText('Git repository', { timeout: 15_000 });
  await expect(page.getByTestId('project-root')).toContainText('e2e-board-');
});

test('creates a card, opens it, runs an attempt, and returns to the board', async ({ page }) => {
  await signIn(page);
  await ensureGitProjectSelected(page);

  const title = `Card ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('new-details').fill('E2E board story card');
  await page.getByTestId('create-card-button').click();

  // The card appears in the default-area grid (K5 marks, K6 button).
  const card = page.getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });

  // Open the card screen (K11).
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-details')).toHaveText('E2E board story card');

  // Start an attempt; the running attempt unlocks the finish controls.
  await page.getByTestId('start-attempt').click();
  await expect(page.getByTestId('finish-controls')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('finish-summary').fill('e2e pass');
  await page.getByTestId(/finish-succeeded-/).click();

  // The attempt finished with its summary (history on the card screen).
  const attempt = page.locator('[data-testid^="attempt-"]').first();
  await expect(attempt).toContainText('succeeded');
  await expect(attempt).toContainText('e2e pass');

  // Back to the board (K11); the card now carries the succeeded mark
  // (K5: latest-attempt outcome on the card itself).
  await page.getByTestId('back-to-board').click();
  await expect(page.getByTestId('card-detail')).toHaveCount(0);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card).toContainText('succeeded');
});

test('opens a card with the keyboard alone (K6)', async ({ page }) => {
  await signIn(page);
  await ensureGitProjectSelected(page);

  const title = `Kbd ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  const card = page.getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });

  // Focus the card button and activate with Enter — no mouse anywhere.
  await card.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-title')).toHaveText(title);

  // The card screen is keyboard-operable too: back button via Enter.
  await page.getByTestId('back-to-board').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('card-detail')).toHaveCount(0);
});

test('keeps actions available at a narrow viewport (single column)', async ({ page }) => {
  await signIn(page);
  await ensureGitProjectSelected(page);

  const title = `Narrow ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  const card = page.getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });

  // Below the 40rem breakpoint the grid collapses to one column.
  await page.setViewportSize({ width: 400, height: 720 });
  const columns = await page
    .locator('.card-grid')
    .first()
    .evaluate((element) => getComputedStyle(element).gridTemplateColumns);
  expect(columns.split(' ').filter((part) => part !== '').length).toBe(1);

  // The card is still visible and actionable at the narrow width.
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
});
