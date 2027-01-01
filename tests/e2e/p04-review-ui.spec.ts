/**
 * P04 (D1c) two-tab browser journey, driven through the displayed UI.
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

async function proposals(page: Page, runId: number): Promise<Array<Record<string, unknown>>> {
  const res = await page.request.get(`/api/v1/runs/${runId}/proposals`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { proposals: Array<Record<string, unknown>> }).proposals;
}

/** Count `run.transitioned` events to a target state for this run. */
function acceptedTransitionCount(runId: number): number {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const rows = app
      .statement<{ payload: string }>(
        "SELECT payload FROM events WHERE run_id = ? AND type = 'run.transitioned' ORDER BY seq",
      )
      .all(runId);
    return rows.filter((row) => (JSON.parse(row.payload) as { to?: unknown }).to === 'accepted')
      .length;
  } finally {
    app.close();
  }
}

interface AcceptancePost {
  digest: string;
  status: number;
  body: Record<string, unknown>;
}

test('P04 two-tab: stale acceptance refused, history preserved, fresh analysis accepted once', async ({
  context,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedAwaitingAcceptance(suffix, `analysis A ${suffix}`);
  const tab1 = await context.newPage();
  await signIn(tab1);
  // Hold tab 1's event polling from the start so its surface stays
  // pinned to A while the second tab replaces the proposal.
  let holdEvents = true;
  await tab1.route('**/api/v1/events**', async (route) => {
    if (holdEvents) {
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await openRun(tab1, seeded);
  // Confirm analysis A through the displayed consent control.
  await tab1.getByTestId('review-accept-confirm').check();
  await expect(tab1.getByTestId('review-accept-analysis')).toBeEnabled();

  const tab2 = await context.newPage(); // shares the signed-in context (second tab)
  await tab2.goto('/');
  await expect(tab2.getByTestId('shell-header')).toBeVisible({ timeout: 15_000 });
  await openRun(tab2, seeded);
  const replacement = replaceProposal(seeded.runId, `analysis B ${suffix}`);
  expect(replacement.proposalDigest).not.toBe(seeded.proposalDigest);

  // Tab 1 still shows A; clicking the displayed Accept submits A's
  // digest and the server refuses the stale decision. Capture the
  // POST itself: the stale refusal must be a server-side conflict
  // naming both digests, not a missing request or an unrelated error.
  await expect(tab1.getByTestId('review-digest')).toContainText(seeded.proposalDigest);
  const staleAcceptance = tab1.waitForResponse(
    (r) =>
      r.url().includes(`/api/v1/runs/${seeded.runId}/acceptance`) &&
      r.request().method() === 'POST',
  );
  await tab1.getByTestId('review-accept-analysis').click();
  const staleResponse = await staleAcceptance;
  expect(staleResponse.status()).toBe(409);
  expect(JSON.parse(staleResponse.request().postData() ?? '{}')).toEqual({
    proposalDigest: seeded.proposalDigest,
  });
  const staleBody = (await staleResponse.json()) as { code?: string; message?: string };
  expect(staleBody.code).toBe('conflict');
  expect(staleBody.message).toContain(
    `acceptance is bound to proposal digest ${seeded.proposalDigest}`,
  );
  expect(staleBody.message).toContain(
    `the run's current proposal digest is ${replacement.proposalDigest}`,
  );
  await expect(tab1.getByTestId('error-strip')).toBeVisible({ timeout: 15_000 });
  const afterStale = await proposals(tab1, seeded.runId);
  expect(afterStale.find((p) => p.id === replacement.proposalId)?.status).not.toBe('accepted');
  expect(afterStale.filter((p) => p.status === 'accepted')).toHaveLength(0);
  expect(acceptedTransitionCount(seeded.runId)).toBe(0);

  // Release polling, but replay the server's stale-pin response once
  // for the pinned refresh: the surface must show the stale notice
  // and move focus to the changed heading.
  holdEvents = false;
  let stalePinReplayed = false;
  await tab1.route(`**/api/v1/runs/${seeded.runId}/review*`, async (route) => {
    if (!stalePinReplayed) {
      stalePinReplayed = true;
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'stale_version',
          reason: 'modified since',
          expectedStateVersion: 0,
          currentStateVersion: 1,
          readLink: `/api/v1/runs/${seeded.runId}/review`,
        }),
      });
      return;
    }
    await route.continue();
  });
  await expect(tab1.getByTestId('review-stale')).toBeVisible({ timeout: 15_000 });
  // Stale-alert state at each required width: visible, focused, scoped overflow + axe.
  for (const width of [1440, 768, 390, 320]) {
    await tab1.setViewportSize({ width, height: 900 });
    await expect(tab1.getByTestId('review-stale')).toBeVisible();
    await expect(tab1.getByTestId('review-stale')).toBeFocused();
    expect(
      await tab1.evaluate(() => {
        const el = document.querySelector('[data-testid="review-surface"]');
        return el ? el.scrollWidth - el.clientWidth : 0;
      }),
    ).toBeLessThanOrEqual(0);
    const staleAxe = await new AxeBuilder({ page: tab1 })
      .include('[data-testid="review-surface"]')
      .analyze();
    expect(staleAxe.violations).toEqual([]);
  }
  await tab1.setViewportSize({ width: 1280, height: 720 });
  await tab1.unroute(`**/api/v1/runs/${seeded.runId}/review*`);
  await tab1.getByTestId('review-refresh-current').click();
  await expect(tab1.getByTestId('review-digest')).toContainText(replacement.proposalDigest, {
    timeout: 15_000,
  });
  await expect(tab1.getByTestId('review-accept-confirm')).not.toBeChecked();

  // Prior history is preserved: A remains selectable and its analysis
  // is still visible.
  await tab1.getByTestId('review-proposal-picker').selectOption({ value: seeded.proposalId });
  await expect(tab1.getByTestId('review-digest')).toContainText(seeded.proposalDigest);
  await expect(tab1.getByTestId('review-analysis')).toContainText(`analysis A ${suffix}`);
  await expect(tab1.getByTestId('review-accept-analysis')).toHaveCount(0);

  // Back to B, new consent, accept exactly once. Capture every
  // acceptance POST from here on: exactly one, for digest B, HTTP 200
  // and a fresh (non-duplicate) application.
  const acceptancePosts: AcceptancePost[] = [];
  tab1.on('response', (response) => {
    if (
      response.url().includes(`/api/v1/runs/${seeded.runId}/acceptance`) &&
      response.request().method() === 'POST'
    ) {
      void response
        .json()
        .then((body: Record<string, unknown>) => {
          acceptancePosts.push({
            digest: (
              JSON.parse(response.request().postData() ?? '{}') as { proposalDigest: string }
            ).proposalDigest,
            status: response.status(),
            body,
          });
        })
        .catch(() => undefined);
    }
  });
  await tab1.getByTestId('review-proposal-picker').selectOption({ value: replacement.proposalId });
  await tab1.getByTestId('review-accept-confirm').check();
  await tab1.getByTestId('review-accept-analysis').click();
  await expect(tab1.getByTestId('run-detail-state')).toHaveText('Accepted', { timeout: 15_000 });
  // Let the response listener settle before counting POSTs.
  await tab1.waitForTimeout(200);
  expect(acceptancePosts).toHaveLength(1);
  expect(acceptancePosts[0]?.digest).toBe(replacement.proposalDigest);
  expect(acceptancePosts[0]?.status).toBe(200);
  expect(acceptancePosts[0]?.body.duplicate).toBe(false);
  expect(acceptedTransitionCount(seeded.runId)).toBe(1);
  const final = await proposals(tab1, seeded.runId);
  const accepted = final.filter((p) => p.status === 'accepted');
  expect(accepted).toHaveLength(1);
  expect(accepted[0]?.id).toBe(replacement.proposalId);
});

test('P04 rejection through the displayed control returns the run to executing', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedAwaitingAcceptance(suffix, `analysis reject ${suffix}`);
  await signIn(page);
  await openRun(page, seeded);
  await page.getByTestId('review-accept-confirm').check();
  await page.getByTestId('review-reject-proposal').click();
  // Acceptance rejection returns the run to executing for a new attempt.
  await expect(page.getByTestId('run-detail-state')).toHaveText('Executing', { timeout: 15_000 });
});
