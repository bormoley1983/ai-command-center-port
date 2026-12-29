/**
 * P04 (D1c) review surface: the authenticated server is the sole
 * authority on eligible review actions. The browser renders only what
 * this surface returns and binds every decision to the surface's
 * state version / proposal digest; a stale version is refused with a
 * reason and a fresh read link (see staleReviewResponse).
 *
 * Read-only: no transitions, no writes, no application. A model never
 * receives an acceptance action — eligibleActions is computed for a
 * signed-in user only, and final acceptance stays a user decision on
 * the existing acceptance / cycle-cap routes.
 */
import type { AppDatabase } from '../db/database.js';
import {
  getRun,
  listDecisions,
  listPlanRevisions,
  listQuestions,
  type RunRecord,
} from './store.js';
import {
  listChecks,
  listProposalOperations,
  listProposals,
  listReviews,
  runCycleCount,
  runEffectiveCycleBudget,
  type ProposalCheckRecord,
  type ProposalOperationRecord,
  type ReviewRecord,
} from '../proposals/store.js';
import { findVerifiedApprovedReview } from '../review/invocations.js';
import {
  getNonTerminalReviewerInvocation,
  findVerifiedChangesRequestedReview,
} from '../review/invocations.js';
import { getCycleCapOptions } from '../review/cycle-decisions.js';
import { getPendingRetrySchedule } from '../review/retry-schedule.js';
import { getOpenFlowIssue } from '../review/flow-issues.js';
import { eligibleReviewerRoutes } from '../review/retry-dispatch.js';
import { loadProviderSettings } from '../provider/settings.js';

export type ReviewEligibleAction =
  | 'approve-plan'
  | 'reject-plan'
  | 'reject-terminate-plan'
  | 'answer-question'
  | 'approve-command'
  | 'deny-command'
  | 'rerun-review'
  | 'accept-analysis'
  | 'reject-proposal'
  | 'cycle-continue'
  | 'cycle-reject'
  | 'cycle-accept-unresolved';

export interface ReviewRevisionSummary {
  revision: number;
  frozen: boolean;
  superseded: boolean;
  goal: string;
}

export interface ReviewSurface {
  runId: number;
  state: RunRecord['state'];
  stateVersion: number;
  revisions: ReviewRevisionSummary[];
  latestProposal: {
    id: string;
    status: string;
    proposalDigest: string;
    analysisOnly: boolean;
    operations: ProposalOperationRecord[];
    checks: ProposalCheckRecord[];
    reviews: ReviewRecord[];
    verifiedApproved: boolean;
    snapshotOperationId: string | null;
  } | null;
  /** All proposals, oldest first � selectable history; only the latest is actionable. */
  proposals: Array<{
    id: string;
    status: string;
    proposalDigest: string;
    analysisResult: string | null;
    analysisOnly: boolean;
    operations: ProposalOperationRecord[];
    checks: ProposalCheckRecord[];
    reviews: ReviewRecord[];
  }>;
  openQuestions: ReturnType<typeof listQuestions>;
  cycle: { consumed: number; effectiveBudget: number; exhausted: boolean };
  reviewerAvailable: boolean;
  /** Reviewer liveness from actual invocation/retry/outage records (D1c outage). */
  reviewerStatus: {
    state: 'available' | 'active' | 'scheduled_retry' | 'outage';
    attemptNumber: number | null;
    nextAttemptAt: number | null;
    failureCode: string | null;
    outageReason: string | null;
    /** Failed reviewer invocations for the reviewed proposal, chronological. */
    priorFailures: Array<{
      invocationId: string;
      failureCode: string | null;
      terminalAt: string | null;
    }>;
    /** Policy-permitted reviewer route aliases while unavailable (empty = none authorized); authorization, distinct from availability. */
    authorizedAlternatives: string[];
  };
  /** Exact checks, route (state) and decision receipts for this run. */
  receipts: { decisions: ReturnType<typeof listDecisions>; checks: ProposalCheckRecord[] };
  eligibleActions: ReviewEligibleAction[];
  readLink: string;
}

export function reviewReadLink(runId: number): string {
  return `/api/v1/runs/${String(runId)}/review`;
}

/** Stale-version refusal payload for the review surface. */
export function staleReviewResponse(
  runId: number,
  expected: number,
  actual: number,
): {
  error: 'stale_version';
  reason: string;
  expectedStateVersion: number;
  currentStateVersion: number;
  readLink: string;
} {
  return {
    error: 'stale_version' as const,
    reason: `Run was modified since it was read (expected state version ${String(expected)}, found ${String(actual)}). Your draft is preserved; re-read the current revision before deciding.`,
    expectedStateVersion: expected,
    currentStateVersion: actual,
    readLink: reviewReadLink(runId),
  };
}

