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

/**
 * Cross-project D2a/D2b journey: seed two awaiting_answer runs through
 * the production run stores (no provider needed), open project B from
 * project A via Attention, answer B, resolve A's question in a second
 * tab, return to A with draft and focus restored, and confirm the
 * latest attention badge survives a second-tab resolution.
 */
import { E2E_DB_PATH } from './paths.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import {
  createRun,
  freezePlanRevision,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import { askRunQuestion } from '../../src/server/runs/planner.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';

const SEED_DEPS = { now: (): Date => new Date(), actor: 'owner' };

function seedWaitingQuestion(
  suffix: string,
  rootPath: string,
  question: string,
): { runId: number; cardId: number; questionId: number } {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const projectId = Number(
      app
        .statement(
          'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
        )
        .run(`e2e-p07-${suffix}`, rootPath, SEED_DEPS.now().toISOString()).lastInsertRowid,
    );
    const cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', ?, '', 'open', 1, ?, ?)",
        )
        .run(
          projectId,
          `Seeded ${suffix}`,
          SEED_DEPS.now().toISOString(),
          SEED_DEPS.now().toISOString(),
        ).lastInsertRowid,
    );
    let run = createRun(app, { cardId, projectId, goal: `Seeded ${suffix}` }, SEED_DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      SEED_DEPS,
    );
    const plan: PlanRevisionInput = {
      goal: `Seeded ${suffix}`,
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
    const revision = savePlanRevision(app, { runId: run.id, plan }, SEED_DEPS);
    freezePlanRevision(app, run.id, revision.revision, SEED_DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      SEED_DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      SEED_DEPS,
    );
    const asked = askRunQuestion(
      app,
      {
        runId: run.id,
        planRevisionId: revision.id,
        question,
        expectedStateVersion: run.stateVersion,
      },
      SEED_DEPS,
    );
    return { runId: asked.run.id, cardId, questionId: asked.question.id };
  } finally {
    app.close();
  }
}

test('cross-project attention journey: open B from A, answer, second tab resolves, return restores draft and focus', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  const seededA = seedWaitingQuestion(`a-${suffix}`, pathA, `Question A ${suffix}`);
  const seededB = seedWaitingQuestion(`b-${suffix}`, pathB, `Question B ${suffix}`);

  await signIn(page);
  await page.getByTestId('project-select').selectOption({ label: `e2e-p07-a-${suffix}` });
  // Open A's card and leave a draft in the new-run-goal input.
  await page
    .getByRole('button', { name: new RegExp(`Seeded a-${suffix}`) })
    .first()
    .click();
  await expect(page.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('new-run-goal').fill('Draft preserved across attention navigation');
  await page.getByTestId('new-run-goal').focus();
  // Stay on A's card so the attention origin is the A card view.

  // Navigate to B from the attention panel (account-wide, not A-scoped).
  const attn = page.getByTestId(`attention-question-${String(seededB.questionId)}`);
  await expect(attn).toBeVisible({ timeout: 15_000 });
  await attn.click();
  // Explicit action offers Next waiting before navigation completes.
  await expect(page.getByTestId('attention-next-waiting')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-title')).toHaveText(`Seeded b-${suffix}`, {
    timeout: 15_000,
  });
  // Answer B's question.
  await expect(page.getByTestId('run-answer')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('run-answer').fill('B answer from tab one');
  await expect(page.getByTestId('run-answer')).toHaveValue('B answer from tab one');
  await page.getByTestId('answer-question').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Executing', { timeout: 15_000 });

  // Second tab: sign in and answer A's question (separate decision).
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  await signIn(page2);
  await page2.getByTestId('project-select').selectOption({ label: `e2e-p07-a-${suffix}` });
  await page2
    .getByRole('button', { name: new RegExp(`Seeded a-${suffix}`) })
    .first()
    .click();
  await expect(page2.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  await page2.getByTestId('run-answer').fill('A answer from tab two');
  await expect(page2.getByTestId('run-answer')).toHaveValue('A answer from tab two');
  await page2.getByTestId('answer-question').click();
  await expect(page2.getByTestId('run-detail-state')).toBeVisible({ timeout: 15_000 });

  // Return in tab one: draft and focus restored on A's card.
  await page.getByTestId('attention-return').click();
  await expect(page.getByTestId('card-detail-title')).toHaveText(`Seeded a-${suffix}`, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('new-run-goal')).toHaveValue(
    'Draft preserved across attention navigation',
    {
      timeout: 15_000,
    },
  );
  await expect(page.getByTestId('new-run-goal')).toBeFocused({ timeout: 15_000 });

  // The latest attention state (B answered, A answered) replaces the
  // stale badge: neither seeded question remains pending.
  await expect(page.getByTestId(`attention-question-${String(seededB.questionId)}`)).toHaveCount(
    0,
    {
      timeout: 15_000,
    },
  );
  await expect(page.getByTestId(`attention-question-${String(seededA.questionId)}`)).toHaveCount(
    0,
    {
      timeout: 15_000,
    },
  );
  await context2.close();
});

test('S11 attention filters: Questions shows seeded question, Decisions hides it', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const suffix = randomUUID().slice(0, 8);
  seedWaitingQuestion(`f-${suffix}`, pathA, `Filter question ${suffix}`);
  await signIn(page);
  await page.getByTestId('attention-filter-answer').click();
  await expect(page.getByTestId('attention-filter-answer')).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: 15_000 },
  );
  await expect(page.locator('li', { hasText: `Filter question ${suffix}` })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByTestId('attention-filter-approval').click();
  await expect(page.locator('li', { hasText: `Filter question ${suffix}` })).toHaveCount(0, {
    timeout: 15_000,
  });
});
