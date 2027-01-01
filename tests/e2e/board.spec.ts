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
import { ensureProjectWithPrefix, signIn } from './helpers.js';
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
 * Ensures the Git fixture project is registered AND selected (F2
 * review finding 1 kept the registration form reachable on a populated
 * board). Returns the SELECTED project's alias (retry-safe via the
 * shared prefix-based helper — index-0 selection is NOT deterministic
 * when parallel spec files register different fixtures).
 */
async function ensureGitProjectSelected(page: import('@playwright/test').Page): Promise<string> {
  const alias = await ensureProjectWithPrefix(page, 'e2e-git-', gitProject.path);
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
  return alias;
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
  const add = page.getByTestId('add-project-button');
  await page.getByTestId('project-select').focus();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('reg-path')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('reg-alias')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('cancel-register-button')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(add).toBeFocused();

  const nonGit = createNonGitProject(sandbox, 3);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('registration-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('reg-path')).toBeFocused();
  await page.keyboard.insertText(nonGit.path);
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('reg-alias')).toBeFocused();
  await page.keyboard.insertText(`e2e-plain-${randomUUID().slice(0, 8)}`);
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('register-button')).toBeFocused();
  // Hold the first registration to exercise the busy guard, then lose
  // its response. The retry must recover the same server-side mutation.
  const registrations: string[] = [];
  let release = (): void => {};
  const firstResponse = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/v1/projects', async (route) => {
    if (route.request().method() !== 'POST') {
      return route.continue();
    }
    registrations.push(route.request().headers()['idempotency-key'] ?? '');
    if (registrations.length !== 1) {
      return route.continue();
    }
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await firstResponse;
    await route.abort('failed');
  });
  try {
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('register-button')).toBeDisabled();
    await page.keyboard.press('Enter');
  } finally {
    release();
  }
  await expect(page.getByTestId('error-strip')).toHaveRole('alert');
  await expect(page.getByTestId('retry-mutation')).toBeFocused();
  await expect(page.getByTestId('reg-path')).toHaveValue(nonGit.path);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('project-select')).toBeFocused({ timeout: 15_000 });
  expect(registrations).toHaveLength(2);
  expect(registrations[0]).toBeTruthy();
  expect(registrations[1]).toBe(registrations[0]);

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
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });

  // Open the card screen (K11).
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-details')).toHaveText('E2E board story card');

  // Start an attempt; the running attempt unlocks the finish controls.
  await page.getByTestId('start-attempt').press('Enter');
  await expect(page.getByTestId('finish-controls')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('finish-summary').fill('e2e pass');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId(/finish-succeeded-/)).toBeFocused();
  await page.keyboard.press('Enter');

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
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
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
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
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

/**
 * Registers a project through the UI (the Add project action when the
 * board already has projects; the empty-state panel on a fresh
 * database). Asserts the fresh project became selected via its strip.
 */
async function registerProjectViaUi(
  page: import('@playwright/test').Page,
  path: string,
  alias: string,
  rootMarker: string,
): Promise<void> {
  const panel = page.getByTestId('registration-panel');
  if (!(await panel.isVisible())) {
    await page.getByTestId('add-project-button').click();
    await expect(panel).toBeVisible({ timeout: 15_000 });
  }
  await page.getByTestId('reg-path').fill(path);
  await page.getByTestId('reg-alias').fill(alias);
  await page.getByTestId('register-button').click();
  // The freshly registered project is selected: its strip shows its root.
  await expect(page.getByTestId('project-root')).toContainText(rootMarker, { timeout: 15_000 });
}

test('a mutation settling after a project switch keeps the new selection (F2 review P2)', async ({
  page,
}) => {
  await signIn(page);
  // Two projects: the mutation runs in A while the user switches to B.
  const aliasA = `e2e-mut-a-${randomUUID().slice(0, 8)}`;
  const aliasB = `e2e-mut-b-${randomUUID().slice(0, 8)}`;
  const projectA = createNonGitProject(sandbox, 21);
  const projectB = createNonGitProject(sandbox, 22);
  await registerProjectViaUi(page, projectA.path, aliasA, 'non-git-21');
  await registerProjectViaUi(page, projectB.path, aliasB, 'non-git-22');

  // Select A; delay the card-creation response so the switch happens
  // WHILE the mutation is in flight (the project select is NOT disabled
  // during a mutation — K2 disables action buttons only).
  await page.getByTestId('project-select').selectOption({ label: aliasA });
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
  let releaseCreate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route('**/api/v1/projects/*/cards', async (route) => {
    if (route.request().method() === 'POST') {
      await gate;
    }
    await route.fallback();
  });
  const title = `In-flight ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();

  // Switch to B while the create is in flight.
  await page.getByTestId('project-select').selectOption({ label: aliasB });
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });

  // Let the mutation settle — the refresh must target the CURRENT
  // selection (B), not the stale one (A): B's view stays loaded (it is
  // NOT stranded on "Loading project…", and B is unaffected by A's
  // card).
  releaseCreate?.();
  await expect(page.getByTestId('project-loading')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('default-area')).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) }),
  ).toHaveCount(0);

  // A carries the new card (the mutation targeted A).
  await page.getByTestId('project-select').selectOption({ label: aliasA });
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) }),
  ).toBeVisible({
    timeout: 15_000,
  });
  await page.unroute('**/api/v1/projects/*/cards');
});

test('recovers the empty board when polling reconnects (F2 review P2)', async ({ page }) => {
  // Block the project list AND the event stream from the first
  // navigation: the initial load fails and polling reports disconnected.
  // (The events URL carries a query string — `?after=…&limit=…` — so
  // the route uses a regex; a trailing-glob pattern would miss it.)
  let online = false;
  await page.route('**/api/v1/projects', (route) => (online ? route.fallback() : route.abort()));
  await page.route(/\/api\/v1\/events/, (route) => (online ? route.fallback() : route.abort()));

  await signIn(page);

  // The initial list load failed: the error strip shows and the board
  // is stranded (no registration panel, no picker).
  await expect(page.getByTestId('error-strip')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('polling-status')).toHaveText('Reconnecting…');
  await expect(page.getByTestId('registration-panel')).toHaveCount(0);
  await expect(page.getByTestId('project-select')).toHaveCount(0);

  // The connection recovers: polling returns to Live and the initial
  // project-list load is RETRIED — the board becomes usable again (the
  // registration panel on a fresh database, the picker once projects
  // exist — shared-state tolerant).
  online = true;
  await expect(page.getByTestId('polling-status')).toHaveText('Live', { timeout: 20_000 });
  await expect
    .poll(
      async () =>
        (await page.getByTestId('registration-panel').count()) +
        (await page.getByTestId('project-select').count()),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
  await expect(page.getByTestId('error-strip')).toHaveCount(0, { timeout: 15_000 });
});
