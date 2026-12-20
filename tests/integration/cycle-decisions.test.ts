/**
 * F5-2 cycle-cap decisions — integration tests (service level).
 *
 * Acceptance-derived (plan F5-2 + ADR 0008 + F5-0 inventory G5/D4-D8):
 * - the cap pause (dispatch with the budget consumed) marks the pause
 *   with review.cycle.cap_reached;
 * - `continue`: a counted extension (+1) CHARGED for the correction it
 *   starts — exactly ONE worker revision per +1 (P1-2); a second
 *   continuation needs another explicit decision;
 * - the shared cap-pause classification (P1-1): a historical marker,
 *   an ineligible (rejected/superseded) proposal or a non-exhausted
 *   budget never authorizes a decision — while a genuine pre-v18 cap
 *   pause (no marker) keeps its decision surface;
 * - `reject`: the proposal is rejected and the run terminates; the flow
 *   issue resolves;
 * - `accept-unresolved`: requires the cap + a VERIFIED changes_requested
 *   review of the current digest; reaches `accepted` WITHOUT conferring
 *   verified provenance; missing preconditions fail closed;
 * - stale digests, stale versions, non-cap pauses (including a
 *   reviewer-rejected pause) and concurrent decisions fail safely.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  listDecisions,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  listProposals,
  listReviews,
  recordCheck,
  runCycleCount,
  transitionProposal,
  REVIEW_CYCLE_LIMIT,
} from '../../src/server/proposals/store.js';
import { readEvents, appendEvent } from '../../src/server/board/events.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { dispatchReviewerReview } from '../../src/server/review/dispatch.js';
import {
  findVerifiedApprovedReview,
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import {
  applyCycleDecision,
  getCycleCapOptions,
  getFixCycleContext,
} from '../../src/server/review/cycle-decisions.js';
import { getOpenFlowIssue, listFlowIssues } from '../../src/server/review/flow-issues.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-12T12:00:00.000Z'), actor: 'owner' };

function reviewerResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'changes_requested',
    findings: [{ severity: 'warning', message: 'naming could mislead', evidenceRef: 'check 1' }],
    observedCheckIds: [],
    limitations: 'integration checks were not run',
    ...overrides,
  });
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

async function makeFake(responseText: string): Promise<LitellmFake> {
  const fake = await startLitellmFake({ responseText });
  liveFakes.push(fake);
  return fake;
}

let settingsRevision = 0;
function saveLocalSettings(endpoint: string): void {
  saveProviderSettings(
    app,
    {
      endpoint,
      defaultModel: 'fake-local',
      models: [
        {
          alias: 'fake-local',
          classification: 'local',
          operatorConfirmedLocal: true,
        },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    settingsRevision,
    DEPS,
  );
  settingsRevision += 1;
}

/** A run moved to `reviewing` with an assembled analysis-only proposal. */
function seedReviewingRun(): { proposalId: string; proposalDigest: string } {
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
  const proposal = submitRunProposal(
    app,
    run.id,
    { analysisResult: { summary: 'analysis' } },
    DEPS,
  ).proposal;
  runId = run.id;
  return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
}

/**
 * A run PAUSED at the review-cycle cap: the budget is consumed directly
 * (the cap arithmetic is covered by the store tests), then a verified
 * changes_requested review pauses the run and emits cap_reached.
 *
 * `carryPatch: true` seeds a PATCH-BEARING current proposal (a real
 * file-operation intent targeting a real workspace file) instead of an
 * analysis-only one — the cycle-cap consent path's fixture (the consent
 * decision must stay WITHOUT application authority: the patch is never
 * applied on this route either). The dispatch path is NOT used for the
 * patch fixture: dispatch fails closed on operations WITHOUT complete
 * recorded identities/content (the correct behavior — a verified review
 * always reflects the actual change), so the cap pause is built through
 * the proven direct store chain (the same production stores the
 * dispatch and the F5-7 e2e seeding use).
 */
