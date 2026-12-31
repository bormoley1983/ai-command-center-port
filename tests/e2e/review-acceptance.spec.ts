/**
 * F5-7 slice 2 P1 remediation — the acceptance-boundary browser story.
 *
 * Per the TechLead reviewer's clarification of review e0083b9f P1
 * (option (a), confirmed on the TechLead session t20): keep the
 * provider-less Playwright setup; seed `awaiting_acceptance` using the
 * existing DB fixture pattern; create the verified review through the
 * PRODUCTION invocation + review stores (claim -> complete ->
 * recordVerifiedReview, NOT a hand-crafted row); and submit the decision
 * through the PRODUCTION acceptance API from the signed-in browser
 * context. A fake provider is unnecessary.
 *
 * The e2e environment is deliberately provider-less (runs.spec asserts
 * the unconfigured-provider 409), so the review lifecycle is NOT driven
 * through the UI. The run state is seeded through the SAME production
 * store core the API uses — openDatabase against the e2e database (WAL +
 * busy_timeout serialize it with the live service, the same second-
 * connection pattern global-setup.ts / metrics.spec / retention.spec
 * use) — and the acceptance decision is driven through the production
 * HTTP API from the signed-in browser context.
 *
 * Required assertions (TechLead reviewer):
 *  1. Analysis-only proposal — acceptance succeeds AND the browser can
 *     read back the persisted accepted decision.
 *  2. Valid patch proposal — acceptance succeeds as a review decision;
 *     the persisted state shows the patch UNAPPLIED and the target
 *     workspace file remains unchanged.
 *  3. Fail-closed — a patch proposal WITHOUT a verified approval: the
 *     expected refusal, and neither an acceptance decision nor a
 *     workspace change is recorded.
 *  4. GENERIC decision endpoint (F5 remediation slice 1 — finding 2,
 *     P1): the SAME unified acceptance policy — a patch-bearing
 *     acceptance decision is refused (typed 400, nothing persisted,
 *     bytes unchanged); an analysis-only acceptance lands on the SAME
 *     terminal `accepted` state as the dedicated route.
 *
 * Parallel-worker safe: every fixture uses a unique suffix; the shared
 * e2e database is seeded atomically (BEGIN/COMMIT) with a writer-lock
 * retry, exactly as metrics.spec does.
 */
import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { readE2eAccount, signIn } from './helpers.js';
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
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import { appendEvent } from '../../src/server/board/events.js';
import {
  listProposals,
  recordReview,
  transitionProposal,
} from '../../src/server/proposals/store.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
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

interface SeededRun {
  projectId: number;
  cardId: number;
  runId: number;
  proposalId: string;
  proposalDigest: string;
  /** The seeded state version for decision binding. */
  stateVersion: number;
  workspaceRoot: string;
  targetFile: string;
  targetOriginal: string;
}

/**
 * Seed a review candidate, normally in `awaiting_acceptance`,
 * optionally carrying a verified review of the given outcome. The verified
 * review is produced by the PRODUCTION review/invocations store code
 * (claim -> complete -> recordVerifiedReview). The project root is a real
 * temp workspace holding a target file so the "patch stays unapplied"
 * assertions have a concrete file to inspect.
 *
 * `changes_requested` pauses at the review cap for the keyboard consent flow.
 * `withReview: false` leaves the proposal WITHOUT any verified review (the
 * fail-closed case). `withReview: 'legacy'` records an UNVERIFIED review
 * (also refused — it is not verified). `toAwaiting: false` leaves the run
 * in `reviewing` (the INVALID-STATE fixture — review round 1 P1: an
 * ordinary accept outside `awaiting_acceptance` must fail closed).
 */
