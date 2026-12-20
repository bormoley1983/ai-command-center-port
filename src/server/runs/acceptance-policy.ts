/**
 * The ONE acceptance policy (F5 remediation slice 1 — Tech Lead finding
 * 2, P1).
 *
 * BOTH acceptance entry points — the dedicated acceptance endpoint
 * (`acceptRunProposal`) and the generic decision endpoint (kind
 * `acceptance`, decision `accept`, via `applyDecision`) — route through
 * THIS policy, so a patch-bearing decision can never be persisted or
 * advance a run before the F6 authorization contract (F6-1: authorized
 * patch intent + the full three-way preflight) exists.
 *
 * Policy (fail closed — every refusal is a typed error; callers
 * evaluate it BEFORE persisting a decision or advancing state):
 * 1. the run's CURRENT proposal exists;
 * 2. the decision binds the CURRENT proposal digest — an accept decision
 *    MUST bind it (`requireDigest`); a mismatched digest conflicts
 *    (stale decisions never advance a run);
 * 3. the proposal carries NO file operations — a PATCH-BEARING decision
 *    is refused (typed 400) — EXCEPT on the F6-1 apply-intent route
 *    (`patchRequired: true`), which is the ONLY authorized path for a
 *    patch-bearing acceptance: there the policy requires the file
 *    operations to EXIST (an empty patch is meaningless to apply) and
 *    the full three-way preflight runs before the intent is recorded.
 * 4. a VERIFIED review with outcome `approved` is bound to the current
 *    digest (ADR 0007 outcome-aware gate) — otherwise typed 409.
 *
 * The check order is part of the policy: the digest binding precedes
 * the policy checks, and the patch refusal PRECEDES the verified-review
 * gate on BOTH routes (the specific patch refusal is the actionable
 * refusal for a patch-bearing decision).
 *
 * The cycle-cap consent path (`applyCycleDecision` accept-unresolved)
 * is a SEPARATE explicitly-authorized decision (ADR 0008): digest-bound
 * persisted consent at the cap pause moves paused -> accepted WITHOUT
 * application authority and never confers verified-review provenance.
 * It deliberately does NOT route through this policy (it is not an
 * ordinary acceptance) — and it never applies a patch either.
 */
import type { AppDatabase } from '../db/database.js';
import { listProposals, listProposalOperations, type ProposalRecord } from '../proposals/store.js';
import { invalidProposalError, proposalConflictError } from '../proposals/errors.js';
import { findVerifiedApprovedReview } from '../review/invocations.js';
import { unverifiedReviewError } from '../review/errors.js';
import { invalidDecisionError } from './errors.js';

export interface AcceptancePolicyInput {
  /** The digest the decision is bound to (the reviewed revision). */
  targetDigest?: string;
  /** Whether binding targetDigest is REQUIRED (an ordinary accept). */
  requireDigest: boolean;
  /**
   * F6-1 (baseline §4.1, ADR 0013): true ONLY on the apply-intent
   * route — the sole authorized intent writer. Inverts the patch
   * refusal: the proposal MUST carry file operations (there is nothing
   * to apply otherwise). The dedicated acceptance endpoint and the
   * generic decision endpoint keep the default (false) and stay
   * analysis-only (§2.5 / G1 seam rule).
   */
  patchRequired?: boolean;
}

export interface AcceptancePolicyOutcome {
  /** The run's current proposal the decision accepts. */
  proposal: ProposalRecord;
  /** The verified approved review authorizing the acceptance. */
  verifiedReviewId: number;
}

/**
 * Evaluate the ONE acceptance policy for an acceptance decision. Throws
 * the typed refusal (fail closed) when the decision cannot be accepted;
 * returns the current proposal + the authorizing verified review id on
 * success. Callers persist NOTHING and advance NOTHING on a throw.
 */
export function evaluateAcceptancePolicy(
  app: AppDatabase,
  runId: number,
  input: AcceptancePolicyInput,
): AcceptancePolicyOutcome {
  // 1. The run's latest proposal is the artifact being accepted.
  const proposals = listProposals(app, { runId });
  const proposal = proposals[proposals.length - 1];
  if (proposal === undefined) {
    throw invalidProposalError(
      `run ${String(runId)} is awaiting_acceptance but has no proposal to accept`,
    );
  }
  // 2. Bind the decision to the exact proposal digest the user reviewed.
  if (input.requireDigest && input.targetDigest === undefined) {
    throw invalidDecisionError(
      'an acceptance decision must bind the proposal digest (targetDigest) — acceptance is bound to the reviewed revision',
    );
  }
  if (input.targetDigest !== undefined && input.targetDigest !== proposal.proposalDigest) {
    throw proposalConflictError(
      `acceptance is bound to proposal digest ${input.targetDigest}, but the run's current proposal digest is ${proposal.proposalDigest} — re-review the current proposal`,
    );
  }
  // 3. Analysis-only: the proposal must carry NO file operations. The
  // patch path (applying file operations to the project) is a separate
  // build — refusing BEFORE persistence or state advancement keeps an
  // unapplied patch from ever being "accepted" (F6-1 owns the authorized
  // patch intent + preflight).
  const operations = listProposalOperations(app, proposal.id);
  if (input.patchRequired === true) {
    // F6-1 apply-intent route: a patch-bearing acceptance is authorized
    // HERE only — and only with an actual patch to apply.
    if (operations.length === 0) {
      throw invalidProposalError(
        `run ${String(runId)}'s proposal carries no file operations; an apply intent must bind a patch-bearing proposal (re-run the worker with a concrete plan)`,
      );
    }
  } else if (operations.length > 0) {
    throw invalidProposalError(
      `run ${String(runId)}'s proposal carries ${String(operations.length)} file operation(s); patch application is not implemented yet — only analysis-only proposals can be accepted at this stage`,
    );
  }
  // 4. F5-1 (ADR 0007 outcome-aware gate): ordinary acceptance requires
  // a VERIFIED review whose outcome is `approved`, bound to the CURRENT
  // proposal digest. A legacy unverified review, or a verified
  // changes_requested/rejected review, NEVER authorizes acceptance (the
  // cycle-cap consent path is F5-2's separate explicitly-authorized
  // decision — acceptance without a verified approved review is refused;
  // no partial acceptance path).
  const verifiedReview = findVerifiedApprovedReview(app, proposal.id);
  if (verifiedReview === null) {
    throw unverifiedReviewError(
      `run ${String(runId)} cannot be accepted: acceptance requires a verified review with outcome 'approved' ` +
        `bound to proposal digest ${proposal.proposalDigest} — request a fresh verified review (POST /api/v1/runs/:id/review), ` +
        'or use an existing safe transition (an acceptance rejection starts a new attempt; rejecting the run ends it)',
    );
  }
  return { proposal, verifiedReviewId: verifiedReview.review.id };
}