async function seedCapPausedRun(
  options: { outcome?: 'changes_requested' | 'rejected'; carryPatch?: boolean } = {},
): Promise<{
  proposalId: string;
  proposalDigest: string;
  targetFile?: string;
  targetOriginal?: string;
}> {
  const outcome = options.outcome ?? 'changes_requested';
  if (options.carryPatch === true) {
    return seedPatchCarryingCapPausedRun();
  }
  const fake = await makeFake(reviewerResponse({ outcome }));
  saveLocalSettings(fake.url);
  const candidate = seedReviewingRun();
  if (outcome === 'changes_requested') {
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(candidate.proposalId);
  }
  const result = await dispatchReviewerReview(app, runId, {}, DEPS);
  expect(result.status).toBe('completed');
  return candidate;
}

/**
 * The patch-bearing cap-pause fixture (direct store chain): a run in
 * `reviewing` whose proposal CARRIES a real file-operation intent
 * targeting a real workspace file, a verified changes_requested review,
 * an exhausted budget, the cap pause and its marker bound to the active
 * pause. Returns the fixture identity + the workspace file's original
 * bytes (the consent decision must leave them UNCHANGED).
 */
function seedPatchCarryingCapPausedRun(): {
  proposalId: string;
  proposalDigest: string;
  targetFile: string;
  targetOriginal: string;
} {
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
  const intent = recordOperationIntent(app, {
    kind: 'file_create',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  recordOperationPaths(app, intent.id, [{ relPath: 'src/x.ts' }]);
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
  runId = run.id;
  // The real workspace file the operation would target.
  const targetDir = join(sandboxRoot, 'workspace', 'src');
  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, 'x.ts');
  const targetOriginal = '// original bytes\nexport const value = 1;\n';
  writeFileSync(targetFile, targetOriginal, 'utf8');
  // The production review chain (claim -> complete -> verified review)
  // at changes_requested, then the exhausted budget, the cap pause and
  // its marker bound to the ACTIVE pause (P2-D).
  transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
  const invocation = claimReviewerInvocation(
    app,
    {
      runId: run.id,
      proposalId: proposal.id,
      proposalDigest: proposal.proposalDigest,
      planRevisionId: proposal.planRevisionId,
      role: 'reviewer',
      routeAlias: 'fake-local',
      routeModel: 'fake-model',
      routeClassification: 'local',
      operatorConfirmedLocal: true,
      settingsRevision: 0,
      serviceInstance: 'test-instance',
    },
    DEPS,
  );
  completeReviewerInvocation(
    app,
    invocation.id,
    { result: JSON.stringify({ outcome: 'changes_requested' }) },
    DEPS,
  );
  const review = recordVerifiedReview(
    app,
    {
      proposalId: proposal.id,
      invocationId: invocation.id,
      outcome: 'changes_requested',
      findings: [{ severity: 'warning', message: 'naming could mislead' }],
      observedCheckIds: [],
    },
    DEPS,
  );
  app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
  const reviewing = getRun(app, run.id)!;
  const paused = transitionRun(
    app,
    run.id,
    {
      to: 'paused',
      expectedStateVersion: reviewing.stateVersion,
      resumeState: 'awaiting_plan_approval',
      reason: 'review-cycle budget exhausted (4) — paused (cycle-cap choices are F5-2)',
    },
    DEPS,
  );
  appendEvent(app, {
    type: 'review.cycle.cap_reached',
    actor: 'owner',
    runId,
    payload: {
      runId,
      proposalId: proposal.id,
      reviewId: review.id,
      consumed: 4,
      baseBudget: REVIEW_CYCLE_LIMIT,
      effectiveBudget: REVIEW_CYCLE_LIMIT,
      // P2-D: the marker binds to the ACTUAL pause.
      pausedAtVersion: paused.stateVersion,
    },
  });
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    targetOriginal,
  };
}

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  settingsRevision = 0;
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-cycle-decisions-')));
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

