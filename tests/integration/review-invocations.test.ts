/**
 * F5-1 reviewer invocation store + migration (slice F5-1a) —
 * integration tests.
 *
 * Covers (ADR 0007; plan F5-1; reviewer JOB_DONE conditions G1/G2/G8):
 * - MIGRATION (v15): the reviewer_invocations table, the partial unique
 *   single-active index (covers ALL non-terminal statuses actually used —
 *   'dispatched' is the only non-terminal status; documented constraint),
 *   the reviews.verified_invocation_id nullable FK; applied migrations
 *   are never edited (registry append).
 * - LEGACY PRESERVATION: reviews recorded through the legacy caller-supplied
 *   path keep a NULL link and remain visibly unverified; the migration
 *   never backfills a verified marker (F5-0 section 6.1).
 * - CLAIM: one active invocation per run under concurrency — the second
 *   claim is REFUSED (typed conflict), not silently allowed (G2; A7 as
 *   clarified: a concurrent invocation is refused; it does not invalidate
 *   otherwise-valid reviews).
 * - TERMINAL TRANSITIONS: complete/fail/cancel only from 'dispatched';
 *   a terminal invocation is final (no revival — a late response never
 *   revives a cancelled invocation).
 * - VERIFICATION INVARIANTS (G8/Q5): the nullable FK is REPRESENTATION
 *   only — a non-null link alone NEVER confers verification. The derived
 *   verified-approved query requires: completed invocation, review/result
 *   association, matching run, plan revision, proposal identity and
 *   CURRENT digest, outcome, and non-null result. Every mismatch -> null.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun, freezePlanRevision, savePlanRevision } from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import {
  assembleProposal,
  getReview,
  listProposals,
  recordCheck,
  recordReview,
} from '../../src/server/proposals/store.js';
import {
  abandonUncertainReviewerInvocation,
  cancelReviewerInvocation,
  claimReviewerInvocation,
  completeReviewerInvocation,
  failReviewerInvocation,
  findVerifiedApprovedReview,
  getActiveReviewerInvocation,
  getNonTerminalReviewerInvocation,
  getReviewerInvocation,
  listReviewerInvocations,
  markUncertainReviewerInvocation,
  recordVerifiedReview,
  requestReviewerCancellation,
  type ClaimReviewerInvocationInput,
  type ReviewerInvocationRecord,
} from '../../src/server/review/invocations.js';
import { readEvents } from '../../src/server/board/events.js';
import {
  loadProviderSettings,
  saveProviderSettings,
  type ModelRoute,
} from '../../src/server/provider/settings.js';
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

/** A run with a frozen plan and an assembled analysis-only proposal. */
function seedReviewCandidate(): {
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
} {
  const revision = savePlanRevision(app, { runId, plan: basePlan() }, DEPS);
  freezePlanRevision(app, runId, revision.revision, DEPS);
  const proposal = assembleProposal(
    app,
    { runId, analysisResult: { summary: 'analysis only' } },
    DEPS,
  );
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    planRevisionId: revision.id,
  };
}

