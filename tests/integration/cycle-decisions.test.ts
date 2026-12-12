/**
 * F5-2 cycle-cap decisions — integration tests (service level).
 *
 * Acceptance-derived (plan F5-2 + ADR 0008 + F5-0 inventory G5/D4-D8):
 * - the cap pause (dispatch with the budget consumed) marks the pause
 *   with review.cycle.cap_reached;
 * - `continue`: a counted extension (+1) resumes the run into the
 *   worker loop; a later cycle consumes the extension; a second
 *   continuation needs another explicit decision;
 * - `reject`: the proposal is rejected and the run terminates; the flow
 *   issue resolves;
 * - `accept-unresolved`: requires the cap + a VERIFIED changes_requested
 *   review of the current digest; reaches `accepted` WITHOUT conferring
 *   verified provenance; missing preconditions fail closed;
 * - stale digests, stale versions, non-cap pauses (including a
 *   reviewer-rejected pause) and concurrent decisions fail safely.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
  listProposals,
  listReviews,
  recordCheck,
  runCycleCount,
  REVIEW_CYCLE_LIMIT,
} from '../../src/server/proposals/store.js';
import { readEvents, appendEvent } from '../../src/server/board/events.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { dispatchReviewerReview } from '../../src/server/review/dispatch.js';
import { findVerifiedApprovedReview } from '../../src/server/review/invocations.js';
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
    0,
    DEPS,
  );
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
 */
async function seedCapPausedRun(
  options: { outcome?: 'changes_requested' | 'rejected' } = {},
): Promise<{
  proposalId: string;
  proposalDigest: string;
}> {
  const outcome = options.outcome ?? 'changes_requested';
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

  it('a later cycle consumes the extension; a second continuation needs another decision', async () => {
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
    // The run is executing again: a NEW proposal assembles + dispatches;
    // the changes_requested now fits the EXTENDED budget (consumed 4 < 5).
    // (The settings from seedCapPausedRun already point at a fake that
    // returns changes_requested — no second save needed.) LATER clocks
    // keep the created_at ordering deterministic (the suite's fixed DEPS
    // clock would tie-break on UUID ids — the P2-5 test artifact).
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
    expect(result.run?.state).toBe('executing');
    expect(runCycleCount(app, runId)).toBe(5);
    // The extension is consumed: the budget is exhausted again and the
    // run pauses at the cap (a second continuation needs a NEW decision).
    const third = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'fix 2' } },
      {
        actor: 'owner',
        now: (): Date => new Date('2026-12-12T14:00:00.000Z'),
      },
    ).proposal;
    expect(getRun(app, runId)?.state).toBe('reviewing');
    const result2 = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(result2.run?.state).toBe('paused');
    expect(getRun(app, runId)?.cycleExtension).toBe(1);
    // The flow issue opened for the extended cycles stays open (the run
    // is not terminal) and is visible.
    expect(getOpenFlowIssue(app, runId, 'extended_review_cycle')).toBeDefined();
    // A second 'continue' is a NEW explicit decision (allowed — each is
    // counted); applying it without the current state version fails.
    const live = getRun(app, runId)!;
    expectStatus(
      () =>
        applyCycleDecision(
          app,
          runId,
          {
            decision: 'continue',
            targetDigest: third.proposalDigest,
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
        targetDigest: third.proposalDigest,
        expectedRunVersion: live.stateVersion,
      },
      DEPS,
    );
    expect(outcome2.run.state).toBe('executing');
    expect(getRun(app, runId)?.cycleExtension).toBe(2);
    expect(
      listDecisions(app, runId).filter((d) => d.kind === 'cycle' && d.decision === 'continue'),
    ).toHaveLength(2);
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
      payload: { runId, proposalId: proposal.id, consumed: 4, baseBudget: 4, effectiveBudget: 4 },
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
    // submitRunProposal moved the run to reviewing; back to the cap pause.
    const reviewing = getRun(app, runId)!;
    transitionRun(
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
      'not a cycle-cap pause',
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