describe('cap pause marking', () => {
  it('a cap pause emits review.cycle.cap_reached and exposes the options', async () => {
    const candidate = await seedCapPausedRun();
    expect(getRun(app, runId)?.state).toBe('paused');
    const events = readEvents(app, { runId }).events;
    const cap = events.find((event) => event.type === 'review.cycle.cap_reached');
    expect(cap).toBeDefined();
    expect(cap!.payload).toMatchObject({ runId, proposalId: candidate.proposalId });
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(true);
    expect(options.proposal?.proposalDigest).toBe(candidate.proposalDigest);
    expect(options.consumed).toBe(REVIEW_CYCLE_LIMIT);
    // The confirmation content carries the review's findings + limitations.
    expect(options.review?.findings).toHaveLength(1);
    expect(options.review?.limitations).toContain('integration checks');
  });

  it('a reviewer-rejected pause is NOT a cycle-cap pause (no options)', async () => {
    await seedCapPausedRun({ outcome: 'rejected' });
    expect(getRun(app, runId)?.state).toBe('paused');
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toBeTruthy();
  });

  it('a non-paused run exposes no options', () => {
    seedReviewingRun();
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
  });
});

describe('continue — the bounded continuation', () => {
  it('extends the budget by one counted unit and resumes the worker loop', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    const outcome = applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
    expect(getRun(app, runId)?.cycleExtension).toBe(1);
    // The decision is explicit, digest-bound and durable.
    const decisions = listDecisions(app, runId);
    const cycle = decisions.find((decision) => decision.kind === 'cycle');
    expect(cycle).toBeDefined();
    expect(cycle!.decision).toBe('continue');
    expect(cycle!.targetDigest).toBe(candidate.proposalDigest);
  });

  it('charges the extension for the correction it starts: exactly ONE worker revision per +1 (P1-2)', async () => {
    const candidate = await seedCapPausedRun();
    let run = getRun(app, runId)!;
    applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    // The continuation CHARGED its unit at approval (consumed 5 of the
    // extended budget 5). The correction it started produces the next
    // proposal; its changes_requested finds the budget exhausted and
    // PAUSES the run — a SECOND correction never starts without another
    // explicit decision. (LATER clocks keep the created_at ordering
    // deterministic — the suite's fixed DEPS clock would tie-break on
    // UUID ids, the P2-5 test artifact.)
    submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'fix' } },
      {
        actor: 'owner',
        now: (): Date => new Date('2026-12-12T13:00:00.000Z'),
      },
    );
    expect(getRun(app, runId)?.state).toBe('reviewing');
    const result = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('paused');
    expect(runCycleCount(app, runId)).toBe(5);
    // The flow issue opened for the extended cycles stays open (the run
    // is not terminal) and is visible.
    expect(getOpenFlowIssue(app, runId, 'extended_review_cycle')).toBeDefined();
    // A second 'continue' is a NEW explicit decision (bound to the
    // now-current proposal); a stale version is refused first.
    const secondDigest = listProposals(app, { runId }).at(-1)!.proposalDigest;
    const live = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: secondDigest,
            expectedRunVersion: live.stateVersion - 1,
          },
          DEPS,
        ),
      409,
    );
    const outcome2 = applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: secondDigest,
        expectedRunVersion: live.stateVersion,
      },
      DEPS,
    );
    expect(outcome2.run.state).toBe('executing');
    expect(getRun(app, runId)?.cycleExtension).toBe(2);
    expect(
      listDecisions(app, runId).filter((d) => d.kind === 'cycle' && d.decision === 'continue'),
    ).toHaveLength(2);
    // The second continuation's charge: consumed 6 of 6 — the next
    // changes_requested pauses again (one revision per +1, again).
    submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'fix 2' } },
      {
        actor: 'owner',
        now: (): Date => new Date('2026-12-12T14:00:00.000Z'),
      },
    );
    const result2 = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result2.run?.state).toBe('paused');
    expect(runCycleCount(app, runId)).toBe(6);
  });

  it('an approved response after the continuation revision proceeds normally', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    // The continuation's correction is reviewed APPROVED: the budget
    // never blocks an approval — the run moves to acceptance normally.
    const fake = await makeFake(reviewerResponse({ outcome: 'approved' }));
    saveLocalSettings(fake.url);
    submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'fix' } },
      {
        actor: 'owner',
        now: (): Date => new Date('2026-12-12T13:00:00.000Z'),
      },
    );
    const result = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('awaiting_acceptance');
  });

  it('a rejected response after the continuation revision stays a human-intervention pause (P1-1 full scenario)', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    // The continuation's correction is REVIEWER-REJECTED: the run pauses
    // for human intervention. The historical cap marker (bound to the
    // EARLIER proposal) must not authorize a decision here, and the
    // rejected proposal is ineligible — the cap surface stays closed.
    const fake = await makeFake(reviewerResponse({ outcome: 'rejected' }));
    saveLocalSettings(fake.url);
    submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'fix' } },
      {
        actor: 'owner',
        now: (): Date => new Date('2026-12-12T13:00:00.000Z'),
      },
    );
    const result = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result.run?.state).toBe('paused');
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    const live = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: listProposals(app, { runId }).at(-1)!.proposalDigest,
            expectedRunVersion: live.stateVersion,
          },
          DEPS,
        ),
      409,
      'cycle-cap pause',
    );
    expect(getRun(app, runId)?.state).toBe('paused');
    // The generic resume STILL applies (ordinary human intervention —
    // only ACTIVE cap pauses are resume-gated).
    const resumed = transitionRun(
      app,
      runId,
      { to: 'awaiting_plan_approval', expectedStateVersion: live.stateVersion },
      DEPS,
    );
    expect(resumed.state).toBe('awaiting_plan_approval');
  });
});