function claimInput(
  candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
  over: Record<string, unknown> = {},
): ClaimReviewerInvocationInput {
  return {
    runId,
    proposalId: candidate.proposalId,
    proposalDigest: candidate.proposalDigest,
    planRevisionId: candidate.planRevisionId,
    role: 'reviewer',
    routeAlias: 'fake-local',
    routeModel: 'fake-model',
    routeClassification: 'local',
    operatorConfirmedLocal: true,
    settingsRevision: 1,
    serviceInstance: 'test-instance',
    ...over,
  };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-review-inv-')));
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
  runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('migration v15 — schema + legacy preservation', () => {
  it('creates the reviewer_invocations table with the single-active partial index', () => {
    const columns = app
      .statement<{ name: string }>('PRAGMA table_info(reviewer_invocations)')
      .all()
      .map((row) => row.name);
    for (const column of [
      'id',
      'run_id',
      'proposal_id',
      'proposal_digest',
      'plan_revision_id',
      'role',
      'route_alias',
      'route_model',
      'route_classification',
      'operator_confirmed_local',
      'settings_revision',
      'probe_evidence',
      'status',
      'failure_code',
      'failure_reason',
      'result',
      'dispatched_at',
      'terminal_at',
      'service_instance',
    ]) {
      expect(columns).toContain(column);
    }
    const indexes = app
      .statement<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'reviewer_invocations'",
      )
      .all()
      .map((row) => row.name);
    expect(indexes.length).toBeGreaterThanOrEqual(1);
  });

  it('adds the nullable reviews.verified_invocation_id column (NULL default)', () => {
    const columns = app
      .statement<{ name: string; notnull: number; dflt_value: string | null }>(
        'PRAGMA table_info(reviews)',
      )
      .all();
    const link = columns.find((column) => column.name === 'verified_invocation_id');
    expect(link).toBeDefined();
    expect(link!.notnull).toBe(0);
  });

  it('legacy caller-supplied reviews stay NULL and visibly unverified (no backfill)', () => {
    const candidate = seedReviewCandidate();
    const legacy = recordReview(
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
    // The legacy row exists with NO invocation link...
    const row = app
      .statement<{ verified_invocation_id: string | null }>(
        'SELECT verified_invocation_id FROM reviews WHERE id = ?',
      )
      .get(legacy.id)!;
    expect(row.verified_invocation_id).toBeNull();
    // ...and the derived verification reports it as NOT verified.
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
  });
});

describe('claim — one active invocation per run (G2)', () => {
  it('claims a dispatched invocation bound to the candidate proposal', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    expect(invocation.status).toBe('dispatched');
    expect(invocation.runId).toBe(runId);
    expect(invocation.proposalId).toBe(candidate.proposalId);
    expect(invocation.proposalDigest).toBe(candidate.proposalDigest);
    expect(invocation.planRevisionId).toBe(candidate.planRevisionId);
    expect(invocation.role).toBe('reviewer');
    expect(invocation.routeAlias).toBe('fake-local');
    expect(invocation.operatorConfirmedLocal).toBe(true);
    expect(invocation.terminalAt).toBeNull();
    expect(getActiveReviewerInvocation(app, runId)?.id).toBe(invocation.id);
  });

  it('refuses a second concurrent claim for the same run (typed conflict)', () => {
    const candidate = seedReviewCandidate();
    claimReviewerInvocation(app, claimInput(candidate), DEPS);
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate, { serviceInstance: 'other' }), DEPS),
      409,
      'active reviewer invocation',
    );
  });

  it('refuses a claim for an unknown run (typed 404) and an unknown proposal (typed 404)', () => {
    const candidate = seedReviewCandidate();
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate, { runId: 999999 }), DEPS),
      404,
    );
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate, { proposalId: randomUUID() }), DEPS),
      404,
    );
  });

  it('refuses a claim whose proposal does not belong to the run (G1 identity bundle)', () => {
    const candidate = seedReviewCandidate();
    // A second run: claiming THAT run with the FIRST run's proposal
    // (the identity bundle mismatch) must be refused.
    const runB = createRun(app, { cardId, projectId, goal: 'other' }, DEPS).id;
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate, { runId: runB }), DEPS),
      409,
    );
    // The mismatched attempt left no claim behind (atomic).
    expect(getActiveReviewerInvocation(app, runB)).toBeUndefined();
  });

  it('a terminal invocation releases the single-active slot', () => {
    const candidate = seedReviewCandidate();
    const first = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    cancelReviewerInvocation(app, first.id, DEPS);
    const second = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    expect(second.id).not.toBe(first.id);
    expect(getActiveReviewerInvocation(app, runId)?.id).toBe(second.id);
  });
});

