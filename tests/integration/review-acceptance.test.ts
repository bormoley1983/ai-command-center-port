/**
 * F5-1 outcome-aware acceptance gates (slice F5-1d) — integration tests.
 *
 * Covers (ADR 0007 as approved in review round 3; plan F5-1; backlog P4;
 * reviewer JOB_DONE conditions G1/G6):
 * - ordinary acceptance (the analysis-only route AND the acceptance
 *   decision) requires a VERIFIED review whose outcome is `approved`,
 *   bound to the CURRENT proposal digest;
 * - a verified changes_requested review authorizes only the fix cycle
 *   or the cap pause — never acceptance;
 * - a verified rejected review NEVER authorizes acceptance;
 * - legacy unverified reviews never authorize acceptance and stay
 *   visibly unverified;
 * - the acceptance decision binds targetDigest (closes the F5-0 G4
 *   gap: the decision previously persisted the digest unchecked);
 * - the UNIFIED acceptance policy (F5 remediation slice 1 — Tech Lead
 *   finding 2, P1): BOTH decision routes (the dedicated acceptance
 *   endpoint AND the generic acceptance decision) refuse a
 *   PATCH-BEARING decision BEFORE persistence or state advancement
 *   (guarded application is F6-owned); the analysis-only accept lands
 *   on the SAME terminal state on both routes; the original workspace
 *   bytes and the decision history stay unchanged on refusal;
 * - every refusal is a typed conflict with an actionable message; no
 *   state change on refusal (atomic).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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
import { readEvents } from '../../src/server/board/events.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { acceptRunProposal } from '../../src/server/commands/orchestration.js';
import { applyDecision } from '../../src/server/runs/planner.js';
import { listProposals, recordReview } from '../../src/server/proposals/store.js';
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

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

/** A run in `reviewing` with one assembled analysis-only proposal. */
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

/** Move the run reviewing -> awaiting_acceptance (the F4 approved edge). */
function toAwaitingAcceptance(): void {
  const run = getRun(app, runId)!;
  transitionRun(
    app,
    runId,
    {
      to: 'awaiting_acceptance',
      expectedStateVersion: run.stateVersion,
      reason: 'review approved',
    },
    DEPS,
  );
}

/** Build a verified review chain directly at the store level (what the
 *  service-owned dispatch produces): claim -> complete -> record. */