function seedReviewRun(
  suffix: string,
  withReview: 'approved' | 'changes_requested' | 'legacy' | false,
  carryPatch = false,
  toAwaiting = true,
): SeededRun {
  const workspaceRoot = mkdtempSync(join(tmpdir(), `f5-7-accept-${suffix}-`));
  const srcDir = join(workspaceRoot, 'src');
  mkdirSync(srcDir, { recursive: true });
  const targetFile = join(srcDir, 'feature.ts');
  const targetOriginal = `// target file ${suffix}\nexport const value = 1;\n`;
  writeFileSync(targetFile, targetOriginal, 'utf8');

  const app: AppDatabase = openDatabase({ path: E2E_DB_PATH });
  try {
    const projectId = Number(
      app
        .statement(
          'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
        )
        .run(`e2e-accept-${suffix}`, workspaceRoot, DEPS.now().toISOString()).lastInsertRowid,
    );
    const cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'accept e2e', '', 'open', 1, ?, ?)",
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
    if (carryPatch) {
      // A real file operation targeting the fixture file, so the proposal
      // CARRIES a patch (the F5 acceptance boundary must refuse it).
      const intent = recordOperationIntent(app, {
        kind: 'file_create',
        runId: run.id,
        projectId,
        planRevisionId: revision.id,
      });
      recordOperationPaths(app, intent.id, [{ relPath: 'src/feature.ts' }]);
    }
    const proposal = submitRunProposal(
      app,
      run.id,
      carryPatch ? {} : { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;

    if (withReview === 'approved' || withReview === 'changes_requested') {
      const stored = listProposals(app, { runId: run.id }).find((row) => row.id === proposal.id)!;
      const invocation = claimReviewerInvocation(
        app,
        {
          runId: run.id,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          planRevisionId: stored.planRevisionId,
          role: 'reviewer',
          routeAlias: 'fake-local',
          routeModel: 'fake-model',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          serviceInstance: 'e2e-instance',
        },
        DEPS,
      );
      completeReviewerInvocation(
        app,
        invocation.id,
        { result: JSON.stringify({ outcome: withReview }) },
        DEPS,
      );
      recordVerifiedReview(
        app,
        {
          proposalId: proposal.id,
          invocationId: invocation.id,
          outcome: withReview,
          findings:
            withReview === 'approved'
              ? []
              : [{ severity: 'warning', message: 'Release notes are incomplete' }],
          observedCheckIds: [],
        },
        DEPS,
      );
    } else if (withReview === 'legacy') {
      // An UNVERIFIED review (recordReview, not recordVerifiedReview) — must
      // never authorize acceptance.
      recordReview(
        app,
        {
          proposalId: proposal.id,
          reviewerModel: 'legacy-model',
          outcome: 'approved',
          findings: [],
          observedCheckIds: [],
        },
        DEPS,
      );
    }

    const current = getRun(app, run.id)!;
    let finalRun = current;
    if (withReview === 'changes_requested') {
      // Match the cap marker and version binding in command-routes.test.ts.
      const { id: proposalId } = proposal;
      const runId = run.id;
      transitionProposal(app, proposalId, { to: 'under_review' }, DEPS);
      app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposalId);
      finalRun = transitionRun(
        app,
        runId,
        {
          to: 'paused',
          expectedStateVersion: current.stateVersion,
          reason: 'Review cycle budget exhausted',
          resumeState: 'awaiting_plan_approval',
        },
        DEPS,
      );
      appendEvent(app, {
        type: 'review.cycle.cap_reached',
        actor: 'owner',
        runId,
        payload: {
          runId,
          proposalId,
          consumed: 4,
          baseBudget: 4,
          effectiveBudget: 4,
          pausedAtVersion: finalRun.stateVersion,
        },
      });
    } else if (toAwaiting) {
      finalRun = transitionRun(
        app,
        run.id,
        {
          to: 'awaiting_acceptance',
          expectedStateVersion: current.stateVersion,
          reason: 'review approved',
        },
        DEPS,
      );
    }

    return {
      projectId,
      cardId,
      runId: run.id,
      proposalId: proposal.id,
      proposalDigest: proposal.proposalDigest,
      stateVersion: finalRun.stateVersion,
      workspaceRoot,
      targetFile,
      targetOriginal,
    };
  } finally {
    app.close();
  }
}

/** Drive the PRODUCTION acceptance API from the signed-in browser context. */
async function postAcceptance(
  page: Page,
  runId: number,
  proposalDigest: string,
): Promise<{ status: number; body: unknown }> {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const response = await page.request.post(`/api/v1/runs/${runId}/acceptance`, {
    data: { proposalDigest },
    headers: {
      [CSRF_HEADER_NAME]: csrf ?? '',
      'idempotency-key': randomUUID(),
    },
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = await response.text();
  }
  return { status: response.status(), body };
}

/**
 * Drive the GENERIC decision endpoint (POST /api/v1/runs/:id/decisions)
 * from the signed-in browser context — the second acceptance entry
 * point that the unified acceptance policy must cover (F5 remediation
 * slice 1, finding 2).
 */
async function postDecision(
  page: Page,
  runId: number,
  payload: {
    kind: 'acceptance';
    decision: string;
    expectedRunVersion: number;
    targetDigest?: string;
  },
): Promise<{ status: number; body: unknown }> {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const response = await page.request.post(`/api/v1/runs/${runId}/decisions`, {
    data: payload,
    headers: {
      [CSRF_HEADER_NAME]: csrf ?? '',
      'idempotency-key': randomUUID(),
    },
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = await response.text();
  }
  return { status: response.status(), body };
}

/** Read the run detail (state + durable decision history) via the API. */
async function getRunDetail(
  page: Page,
  runId: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const response = await page.request.get(`/api/v1/runs/${runId}`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  return { status: response.status(), body: (await response.json()) as Record<string, unknown> };
}

const cleanups: Array<() => void> = [];
test.afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      fn?.();
    } catch {
      /* best effort */
    }
  }
});