describe('terminal transitions — only from dispatched, never revived (G2)', () => {
  it('completes with the validated result', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const done = completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: 'approved' }) },
      DEPS,
    );
    expect(done.status).toBe('completed');
    expect(done.terminalAt).not.toBeNull();
    expect(done.result).toContain('approved');
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
  });

  it('fails with a typed code + reason (recorded denial)', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const failed = failReviewerInvocation(
      app,
      invocation.id,
      { code: 'capability_denied', reason: 'the reviewer role gate is not permitted' },
      DEPS,
    );
    expect(failed.status).toBe('failed');
    expect(failed.failureCode).toBe('capability_denied');
    expect(failed.failureReason).toContain('role gate');
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
  });

  it('cancels (operator recovery for a stuck invocation)', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const cancelled = cancelReviewerInvocation(app, invocation.id, DEPS);
    expect(cancelled.status).toBe('cancelled');
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
  });

  it('refuses a terminal transition that is not from dispatched (no revival)', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    cancelReviewerInvocation(app, invocation.id, DEPS);
    // A late completion after cancellation NEVER revives the invocation.
    expectStatus(
      () => completeReviewerInvocation(app, invocation.id, { result: '{}' }, DEPS),
      409,
      'dispatched',
    );
    expectStatus(
      () => failReviewerInvocation(app, invocation.id, { code: 'x', reason: 'y' }, DEPS),
      409,
    );
    expectStatus(() => cancelReviewerInvocation(app, invocation.id, DEPS), 409);
  });

  it('refuses an unknown invocation (typed 404)', () => {
    expectStatus(() => completeReviewerInvocation(app, randomUUID(), { result: '{}' }, DEPS), 404);
    expectStatus(
      () => failReviewerInvocation(app, randomUUID(), { code: 'x', reason: 'y' }, DEPS),
      404,
    );
    expectStatus(() => cancelReviewerInvocation(app, randomUUID(), DEPS), 404);
  });
});

describe('recordVerifiedReview — the link is written only with the full invariant set (G8)', () => {
  function completedInvocation(
    candidate: ReturnType<typeof seedReviewCandidate>,
  ): ReviewerInvocationRecord {
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    return completeReviewerInvocation(
      app,
      invocation.id,
      { result: '{"outcome":"approved"}' },
      DEPS,
    );
  }

  it('records a verified review linked to the completed invocation', () => {
    const candidate = seedReviewCandidate();
    const invocation = completedInvocation(candidate);
    const review = recordVerifiedReview(
      app,
      {
        proposalId: candidate.proposalId,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    expect(review.outcome).toBe('approved');
    const row = app
      .statement<{ verified_invocation_id: string | null }>(
        'SELECT verified_invocation_id FROM reviews WHERE id = ?',
      )
      .get(review.id)!;
    expect(row.verified_invocation_id).toBe(invocation.id);
    expect(findVerifiedApprovedReview(app, candidate.proposalId)?.review.id).toBe(review.id);
  });

  it('refuses to link a review to a non-completed invocation', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    expectStatus(
      () =>
        recordVerifiedReview(
          app,
          {
            proposalId: candidate.proposalId,
            invocationId: invocation.id,
            outcome: 'approved',
            findings: [],
            observedCheckIds: [],
          },
          DEPS,
        ),
      409,
    );
  });

  it('refuses a link whose invocation belongs to a different proposal/run/digest (G1)', () => {
    const candidate = seedReviewCandidate();
    const invocation = completedInvocation(candidate);
    // A second candidate proposal on the same run (a fix-cycle revision).
    const second = assembleProposal(app, { runId, analysisResult: { summary: 'second' } }, DEPS);
    expectStatus(
      () =>
        recordVerifiedReview(
          app,
          {
            proposalId: second.id,
            invocationId: invocation.id,
            outcome: 'approved',
            findings: [],
            observedCheckIds: [],
          },
          DEPS,
        ),
      409,
    );
  });

  it('enforces observed-check membership for a verified review', () => {
    const candidate = seedReviewCandidate();
    const invocation = completedInvocation(candidate);
    expectStatus(
      () =>
        recordVerifiedReview(
          app,
          {
            proposalId: candidate.proposalId,
            invocationId: invocation.id,
            outcome: 'approved',
            findings: [],
            observedCheckIds: [999999],
          },
          DEPS,
        ),
      400,
    );
    // A real recorded check of the proposal is accepted (source 'fixture'
    // — the recorded_execution source requires a completed operation).
    const check = recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'test',
        observedStatus: 'passed',
        source: 'fixture',
      },
      DEPS,
    );
    const review = recordVerifiedReview(
      app,
      {
        proposalId: candidate.proposalId,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [{ severity: 'info', message: 'ok', evidenceRef: `check ${String(check.id)}` }],
        observedCheckIds: [check.id],
      },
      DEPS,
    );
    expect(review.id).toBeGreaterThan(0);
  });
});

