/**
 * Cycle-cap decisions (F5-2) — the three explicit options at the
 * review-cycle cap (ADR 0008 + plan F5-2 + F5-0 inventory G5).
 *
 * At the cap the run PAUSES (existing `reviewing -> paused` edge,
 * resumeState `awaiting_plan_approval`); a `review.cycle.cap_reached`
 * event marks a marker-carrying pause, and the SHARED cap-pause
 * classification (P1-1) binds the decision surface to the ACTIVE pause:
 * the latest marker must bind to the current proposal/review, the latest
 * proposal must still be eligible, and the budget must actually be
 * exhausted — a historical marker, a reviewer-rejected pause or an
 * exhausted-by-narrative-only pause never authorizes a decision. Genuine
 * pre-v18 cap pauses (which predate the marker) qualify through the
 * structural checks. Exactly three options exist, each persisted as an
 * explicit digest-bound decision (`run_decisions`, kind `cycle`):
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
import { getOpenFlowIssue, ensureOpenFlowIssue, type FlowIssueRecord } from './flow-issues.js';
import { findVerifiedChangesRequestedReview } from './invocations.js';
import { cycleDecisionError } from './errors.js';
import { isTerminalRunState } from '../runs/lifecycle.js';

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

/** The latest cycle-cap marker for a run (payload binding), if any. */
interface CapMarker {
  proposalId?: string;
  reviewId?: number;
  /**
   * The run state version the marker's pause transition produced (P2-D):
   * the marker binds to the ACTUAL pause, not just the proposal/review.
   */
  pausedAtVersion?: number;
}

function latestCapMarker(app: AppDatabase, runId: number): CapMarker | undefined {
  const row = app
    .statement<{ payload: string }>(
      "SELECT payload FROM events WHERE run_id = ? AND type = 'review.cycle.cap_reached' ORDER BY seq DESC LIMIT 1",
    )
    .get(runId);
  if (row === undefined) {
    return undefined;
  }
  const payload = safeJsonParse<Record<string, unknown>>(row.payload);
  if (payload === null) {
    // A malformed marker binds to nothing (it excludes via the mismatch
    // checks below — fail closed).
    return {};
  }
  return {
    ...(typeof payload.proposalId === 'string' ? { proposalId: payload.proposalId } : {}),
    ...(typeof payload.reviewId === 'number' ? { reviewId: payload.reviewId } : {}),
    ...(typeof payload.pausedAtVersion === 'number'
      ? { pausedAtVersion: payload.pausedAtVersion }
      : {}),
  };
}

/**
 * Positive evidence of a LEGACY cap transition bound to the CURRENT pause
 * (P2-D + review round 3 P2-1): a genuine pre-marker cap pause predates
 * the `review.cycle.cap_reached` marker, but its pause transition is
 * durably recorded — a `run.transitioned` event into `paused` with the
 * genuine legacy cap shape:
 *
 * - `from = 'reviewing'` (the cap pause follows the review),
 * - `resumeState = 'awaiting_plan_approval'` (the cap resume surface),
 * - `stateVersion` EQUALS the run's CURRENT pause version (the transition
 *   that PRODUCED the current pause — an earlier pause's cap event never
 *   authorizes the current one, even when the budget is exhausted),
 * - a reason that STARTS WITH the recognized cap-exhaustion phrase (the
 *   F4-era and current dispatch cap reasons both begin with "review-cycle
 *   budget exhausted") — a PREFIX match, not a substring: text that merely
 *   MENTIONS the phrase mid-sentence does not qualify.
 *
 * An exhausted pause WITHOUT such current-pause evidence (a narrative
 * exhaustion alone, or only an EARLIER pause's cap event) never
 * authorizes a decision.
 */
function hasLegacyCapTransitionEvidence(
  app: AppDatabase,
  runId: number,
  pauseVersion: number,
): boolean {
  return (
    app
      .statement<{ one: number }>(
        `SELECT 1 AS one FROM events
         WHERE run_id = ? AND type = 'run.transitioned'
           AND json_extract(payload, '$.to') = 'paused'
           AND json_extract(payload, '$.from') = 'reviewing'
           AND json_extract(payload, '$.resumeState') = 'awaiting_plan_approval'
           AND json_extract(payload, '$.stateVersion') = ?
           AND json_extract(payload, '$.reason') LIKE 'review-cycle budget exhausted%'
         LIMIT 1`,
      )
      .get(runId, pauseVersion) !== undefined
  );
}