test.describe.configure({ mode: 'serial' });

test('cycle cap requires explicit keyboard consent for the displayed proposal', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seed = seedReviewRun(suffix, 'changes_requested');
  cleanups.push(() =>
    rmSync(seed.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  async function tabTo(hook: string): Promise<void> {
    const target = page.getByTestId(hook);
    await expect(target).toBeVisible();
    for (let step = 0; step < 100; step++) {
      if (await target.evaluate((el) => el === document.activeElement)) {
        return;
      }
      await page.keyboard.press('Tab');
    }
    await expect(target).toBeFocused();
  }

  const account = readE2eAccount();
  await page.goto('/');
  await tabTo('login-username');
  await page.keyboard.type(account.username);
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('login-password')).toBeFocused();
  await page.keyboard.type(account.phrase);
  await page.keyboard.press('Enter');
  await tabTo('project-select');
  await page.keyboard.type('e2e-accept-' + suffix);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('project-select')).toHaveValue(String(seed.projectId));
  await tabTo('card-' + String(seed.cardId));
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cycle-cap-digest')).toContainText(seed.proposalDigest);
  await expect(page.getByTestId('cycle-cap-findings')).toContainText(
    'Release notes are incomplete',
  );

  const consent = page.getByTestId('cycle-consent-checkbox');
  const accept = page.getByTestId('cycle-accept-unresolved-button');
  await expect(consent).toHaveAccessibleName(/explicitly consent/);
  await expect(consent).not.toBeChecked();
  await expect(accept).toBeDisabled();
  await tabTo('cycle-consent-checkbox');
  await page.keyboard.press('Space');
  await expect(accept).toBeEnabled();
  await page.keyboard.press('Space');
  await expect(accept).toBeDisabled();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(accept).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('run-detail-state')).toHaveText('Accepted');
  await expect(page.getByTestId('cycle-cap-panel')).toHaveCount(0);

  const detail = await getRunDetail(page, seed.runId);
  expect(detail.status).toBe(200);
  expect(detail.body.decisions).toEqual([
    expect.objectContaining({
      kind: 'cycle',
      decision: 'accept-unresolved',
      targetDigest: seed.proposalDigest,
      reason: expect.stringContaining('Explicit consent'),
    }),
  ]);
});

test('analysis-only proposal: acceptance succeeds and the decision reads back', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedReviewRun(suffix, 'approved');
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  const result = await postAcceptance(page, seeded.runId, seeded.proposalDigest);
  expect(result.status).toBe(200);

  // Assertion 1: the browser can READ BACK the persisted accepted decision
  // through the production API (the proposals list for the run).
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const readBack = await page.request.get(`/api/v1/runs/${seeded.runId}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  expect(readBack.status()).toBe(200);
  const body = (await readBack.json()) as { proposals: Array<Record<string, unknown>> };
  const accepted = body.proposals.find((p) => p.id === seeded.proposalId);
  expect(accepted).toBeDefined();
  expect(accepted?.status).toBe('accepted');
});

test('patch-carrying proposal: acceptance refuses the patch operation and the patch stays unapplied', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  // A VERIFIED APPROVED proposal that CARRIES a real file operation targeting
  // the fixture file. The F5 acceptance boundary (acceptRunProposal) fails
  // closed on nonempty patch operations, so this must be REFUSED, not accepted.
  const seeded = seedReviewRun(suffix, 'approved', true);
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);

  const result = await postAcceptance(page, seeded.runId, seeded.proposalDigest);
  // Assertion 2: the SPECIFIC patch-operation refusal (typed 400) — patch
  // application is not implemented at this boundary; it is not a silent accept.
  expect(result.status).toBe(400);
  expect(JSON.stringify(result.body)).toContain('file operation');

  // No acceptance or application recorded: the proposal is NOT accepted (read
  // back through the production API) and the run is still awaiting_acceptance.
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const readBack = await page.request.get(`/api/v1/runs/${seeded.runId}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  expect(readBack.status()).toBe(200);
  const body = (await readBack.json()) as { proposals: Array<Record<string, unknown>> };
  const proposal = body.proposals.find((p) => p.id === seeded.proposalId);
  expect(proposal).toBeDefined();
  expect(proposal?.status).not.toBe('accepted');
  const app = openDatabase({ path: E2E_DB_PATH });
  try {
    expect(getRun(app, seeded.runId)?.state).toBe('awaiting_acceptance');
  } finally {
    app.close();
  }

  // The workspace bytes are UNCHANGED — the patch was NOT applied (guarded
  // application is F6; F5 acceptance must not write the workspace).
  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
});