function verifiedReview(
  candidate: { proposalId: string; proposalDigest: string },
  outcome: 'approved' | 'changes_requested' | 'rejected',
): string {
  const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
  const invocation = claimReviewerInvocation(
    app,
    {
      runId,
      proposalId: candidate.proposalId,
      proposalDigest: candidate.proposalDigest,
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
  completeReviewerInvocation(app, invocation.id, { result: JSON.stringify({ outcome }) }, DEPS);
  recordVerifiedReview(
    app,
    {
      proposalId: candidate.proposalId,
      invocationId: invocation.id,
      outcome,
      findings: [],
      observedCheckIds: [],
    },
    DEPS,
  );
  return invocation.id;
}

/**
 * A run whose CURRENT proposal CARRIES a real file operation (a patch)
 * targeting a real workspace file, optionally with a verified APPROVED
 * review of the current digest, optionally moved to `awaiting_acceptance`
 * (left in `reviewing` otherwise — the invalid-state fixture). The
 * workspace file gives the "original bytes unchanged" assertions a
 * concrete target — no acceptance route may apply the patch at this
 * stage (guarded application is F6-owned).
 */
function seedPatchCarryingRun(
  withVerifiedApproval: boolean,
  awaitingAcceptance: boolean,
): {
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
  // A real file-operation intent (the proposal_operations link is
  // FK-enforced), so the proposal CARRIES a patch.
  const intent = recordOperationIntent(app, {
    kind: 'file_create',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  recordOperationPaths(app, intent.id, [{ relPath: 'src/x.ts' }]);
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
  runId = run.id;
  // The real workspace file the operation would target — its bytes must
  // stay UNCHANGED (no acceptance route applies a patch at this stage).
  const targetDir = join(sandboxRoot, 'workspace', 'src');
  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, 'x.ts');
  const targetOriginal = '// original bytes\nexport const value = 1;\n';
  writeFileSync(targetFile, targetOriginal, 'utf8');
  if (withVerifiedApproval) {
    verifiedReview(
      { proposalId: proposal.id, proposalDigest: proposal.proposalDigest },
      'approved',
    );
  }
  if (awaitingAcceptance) {
    toAwaitingAcceptance();
  }
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    targetOriginal,
  };
}

/** The `awaiting_acceptance` variant (the acceptance-boundary fixture). */
function seedPatchCarryingAwaitingAcceptance(withVerifiedApproval: boolean): {
  proposalId: string;
  proposalDigest: string;
  targetFile: string;
  targetOriginal: string;
} {
  return seedPatchCarryingRun(withVerifiedApproval, true);
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-review-accept-')));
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

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('acceptRunProposal — the analysis-only acceptance gate (ADR 0007)', () => {
  it('accepts with a verified APPROVED review of the current digest', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();

    const result = acceptRunProposal(
      app,
      runId,
      { proposalDigest: candidate.proposalDigest },
      DEPS,
    );

    expect(result.run.state).toBe('accepted');
    expect(result.proposal.status).toBe('accepted');
  });

  it('refuses acceptance with NO review at all (typed 409, actionable)', () => {
    const candidate = seedReviewingRun();
    toAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: candidate.proposalDigest }, DEPS),
      409,
      'verified',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('refuses acceptance on a LEGACY unverified approved review (stays unverified)', () => {
    const candidate = seedReviewingRun();
    recordReview(
      app,
      {
        proposalId: candidate.proposalId,
        reviewerModel: 'some-model',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    toAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: candidate.proposalDigest }, DEPS),
      409,
      'verified',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('refuses acceptance on a verified changes_requested review (outcome-aware)', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'changes_requested');
    toAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: candidate.proposalDigest }, DEPS),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('refuses acceptance on a verified rejected review — NEVER acceptance', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'rejected');
    toAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: candidate.proposalDigest }, DEPS),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('still refuses a stale/changed proposal digest (F4 binding kept)', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();

    expectStatus(() => acceptRunProposal(app, runId, { proposalDigest: randomUUID() }, DEPS), 409);
  });

  it('still refuses a proposal carrying file operations (fail closed, F4 behavior)', () => {
    // A proposal WITH operations cannot be accepted analysis-only; the
    // verified-review gate must not change that fail-closed behavior.
    const seeded = seedPatchCarryingAwaitingAcceptance(true);

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: seeded.proposalDigest }, DEPS),
      400,
      'file operation',
    );
    // The refusal leaves EVERYTHING unchanged: the run stays
    // awaiting_acceptance, the proposal is not accepted, no decision is
    // recorded, and the original workspace bytes are untouched (guarded
    // application is F6-owned).
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    const proposal = listProposals(app, { runId }).find((row) => row.id === seeded.proposalId)!;
    expect(proposal.status).not.toBe('accepted');
    expect(listDecisions(app, runId)).toHaveLength(0);
    expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
  });
});