/**
 * The SHARED cap-pause classification (review round 1 P1-1 + round 3
 * P2-1): ONE predicate for the confirmation (GET) and the mutation
 * (POST), so a historical marker or an earlier pause's evidence can never
 * authorize a decision on a later pause. A pause qualifies when:
 *
 * - the run is paused at the plan-approval resume surface;
 * - the run's LATEST proposal exists and is still ELIGIBLE
 *   (`under_review`/`changes_requested`) — a rejected, superseded or
 *   accepted proposal never authorizes a decision (a reviewer-rejected
 *   pause after a continuation is exactly the P1-1 scenario);
 * - the run-level budget is actually exhausted (`consumed >= effective`);
 * - the CURRENT pause carries positive cap provenance: EITHER a
 *   `review.cycle.cap_reached` marker bound to the active pause (the
 *   current proposal, the pause transition's actual state version, and —
 *   when present — the current proposal's latest review), OR legacy
 *   cap-transition evidence bound to the current pause version (a genuine
 *   pre-marker cap pause: a `reviewing -> paused` transition with the
 *   cap resume surface + a recognized cap-exhaustion reason at the
 *   CURRENT pause version). A marker or legacy event from an EARLIER
 *   pause never authorizes; a narrative exhaustion alone never does.
 */
function classifyCapPause(
  app: AppDatabase,
  runId: number,
): {
  qualifies: boolean;
  reason?: string;
  proposal?: ProposalRecord;
  consumed?: number;
  effectiveBudget?: number;
} {
  const run = getRun(app, runId);
  if (run === undefined) {
    return { qualifies: false, reason: `run ${String(runId)} not found` };
  }
  if (run.state !== 'paused') {
    return {
      qualifies: false,
      reason: `the run is ${run.state}, not paused — cycle-cap options exist only at the cap pause`,
    };
  }
  if (run.resumeState !== 'awaiting_plan_approval') {
    return {
      qualifies: false,
      reason: 'the pause does not resume at the plan-approval surface — not a cycle-cap pause',
    };
  }
  const proposals = listProposals(app, { runId });
  const proposal = proposals[proposals.length - 1];
  if (proposal === undefined) {
    return { qualifies: false, reason: 'the run has no proposal to decide on' };
  }
  if (proposal.status !== 'under_review' && proposal.status !== 'changes_requested') {
    return {
      qualifies: false,
      reason:
        `the run's latest proposal is ${proposal.status} — not eligible for a cycle decision ` +
        '(a reviewer-rejected or superseded proposal never authorizes one)',
    };
  }
  const consumed = runCycleCount(app, runId);
  const effectiveBudget = REVIEW_CYCLE_LIMIT + run.cycleExtension;
  if (consumed < effectiveBudget) {
    return {
      qualifies: false,
      reason:
        `the review-cycle budget is not exhausted (consumed ${String(consumed)} of ` +
        `${String(effectiveBudget)}) — not a cycle-cap pause`,
    };
  }
  // Positive cap provenance for the CURRENT pause (P2-D + review round 3
  // P2-1): EITHER a cap marker bound to the active pause (the current
  // proposal, the pause transition's actual state version, and — when
  // present — the current proposal's latest review), OR legacy
  // cap-transition evidence bound to the CURRENT pause version (a genuine
  // pre-marker cap pause). A marker that binds to an EARLIER
  // proposal/pause/review never authorizes, and a legacy event from an
  // EARLIER pause never authorizes — the current pause must carry its own
  // positive evidence.
  const marker = latestCapMarker(app, runId);
  const legacyProven = hasLegacyCapTransitionEvidence(app, runId, run.stateVersion);
  let markerBindsCurrentPause = false;
  if (marker !== undefined) {
    const latestReview = listReviews(app, proposal.id).at(-1);
    markerBindsCurrentPause =
      marker.proposalId === proposal.id &&
      marker.pausedAtVersion === run.stateVersion &&
      (marker.reviewId === undefined || marker.reviewId === latestReview?.id);
  }
  if (!markerBindsCurrentPause && !legacyProven) {
    if (marker !== undefined) {
      // A marker exists but binds to an EARLIER pause/proposal/review —
      // and the current pause carries no legacy cap evidence either.
      return {
        qualifies: false,
        reason:
          'the latest review.cycle.cap_reached marker binds to an EARLIER proposal/pause/review — ' +
          'a historical marker never authorizes a decision on a later pause, and the current pause ' +
          'carries no legacy cap-transition evidence either',
      };
    }
    // No marker and no current-pause legacy cap evidence (P2-D): a
    // narrative exhaustion alone never authorizes.
    return {
      qualifies: false,
      reason:
        'the exhausted pause carries no cycle-cap provenance — neither a review.cycle.cap_reached ' +
        'marker bound to this pause nor a legacy cap-exhausted transition bound to this pause is ' +
        'recorded (a narrative exhaustion alone never authorizes a decision)',
    };
  }
  return { qualifies: true, proposal, consumed, effectiveBudget };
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
  /**
   * The run's state version AT THIS CONFIRMATION (P2-2): the decision
   * surface binds consent and the mutation to the confirmation's own
   * version — a refreshed confirmation for a different pause carries a
   * different version, which invalidates an older consent.
   */
  runStateVersion?: number;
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

/** The cycle-cap options for a run (confirmation content; never throws for state). */
export function getCycleCapOptions(app: AppDatabase, runId: number): CycleCapOptions {
  const run = getRun(app, runId);
  // The SAME shared classification gates the confirmation and the
  // mutation (P1-1) — a historical marker or an ineligible proposal
  // never reaches the confirmation surface either.
  const classification = classifyCapPause(app, runId);
  if (!classification.qualifies || run === undefined) {
    return {
      available: false,
      ...(classification.reason === undefined ? {} : { reason: classification.reason }),
      ...(run === undefined ? {} : { runId, runState: run.state }),
    };
  }
  const proposal = classification.proposal;
  if (proposal === undefined) {
    return { available: false, reason: 'the cap pause lost its proposal — not a cycle-cap pause' };
  }
  const reviewRow = listReviews(app, proposal.id).at(-1);
  const checks = listChecks(app, proposal.id);
  return {
    available: true,
    runId,
    runState: run.state,
    // P2-2: the confirmation carries ITS OWN run version — consent and
    // the mutation bind to this confirmation, never to a later refresh.
    runStateVersion: run.stateVersion,
    proposal: {
      id: proposal.id,
      status: proposal.status,
      proposalDigest: proposal.proposalDigest,
    },
    consumed: classification.consumed,
    baseBudget: REVIEW_CYCLE_LIMIT,
    cycleExtension: run.cycleExtension,
    effectiveBudget: classification.effectiveBudget,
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
 * belongs to the CURRENT proposal ONLY (no scope escalation); the
 * relevant bounded diff travels with the fix-cycle diff route
 * (workspace/fix-diff.ts — review round 1 P2-3).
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
 * The eligible ACTIVE correction states (P2-C): the fix-cycle delivery
 * (the run-detail `fixCycle` findings AND the private diff route — the
 * shared gate) is available only while the run's correction loop can
 * still proceed, i.e. the run has NOT reached a terminal outcome. A
 * terminal run (cancelled/accepted/rejected/failed) keeps its
 * proposal/review records but no longer delivers private content (the
 * review-round-1 cancellation scenario).
 */
export function isFixCycleActive(run: RunRecord): boolean {
  return !isTerminalRunState(run.state);
}

/**
 * The run's fix-cycle delivery context, or undefined when no fix cycle is
 * pending (the run's latest proposal carries no verified changes_requested
 * review) OR the run's correction loop has ended (a terminal run — P2-C).
 * The run detail route exposes it additively; the session guard is the
 * permitted route; the diff route shares this gate.
 */
export function getFixCycleContext(app: AppDatabase, runId: number): FixCycleContext | undefined {
  const run = getRun(app, runId);
  // P2-C: a terminal run's correction has ended — no delivery, even though
  // its proposal/review records remain.
  if (run === undefined || !isFixCycleActive(run)) {
    return undefined;
  }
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
    effectiveBudget: REVIEW_CYCLE_LIMIT + run.cycleExtension,
  };
}

/**
 * True when the run is paused at an ACTIVE cycle-cap pause (the shared
 * P1-1 classification). The resume gate (P2-1) and the run detail use
 * it: a cap pause exits ONLY through a counted, digest-bound cycle
 * decision — never through the generic resume. Exported for the route
 * tests' direct classification coverage.
 */
export function isCycleCapPause(app: AppDatabase, runId: number): boolean {
  return classifyCapPause(app, runId).qualifies;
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
    // --- Gates (D4 + review round 1 P1-1): every precondition through the
    // SHARED cap-pause classification (the same predicate that gates the
    // confirmation), fail closed, nothing recorded. ---
    const classification = classifyCapPause(app, runId);
    if (!classification.qualifies || classification.proposal === undefined) {
      throw cycleDecisionError(
        `cycle decisions apply only to an active cycle-cap pause — ` +
          `${classification.reason ?? 'the pause does not qualify'}`,
      );
    }
    const proposal = classification.proposal;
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
      // P1-2: CHARGE the extension for the correction the continuation
      // starts — exactly ONE worker revision per +1. The unit is charged
      // to the run-level consumed total NOW (the current proposal's
      // cycle counter), so the next changes_requested finds the budget
      // exhausted and PAUSES instead of silently starting a second
      // correction. The extended cycle's flow issue is ensured open in
      // the SAME transaction (a continuation is always an extended
      // cycle: the budget was exhausted at or above the ordinary limit).
      app
        .statement(
          'UPDATE proposals SET cycle_count = cycle_count + 1, updated_at = ? WHERE id = ?',
        )
        .run(resumed.updatedAt, proposal.id);
      ensureOpenFlowIssue(
        app,
        {
          runId,
          type: 'extended_review_cycle',
          proposalId: proposal.id,
          reason: `cycle continuation charged (bounded extension +1, bound to proposal digest ${input.targetDigest})`,
        },
        deps,
      );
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