describe('findVerifiedApprovedReview — derived verification (G8/Q5)', () => {
  it('is null without any review', () => {
    const candidate = seedReviewCandidate();
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
  });

  it('is null for a legacy (unlinked) approved review', () => {
    const candidate = seedReviewCandidate();
    recordReview(
      app,
      {
        proposalId: candidate.proposalId,
        reviewerModel: 'm',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
  });

  it('is null for a linked but non-approved outcome', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    completeReviewerInvocation(app, invocation.id, { result: '{}' }, DEPS);
    recordVerifiedReview(
      app,
      {
        proposalId: candidate.proposalId,
        invocationId: invocation.id,
        outcome: 'changes_requested',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
  });

  it('is null when the invocation is failed/cancelled even with a link row', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    // Simulate a corrupted history: a review row linked to a NON-completed
    // invocation must never verify (the FK alone confers nothing).
    app
      .statement(
        `INSERT INTO reviews (proposal_id, proposal_digest, reviewer_model, reviewer_invocation_id,
           outcome, findings, observed_check_ids, limitations, suggested_corrections, created_at,
           verified_invocation_id)
         VALUES (?, ?, 'm', NULL, 'approved', '[]', '[]', NULL, NULL, ?, ?)`,
      )
      .run(candidate.proposalId, candidate.proposalDigest, DEPS.now().toISOString(), invocation.id);
    failReviewerInvocation(app, invocation.id, { code: 'provider_error', reason: 'down' }, DEPS);
    expect(findVerifiedApprovedReview(app, candidate.proposalId)).toBeNull();
  });

  it('verifies the full valid chain (completed + matching + approved + result)', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: 'approved', schemaVersion: 1 }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId: candidate.proposalId,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    const found = findVerifiedApprovedReview(app, candidate.proposalId);
    expect(found).not.toBeNull();
    expect(found!.review.outcome).toBe('approved');
    expect(found!.invocation.id).toBe(invocation.id);
  });
});

describe('claim identity-bundle mismatches (G1)', () => {
  it('refuses a claim whose claimed digest does not match the proposal (409)', () => {
    const candidate = seedReviewCandidate();
    expectStatus(
      () =>
        claimReviewerInvocation(app, claimInput(candidate, { proposalDigest: randomUUID() }), DEPS),
      409,
      'digest mismatch',
    );
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
  });

  it('refuses a claim whose plan revision does not match the proposal (409)', () => {
    const candidate = seedReviewCandidate();
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate, { planRevisionId: 999999 }), DEPS),
      409,
      'plan revision',
    );
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
  });

  it('persists operatorConfirmedLocal = false when the route is not operator-confirmed local', () => {
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(
      app,
      claimInput(candidate, {
        operatorConfirmedLocal: false,
        routeClassification: 'cloud',
      }),
      DEPS,
    );
    expect(invocation.operatorConfirmedLocal).toBe(false);
    expect(invocation.routeClassification).toBe('cloud');
  });

  it('getReview 404s an unknown review (typed error contract)', () => {
    expectStatus(() => getReview(app, 999999), 404);
  });
});

