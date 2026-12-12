/**
 * Cycle-cap decisions (F5-2) — the three explicit options at the
 * review-cycle cap (ADR 0008 + plan F5-2 + F5-0 inventory G5).
 *
 * At the cap the run PAUSES (existing `reviewing -> paused` edge,
 * resumeState `awaiting_plan_approval`) and a `review.cycle.cap_reached`
 * event marks the pause (a reviewer-rejected pause never carries it — D8).
 * Exactly three options exist, each persisted as an explicit digest-bound
 * decision (`run_decisions`, kind `cycle`):
 *
 * - `continue` — approve a new BOUNDED CONTINUATION: an explicit, counted
 *   extension of the budget (`runs.cycle_extension` += 1; never an
 *   unbounded raise — D3). The run resumes into the worker loop
 *   (`paused -> awaiting_plan_approval -> executing`, existing edges).
 * - `reject` — reject the proposal: the candidate moves
 *   `under_review -> rejected` and the run terminates
 *   (`paused -> awaiting_plan_approval -> rejected`).
 * - `accept-unresolved` — explicitly accept the unresolved outcome:
 *   bound to the reviewed proposal digest, persisted consent, and a
 *   VERIFIED `changes_requested` review of the current digest. The run
 *   reaches `accepted` via the single F5-2 lifecycle edge
 *   (`paused -> accepted`). It does NOT confer verified-review provenance
 *   and does NOT mark findings as resolved (the review stays
 *   `changes_requested`; the proposal stays `under_review` — D6).
 *
 * Fail-safe gates (D4): a decision applies ONLY when the run is paused at
 * a cycle-cap pause, the decision's targetDigest equals the CURRENT
 * proposal digest (stale → 409), the expected state version matches
 * (concurrent decisions: the first wins, the second gets a typed 409),
 * and — for the consent path — a verified changes_requested review of the
 * current digest exists. Idempotency keys duplicate with changed intent
 * fail at the route's idempotency layer (existing).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import {
  getRun,
  recordDecision,
  transitionRun,
  listDecisions,
  type DecisionRecord,
  type RunDeps,
  type RunRecord,
} from '../runs/store.js';
import { invalidDecisionError, runNotFoundError, staleRunVersionError } from '../runs/errors.js';
import {
  listProposals,
  listReviews,
  listChecks,
  listProposalOperations,
  transitionProposal,
  runCycleCount,
  REVIEW_CYCLE_LIMIT,
  type ProposalRecord,
  type ReviewRecord,
  type ProposalCheckRecord,
} from '../proposals/store.js';
import { getOpenFlowIssue, type FlowIssueRecord } from './flow-issues.js';
import { findVerifiedChangesRequestedReview } from './invocations.js';
import { cycleDecisionError } from './errors.js';

/** The closed cycle-decision vocabulary (ADR 0008's three options). */
export const CYCLE_DECISIONS = ['continue', 'reject', 'accept-unresolved'] as const;
export type CycleDecision = (typeof CYCLE_DECISIONS)[number];

/** The recorded-check classification the confirmation shows (D: failed + skipped). */
function isFailedCheck(check: ProposalCheckRecord): boolean {
  return check.observedStatus === 'failed';
}
function isSkippedCheck(check: ProposalCheckRecord): boolean {
  return check.observedStatus === 'skipped';
}

