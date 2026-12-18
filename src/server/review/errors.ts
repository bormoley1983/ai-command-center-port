/**
 * Typed review errors (F5-1).
 *
 * Follows the WorkspaceError contract (statusCode + user-safe message;
 * the F0 envelope maps 4xx without special cases).
 */
import { WorkspaceError } from '../workspace/errors.js';

export function reviewerInvocationNotFoundError(id: string): WorkspaceError {
  return new WorkspaceError(404, `reviewer invocation ${id} not found`);
}

export function reviewerInvocationConflictError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * The DISPATCH-BRIDGE conflict refusal (F5-3 slice-3 review round 3,
 * finding H1 + round 4, finding I2): the bridge may outlive the
 * idempotency ledger row (a released/reaped claim), so a recovering
 * request must carry the ORIGINAL operation's run + intent. A changed run
 * or intent CONFLICTS — typed 409 — BEFORE any old outcome data is
 * returned or work scheduled (the original local-only constraint is never
 * replaced by a changed request's policy; one run's key never retrieves
 * another run's invocation). The claim-side write raises the same typed
 * refusal when an existing bridge key would be bound to a DIFFERENT
 * invocation: a matching intent identifies the SAME logical operation and
 * must never authorize a new invocation (I2) — the claim refuses, the
 * first association + receipt are preserved, and the route routes the
 * refusal to existing-outcome recovery (or the in-progress result).
 */
export class DispatchBridgeConflictError extends WorkspaceError {
  readonly bridgeConflict = true;
  constructor(reason: string) {
    super(409, reason);
    this.name = 'DispatchBridgeConflictError';
  }
}

export function dispatchBridgeConflictError(reason: string): DispatchBridgeConflictError {
  return new DispatchBridgeConflictError(reason);
}

/**
 * The INVOCATION-CLAIM BARRIER refusal (F5-3 round-2 P2-b, request
 * d1347051): the DISCRIMINATED typed 409 the single-active claim barrier
 * raises BEFORE any provider transmission (an active invocation holds the
 * slot, or a prior invocation's remote outcome is unresolved). It is a
 * subclass of the plain conflict error so every existing `instanceof
 * WorkspaceError` / statusCode-409 path keeps working, while the reviewer
 * retry scheduler's batch guard can tell a PRE-TRANSMISSION barrier refusal
 * (settle the claimed schedule row and continue the batch) apart from ANY
 * other 409 — e.g. one raised AFTER the provider response during local
 * finalization, which is not a pre-transmission conflict and must propagate.
 */
export class ReviewerInvocationBarrierError extends WorkspaceError {
  readonly preTransmissionBarrier = true;
  constructor(reason: string) {
    super(409, reason);
    this.name = 'ReviewerInvocationBarrierError';
  }
}

/**
 * Round-3 P2 (F5-3 review request 97a8997d, verdict on d954ea3): the
 * DISCRIMINATED expected-claim-BINDING refusal. The F5-1 invocation claim
 * raises this when a retry re-dispatch's EXPECTED binding (the schedule's
 * claim-time settings revision + resolved route identity + proposal identity)
 * no longer matches the CURRENT settings/route/candidate read under the
 * claim's OWN write transaction — i.e. the settings or the run candidate
 * drifted between the scheduler's preflight rechecks and the atomic claim.
 *
 * This is a PRE-TRANSMISSION refusal (nothing was transmitted, no invocation
 * was created) and an ORDINARY, FULLY-CLASSIFIED policy rejection during a
 * live pass — NOT the single-active barrier. It is therefore a distinct
 * error KIND so the reviewer retry scheduler's batch guard can handle it by
 * atomically expiring the schedule AND pausing the run if it still owns the
 * outage (the D3 reviewer_outage pause), instead of letting a plain 409
 * escape the guard — which would strand the row `dispatched`, leave the run
 * reviewing with no actionable pause, and skip unrelated due rows. It stays
 * a subclass of the plain conflict error, so every existing
 * `instanceof WorkspaceError` / statusCode-409 path keeps working.
 */
export class ReviewerRetryBindingError extends WorkspaceError {
  /** Discriminator: this 409 is the expected claim-time binding refusal. */
  readonly retryBindingRefusal = true;
  constructor(reason: string) {
    super(409, reason);
    this.name = 'ReviewerRetryBindingError';
  }
}

/**
 * The durable-uncertainty refusal (F5-1 review round 3, P1): an invocation
 * whose LOCAL settlement does not establish that the REMOTE provider stopped
 * processing (local abort/timeout, or an owner process that no longer exists)
 * holds the single-active barrier. Automatic redispatch is blocked until
 * independently supported provider completion/cancellation or a documented,
 * explicitly authorized recovery decision (`abandonUncertainReviewerReview`).
 * The message stays actionable.
 */
export function reviewerUncertainError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * The acceptance-gate refusal: an ordinary acceptance requires a VERIFIED
 * review whose outcome is `approved`, bound to the current proposal digest
 * (ADR 0007 outcome-aware gate). The message stays actionable: re-review
 * the current proposal (a fresh service-owned invocation) or take one of
 * the existing safe transitions.
 */
export function unverifiedReviewError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * Flow-issue input refusal (F5-2): an unknown type (the application-level
 * closed vocabulary) or a malformed request. 400 — it is an input error,
 * not a state conflict.
 */
export function invalidFlowIssueError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

/**
 * Cycle-decision refusal (F5-2): a cap decision that does not meet its
 * preconditions (the run is not at a cycle-cap pause, the decision is
 * bound to a stale proposal digest, the state version is stale, or the
 * explicit-consent path lacks a verified changes_requested review of the
 * current digest). 409 — the decision cannot be applied to this state.
 */
export function cycleDecisionError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * Retry-schedule refusal (F5-3): a retry/fallback schedule operation that
 * does not meet its preconditions (no pending schedule to claim/cancel, a
 * schedule in an unexpected state, or a duplicate pending schedule for the
 * (run, role) single-active invariant). 409 — the operation cannot be
 * applied to this state.
 */
export function retryScheduleError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}
