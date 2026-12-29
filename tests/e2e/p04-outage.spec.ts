/**
 * P04 reviewer-outage UI case (isolated from the shared default E2E
 * database): this spec writes provider settings (revision 0) and
 * drifts reviewer_alternatives_json, which would break other specs
 * that require an unconfigured provider. It runs only under
 * playwright.p04.config.ts (workers: 1, sole spec) and is ignored by
 * the main playwright.config.ts.
 *
 * Run: npx playwright test --config playwright.p04.config.ts --project=chromium
 */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { signIn } from './helpers.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import {
  createRun,
  getRun,
  freezePlanRevision,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { ensureOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';

const DEPS = { now: (): Date => new Date('2026-12-16T12:00:00.000Z'), actor: 'owner' };

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

test('P04 reviewer outage: UI shows outage and authorized alternatives filtered by configured aliases', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const alias = `e2e-p04-outage-${suffix}`;
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  let runId: number;
  let cardId: number;
  try {
    const projectId = Number(
      app
        .statement(
          'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
        )
        .run(alias, `/tmp/${alias}`, DEPS.now().toISOString()).lastInsertRowid,
    );
    cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'P04 outage e2e', '', 'open', 1, ?, ?)",
        )
        .run(projectId, DEPS.now().toISOString(), DEPS.now().toISOString()).lastInsertRowid,
    );
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    // A proposal exists so the ReviewSurface renders the reviewer status.
    // submitRunProposal moves the run executing -> reviewing.
    submitRunProposal(app, run.id, { analysisResult: { summary: `outage ${suffix}` } }, DEPS);
    run = getRun(app, run.id)!;
    runId = run.id;
    ensureOpenFlowIssue(
      app,
      { runId, type: 'reviewer_outage', reason: 'reviewer down' },
      { actor: 'owner', now: () => new Date() },
    );
    saveProviderSettings(
      app,
      {
        endpoint: 'https://x.example',
        defaultModel: 'main',
        models: [
          { alias: 'main', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'alt-1', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: {},
        reviewerAlternatives: ['alt-1'],
      },
      0,
      { now: () => new Date() },
    );
    // Settings drift: stored alternatives now name an alias no longer configured.
    app
      .statement(
        'UPDATE provider_settings SET reviewer_alternatives_json = \'["alt-1","removed-alias"]\' WHERE id = 1',
      )
      .run();
  } finally {
    app.close();
  }

  await signIn(page);
  await page.getByTestId('project-select').selectOption({ label: alias });
  await page.getByTestId(`card-${cardId}`).click();
  await page.getByTestId(`run-${runId}`).click();
  await expect(page.getByTestId('review-surface')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('review-reviewer-status')).toContainText(
    'reviewer outage: reviewer down',
  );
  await expect(page.getByTestId('review-reviewer-alternatives')).toContainText(
    'Authorized alternatives: alt-1',
  );
});