describe('applyDecision kind=acceptance — the decision gate + digest binding (closes F5-0 G4)', () => {
  it('accept requires targetDigest bound to the current proposal (missing -> 400)', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      400,
      'targetDigest',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('accept with a MISMATCHED targetDigest is refused (409) — stale binding cannot advance', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: randomUUID(),
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('accept with the right digest but NO verified approved review is refused (409)', () => {
    const candidate = seedReviewingRun();
    recordReview(
      app,
      {
        proposalId: candidate.proposalId,
        reviewerModel: 'legacy',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    toAwaitingAcceptance();
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: candidate.proposalDigest,
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('accept with a verified approved review + matching digest lands on accepted (the unified analysis-only acceptance)', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();
    const run = getRun(app, runId)!;

    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'acceptance',
        decision: 'accept',
        expectedRunVersion: run.stateVersion,
        targetDigest: candidate.proposalDigest,
      },
      DEPS,
    );

    // F5 remediation slice 1 (finding 2): the generic acceptance
    // decision routes through the SAME policy as the dedicated
    // acceptance endpoint — an analysis-only acceptance lands on the
    // terminal `accepted` state (the lifecycle edge "analysis-only
    // acceptance (no file application)"), NOT the premature `applying`
    // state reserved for F6's patch attempt. The proposal transitions
    // alongside the run, and the decision is recorded.
    expect(outcome.run.state).toBe('accepted');
    expect(outcome.transition).toEqual({ from: 'awaiting_acceptance', to: 'accepted' });
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('accepted');
    const decisions = listDecisions(app, runId);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.kind).toBe('acceptance');
    expect(decisions[0]!.decision).toBe('accept');
    expect(decisions[0]!.targetDigest).toBe(candidate.proposalDigest);
  });

  it('reject (patch rejection) with a STALE targetDigest is refused; without one it stays usable', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    toAwaitingAcceptance();
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'reject',
            expectedRunVersion: run.stateVersion,
            targetDigest: randomUUID(),
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');

    // A rejection without a digest remains a usable safe path (new attempt).
    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'acceptance',
        decision: 'reject',
        expectedRunVersion: run.stateVersion,
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
  });
});

describe('unified acceptance policy — the generic decision route (finding 2, P1)', () => {
  it('refuses a PATCH-BEARING acceptance decision before persistence (typed 400; run, proposal, decision history and original bytes unchanged)', () => {
    // The same patch-bearing fixture the dedicated route refuses — a
    // VERIFIED APPROVED proposal CARRYING a real file operation. The
    // generic decision endpoint must enforce the SAME policy: a typed
    // 400 patch refusal BEFORE persistence or state advancement (the
    // F6 authorization contract does not exist yet).
    const seeded = seedPatchCarryingAwaitingAcceptance(true);
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: seeded.proposalDigest,
          },
          DEPS,
        ),
      400,
      'file operation',
    );

    // The run is unchanged (state AND version — nothing advanced).
    const after = getRun(app, runId)!;
    expect(after.state).toBe('awaiting_acceptance');
    expect(after.stateVersion).toBe(run.stateVersion);
    // The proposal is unchanged (not accepted, not transitioned).
    const proposal = listProposals(app, { runId }).find((row) => row.id === seeded.proposalId)!;
    expect(proposal.status).not.toBe('accepted');
    // The decision history is unchanged: no decision row, no
    // decision.recorded event (the refusal precedes persistence).
    expect(listDecisions(app, runId)).toHaveLength(0);
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'decision.recorded')).toHaveLength(0);
    // The original bytes are unchanged — no patch write on this path.
    expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
  });

  it('refuses a PATCH-BEARING acceptance even WITHOUT a verified review (the patch refusal precedes the review gate — the same policy order on both routes)', () => {
    const seeded = seedPatchCarryingAwaitingAcceptance(false);
    const run = getRun(app, runId)!;

    // The DEDICATED route checks file operations BEFORE the
    // verified-review gate; the unified policy keeps that order on the
    // generic route too — the patch refusal is the specific, typed 400.
    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: seeded.proposalDigest,
          },
          DEPS,
        ),
      400,
      'file operation',
    );

    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listDecisions(app, runId)).toHaveLength(0);
    expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
  });

  it('refuses a STALE-digest acceptance decision on a patch-bearing proposal (the binding conflict precedes the policy, nothing recorded)', () => {
    seedPatchCarryingAwaitingAcceptance(true);
    const run = getRun(app, runId)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: randomUUID(),
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });
});