describe('queries', () => {
  it('lists invocations filtered by run and proposal', () => {
    const candidate = seedReviewCandidate();
    const first = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    cancelReviewerInvocation(app, first.id, DEPS);
    const second = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    // Same fixed clock -> identical dispatched_at: compare as a SET (the
    // UUID tie-break order is random).
    const listed = listReviewerInvocations(app, { runId }).map((row) => row.id);
    expect(listed).toHaveLength(2);
    expect(listed.sort()).toEqual([first.id, second.id].sort());
    expect(listReviewerInvocations(app, { proposalId: candidate.proposalId })).toHaveLength(2);
    expect(listReviewerInvocations(app, { runId: 999999 })).toEqual([]);
    expect(getReviewerInvocation(app, second.id).id).toBe(second.id);
    expectStatus(() => getReviewerInvocation(app, randomUUID()), 404);
  });

  it('proposals of a run stay queryable alongside invocations', () => {
    const candidate = seedReviewCandidate();
    claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const proposals = listProposals(app, { runId });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.id).toBe(candidate.proposalId);
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 3 (REVIEW_FAILED, request e06c94ae, P1): the durable
// single-flight uncertainty barrier. A LOCAL settlement (abort/timeout/
// network) is NEVER remote confirmation: 'cancelling' requests never
// terminalize by themselves; durable uncertainty ('uncertain') holds the
// single-active barrier until an observed response terminalizes it or the
// documented, explicitly authorized recovery decision (abandon) does.
// ---------------------------------------------------------------------------

describe('durable uncertainty + the recovery decision (round 3, P1)', () => {
  it('requestReviewerCancellation: dispatched -> cancelling (non-terminal, event recorded)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const cancelling = requestReviewerCancellation(app, claimed.id, DEPS);
    expect(cancelling.status).toBe('cancelling');
    // The barrier query sees the invocation (the slot is held).
    expect(getNonTerminalReviewerInvocation(app, runId)?.id).toBe(claimed.id);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    const events = readEvents(app, { runId }).events.map((event) => event.type);
    expect(events).toContain('review.invocation.cancelling');
  });

  it('requestReviewerCancellation: idempotent from cancelling (no duplicate event)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    requestReviewerCancellation(app, claimed.id, DEPS);
    const again = requestReviewerCancellation(app, claimed.id, DEPS);
    expect(again.status).toBe('cancelling');
    const cancellingEvents = readEvents(app, { runId }).events.filter(
      (event) => event.type === 'review.invocation.cancelling',
    );
    expect(cancellingEvents).toHaveLength(1);
  });

  it('requestReviewerCancellation: refuses terminal invocations', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    completeReviewerInvocation(app, claimed.id, { result: '{}' }, DEPS);
    expectStatus(() => requestReviewerCancellation(app, claimed.id, DEPS), 409, 'not dispatched');
  });

  it('markUncertain: from dispatched or cancelling -> uncertain (event + reason recorded)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    const marked = markUncertainReviewerInvocation(
      app,
      claimed.id,
      { localSettlementReason: 'local_abort: transport failure' },
      DEPS,
    );
    expect(marked.status).toBe('uncertain');
    expect(marked.failureCode).toBe('provider_settlement_uncertain');
    expect(marked.failureReason).toBe('local_abort: transport failure');
    // The barrier still holds (uncertain is non-terminal).
    expect(getNonTerminalReviewerInvocation(app, runId)?.id).toBe(claimed.id);
    const events = readEvents(app, { runId }).events.map((event) => event.type);
    expect(events).toContain('review.invocation.uncertain');
    // A second claim is refused while uncertain.
    expectStatus(
      () => claimReviewerInvocation(app, claimInput(candidate), DEPS),
      409,
      'unresolved',
    );
  });

  it('markUncertain: refuses terminal/wrong states', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    cancelReviewerInvocation(app, claimed.id, DEPS);
    expectStatus(
      () => markUncertainReviewerInvocation(app, claimed.id, { localSettlementReason: 'x' }, DEPS),
      409,
    );
  });

  it('abandon: requires a DOCUMENTED reason (empty or oversized refused)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    requestReviewerCancellation(app, claimed.id, DEPS);
    expectStatus(
      () => abandonUncertainReviewerInvocation(app, claimed.id, { reason: '   ' }, DEPS),
      409,
      'documented reason',
    );
    expectStatus(
      () => abandonUncertainReviewerInvocation(app, claimed.id, { reason: 'x'.repeat(2001) }, DEPS),
      409,
      '2000',
    );
  });

  it('abandon: cancelling/uncertain -> abandoned (TERMINAL; decision documented)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    requestReviewerCancellation(app, claimed.id, DEPS);
    const abandoned = abandonUncertainReviewerInvocation(
      app,
      claimed.id,
      { reason: 'operator accepted the remote uncertainty; re-review is safe' },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(abandoned.failureCode).toBe('abandoned_by_decision');
    expect(abandoned.failureReason).toContain('operator accepted');
    expect(abandoned.terminalAt).toBeTruthy();
    // The barrier released: a fresh claim succeeds.
    expect(getNonTerminalReviewerInvocation(app, runId)).toBeUndefined();
    const fresh = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    expect(fresh.status).toBe('dispatched');
    const events = readEvents(app, { runId }).events.map((event) => event.type);
    expect(events).toContain('review.invocation.abandoned');
  });

  it('abandon: refuses dispatched (waited on or cancelled) and terminal invocations', () => {
    const candidate = seedReviewCandidate();
    const dispatched = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    // A 'dispatched' claim is waited on or cancelled — NOT abandoned.
    expectStatus(
      () =>
        abandonUncertainReviewerInvocation(app, dispatched.id, { reason: 'not uncertain' }, DEPS),
      409,
      'uncertain',
    );
    requestReviewerCancellation(app, dispatched.id, DEPS);
    abandonUncertainReviewerInvocation(app, dispatched.id, { reason: 'decided' }, DEPS);
    // Terminal invocations are final — no second decision.
    expectStatus(
      () => abandonUncertainReviewerInvocation(app, dispatched.id, { reason: 'again' }, DEPS),
      409,
    );
  });

  it('cancelReviewerInvocation: terminal settlement from dispatched OR cancelling (observed response)', () => {
    const candidate = seedReviewCandidate();
    const claimed = claimReviewerInvocation(app, claimInput(candidate), DEPS);
    // Pre-transmission cancellation (nothing was sent): terminal directly.
    const cancelled = cancelReviewerInvocation(app, claimed.id, DEPS);
    expect(cancelled.status).toBe('cancelled');
    expect(getNonTerminalReviewerInvocation(app, runId)).toBeUndefined();

    // Requested cancellation + observed response: the settlement path used
    // by the dispatch when a late response IS observed.
    const candidate2 = seedReviewCandidate();
    const claimed2 = claimReviewerInvocation(app, claimInput(candidate2), DEPS);
    requestReviewerCancellation(app, claimed2.id, DEPS);
    const settled = cancelReviewerInvocation(app, claimed2.id, DEPS);
    expect(settled.status).toBe('cancelled');
    expect(getNonTerminalReviewerInvocation(app, runId)).toBeUndefined();
  });
});