describe('reject — the proposal is rejected and the run terminates', () => {
  it('rejects the proposal, terminates the run and resolves the flow issue', async () => {
    // A real extended-cycle history so the flow issue is open: consume 2
    // cycles through the dispatch path first... (fixture: the issue is
    // opened directly for the terminal-resolution assertion).
    const candidate = await seedCapPausedRun();
    const { ensureOpenFlowIssue } = await import('../../src/server/review/flow-issues.js');
    ensureOpenFlowIssue(app, { runId, type: 'extended_review_cycle', reason: 'fixture' }, DEPS);
    const run = getRun(app, runId)!;
    const outcome = applyCycleDecision(
      app,
      runId,
      {
        decision: 'reject',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('rejected');
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('rejected');
    // The flow issue resolved on the terminal transition (D7).
    expect(getOpenFlowIssue(app, runId)).toBeUndefined();
    expect(listFlowIssues(app, runId)[0]?.status).toBe('resolved');
    const decision = listDecisions(app, runId).find((entry) => entry.kind === 'cycle');
    expect(decision?.decision).toBe('reject');
  });
});

describe('accept-unresolved — the explicit consent path', () => {
  it('accepts the run at the cap WITHOUT conferring verified provenance', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    const outcome = applyCycleDecision(
      app,
      runId,
      {
        decision: 'accept-unresolved',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
        reason: 'operator consent: the findings are accepted as-is',
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('accepted');
    // The review stays changes_requested — acceptance never converts it
    // into a verified approval (F5-0 §6.1).
    const reviews = listReviews(app, candidate.proposalId);
    expect(reviews[0]!.outcome).toBe('changes_requested');
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
    // The proposal is NOT accepted (it stays under_review — D6).
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('under_review');
    // The consent decision is persisted, digest-bound.
    const decision = listDecisions(app, runId).find((entry) => entry.kind === 'cycle');
    expect(decision?.decision).toBe('accept-unresolved');
    expect(decision?.targetDigest).toBe(candidate.proposalDigest);
    expect(decision?.reason).toContain('operator consent');
    // The flow issue resolved on the terminal transition.
    expect(getOpenFlowIssue(app, runId)).toBeUndefined();
  });

  it('accept-unresolved on a PATCH-BEARING proposal: the consent is recorded and the patch stays UNAPPLIED (no application authority)', async () => {
    // F5 remediation slice 1 (finding 2): the cycle-cap consent path is
    // PRESERVED as the separately-authorized explicit-consent decision
    // (ADR 0008) — it accepts the unresolved outcome WITHOUT application
    // authority: the unified patch refusal must NOT leak into it, and
    // the patch is never applied on this route either (guarded
    // application is F6-owned).
    const candidate = await seedCapPausedRun({ carryPatch: true });
    expect(candidate.targetFile).toBeDefined();
    expect(candidate.targetOriginal).toBeDefined();
    const run = getRun(app, runId)!;
    const outcome = applyCycleDecision(
      app,
      runId,
      {
        decision: 'accept-unresolved',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
        reason: 'operator consent: the findings are accepted as-is',
      },
      DEPS,
    );
    // The consent decision accepts the run at the cap (paused -> accepted).
    expect(outcome.run.state).toBe('accepted');
    // The consent is persisted, digest-bound.
    const decision = listDecisions(app, runId).find((entry) => entry.kind === 'cycle');
    expect(decision?.decision).toBe('accept-unresolved');
    expect(decision?.targetDigest).toBe(candidate.proposalDigest);
    expect(decision?.reason).toContain('operator consent');
    // The proposal is NOT accepted (it stays under_review — the consent
    // decision confers no proposal acceptance and no application).
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('under_review');
    // NO verified approved review was conferred.
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
    // The workspace bytes are UNCHANGED — the patch was NOT applied.
    expect(readFileSync(candidate.targetFile!, 'utf8')).toBe(candidate.targetOriginal);
  });

  it('fails closed without a verified changes_requested review of the current digest', async () => {
    // A synthetic cap-pause state: paused + cap_reached event + a proposal
    // with NO review at all — the consent path must refuse.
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
    const proposal = submitRunProposal(
      app,
      run.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    runId = run.id;
    // Exhaust the budget so the pause is a genuine cap pause (the shared
    // classification requires an exhausted budget) — the consent path's
    // verified-review gate is then the ONLY thing missing.
    transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
    // submitRunProposal moved the run to `reviewing` (version bumped) —
    // re-read before the paused transition.
    const reviewing = getRun(app, run.id)!;
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: reviewing.stateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: 'cap fixture',
      },
      DEPS,
    );
    const { appendEvent } = await import('../../src/server/board/events.js');
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'owner',
      runId,
      payload: {
        runId,
        proposalId: proposal.id,
        consumed: 4,
        baseBudget: 4,
        effectiveBudget: 4,
        // P2-D: the marker binds to the ACTUAL pause (the state version
        // the pause produced).
        pausedAtVersion: run.stateVersion,
      },
    });
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'accept-unresolved',
            targetDigest: proposal.proposalDigest,
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      409,
      'verified',
    );
    expect(getRun(app, runId)?.state).toBe('paused');
  });
});