describe('unified acceptance policy — BOTH routes refuse a run without a proposal', () => {
  /** A run driven to `awaiting_acceptance` WITHOUT any proposal. */
  function seedProposallessAwaitingAcceptance(): number {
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
      { to: 'reviewing', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_acceptance', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    runId = run.id;
    return run.id;
  }

  it('the DEDICATED route refuses acceptance with no proposal to accept (typed 400)', () => {
    seedProposallessAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: 'whatever' }, DEPS),
      400,
      'no proposal to accept',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });

  it('the GENERIC route refuses an ACCEPT decision with no proposal (typed 400, nothing recorded)', () => {
    const id = seedProposallessAwaitingAcceptance();
    const run = getRun(app, id)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId: id,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: 'whatever',
          },
          DEPS,
        ),
      400,
      'no proposal to accept',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });

  it('the GENERIC route refuses a REJECT decision with no proposal to decide on (typed 400)', () => {
    const id = seedProposallessAwaitingAcceptance();
    const run = getRun(app, id)!;

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId: id,
            kind: 'acceptance',
            decision: 'reject',
            expectedRunVersion: run.stateVersion,
          },
          DEPS,
        ),
      400,
      'no proposal to decide on',
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });
});

describe('unified acceptance policy — generic accept fails closed OUTSIDE the acceptance state (review round 1 P1)', () => {
  it('refuses a PATCH-BEARING accept while the run is still reviewing (typed 400; run, proposal, decision history and original bytes unchanged)', () => {
    // The reviewer's scenario: a patch-bearing proposal with the run
    // still in `reviewing` (the proposal is not even reviewed yet), the
    // CURRENT run version and the patch digest. The generic route must
    // fail closed BEFORE recordDecision — the SAME state precondition
    // as the dedicated route — so a patch-bearing accept can NEVER be
    // persisted outside the acceptance state.
    const seeded = seedPatchCarryingRun(true, false);
    const run = getRun(app, runId)!;
    expect(run.state).toBe('reviewing');

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: seeded.proposalDigest,
          },
          DEPS,
        ),
      400,
      'awaiting_acceptance',
    );

    // The run is unchanged (state AND version — nothing advanced).
    const after = getRun(app, runId)!;
    expect(after.state).toBe('reviewing');
    expect(after.stateVersion).toBe(run.stateVersion);
    // The proposal is unchanged (not accepted, not transitioned).
    const proposal = listProposals(app, { runId }).find((row) => row.id === seeded.proposalId)!;
    expect(proposal.status).not.toBe('accepted');
    // The decision history is unchanged: no decision row, no
    // decision.recorded event (the refusal precedes persistence).
    expect(listDecisions(app, runId)).toHaveLength(0);
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'decision.recorded')).toHaveLength(0);
    // The original bytes are unchanged — no patch write on this path.
    expect(readFileSync(seeded.targetFile, 'utf8')).toBe(seeded.targetOriginal);
  });

  it('refuses an ANALYSIS-ONLY accept outside the acceptance state even WITH a verified approved review (typed 400; nothing recorded)', () => {
    // The state precondition precedes the policy: even a fully verified
    // approved analysis-only proposal is not acceptable while the run
    // is still in `reviewing` (the dedicated route refuses the same
    // state — this pins BOTH routes' shared precondition).
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');
    const run = getRun(app, runId)!;
    expect(run.state).toBe('reviewing');

    expectStatus(
      () =>
        applyDecision(
          app,
          {
            runId,
            kind: 'acceptance',
            decision: 'accept',
            expectedRunVersion: run.stateVersion,
            targetDigest: candidate.proposalDigest,
          },
          DEPS,
        ),
      400,
      'awaiting_acceptance',
    );
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });

  it('the DEDICATED route refuses the wrong state before policy evaluation (typed 400 — the shared precondition, pinned)', () => {
    const candidate = seedReviewingRun();
    verifiedReview(candidate, 'approved');

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: candidate.proposalDigest }, DEPS),
      400,
      'awaiting_acceptance',
    );
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });
});
