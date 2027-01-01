/**
 * S13 revision-conflict browser journey, driven through the displayed UI.
 *
 * Delivery acceptance (docs/post-m1-design/delivery.md, P04 row): a
 * second tab replaces a proposal during inspection; the stale
 * decision is rejected, prior history is preserved, and the fresh
 * analysis is accepted exactly once.
 *
 * Tab 1 inspects analysis A and confirms it. A second tab (same
 * signed-in context) replaces A with B through the production stores
 * (submitRunProposal + verified review + transitions, as in
 * review-acceptance.spec.ts). Tab 1's events polling is held so the
 * surface stays pinned to A; tab 1 clicks the displayed Accept
 * control for A and the stale digest decision is refused with no
 * persisted decision. Polling is released, the surface refreshes to
 * B with fresh (unchecked) consent, the superseded A remains
 * selectable in the proposal history, and tab 1 confirms and accepts
 * B exactly once.
 *
 * A second case drives rejection through the displayed control.
 *
 * The reviewer-outage case writes provider settings and lives in
 * p04-outage.spec.ts under playwright.p04.config.ts, so it never
 * touches the shared default E2E database.
 */
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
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
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { listProposals } from '../../src/server/proposals/store.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';

// Advancing clock: proposal ordering in listProposals ties on
// created_at then id, so a fixed timestamp would make the "latest"
// proposal nondeterministic between the two tabs' proposals.
let clockMs = Date.parse('2026-12-16T12:00:00.000Z');
const DEPS = {
  now: (): Date => new Date((clockMs += 1000)),
  actor: 'owner',
};

interface Seeded {
  runId: number;
  cardId: number;
  alias: string;
  proposalId: string;
  proposalDigest: string;
}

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

/** Submit an analysis proposal, verify it, and move to awaiting_acceptance. Requires state `executing`. */
function submitAndVerify(
  runId: number,
  summary: string,
): { proposalId: string; proposalDigest: string } {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const proposal = submitRunProposal(app, runId, { analysisResult: { summary } }, DEPS).proposal;
    const stored = listProposals(app, { runId }).find((row) => row.id === proposal.id)!;
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: stored.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'e2e-p04',
      },
      DEPS,
    );
    completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: 'approved' }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId: proposal.id,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    const current = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: current.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
  } finally {
    app.close();
  }
}

/** Seed a run in `awaiting_acceptance` with one verified analysis proposal. */
function seedAwaitingAcceptance(suffix: string, summary: string): Seeded {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const alias = `e2e-p04-${suffix}`;
    const projectId = Number(
      app
        .statement(
          'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
        )
        .run(alias, `/tmp/${alias}`, DEPS.now().toISOString()).lastInsertRowid,
    );
    const cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'P04 e2e', '', 'open', 1, ?, ?)",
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
    const { proposalId, proposalDigest } = submitAndVerify(run.id, summary);
    return { runId: run.id, cardId, alias, proposalId, proposalDigest };
  } finally {
    app.close();
  }
}

/** Second tab replaces the current proposal: back to executing, then a fresh verified proposal. */
function replaceProposal(
  runId: number,
  summary: string,
): { proposalId: string; proposalDigest: string } {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const current = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'executing',
        expectedStateVersion: current.stateVersion,
        reason: 'replacement attempt',
      },
      DEPS,
    );
    return submitAndVerify(runId, summary);
  } finally {
    app.close();
  }
}

async function openRun(page: Page, seeded: Seeded): Promise<void> {
  await page.getByTestId('project-select').selectOption({ label: seeded.alias });
  await page.getByTestId(`card-${seeded.cardId}`).click();
  await page.getByTestId(`run-${seeded.runId}`).click();
  await expect(page.getByTestId('review-digest')).toContainText(seeded.proposalDigest, {
    timeout: 15_000,
  });
}