describe('F5-2 coverage — classification, corrupt records, degenerate states', () => {
  it('classifies the failed + skipped recorded checks in the confirmation', async () => {
    const candidate = await seedCapPausedRun();
    recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'lint',
        observedStatus: 'failed',
        source: 'fixture',
      },
      DEPS,
    );
    recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'e2e',
        observedStatus: 'skipped',
        source: 'fixture',
      },
      DEPS,
    );
    recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'unit',
        observedStatus: 'passed',
        source: 'fixture',
      },
      DEPS,
    );
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(true);
    expect(options.failedChecks?.map((check) => check.checkKind)).toEqual(['lint']);
    expect(options.skippedChecks?.map((check) => check.checkKind)).toEqual(['e2e']);
    // The fix-cycle delivery classifies them identically.
    const fix = getFixCycleContext(app, runId);
    expect(fix?.failedChecks.map((check) => check.checkKind)).toEqual(['lint']);
    expect(fix?.skippedChecks.map((check) => check.checkKind)).toEqual(['e2e']);
  });

  it('survives a corrupt review JSON column (the safe parse yields null)', async () => {
    const candidate = await seedCapPausedRun();
    app
      .statement("UPDATE reviews SET findings = 'not-json{{' WHERE proposal_id = ?")
      .run(candidate.proposalId);
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(true);
    expect(options.review?.findings).toBeNull();
    // The fix-cycle delivery degrades the same way.
    expect(getFixCycleContext(app, runId)?.findings).toBeNull();
  });

  it('reports run-not-found and non-cap-pause states (degenerate reads never throw)', () => {
    expect(getCycleCapOptions(app, 999999).available).toBe(false);
    expect(getCycleCapOptions(app, 999999).reason).toContain('not found');
    // A run paused for ANOTHER reason (the explicit-pause edge) is not a
    // cycle-cap pause.
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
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
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: run.stateVersion,
        resumeState: 'executing',
        reason: 'explicit pause',
      },
      DEPS,
    );
    runId = run.id;
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toContain('does not resume at the plan-approval surface');
  });

  it('reports a cap pause without a proposal, and a proposal without a review', async () => {
    // Synthetic cap-pause state WITHOUT a proposal (the executing ->
    // paused explicit edge + the marker): the reads report the gap, the
    // decision refuses.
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
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: run.stateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: 'cap fixture',
      },
      DEPS,
    );
    runId = run.id;
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'owner',
      runId,
      payload: { runId, consumed: 4, baseBudget: 4, effectiveBudget: 4 },
    });
    expect(getCycleCapOptions(app, runId).reason).toContain('no proposal');
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          { decision: 'continue', targetDigest: 'x', expectedRunVersion: run.stateVersion },
          DEPS,
        ),
      409,
      'no proposal',
    );
    // Resume to executing (the dynamic paused edge + the plan-approval
    // edge), then WITH a proposal but WITHOUT a review: the options are
    // available and the review summary is null.
    const resumed = transitionRun(
      app,
      runId,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: resumed.stateVersion },
      DEPS,
    );
    const proposal = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'x' } },
      DEPS,
    ).proposal;
    // Exhaust the budget + a marker bound to THIS proposal (the phase-1
    // marker bound to nothing): the pause is a genuine cap pause with a
    // proposal but WITHOUT a review.
    transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
    // submitRunProposal moved the run to reviewing; back to the cap pause.
    const reviewing = getRun(app, runId)!;
    const repaused = transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: reviewing.stateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: 'cap fixture',
      },
      DEPS,
    );
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'owner',
      runId,
      payload: {
        runId,
        proposalId: proposal.id,
        consumed: 4,
        baseBudget: 4,
        effectiveBudget: 4,
        // P2-D: the marker binds to the ACTUAL pause (the state version
        // the pause produced).
        pausedAtVersion: repaused.stateVersion,
      },
    });
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(true);
    expect(options.review).toBeNull();
    expect(options.proposal?.proposalDigest).toBe(proposal.proposalDigest);
  });

  it('refuses a decision on a reviewer-rejected pause (no cap marker — D8)', async () => {
    await seedCapPausedRun({ outcome: 'rejected' });
    expect(getRun(app, runId)?.state).toBe('paused');
    const run = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: listProposals(app, { runId })[0]!.proposalDigest,
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      409,
      'cycle-cap pause',
    );
    expect(getRun(app, runId)?.state).toBe('paused');
  });

  it('records the caller reason for continue/reject (the consent prefix is accept-only)', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
        reason: 'operator noted the budget',
      },
      DEPS,
    );
    const decision = listDecisions(app, runId).find((entry) => entry.kind === 'cycle');
    expect(decision?.reason).toBe('operator noted the budget');
  });
});