function safeJsonParse<T>(raw: string | null): T | null {
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export interface CycleCapReviewSummary {
  id: number;
  outcome: ReviewRecord['outcome'];
  verified: boolean;
  findings: Array<{ severity: string; message: string; evidenceRef?: string }> | null;
  limitations: string | null;
  suggestedCorrections: string | null;
}

/**
 * The confirmation content for the cycle-cap pause (plan F5-2: "the
 * confirmation shows the specific findings, the failed checks and the
 * skipped checks"). `available: false` + `reason` whenever the pause is
 * not a cycle-cap pause (or the run/proposal state does not qualify).
 */
export interface CycleCapOptions {
  available: boolean;
  reason?: string;
  runId?: number;
  runState?: RunRecord['state'];
  proposal?: {
    id: string;
    status: ProposalRecord['status'];
    proposalDigest: string;
  };
  consumed?: number;
  baseBudget?: number;
  cycleExtension?: number;
  effectiveBudget?: number;
  flowIssue?: FlowIssueRecord | null;
  review?: CycleCapReviewSummary | null;
  failedChecks?: ProposalCheckRecord[];
  skippedChecks?: ProposalCheckRecord[];
  /** The cycle decisions already recorded for the run (history). */
  decisions?: DecisionRecord[];
}

function hasCapReachedEvent(app: AppDatabase, runId: number): boolean {
  return (
    app
      .statement<{ one: number }>(
        "SELECT 1 AS one FROM events WHERE run_id = ? AND type = 'review.cycle.cap_reached' LIMIT 1",
      )
      .get(runId) !== undefined
  );
}

/** The cycle-cap options for a run (confirmation content; never throws for state). */
export function getCycleCapOptions(app: AppDatabase, runId: number): CycleCapOptions {
  const run = getRun(app, runId);
  if (run === undefined) {
    return { available: false, reason: `run ${String(runId)} not found` };
  }
  if (run.state !== 'paused') {
    return {
      available: false,
      reason: `the run is ${run.state}, not paused — cycle-cap options exist only at the cap pause`,
      runId,
      runState: run.state,
    };
  }
  if (run.resumeState !== 'awaiting_plan_approval') {
    return {
      available: false,
      reason: 'the pause does not resume at the plan-approval surface — not a cycle-cap pause',
      runId,
      runState: run.state,
    };
  }
  if (!hasCapReachedEvent(app, runId)) {
    return {
      available: false,
      reason:
        'the pause carries no review.cycle.cap_reached marker — it is not a cycle-cap pause ' +
        '(a reviewer-rejected pause stays paused for human intervention)',
      runId,
      runState: run.state,
    };
  }
  const proposals = listProposals(app, { runId });
  const proposal = proposals[proposals.length - 1];
  if (proposal === undefined) {
    return {
      available: false,
      reason: 'the run has no proposal to decide on',
      runId,
      runState: run.state,
    };
  }
  const reviewRow = listReviews(app, proposal.id).at(-1);
  const checks = listChecks(app, proposal.id);
  return {
    available: true,
    runId,
    runState: run.state,
    proposal: {
      id: proposal.id,
      status: proposal.status,
      proposalDigest: proposal.proposalDigest,
    },
    consumed: runCycleCount(app, runId),
    baseBudget: REVIEW_CYCLE_LIMIT,
    cycleExtension: run.cycleExtension,
    effectiveBudget: REVIEW_CYCLE_LIMIT + run.cycleExtension,
    flowIssue: getOpenFlowIssue(app, runId, 'extended_review_cycle') ?? null,
    review:
      reviewRow === undefined
        ? null
        : {
            id: reviewRow.id,
            outcome: reviewRow.outcome,
            verified: reviewRow.verified,
            findings: safeJsonParse<
              Array<{ severity: string; message: string; evidenceRef?: string }>
            >(reviewRow.findings),
            // The stored columns are JSON documents (the response schema's
            // bounded values); surface the parsed values to the confirmation.
            limitations: safeJsonParse<string>(reviewRow.limitations),
            suggestedCorrections: safeJsonParse<string>(reviewRow.suggestedCorrections),
          },
    failedChecks: checks.filter(isFailedCheck),
    skippedChecks: checks.filter(isSkippedCheck),
    decisions: listDecisions(app, runId).filter((decision) => decision.kind === 'cycle'),
  };
}

/**
 * The fix-cycle delivery context (plan F5-2: "when there are actionable
 * findings, send the full findings and the relevant diff to the worker
 * through a permitted route, within the approved scope"). Present while
 * the run's LATEST proposal carries a VERIFIED `changes_requested` review
 * — exactly the fix-cycle window (from the changes_requested transition
 * until the worker assembles the next proposal). Everything it carries
 * belongs to the CURRENT proposal ONLY (no scope escalation); the full
 * operation identities travel with the proposal-detail route.
 */
export interface FixCycleContext {
  proposalId: string;
  proposalDigest: string;
  reviewId: number;
  reviewerModel: string;
  findings: Array<{ severity: string; message: string; evidenceRef?: string }> | null;
  limitations: string | null;
  suggestedCorrections: string | null;
  failedChecks: ProposalCheckRecord[];
  skippedChecks: ProposalCheckRecord[];
  operations: Array<{
    relPath: string;
    baseIdentity: string | null;
    proposedIdentity: string | null;
  }>;
  consumed: number;
  effectiveBudget: number;
}

/**
 * The run's fix-cycle delivery context, or undefined when the run's
 * latest proposal does not carry a verified changes_requested review (no
 * fix cycle pending). The run detail route exposes it additively; the
 * session guard is the permitted route.
 */
export function getFixCycleContext(app: AppDatabase, runId: number): FixCycleContext | undefined {
  const proposals = listProposals(app, { runId });
  const proposal = proposals[proposals.length - 1];
  if (proposal === undefined) {
    return undefined;
  }
  const review = listReviews(app, proposal.id).at(-1);
  if (review?.outcome !== 'changes_requested' || !review.verified) {
    return undefined;
  }
  const checks = listChecks(app, proposal.id);
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    reviewId: review.id,
    reviewerModel: review.reviewerModel,
    findings: safeJsonParse<Array<{ severity: string; message: string; evidenceRef?: string }>>(
      review.findings,
    ),
    limitations: safeJsonParse<string>(review.limitations),
    suggestedCorrections: safeJsonParse<string>(review.suggestedCorrections),
    failedChecks: checks.filter(isFailedCheck),
    skippedChecks: checks.filter(isSkippedCheck),
    operations: listProposalOperations(app, proposal.id).map((operation) => ({
      relPath: operation.relPath,
      baseIdentity: operation.baseIdentity,
      proposedIdentity: operation.proposedIdentity,
    })),
    consumed: runCycleCount(app, runId),
    effectiveBudget: REVIEW_CYCLE_LIMIT + (getRun(app, runId)?.cycleExtension ?? 0),
  };
}