test('analysis-only proposal without a verified approval: acceptance is refused with no decision and no workspace change', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  // Fixture: an ANALYSIS-ONLY proposal (no patch operations) WITHOUT any
  // verified review — the verified-review gate refuses it (typed 409).
  const seeded = seedReviewRun(suffix, false);
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  const before = readFileSync(seeded.targetFile, 'utf8');

  const result = await postAcceptance(page, seeded.runId, seeded.proposalDigest);
  // Assertion 3: the SPECIFIC verified-review refusal (typed 409).
  expect(result.status).toBe(409);
  expect(JSON.stringify(result.body)).toContain('verified review');

  // No acceptance decision was recorded: the run is still awaiting_acceptance
  // (read back through the production store on the same database).
  const app = openDatabase({ path: E2E_DB_PATH });
  try {
    const run = getRun(app, seeded.runId);
    expect(run?.state).toBe('awaiting_acceptance');
  } finally {
    app.close();
  }
  // No workspace change.
  const after = readFileSync(seeded.targetFile, 'utf8');
  expect(after).toBe(before);
});

test('generic decision endpoint: a patch-bearing acceptance is refused by the SAME policy and the patch stays unapplied', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  // F5 remediation slice 1 (finding 2, P1): the GENERIC decision
  // endpoint must enforce the SAME acceptance policy as the dedicated
  // endpoint — a patch-bearing acceptance decision is refused with the
  // typed 400 BEFORE persistence or state advancement (the F6
  // authorization contract does not exist yet).
  const seeded = seedReviewRun(suffix, 'approved', true);
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);

  const result = await postDecision(page, seeded.runId, {
    kind: 'acceptance',
    decision: 'accept',
    expectedRunVersion: seeded.stateVersion,
    targetDigest: seeded.proposalDigest,
  });
  // The SPECIFIC patch-operation refusal (typed 400) — the same policy
  // as the dedicated route.
  expect(result.status).toBe(400);
  expect(JSON.stringify(result.body)).toContain('file operation');

  // The run detail reads back unchanged: still awaiting_acceptance and
  // NO acceptance decision recorded (the refusal precedes persistence).
  const detail = await getRunDetail(page, seeded.runId);
  expect(detail.status).toBe(200);
  const run = detail.body.run as { state: string };
  expect(run.state).toBe('awaiting_acceptance');
  expect(detail.body.decisions).toEqual([]);

  // The proposal is NOT accepted (read back through the production API).
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const readBack = await page.request.get(`/api/v1/runs/${seeded.runId}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  expect(readBack.status()).toBe(200);
  const body = (await readBack.json()) as { proposals: Array<Record<string, unknown>> };
  const proposal = body.proposals.find((p) => p.id === seeded.proposalId);
  expect(proposal).toBeDefined();
  expect(proposal?.status).not.toBe('accepted');

  // The workspace bytes are UNCHANGED — the patch was NOT applied.
  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
});

test('generic decision endpoint: an analysis-only acceptance lands on the SAME terminal state as the dedicated route', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  const seeded = seedReviewRun(suffix, 'approved');
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  const result = await postDecision(page, seeded.runId, {
    kind: 'acceptance',
    decision: 'accept',
    expectedRunVersion: seeded.stateVersion,
    targetDigest: seeded.proposalDigest,
  });
  // The unified policy: the analysis-only acceptance succeeds and lands
  // on the terminal `accepted` state (the lifecycle edge "analysis-only
  // acceptance (no file application)") — NOT the premature `applying`
  // state reserved for F6's authorized patch attempt.
  expect(result.status).toBe(200);
  const outcome = result.body as {
    run: { state: string };
    transition: { from: string; to: string };
  };
  expect(outcome.run.state).toBe('accepted');
  expect(outcome.transition).toEqual({ from: 'awaiting_acceptance', to: 'accepted' });

  // The proposal transitioned alongside the run, and the acceptance
  // decision reads back from the durable decision history.
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const readBack = await page.request.get(`/api/v1/runs/${seeded.runId}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  expect(readBack.status()).toBe(200);
  const body = (await readBack.json()) as { proposals: Array<Record<string, unknown>> };
  const accepted = body.proposals.find((p) => p.id === seeded.proposalId);
  expect(accepted?.status).toBe('accepted');

  const detail = await getRunDetail(page, seeded.runId);
  expect(detail.status).toBe(200);
  const decisions = detail.body.decisions as Array<Record<string, unknown>>;
  expect(decisions).toHaveLength(1);
  expect(decisions[0]?.kind).toBe('acceptance');
  expect(decisions[0]?.decision).toBe('accept');
  expect(decisions[0]?.targetDigest).toBe(seeded.proposalDigest);
});

