/**
 * F3.5 browser story: the runs panel (approval & replan UI) against
 * the COMPILED server — run creation, the planner flow reporting the
 * unconfigured-provider precondition (typed 409 in the K8 strip), and
 * cancellation to a terminal state.
 *
 * The provider endpoint is NOT configured in the E2E environment (the
 * deterministic fake is a test double wired in unit/integration tests;
 * a real configured LiteLLM run is M0-03's manual Windows demonstration,
 * documented in docs/test-results/f3-provider-evidence.md). That is exactly the
 * actionable precondition the panel must surface — asserted here.
 *
 * The suite shares one throwaway database across spec files and runs
 * fully parallel, so this file is SERIAL (it builds on registered-
 * project state) and its aliases carry a random suffix (retry-safe).
 */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;
let projectPath: string;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-runs-');
  projectPath = createNonGitProject(sandbox, 1).path;
});

test.afterEach(() => {
  sandbox.cleanup();
});

/**
 * Ensures this spec's fixture project is registered AND selected via
 * the shared prefix-based helper (deterministic across parallel spec
 * files; retry-safe).
 */
async function ensureProjectSelected(page: Page): Promise<void> {
  await ensureProjectWithPrefix(page, 'e2e-runs-', projectPath);
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
}

test('creates a run, surfaces the unconfigured-provider precondition, and cancels to terminal', async ({
  page,
}) => {
  await signIn(page);
  await ensureProjectSelected(page);

  // Create a card and open its screen.
  const title = `Run card ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });

  // The runs panel renders on the card screen (empty state first).
  await expect(page.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('no-runs')).toBeVisible();

  // Create a run: the goal form posts cardId/projectId/goal with an
  // idempotency key (K4 contract, asserted in jsdom).
  await page.getByTestId('new-run-goal').fill('Ship the E2E feature');
  await page.getByTestId('create-run-button').click();
  const runButton = page.locator('[data-testid^="run-"]').first();
  await expect(runButton).toBeVisible({ timeout: 15_000 });
  await expect(runButton).toContainText('Draft');
  await expect(page.getByTestId('run-detail')).toBeVisible();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Draft');
  await expect(page.getByTestId('start-planning')).toBeVisible();

  // Start planning with NO provider configured: the typed 409
  // precondition lands in the K8 error strip (actionable, not silent).
  await page.getByTestId('start-planning').click();
  await expect(page.getByTestId('error-strip')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('error-strip')).toContainText('not configured');
  // The run was NOT consumed by the denied plan attempt (state unchanged).
  await expect(page.getByTestId('run-detail-state')).toHaveText('Draft');

  // Cancel the run: terminal state, no further lifecycle controls.
  await page.getByTestId('cancel-run').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Cancelled', { timeout: 15_000 });
  await expect(page.getByTestId('run-terminal')).toContainText('cancelled');
  await expect(page.getByTestId('cancel-run')).toHaveCount(0);
  // The list badge follows the terminal state.
  await expect(runButton).toContainText('Cancelled');
});