export interface ApplyCycleDecisionInput {
  decision: CycleDecision;
  /** The CURRENT proposal digest the decision is bound to (stale → 409). */
  targetDigest: string;
  /** The run's state version the decision was made against (typed 409 on stale). */
  expectedRunVersion: number;
  /** Recorded on the decision (the consent path persists the operator's consent text). */
  reason?: string;
}

export interface ApplyCycleDecisionOutcome {
  decision: DecisionRecord;
  /** The run AFTER the decision's lifecycle effect. */
  run: RunRecord;
  /** The final lifecycle transition applied by the decision. */
  transition: { from: RunRecord['state']; to: RunRecord['state'] };
}

/**
 * Apply a cycle-cap decision (one transaction: the decision record, the
 * budget extension and the lifecycle transitions are all-or-nothing).
 * The gates (D4) fail closed with typed errors; nothing is recorded when
 * any gate fails.
 */
export function applyCycleDecision(
  app: AppDatabase,
  runId: number,
  input: ApplyCycleDecisionInput,
  deps: RunDeps,
): ApplyCycleDecisionOutcome {
  if (!(CYCLE_DECISIONS as readonly string[]).includes(input.decision)) {
    throw invalidDecisionError(
      `cycle decisions accept continue|reject|accept-unresolved, got "${input.decision}"`,
    );
  }
  return withWriteTransaction(app, () => {
    const run = getRun(app, runId);
    if (run === undefined) {
      throw runNotFoundError(runId);
    }
    // --- Gates (D4): every precondition, fail closed, nothing recorded. ---
    if (run.state !== 'paused' || run.resumeState !== 'awaiting_plan_approval') {
      throw cycleDecisionError(
        `cycle decisions apply only to a run paused at the review-cycle cap (run ${String(runId)} is ${run.state})`,
      );
    }
    if (!hasCapReachedEvent(app, runId)) {
      throw cycleDecisionError(
        `run ${String(runId)} is paused but carries no review.cycle.cap_reached marker — ` +
          'not a cycle-cap pause (a reviewer-rejected pause stays paused for human intervention)',
      );
    }
    const proposals = listProposals(app, { runId });
    const proposal = proposals[proposals.length - 1];
    if (proposal === undefined) {
      throw cycleDecisionError(`run ${String(runId)} has no proposal to decide on`);
    }
    if (input.targetDigest !== proposal.proposalDigest) {
      throw cycleDecisionError(
        `cycle decision is bound to proposal digest ${input.targetDigest}, but the run's current ` +
          `proposal digest is ${proposal.proposalDigest} — the decision is stale (old-revision ` +
          'decisions never advance a run)',
      );
    }
    if (input.expectedRunVersion !== run.stateVersion) {
      throw staleRunVersionError(input.expectedRunVersion, run.stateVersion);
    }
    if (input.decision === 'accept-unresolved') {
      const verified = findVerifiedChangesRequestedReview(app, proposal.id);
      if (verified === null) {
        throw cycleDecisionError(
          `explicit acceptance of the unresolved outcome requires a VERIFIED changes_requested ` +
            `review bound to proposal digest ${proposal.proposalDigest} — request a fresh verified ` +
            'review first; the consent path never accepts an unverified or differently-outcome review',
        );
      }
    }

    // --- The explicit, digest-bound decision record (kind 'cycle'). ---
    const decision = recordDecision(
      app,
      {
        runId,
        kind: 'cycle',
        decision: input.decision,
        expectedRunVersion: input.expectedRunVersion,
        targetDigest: input.targetDigest,
        ...(input.reason === undefined
          ? {}
          : {
              reason:
                input.decision === 'accept-unresolved'
                  ? `explicit consent (bound to proposal digest ${input.targetDigest}): ${input.reason}`
                  : input.reason,
            }),
      },
      deps,
    );

    // --- The lifecycle effects (one step for the consent path; the resume
    // + terminal edges for continue/reject). ---
    if (input.decision === 'accept-unresolved') {
      const transitioned = transitionRun(
        app,
        runId,
        {
          to: 'accepted',
          expectedStateVersion: input.expectedRunVersion,
          reason:
            `cycle-cap explicit consent acceptance (bound to proposal digest ${input.targetDigest}); ` +
            'the review stays changes_requested — no verified-review provenance is conferred',
        },
        deps,
      );
      return { decision, run: transitioned, transition: { from: 'paused', to: 'accepted' } };
    }

    // Resume through the recorded resume state (the dynamic paused edge).
    const resumed = transitionRun(
      app,
      runId,
      {
        to: 'awaiting_plan_approval',
        expectedStateVersion: input.expectedRunVersion,
        reason: `cycle decision ${input.decision} — resuming from the cap pause`,
      },
      deps,
    );

    if (input.decision === 'continue') {
      // The counted extension (D3): +1 per explicit approval, durable.
      app
        .statement(
          'UPDATE runs SET cycle_extension = cycle_extension + 1, updated_at = ? WHERE id = ?',
        )
        .run(resumed.updatedAt, runId);
      const transitioned = transitionRun(
        app,
        runId,
        {
          to: 'executing',
          expectedStateVersion: resumed.stateVersion,
          reason: `cycle continuation approved (bounded extension +1, bound to proposal digest ${input.targetDigest}) — the worker loop resumes`,
        },
        deps,
      );
      return {
        decision,
        run: transitioned,
        transition: { from: 'awaiting_plan_approval', to: 'executing' },
      };
    }

    // reject: the proposal is rejected, then the run terminates.
    transitionProposal(app, proposal.id, { to: 'rejected' }, deps);
    const transitioned = transitionRun(
      app,
      runId,
      {
        to: 'rejected',
        expectedStateVersion: resumed.stateVersion,
        reason: `cycle-cap proposal rejection (bound to proposal digest ${input.targetDigest}) — terminated at user direction`,
      },
      deps,
    );
    return {
      decision,
      run: transitioned,
      transition: { from: 'awaiting_plan_approval', to: 'rejected' },
    };
  });
}
