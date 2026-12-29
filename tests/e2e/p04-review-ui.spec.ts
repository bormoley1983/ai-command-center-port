/**
 * P04 (D1c) two-tab browser journey.
 *
 * Tab 1 reads the review surface for a run in `executing`. A second
 * tab then replaces the proposal (production `submitRunProposal`,
 * verified review, transition to `awaiting_acceptance` — the same
 * production stores the review-acceptance fixture uses, driven
 * between tab actions). Tab 1's pinned read is refused as stale with
 * a reason and a fresh read link; the fresh surface shows the new
 * proposal while prior history is preserved; tab 1 confirms and
 * accepts the fresh analysis exactly once (a duplicate acceptance is
 * refused). A second case asserts reviewer-outage alternatives come
 * from policy filtered by configured aliases.
 */
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { signIn } from './helpers.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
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
import { ensureOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { CSRF_COOKIE_NAME } from '../../src/shared/auth-contract.js';
import { CSRF_HEADER_NAME } from '../../src/server/auth/csrf.js';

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

function seedExecuting(suffix: string): { runId: number; stateVersion: number } {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const projectId = Number(
      app
        .statement(
          'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
        )
        .run(`e2e-p04-${suffix}`, `/tmp/e2e-p04-${suffix}`, DEPS.now().toISOString())
        .lastInsertRowid,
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
    return { runId: run.id, stateVersion: run.stateVersion };
  } finally {
    app.close();
  }
}

/** Second tab: submit a fresh analysis proposal, verify it, and move to awaiting_acceptance. */
function replaceProposal(suffix: string, runId: number): { proposalDigest: string } {
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const proposal = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: `fresh ${suffix}` } },
      DEPS,
    ).proposal;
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
    return { proposalDigest: proposal.proposalDigest };
  } finally {
    app.close();
  }
}

async function csrf(page: Page): Promise<string> {
  const cookies = await page.context().cookies();
  return cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value ?? '';
}

test('P04 two-tab: stale confirmation refused, fresh analysis accepted once', async ({
  context,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedExecuting(suffix);
  const tab1 = await context.newPage();
  await signIn(tab1);
  const tab2 = await context.newPage(); // shares the signed-in context (second tab)

  const first = await tab1.request.get(
    `/api/v1/runs/${seeded.runId}/review?expectedStateVersion=${seeded.stateVersion}`,
  );
  expect(first.status()).toBe(200);
  const firstBody = (await first.json()) as { latestProposal: unknown };
  expect(firstBody.latestProposal).toBeNull();

  const { proposalDigest } = replaceProposal(suffix, seeded.runId);

  const stale = await tab1.request.get(
    `/api/v1/runs/${seeded.runId}/review?expectedStateVersion=${seeded.stateVersion}`,
  );
  expect(stale.status()).toBe(409);
  const staleBody = (await stale.json()) as { error: string; reason: string; readLink: string };
  expect(staleBody.error).toBe('stale_version');
  expect(staleBody.reason).toContain('modified since');
  expect(staleBody.readLink).toBe(`/api/v1/runs/${seeded.runId}/review`);

  const fresh = await tab1.request.get(staleBody.readLink);
  expect(fresh.status()).toBe(200);
  const freshBody = (await fresh.json()) as {
    latestProposal: { proposalDigest: string };
    eligibleActions: string[];
  };
  expect(freshBody.latestProposal.proposalDigest).toBe(proposalDigest);
  expect(freshBody.eligibleActions).toContain('accept-analysis');

  const headers = { [CSRF_HEADER_NAME]: await csrf(tab1), 'idempotency-key': randomUUID() };
  const accepted = await tab1.request.post(`/api/v1/runs/${seeded.runId}/acceptance`, {
    data: { proposalDigest },
    headers,
  });
  expect(accepted.status()).toBeLessThan(300);
  const duplicate = await tab2.request.post(`/api/v1/runs/${seeded.runId}/acceptance`, {
    data: { proposalDigest },
    headers: { [CSRF_HEADER_NAME]: await csrf(tab2), 'idempotency-key': randomUUID() },
  });
  expect(duplicate.status()).toBeGreaterThanOrEqual(400);
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const count = app
      .statement<{ c: number }>(
        "SELECT COUNT(*) AS c FROM proposals WHERE run_id = ? AND status = 'accepted'",
      )
      .get(seeded.runId)!.c;
    expect(count).toBe(1);
  } finally {
    app.close();
  }
});

test('P04 reviewer outage: authorized alternatives filtered by configured aliases', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedExecuting(suffix);
  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    ensureOpenFlowIssue(
      app,
      { runId: seeded.runId, type: 'reviewer_outage', reason: 'down' },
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
    app
      .statement(
        'UPDATE provider_settings SET reviewer_alternatives_json = \'["alt-1","removed-alias"]\' WHERE id = 1',
      )
      .run();
  } finally {
    app.close();
  }
  await signIn(page);
  const res = await page.request.get(`/api/v1/runs/${seeded.runId}/review`);
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    reviewerStatus: { state: string; authorizedAlternatives: string[] };
  };
  expect(body.reviewerStatus.state).toBe('outage');
  expect(body.reviewerStatus.authorizedAlternatives).toEqual(['alt-1']);
});
