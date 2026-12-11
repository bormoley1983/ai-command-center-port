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
 * - every refusal is a typed conflict with an actionable message; no
 *   state change on refusal (atomic).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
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
    // Build the proposal WITH a real file-operation intent (the
    // proposal_operations link is FK-enforced, so the operation must be
    // a recorded intent).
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
    // The proposal now carries the operation (no analysisResult needed).
    const proposal = submitRunProposal(app, run.id, {}, { actor: 'owner', now: DEPS.now }).proposal;
    runId = run.id;
    verifiedReview(
      { proposalId: proposal.id, proposalDigest: proposal.proposalDigest },
      'approved',
    );
    toAwaitingAcceptance();

    expectStatus(
      () => acceptRunProposal(app, runId, { proposalDigest: proposal.proposalDigest }, DEPS),
      400,
    );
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

  it('accept with a verified approved review + matching digest advances to applying', () => {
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

    expect(outcome.run.state).toBe('applying');
    expect(outcome.transition).toEqual({ from: 'awaiting_acceptance', to: 'applying' });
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