describe('P1-1 classification — historical markers + upgrade paths', () => {
  /** A synthetic eligible cap pause (no dispatch; the structural state). */
  function seedSyntheticCapPause(markerProposalId: string | null): {
    proposalDigest: string;
    stateVersion: number;
  } {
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
    const proposal = submitRunProposal(
      app,
      run.id,
      { analysisResult: { summary: 'x' } },
      DEPS,
    ).proposal;
    runId = run.id;
    transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
    const reviewing = getRun(app, run.id)!;
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: reviewing.stateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: 'cap fixture',
      },
      DEPS,
    );
    if (markerProposalId !== null) {
      appendEvent(app, {
        type: 'review.cycle.cap_reached',
        actor: 'owner',
        runId,
        payload: {
          runId,
          proposalId: markerProposalId,
          consumed: 4,
          baseBudget: 4,
          effectiveBudget: 4,
          // P2-D: the marker binds to the ACTUAL pause (the state version
          // the pause produced).
          pausedAtVersion: run.stateVersion,
        },
      });
    }
    return { proposalDigest: proposal.proposalDigest, stateVersion: run.stateVersion };
  }

  it('a historical marker bound to an earlier proposal never authorizes (P1-1)', () => {
    const fixture = seedSyntheticCapPause('earlier-proposal');
    // The shared classification excludes the pause: the latest marker
    // binds to an EARLIER proposal, so neither surface is available.
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toContain('EARLIER proposal');
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: fixture.proposalDigest,
            expectedRunVersion: fixture.stateVersion,
          },
          DEPS,
        ),
      409,
      'EARLIER proposal',
    );
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(listDecisions(app, runId).filter((entry) => entry.kind === 'cycle')).toHaveLength(0);
  });

  it('an extended cycle below the cap opens the flow issue through the dispatch path', async () => {
    // The dispatch's extended-cycle gate (consumed >= ORDINARY and below
    // the cap): the flow issue opens ATOMICALLY with the consumption.
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();
    // Consume the two ordinary cycles: the next changes_requested is the
    // first EXTENDED cycle (still below the cap of 4).
    app.statement('UPDATE proposals SET cycle_count = 2 WHERE id = ?').run(candidate.proposalId);
    const result = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('executing');
    expect(runCycleCount(app, runId)).toBe(3);
    // The extended cycle's flow issue is open (opened in the consumption's
    // transaction).
    expect(getOpenFlowIssue(app, runId, 'extended_review_cycle')).toBeDefined();
  });

  it('an exhausted markerless pause without cap provenance refuses (P2-D)', () => {
    // An exhausted pause with an ELIGIBLE proposal but NO cap provenance
    // (neither a review.cycle.cap_reached marker nor a legacy cap-exhausted
    // transition — the fixture's pause reason is a narrative one): the
    // classification refuses; a decision changes nothing (counter, run
    // state and audit history stay untouched).
    const fixture = seedSyntheticCapPause(null);
    const before = getRun(app, runId)!;
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toContain('provenance');
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: fixture.proposalDigest,
            expectedRunVersion: fixture.stateVersion,
          },
          DEPS,
        ),
      409,
      'provenance',
    );
    // Nothing changed: the run is still paused, the budget unextended, no
    // cycle decision recorded.
    const after = getRun(app, runId)!;
    expect(after.state).toBe('paused');
    expect(after.stateVersion).toBe(before.stateVersion);
    expect(after.cycleExtension).toBe(0);
    expect(listDecisions(app, runId).filter((entry) => entry.kind === 'cycle')).toHaveLength(0);
  });

  it('a genuine legacy cap pause (pre-marker) keeps its decision surface on a file-backed database', () => {
    // The reviewer's upgrade scenario on a FILE-BACKED database: a genuine
    // cycle-cap pause built through the real store chain (a persisted
    // VERIFIED changes_requested review + the cap-exhaustion transition
    // reason — the durable legacy evidence), then the marker event is
    // REMOVED to simulate PRE-MARKER data (a pause that predates the
    // review.cycle.cap_reached marker). The genuine cap keeps its decision
    // surface through the legacy-evidence path — WITHOUT reviving
    // historical or rejected pauses. (The store code requires the v18
    // schema, so the pause is built on it and the marker stripped — the
    // legacy-evidence path is exercised with genuine surrounding data.)
    const dbPath = join(sandboxRoot, 'legacy-cap.db');
    const db = openDatabase({ path: dbPath });
    try {
      runMigrations(db, allMigrations);
      const projectId2 = Number(
        db
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('legacy', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
      );
      const cardId2 = Number(
        db
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(projectId2).lastInsertRowid,
      );
      let run2 = createRun(db, { cardId: cardId2, projectId: projectId2, goal: 'feature' }, DEPS);
      run2 = transitionRun(
        db,
        run2.id,
        { to: 'planning', expectedStateVersion: run2.stateVersion },
        DEPS,
      );
      const revision2 = savePlanRevision(db, { runId: run2.id, plan: basePlan() }, DEPS);
      freezePlanRevision(db, run2.id, revision2.revision, DEPS);
      run2 = transitionRun(
        db,
        run2.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run2.stateVersion },
        DEPS,
      );
      run2 = transitionRun(
        db,
        run2.id,
        { to: 'executing', expectedStateVersion: run2.stateVersion },
        DEPS,
      );
      const proposal2 = submitRunProposal(
        db,
        run2.id,
        { analysisResult: { summary: 'x' } },
        DEPS,
      ).proposal;
      // The persisted VERIFIED changes_requested review (the real chain).
      transitionProposal(db, proposal2.id, { to: 'under_review' }, DEPS);
      const invocation2 = claimReviewerInvocation(
        db,
        {
          runId: run2.id,
          proposalId: proposal2.id,
          proposalDigest: proposal2.proposalDigest,
          planRevisionId: proposal2.planRevisionId,
          role: 'reviewer',
          routeAlias: 'fake-local',
          routeModel: 'fake-model',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          serviceInstance: 'test-instance',
        },
        DEPS,
      );
      completeReviewerInvocation(
        db,
        invocation2.id,
        { result: JSON.stringify({ outcome: 'changes_requested' }) },
        DEPS,
      );
      recordVerifiedReview(
        db,
        {
          proposalId: proposal2.id,
          invocationId: invocation2.id,
          outcome: 'changes_requested',
          findings: [{ severity: 'warning', message: 'legacy cap' }],
          observedCheckIds: [],
          limitations: 'none',
        },
        DEPS,
      );
      // Exhaust the budget + pause at the cap (the genuine cap transition —
      // its run.transitioned reason carries the cap-exhaustion evidence).
      db.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal2.id);
      const reviewing2 = getRun(db, run2.id)!;
      const paused2 = transitionRun(
        db,
        run2.id,
        {
          to: 'paused',
          expectedStateVersion: reviewing2.stateVersion,
          resumeState: 'awaiting_plan_approval',
          reason: 'review-cycle budget exhausted (4) — paused (cycle-cap choices are F5-2)',
        },
        DEPS,
      );
      // Simulate PRE-MARKER data: remove any cap_reached marker so the
      // pause relies on the legacy cap-transition evidence alone.
      db.statement("DELETE FROM events WHERE type = 'review.cycle.cap_reached'").run();
      // The genuine legacy cap pause keeps its decision surface.
      const options2 = getCycleCapOptions(db, run2.id);
      expect(options2.available).toBe(true);
      expect(options2.consumed).toBe(4);
      expect(options2.effectiveBudget).toBe(4);
      expect(options2.review?.findings).toHaveLength(1);
      // A decision applies and works (the charge + the resume).
      const outcome2 = applyCycleDecision(
        db,
        run2.id,
        {
          decision: 'continue',
          targetDigest: proposal2.proposalDigest,
          expectedRunVersion: paused2.stateVersion,
        },
        DEPS,
      );
      expect(outcome2.run.state).toBe('executing');
      expect(getRun(db, run2.id)?.cycleExtension).toBe(1);
    } finally {
      db.close();
    }
  }, 30_000);
});