// --- F5-3 slice 3: target-aware expected-binding claim validation -----------
// A FALLBACK re-dispatch targets the schedule's recorded alternative route —
// the claim validates the expected binding against the TARGET (still
// configured + identity unchanged, under the claim's own write transaction),
// never against the role-resolved default route (which would refuse every
// legitimate fallback). A removed or hand-edited target is the DISCRIMINATED
// ReviewerRetryBindingError (the scheduler's batch guard settles+pauses it).
describe('target-aware expected-binding claim (F5-3 slice 3)', () => {
  const LOCAL_MODEL = {
    alias: 'fake-local',
    classification: 'local' as const,
    operatorConfirmedLocal: true,
  };
  const ALT_MODEL = {
    alias: 'fake-alt',
    classification: 'local' as const,
    operatorConfirmedLocal: true,
  };

  function saveSettings(
    models: ModelRoute[] = [LOCAL_MODEL, ALT_MODEL],
    revision = 0,
  ): ReturnType<typeof saveProviderSettings> {
    return saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models,
        roleOverrides: {},
        reviewerAlternatives: models.some((m) => m.alias === 'fake-alt') ? ['fake-alt'] : [],
      },
      revision,
      DEPS,
    );
  }

  function targetedClaimInput(
    candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
    over: Record<string, unknown> = {},
  ): ClaimReviewerInvocationInput {
    // The claim-time revision is the CURRENT stored revision (a same-
    // revision hand-edit scenario; the settings-save scenario bumps it and
    // the revision check refuses first).
    const revision = loadProviderSettings(app)!.revision;
    return claimInput(candidate, {
      routeAlias: 'fake-alt',
      routeModel: 'fake-alt',
      routeClassification: 'local',
      operatorConfirmedLocal: true,
      settingsRevision: revision,
      targetRouteAlias: 'fake-alt',
      expectedBinding: {
        settingsRevision: revision,
        routeAlias: 'fake-alt',
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
      },
      ...over,
    });
  }

  it('claims the TARGET route when it is still configured and unchanged', () => {
    saveSettings();
    const candidate = seedReviewCandidate();
    const invocation = claimReviewerInvocation(app, targetedClaimInput(candidate), DEPS);
    expect(invocation.routeAlias).toBe('fake-alt');
    expect(invocation.routeModel).toBe('fake-alt');
    expect(invocation.status).toBe('dispatched');
  });

  it('refuses the claim when the target is no longer a configured alias', () => {
    // The settings were saved WITHOUT the alternative (a legitimate save
    // path at a new revision): the bound fallback target cannot be honoured
    // — the typed refusal names the removed target, never re-targets.
    saveSettings([LOCAL_MODEL, ALT_MODEL], 0);
    saveSettings([LOCAL_MODEL], 1);
    const candidate = seedReviewCandidate();
    expectStatus(
      () => claimReviewerInvocation(app, targetedClaimInput(candidate), DEPS),
      409,
      'no longer a configured alias',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('refuses the claim when the target identity drifted from the claimed one', () => {
    // The target is still configured but its classification changed at the
    // SAME revision (hand-edited drift): the claim's identity check (under
    // its own write transaction) refuses — never claimed onto a changed
    // destination.
    saveSettings([
      LOCAL_MODEL,
      { alias: 'fake-alt', classification: 'cloud', operatorConfirmedLocal: false },
    ]);
    const candidate = seedReviewCandidate();
    expectStatus(
      () => claimReviewerInvocation(app, targetedClaimInput(candidate), DEPS),
      409,
      'drifted before the retry claim',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('refuses an expected binding that does not name the targeted route', () => {
    saveSettings();
    const candidate = seedReviewCandidate();
    // Defensive: the claim's target and the expected binding must agree —
    // a mismatch is an internal inconsistency, never a claim.
    expectStatus(
      () =>
        claimReviewerInvocation(
          app,
          targetedClaimInput(candidate, {
            expectedBinding: {
              settingsRevision: loadProviderSettings(app)!.revision,
              routeAlias: 'fake-local',
              proposalId: candidate.proposalId,
              proposalDigest: candidate.proposalDigest,
              planRevisionId: candidate.planRevisionId,
            },
          }),
          DEPS,
        ),
      409,
      'does not name the targeted fallback route',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });
});