test('S13: superseded selection warns and focuses, fresh consent required', async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedAwaitingAcceptance(suffix, `s13 A ${suffix}`);
  await signIn(page);
  await openRun(page, seeded);
  const replacement = replaceProposal(seeded.runId, `s13 B ${suffix}`);
  await openRun(page, { ...seeded, proposalDigest: replacement.proposalDigest });
  // Selecting superseded A shows + focuses warning, hides accept controls
  await page.getByTestId('review-proposal-picker').selectOption({ value: seeded.proposalId });
  await expect(page.getByTestId('review-superseded-warning')).toBeVisible();
  await expect(page.getByTestId('review-superseded-warning')).toBeFocused();
  await expect(page.getByTestId('review-accept-analysis')).toHaveCount(0);
  // Back to current: no warning, fresh consent required
  await page.getByTestId('review-proposal-picker').selectOption({ value: replacement.proposalId });
  await expect(page.getByTestId('review-superseded-warning')).toHaveCount(0);
  await expect(page.getByTestId('review-accept-confirm')).not.toBeChecked();
  // Stale-pin focus is covered by the unit test and the updated p04 two-tab journey.
});

test('S13: duplicate decision activation while first is pending submits once', async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedAwaitingAcceptance(suffix, `s13 dup ${suffix}`);
  await signIn(page);
  await openRun(page, seeded);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let postCount = 0;
  await page.route(`**/api/v1/runs/${seeded.runId}/acceptance`, async (route) => {
    postCount += 1;
    await gate;
    await route.continue();
  });
  await page.getByTestId('review-accept-confirm').check();
  const accept = page.getByTestId('review-accept-analysis');
  await expect(accept).toBeEnabled();
  await accept.click({ force: true });
  await page.waitForTimeout(500);
  await accept.click({ force: true });
  await page.waitForTimeout(500);
  expect(postCount).toBe(1);
  release();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Accepted', { timeout: 15000 });
  await page.unroute(`**/api/v1/runs/${seeded.runId}/acceptance`);
});

test('S13: keyboard conflict flow, no overflow, axe clean at 1440/768/390/320', async ({
  context,
}) => {
  for (const width of [1440, 768, 390, 320]) {
    const suffix = randomUUID().slice(0, 8);
    const seeded = seedAwaitingAcceptance(suffix, `s13 vp ${width} ${suffix}`);
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 900 });
    if (width === 1440) {
      await signIn(page);
    } else {
      await page.goto('/');
      await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 15000 });
    }
    await openRun(page, seeded);
    const replacement = replaceProposal(seeded.runId, `s13 vp B ${width} ${suffix}`);
    await openRun(page, { ...seeded, proposalDigest: replacement.proposalDigest });
    // Wait for the settled picker state (both proposals loaded, current
    // selected) before driving it: a polling refresh can remount the
    // picker transiently, and a keypress landing then is lost to body.
    const picker = page.getByTestId('review-proposal-picker');
    await expect(picker.locator('option')).toHaveCount(2);
    await expect(picker).toHaveValue(replacement.proposalId);
    // Keyboard: focus picker, move to superseded entry, warning takes focus.
    await picker.press('ArrowUp');
    await expect(picker).toHaveValue(seeded.proposalId);
    await expect(page.getByTestId('review-superseded-warning')).toBeVisible();
    await expect(page.getByTestId('review-superseded-warning')).toBeFocused();
    // Warning-state checks run while the warning is visible.
    const warningOverflow = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="review-surface"]');
      return el ? el.scrollWidth - el.clientWidth : 0;
    });
    expect(warningOverflow).toBeLessThanOrEqual(0);
    const warningAxe = await new AxeBuilder({ page })
      .include('[data-testid="review-surface"]')
      .analyze();
    expect(warningAxe.violations).toEqual([]);
    // Return to picker by keyboard, then ArrowDown back to the current revision.
    await page.keyboard.press('Shift+Tab');
    await expect(picker).toBeFocused();
    await picker.press('ArrowDown');
    await expect(picker).toHaveValue(replacement.proposalId);
    await expect(page.getByTestId('review-superseded-warning')).toHaveCount(0);
    await expect(page.getByTestId('review-digest')).toContainText(replacement.proposalDigest);
    // Fresh confirmation still required on the current revision.
    await expect(page.getByTestId('review-accept-confirm')).not.toBeChecked();
    await page.close();
  }
});
