/**
 * M0-10 — browser dashboard leg of the restore/deletion drill.
 *
 * The file-level restore/deletion drill runs against local SQLite
 * data in tests/integration/m0-10-restore-drill.test.ts. This spec
 * covers the browser side: persisted projects and cards must render
 * from the database after a full page reload (the dashboard reads
 * persisted state, not in-memory session state). No backup/restore
 * route exists and none is added here — this is a read-only
 * persistence assertion against the throwaway E2E database.
 */
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-m0-10-');
});

test.afterEach(() => {
  sandbox.cleanup();
});

test('dashboard renders persisted project and card after a full reload', async ({ page }) => {
  const nonGit = createNonGitProject(sandbox, 3);
  await signIn(page);
  const alias = await ensureProjectWithPrefix(page, 'm0-10-', nonGit.path);
  await expect(page.getByTestId('git-badge')).toHaveText('Not a Git repository', {
    timeout: 15_000,
  });

  const title = `M0-10 card ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('new-details').fill('M0-10 restore drill dashboard card');
  await page.getByTestId('create-card-button').click();
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) }),
  ).toBeVisible({
    timeout: 15_000,
  });

  // Full reload: the board must be re-rendered from persisted data.
  // Project selection is client-side only, so a reload defaults to the
  // first project — re-select ours and assert the persisted card.
  await page.reload();
  await expect(page.getByTestId('project-select')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('project-select').selectOption({ label: alias });
  await expect(page.getByTestId('board')).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) }),
  ).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId('git-badge')).toHaveText('Not a Git repository', {
    timeout: 15_000,
  });
});