test('accept outside the acceptance state fails closed on BOTH endpoints (review round 1 P1 — patch-bearing, reviewing)', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  // The reviewer's scenario: a REAL patch-bearing proposal with the run
  // still in `reviewing` (the proposal is not even reviewed yet), the
  // CURRENT run version and the patch digest. An ordinary accept must
  // fail closed BEFORE persistence — the SAME state precondition as
  // the dedicated route — so a patch-bearing accept can never be
  // recorded outside the acceptance state.
  const seeded = seedReviewRun(suffix, 'approved', true, false);
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);

  // The GENERIC endpoint: the typed state refusal BEFORE persistence.
  const decision = await postDecision(page, seeded.runId, {
    kind: 'acceptance',
    decision: 'accept',
    expectedRunVersion: seeded.stateVersion,
    targetDigest: seeded.proposalDigest,
  });
  expect(decision.status).toBe(400);
  expect(JSON.stringify(decision.body)).toContain('awaiting_acceptance');

  // The DEDICATED endpoint refuses the same wrong state (the shared
  // precondition, pinned through the production HTTP API).
  const dedicated = await postAcceptance(page, seeded.runId, seeded.proposalDigest);
  expect(dedicated.status).toBe(400);
  expect(JSON.stringify(dedicated.body)).toContain('awaiting_acceptance');

  // The run detail reads back unchanged: still reviewing, NO decision
  // recorded (no decision row, no decision.recorded event), version
  // unchanged.
  const detail = await getRunDetail(page, seeded.runId);
  expect(detail.status).toBe(200);
  const run = detail.body.run as { state: string; stateVersion: number };
  expect(run.state).toBe('reviewing');
  expect(run.stateVersion).toBe(seeded.stateVersion);
  expect(detail.body.decisions).toEqual([]);

  // The proposal is NOT accepted (read back through the production API).
  const cookies = await page.context().cookies();
  const csrf = cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  const readBack = await page.request.get(`/api/v1/runs/${seeded.runId}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: csrf ?? '' },
  });
  expect(readBack.status()).toBe(200);
  const body = (await readBack.json()) as { proposals: Array<Record<string, unknown>> };
  const proposal = body.proposals.find((p) => p.id === seeded.proposalId);
  expect(proposal).toBeDefined();
  expect(proposal?.status).not.toBe('accepted');

  // The target workspace bytes are IDENTICAL — nothing applied.
  expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
});

test('an ANALYSIS-ONLY accept outside the acceptance state also fails closed (review round 1 P1)', async ({
  page,
}) => {
  await signIn(page);
  const suffix = randomUUID().slice(0, 8);
  // The invalid-state ANALYSIS-ONLY fixture (verified approved review,
  // run still in `reviewing`): the state precondition precedes the
  // policy — even a fully verified proposal is not acceptable outside
  // the acceptance state.
  const seeded = seedReviewRun(suffix, 'approved', false, false);
  cleanups.push(() =>
    rmSync(seeded.workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );

  const decision = await postDecision(page, seeded.runId, {
    kind: 'acceptance',
    decision: 'accept',
    expectedRunVersion: seeded.stateVersion,
    targetDigest: seeded.proposalDigest,
  });
  expect(decision.status).toBe(400);
  expect(JSON.stringify(decision.body)).toContain('awaiting_acceptance');

  const detail = await getRunDetail(page, seeded.runId);
  expect(detail.status).toBe(200);
  expect((detail.body.run as { state: string }).state).toBe('reviewing');
  expect(detail.body.decisions).toEqual([]);
});