export function buildReviewSurface(app: AppDatabase, runId: number): ReviewSurface | null {
  const run = getRun(app, runId);
  if (run === undefined) {
    return null;
  }
  const revisionsRaw = listPlanRevisions(app, runId);
  const latestRevision = Math.max(0, ...revisionsRaw.map((r) => r.revision));
  const proposals = listProposals(app, { runId });
  const proposalHistory = proposals.map((pr) => {
    const ops = listProposalOperations(app, pr.id);
    return {
      id: pr.id,
      status: pr.status,
      proposalDigest: pr.proposalDigest,
      analysisResult: pr.analysisResult,
      analysisOnly: ops.length === 0,
      operations: ops,
      checks: listChecks(app, pr.id),
      reviews: listReviews(app, pr.id),
    };
  });
  const latest = proposals[proposals.length - 1] ?? null;
  let latestProposal: ReviewSurface['latestProposal'] = null;
  let checks: ProposalCheckRecord[] = [];
  if (latest !== null) {
    const operations = listProposalOperations(app, latest.id);
    const proposalChecks = listChecks(app, latest.id);
    checks = proposalChecks;
    latestProposal = {
      id: latest.id,
      status: latest.status,
      proposalDigest: latest.proposalDigest,
      analysisOnly: operations.length === 0,
      operations,
      checks: proposalChecks,
      reviews: listReviews(app, latest.id),
      verifiedApproved: findVerifiedApprovedReview(app, latest.id) !== null,
      snapshotOperationId: latest.snapshotOperationId,
    };
  }
  const consumed = runCycleCount(app, runId);
  const effectiveBudget = runEffectiveCycleBudget(app, runId);
  const exhausted = consumed >= effectiveBudget;
  const activeReviewer = getNonTerminalReviewerInvocation(app, runId);
  const pendingRetry = getPendingRetrySchedule(app, runId, 'reviewer');
  const outage = getOpenFlowIssue(app, runId, 'reviewer_outage');
  const reviewerAvailable =
    activeReviewer === undefined && pendingRetry === undefined && outage === undefined;
  const priorFailures =
    latest === null
      ? []
      : app
          .statement<{
            invocationId: string;
            failureCode: string | null;
            terminalAt: string | null;
          }>(
            "SELECT id AS invocationId, failure_code AS failureCode, terminal_at AS terminalAt FROM reviewer_invocations WHERE run_id = ? AND proposal_id = ? AND role = 'reviewer' AND status = 'failed' ORDER BY dispatched_at, id",
          )
          .all(runId, latest.id);
  const reviewerStatus: ReviewSurface['reviewerStatus'] = {
    state:
      activeReviewer !== undefined
        ? 'active'
        : pendingRetry !== undefined
          ? 'scheduled_retry'
          : outage !== undefined
            ? 'outage'
            : 'available',
    attemptNumber: pendingRetry?.attemptNumber ?? null,
    nextAttemptAt: pendingRetry?.nextAttemptAt ?? null,
    failureCode: pendingRetry?.failureCode ?? null,
    outageReason: outage?.reason ?? null,
    priorFailures,
    authorizedAlternatives: [],
  };
  const actions: ReviewEligibleAction[] = [];
  switch (run.state) {
    case 'awaiting_plan_approval':
      actions.push('approve-plan', 'reject-plan', 'reject-terminate-plan');
      break;
    case 'awaiting_answer':
      if (listQuestions(app, runId).some((q) => q.state === 'open')) {
        actions.push('answer-question');
      }
      break;
    case 'awaiting_command_approval':
      actions.push('approve-command', 'deny-command');
      break;
    case 'reviewing':
      if (reviewerAvailable && !exhausted) {
        actions.push('rerun-review');
      }
      break;
    case 'awaiting_acceptance':
      if (latestProposal?.analysisOnly && latestProposal.verifiedApproved) {
        actions.push('accept-analysis');
      }
      actions.push('reject-proposal');
      break;
    case 'paused': {
      const cap = getCycleCapOptions(app, runId);
      if (cap.available) {
        actions.push('cycle-continue');
        actions.push('cycle-reject');
        if (
          cap.proposal !== undefined &&
          findVerifiedChangesRequestedReview(app, cap.proposal.id) !== null
        ) {
          actions.push('cycle-accept-unresolved');
        }
      }
      break;
    }
    default:
      break;
  }
  const settings = loadProviderSettings(app);
  reviewerStatus.authorizedAlternatives = settings === null ? [] : eligibleReviewerRoutes(settings);
  return {
    runId,
    state: run.state,
    stateVersion: run.stateVersion,
    revisions: revisionsRaw.map((r) => ({
      revision: r.revision,
      frozen: r.frozen,
      superseded: r.revision < latestRevision,
      goal: r.goal,
    })),
    proposals: proposalHistory,
    latestProposal,
    openQuestions: listQuestions(app, runId),
    cycle: { consumed, effectiveBudget, exhausted },
    reviewerAvailable,
    reviewerStatus,
    receipts: { decisions: listDecisions(app, runId), checks },
    eligibleActions: actions,
    readLink: reviewReadLink(runId),
  };
}