describe('fail-safe gates', () => {
  it('refuses a stale digest (old-revision decisions fail safely)', async () => {
    await seedCapPausedRun();
    const run = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'reject',
            targetDigest: 'stale-digest',
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(listDecisions(app, runId).filter((entry) => entry.kind === 'cycle')).toHaveLength(0);
  });

  it('refuses a stale state version (concurrent decisions: the first wins)', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    applyCycleDecision(
      app,
      runId,
      {
        decision: 'reject',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    // The run is terminal now: a second decision (even with the OLD
    // version) is refused — the first decision won.
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: candidate.proposalDigest,
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      409,
    );
  });

  it('refuses a cycle decision on a run that is not at a cycle-cap pause', () => {
    seedReviewingRun();
    const run = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          { decision: 'continue', targetDigest: 'whatever', expectedRunVersion: run.stateVersion },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('refuses an unknown decision vocabulary', async () => {
    const candidate = await seedCapPausedRun();
    const run = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          // The route's schema enum refuses it before the service; the
          // service's own vocabulary check is exercised here directly.
          {
            decision: 'explode' as unknown as 'continue',
            targetDigest: candidate.proposalDigest,
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      400,
    );
  });

  it('an unknown run 404s', () => {
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          999999,
          { decision: 'continue', targetDigest: 'x', expectedRunVersion: 1 },
          DEPS,
        ),
      404,
    );
  });
});
