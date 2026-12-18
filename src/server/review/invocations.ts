/**
 * F5-1 reviewer invocation store (slice F5-1a) — the service-owned
 * invocation lifecycle + the DERIVED verification invariants.
 *
 * ADR 0007 + reviewer JOB_DONE conditions:
 * - G2: database-enforced single active dispatch (the v15 partial unique
 *   index on run_id WHERE status='dispatched' is the enforcement; the
 *   store pre-check converts races into typed conflicts). Terminal
 *   transitions are atomic and only valid FROM 'dispatched' — a terminal
 *   invocation is final; a late response NEVER revives a cancelled one.
 * - G8/Q5: the reviews.verified_invocation_id link is REPRESENTATION
 *   ONLY. Verification is derived: a verified review requires the full
 *   invariant set — a COMPLETED invocation, the review/result association,
 *   matching run, plan revision, proposal identity and CURRENT digest,
 *   the outcome, and a non-null result. A non-null FK alone NEVER
 *   confers verification. The link is written only by
 *   recordVerifiedReview (the service-owned completion path); legacy
 *   rows stay NULL and visibly unverified.
 * - G1: the claim validates the identity bundle together (run exists,
 *   proposal belongs to the run, plan revision + digest match the
 *   proposal) — a mismatch leaves no claim behind (atomic).
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent, type EventRecord } from '../board/events.js';
import { getRun } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import type { InvocationUsage } from '../provider/usage.js';
import { recordDispatchBridgeClaim, type DispatchBridgeContext } from './dispatch-bridge.js';
import { getRetrySchedule, linkRetryScheduleInvocation } from './retry-schedule.js';
import {
  getProposal,
  getReview,
  listProposals,
  recordReview,
  type ProposalRecord,
  type ReviewOutcome,
  type ReviewRecord,
} from '../proposals/store.js';
import {
  findModelRoute,
  loadProviderSettings,
  resolveModelRouteForRole,
  type ProviderRole,
} from '../provider/settings.js';
import {
  ReviewerInvocationBarrierError,
  ReviewerRetryBindingError,
  reviewerInvocationConflictError,
  reviewerInvocationNotFoundError,
} from './errors.js';

/** The invocation lifecycle. NON-terminal statuses: 'dispatched' (the flow
 *  owns the claim), 'cancelling' (a cancellation was requested; the remote
 *  outcome is not yet confirmed) and 'uncertain' (the LOCAL call settled —
 *  abort/timeout/network — WITHOUT an observed HTTP response, so the remote
 *  provider may still be processing; the barrier holds until independently
 *  supported provider completion/cancellation or a documented, explicitly
 *  authorized recovery decision — F5-1 review round 3, P1; the v17
 *  single-active index covers ALL THREE). Every other status is TERMINAL —
 *  a terminal invocation is final; a late response NEVER revives a cancelled
 *  one and never advances the run. */
export type ReviewerInvocationStatus =
  'dispatched' | 'cancelling' | 'uncertain' | 'completed' | 'failed' | 'cancelled' | 'abandoned';

export interface ReviewerInvocationRecord {
  id: string;
  runId: number;
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
  role: string;
  routeAlias: string;
  routeModel: string;
  routeClassification: string;
  operatorConfirmedLocal: boolean;
  settingsRevision: number;
  probeEvidence: string | null;
  status: ReviewerInvocationStatus;
  failureCode: string | null;
  failureReason: string | null;
  result: string | null;
  dispatchedAt: string;
  terminalAt: string | null;
  serviceInstance: string;
}

export interface ReviewerInvocationDeps {
  /** Who performs the mutation (recorded on events). */
  actor: string;
  /** Injectable clock (tests). */
  now?: () => Date;
}

export interface ClaimReviewerInvocationInput {
  runId: number;
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
  /** 'reviewer' in F5-1 (the column keeps the role explicit). */
  role: string;
  routeAlias: string;
  routeModel: string;
  routeClassification: string;
  operatorConfirmedLocal: boolean;
  settingsRevision: number;
  serviceInstance: string;
  /**
   * F5-3 slice-3 review round 2 (finding G2) + round 3 (finding H1): the
   * review route's dispatch bridge context. Recorded ATOMICALLY with this
   * claim (the review dispatch bridge): the key -> invocation association
   * + the ORIGINAL operation intent (hash + local-only). Wherever the
   * bridge outlives the ledger row (a released/reaped claim), the
   * association + intent let a re-apply recover the exact recorded
   * outcome — and the intent + run validation refuse a changed request
   * (never scheduling work under a new policy, never retrieving another
   * run's invocation). Absent for every non-route claim (the scheduler's
   * re-dispatches, manual invocations).
   */
  dispatchBridge?: DispatchBridgeContext;
  /**
   * F5-3 slice 3 (route-targeted fallback): the claim binds this EXPLICIT
   * target route (the fallback schedule's recorded alternative) instead of
   * the role-resolved route. The expected-binding validation below checks
   * the TARGET against the CURRENT settings under this same write
   * transaction (still configured + identity unchanged) — never the
   * role-resolved default route (which would refuse every legitimate
   * fallback). Absent for role-route claims (manual dispatch + same-route
   * retry).
   */
  targetRouteAlias?: string;
  /**
   * Round-2 P1 (request d1347051): the retry re-dispatch's EXPECTED binding
   * — the schedule's claim-time settings revision, resolved reviewer route
   * identity and proposal identity. The claim validates these against the
   * CURRENT settings/route/candidate under THIS SAME write transaction
   * (read under the transaction's write lock, so a second-connection
   * settings/candidate save that committed after the scheduler's recheck
   * cannot slip the retry onto a changed destination — the TOCTOU gap). A
   * mismatch is a typed conflict and leaves NO claim behind. Absent for a
   * manual dispatch (no expected binding — the dispatch targets the current
   * route/candidate by design).
   */
  expectedBinding?: {
    settingsRevision: number;
    routeAlias: string;
    proposalId: string;
    proposalDigest: string;
    planRevisionId: number;
  };
  /**
   * Round-1 K2 (request 83fdd5e4): the retry schedule row this claim is the
   * retry attempt FOR. Recorded ATOMICALLY with the claim (the schedule ->
   * retry-invocation link, migration v25) so the recovery checkpoint
   * reconciles a stranded `dispatched` schedule row to the EXACT retry
   * invocation — terminal evidence + unresolved barrier ownership — instead
   * of the run's current non-terminal invocation (which a different manual
   * invocation could occupy, and which is absent when the retry already
   * committed a terminal outcome). Absent for a manual dispatch / a
   * non-schedule dispatch; NULL stays NULL for legacy rows.
   */
  retryScheduleId?: number;
}

interface InvocationRow {
  id: string;
  run_id: number;
  proposal_id: string;
  proposal_digest: string;
  plan_revision_id: number;
  role: string;
  route_alias: string;
  route_model: string;
  route_classification: string;
  operator_confirmed_local: number;
  settings_revision: number;
  probe_evidence: string | null;
  status: string;
  failure_code: string | null;
  failure_reason: string | null;
  result: string | null;
  dispatched_at: string;
  terminal_at: string | null;
  service_instance: string;
}

const INVOCATION_COLUMNS = `id, run_id, proposal_id, proposal_digest, plan_revision_id, role,
  route_alias, route_model, route_classification, operator_confirmed_local, settings_revision,
  probe_evidence, status, failure_code, failure_reason, result, dispatched_at, terminal_at,
  service_instance`;

function toInvocation(row: InvocationRow): ReviewerInvocationRecord {
  return {
    id: row.id,
    runId: row.run_id,
    proposalId: row.proposal_id,
    proposalDigest: row.proposal_digest,
    planRevisionId: row.plan_revision_id,
    role: row.role,
    routeAlias: row.route_alias,
    routeModel: row.route_model,
    routeClassification: row.route_classification,
    operatorConfirmedLocal: row.operator_confirmed_local === 1,
    settingsRevision: row.settings_revision,
    probeEvidence: row.probe_evidence,
    status: row.status as ReviewerInvocationStatus,
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    result: row.result,
    dispatchedAt: row.dispatched_at,
    terminalAt: row.terminal_at,
    serviceInstance: row.service_instance,
  };
}

function requireInvocation(app: AppDatabase, id: string): InvocationRow {
  const row = app
    .statement<InvocationRow>(`SELECT ${INVOCATION_COLUMNS} FROM reviewer_invocations WHERE id = ?`)
    .get(id);
  if (row === undefined) {
    throw reviewerInvocationNotFoundError(id);
  }
  return row;
}

/** The event id of an invocation's dispatched event (causation anchor),
 *  or undefined when the history does not carry it (pre-F5-1 corruption
 *  is not invented — G7). */
function dispatchedEventId(app: AppDatabase, invocationId: string): string | undefined {
  const row = app
    .statement<{ event_id: string }>(
      "SELECT event_id FROM events WHERE type = 'review.invocation.dispatched' AND json_extract(payload, '$.invocationId') = ? ORDER BY seq DESC LIMIT 1",
    )
    .get(invocationId);
  return row?.event_id;
}

/**
 * Claim the run's single active reviewer invocation for one candidate.
 * Atomic: the identity bundle (G1) is validated inside the write
 * transaction; a refusal leaves NO claim behind. The dispatched event is
 * written in the SAME transaction (atomic state+event write).
 */
function claimInternal(
  app: AppDatabase,
  input: ClaimReviewerInvocationInput,
  deps: ReviewerInvocationDeps,
): { invocation: ReviewerInvocationRecord; event: EventRecord } {
  return withWriteTransaction(app, () => {
    const run = getRun(app, input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    const proposal: ProposalRecord = getProposal(app, input.proposalId);
    if (proposal.runId !== input.runId) {
      throw reviewerInvocationConflictError(
        `proposal ${input.proposalId} belongs to run ${String(proposal.runId)}, not run ${String(input.runId)}`,
      );
    }
    if (proposal.planRevisionId !== input.planRevisionId) {
      throw reviewerInvocationConflictError(
        `proposal ${input.proposalId} is bound to plan revision ${String(proposal.planRevisionId)}, not ${String(input.planRevisionId)}`,
      );
    }
    if (proposal.proposalDigest !== input.proposalDigest) {
      throw reviewerInvocationConflictError(
        `proposal ${input.proposalId} digest mismatch: claimed ${input.proposalDigest}, current ${proposal.proposalDigest}`,
      );
    }
    // Round-2 P1 (request d1347051) + Round-3 P2 (request 97a8997d):
    // validate the retry re-dispatch's EXPECTED binding against the CURRENT
    // settings/route/candidate under THIS SAME write transaction — the reads
    // below run under the transaction's write lock, so a second-connection
    // settings/candidate save that committed after the scheduler's recheck
    // cannot slip the retry onto a changed destination (the TOCTOU gap). A
    // mismatch is the DISCRIMINATED ReviewerRetryBindingError (round-3 P2) —
    // an ordinary pre-transmission policy refusal the retry scheduler's batch
    // guard settles AND pauses actionably, never a plain 409 that escapes the
    // guard and strands the row. It leaves NO claim behind (nothing is
    // transmitted).
    if (input.expectedBinding !== undefined) {
      const expected = input.expectedBinding;
      const currentSettings = loadProviderSettings(app);
      if (currentSettings === null) {
        throw new ReviewerRetryBindingError(
          `the provider settings were removed before the retry claim — the expected binding (revision ${String(expected.settingsRevision)}, route ${expected.routeAlias}) can no longer be honoured`,
        );
      }
      if (currentSettings.revision !== expected.settingsRevision) {
        throw new ReviewerRetryBindingError(
          `the provider settings drifted before the retry claim (expected revision ${String(expected.settingsRevision)}, current ${String(currentSettings.revision)}) — the retry is refused, never re-targeted onto changed settings`,
        );
      }
      if (input.targetRouteAlias !== undefined) {
        // F5-3 slice 3 (route-targeted fallback): the claim binds the
        // schedule's recorded TARGET route — validate the expected binding
        // and the target against the CURRENT settings under THIS write
        // transaction (the role-resolved default route is irrelevant here;
        // checking it would refuse every legitimate fallback).
        if (expected.routeAlias !== input.targetRouteAlias) {
          throw new ReviewerRetryBindingError(
            `the expected binding (route ${expected.routeAlias}) does not name the targeted fallback route (${input.targetRouteAlias}) — the claim's target and the expected binding must agree`,
          );
        }
        const target = findModelRoute(currentSettings, input.targetRouteAlias);
        if (target === undefined) {
          throw new ReviewerRetryBindingError(
            `the targeted fallback route (${input.targetRouteAlias}) is no longer a configured alias under the current settings — the fallback is refused, never re-targeted onto another route`,
          );
        }
        if (
          target.classification !== input.routeClassification ||
          target.operatorConfirmedLocal !== input.operatorConfirmedLocal
        ) {
          // Same-revision hand-edited drift: the target's CURRENT identity
          // (under the write lock) must match the claimed one — never claim
          // onto a changed destination.
          throw new ReviewerRetryBindingError(
            `the targeted fallback route drifted before the retry claim (alias ${input.targetRouteAlias}: classified ${target.classification}/operator-confirmed ${String(target.operatorConfirmedLocal)}, claimed ${input.routeClassification}/${String(input.operatorConfirmedLocal)}) — the retry is refused, never claimed onto a changed destination`,
          );
        }
      } else {
        let currentRoute: { alias: string };
        try {
          // The claim's role is the reviewer role (F5-1 reviewer dispatch);
          // the expected binding is the reviewer route binding.
          currentRoute = resolveModelRouteForRole(currentSettings, input.role as ProviderRole);
        } catch (error) {
          throw new ReviewerRetryBindingError(
            `the reviewer route no longer resolves under the current settings before the retry claim (expected ${expected.routeAlias}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (currentRoute.alias !== expected.routeAlias) {
          throw new ReviewerRetryBindingError(
            `the reviewer route changed before the retry claim (expected ${expected.routeAlias}, current ${currentRoute.alias}) — the retry is refused, never re-targeted onto a changed destination`,
          );
        }
      }
      const currentProposals = listProposals(app, { runId: input.runId });
      const currentCandidate = currentProposals[currentProposals.length - 1];
      if (
        currentCandidate?.id !== expected.proposalId ||
        currentCandidate?.proposalDigest !== expected.proposalDigest ||
        currentCandidate?.planRevisionId !== expected.planRevisionId
      ) {
        throw new ReviewerRetryBindingError(
          `the run candidate moved on before the retry claim (expected proposal ${expected.proposalId}) — the stale retry is refused, never re-targeted onto a new proposal`,
        );
      }
    }
    // Round-8 P2 (finding 2 — the pre-claim cancellation gap): a RETRY claim
    // (retryScheduleId) validates the LIVE RUN + the CLAIMED, UNLINKED
    // schedule under THIS SAME write transaction. A public cancellation on a
    // second connection that lands AFTER the scheduler's preflight but BEFORE
    // this atomic claim cancels the schedule (+ transitions the run) — without
    // this check the claim would commit a fresh invocation and the link would
    // attach it to the CANCELLED schedule (the pre-send gate stops the proposal
    // transmission, but a new invocation + provider probe could already occur).
    // The refusal is the DISCRIMINATED ReviewerRetryBindingError the batch
    // guard resolves as a per-row terminal outcome (a cancelled row is preserved
    // terminal; the batch continues). It leaves NO claim behind.
    if (input.retryScheduleId !== undefined) {
      const schedule = getRetrySchedule(app, input.retryScheduleId);
      if (schedule === undefined) {
        throw new ReviewerRetryBindingError(
          `the retry schedule ${String(input.retryScheduleId)} is gone before the retry claim — the attempt is refused, never claimed onto a missing schedule`,
        );
      }
      if (schedule.status !== 'dispatched' || schedule.retryInvocationId !== null) {
        throw new ReviewerRetryBindingError(
          `the retry schedule ${String(input.retryScheduleId)} is ${schedule.status} (linked: ${String(schedule.retryInvocationId !== null)}), not a claimed-unlinked schedule — a concurrent cancellation or settlement won the race; the attempt is refused, never attached to a settled schedule`,
        );
      }
      if (run.state !== 'reviewing') {
        throw new ReviewerRetryBindingError(
          `the run is ${run.state}, not reviewing, before the retry claim — the run left the review (cancellation / pause); the attempt is refused, never claimed onto a moved-on run`,
        );
      }
    }
    const active = getActiveReviewerInvocation(app, input.runId);
    if (active !== undefined) {
      // Round-2 P2-b: the DISCRIMINATED single-active-barrier refusal —
      // PRE-transmission (nothing was sent), so the retry scheduler's batch
      // guard can settle the claimed row and continue the batch.
      throw new ReviewerInvocationBarrierError(
        `run ${String(input.runId)} already has an active reviewer invocation (${active.id}) — ` +
          'one active invocation per role: wait for it, cancel it, or re-dispatch after it completes',
      );
    }
    // Round 3 (P1): a NON-terminal invocation ('cancelling' or 'uncertain')
    // holds the single-active barrier — a LOCAL abort/timeout does not
    // establish that the REMOTE provider stopped processing, so the slot
    // frees only when remote uncertainty ends (a late response observed ->
    // terminal settlement, or a documented authorized abandonment decision).
    // The v17 unique index enforces this at the database level; this
    // pre-check makes the refusal actionable.
    const settling = getNonTerminalReviewerInvocation(app, input.runId);
    if (settling !== undefined) {
      // Round-2 P2-b: the DISCRIMINATED single-active-barrier refusal (an
      // unresolved remote outcome holds the slot) — PRE-transmission.
      throw new ReviewerInvocationBarrierError(
        `run ${String(input.runId)} has a reviewer invocation whose remote outcome is unresolved (${settling.id}, status ${settling.status}) — ` +
          'the single-active barrier holds until the previous external call is confirmed settled or a documented, explicitly authorized ' +
          'recovery decision (review abandon) terminalizes it',
      );
    }
    const now = (deps.now?.() ?? new Date()).toISOString();
    const id = randomUUID();
    try {
      app
        .statement(
          `INSERT INTO reviewer_invocations
             (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias,
              route_model, route_classification, operator_confirmed_local, settings_revision,
              probe_evidence, status, failure_code, failure_reason, result, dispatched_at,
              terminal_at, service_instance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'dispatched', NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          id,
          input.runId,
          input.proposalId,
          input.proposalDigest,
          input.planRevisionId,
          input.role,
          input.routeAlias,
          input.routeModel,
          input.routeClassification,
          input.operatorConfirmedLocal ? 1 : 0,
          input.settingsRevision,
          now,
          input.serviceInstance,
        );
    } catch (error) {
      // The partial unique index is the database-level single-active
      // enforcement; a race that slips past the pre-check surfaces here
      // and becomes the same typed conflict.
      if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
        // Round-2 P2-b: the database-level single-active enforcement — the
        // same DISCRIMINATED pre-transmission barrier refusal.
        throw new ReviewerInvocationBarrierError(
          `run ${String(input.runId)} already has an active reviewer invocation — ` +
            'one active invocation per role',
        );
      }
      throw error;
    }
    // F5-3 slice-3 review round 2 (finding G2) + round 3 (finding H1):
    // the review route's dispatch carries its bridge context — record the
    // key -> invocation association + the ORIGINAL operation intent
    // ATOMICALLY with this claim, so a stale-claim reap + re-apply
    // recovers the exact recorded outcome across the
    // ledger-finalization boundary (never a second proposal-bearing send
    // for the same key), and a changed request CONFLICTS instead of
    // scheduling under a new policy or another run's invocation.
    if (input.dispatchBridge !== undefined) {
      recordDispatchBridgeClaim(app, {
        idempotencyKey: input.dispatchBridge.idempotencyKey,
        runId: input.runId,
        invocationId: id,
        intentHash: input.dispatchBridge.intentHash,
        localOnly: input.dispatchBridge.localOnly,
        createdAt: now,
      });
    }
    // Round-1 K2 (request 83fdd5e4): record the schedule->retry-invocation
    // link ATOMICALLY with this claim (the SAME write transaction — the link
    // helper's withWriteTransaction nesting joins it). A retry's stranded
    // `dispatched` schedule row therefore always identifies its EXACT retry
    // invocation for recovery (terminal evidence + unresolved barrier
    // ownership) — never the run's current non-terminal invocation (which a
    // different manual invocation could occupy, and which is absent when the
    // retry already committed a terminal outcome before the settlement).
    if (input.retryScheduleId !== undefined) {
      linkRetryScheduleInvocation(app, input.retryScheduleId, id, now);
    }
    const event = appendEvent(
      app,
      {
        type: 'review.invocation.dispatched',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          invocationId: id,
          runId: input.runId,
          proposalId: input.proposalId,
          proposalDigest: input.proposalDigest,
          planRevisionId: input.planRevisionId,
          routeAlias: input.routeAlias,
          routeModel: input.routeModel,
          role: input.role,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return { invocation: toInvocation(requireInvocation(app, id)), event };
  });
}

/** Claim the run's single active reviewer invocation (record-only shape). */
export function claimReviewerInvocation(
  app: AppDatabase,
  input: ClaimReviewerInvocationInput,
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return claimInternal(app, input, deps).invocation;
}

/**
 * Claim + return the dispatched event in one shot (dispatch.ts needs the
 * event identity for the causation chain; the public claim stays the
 * record-only shape). Both come from the SAME atomic claim transaction.
 */
export function claimReviewerInvocationWithEvent(
  app: AppDatabase,
  input: ClaimReviewerInvocationInput,
  deps: ReviewerInvocationDeps,
): { invocation: ReviewerInvocationRecord; event: EventRecord } {
  return claimInternal(app, input, deps);
}

/**
 * Complete an invocation with the validated structured result. Only from
 * 'dispatched'; terminal invocations are final (no revival). The
 * completion EVENT is emitted by the orchestrator inside the finalize
 * transaction (it carries the review id + outcome); this primitive keeps
 * the state transition atomic with the result.
 */
/**
 * Persist the VALIDATED usage verdict of an OBSERVED role response whose
 * review result was REFUSED (F5-4 slice 7 round-2 P2: the invocation
 * consumed the reported tokens/cost even when the reviewer JSON or
 * evidence failed validation, a claim lapsed mid-call, or the run left
 * `reviewing` — the usage evidence must survive the refusal). Idempotent
 * (INSERT OR IGNORE on the invocation PK) and STATE-FREE: it never
 * touches the invocation row, so the failure, cancellation and
 * uncertainty rules are unchanged.
 */
export function persistObservedUsage(
  app: AppDatabase,
  invocationId: string,
  usage: { status: 'recorded' | 'missing' | 'invalid'; usage: InvocationUsage | null },
  deps: ReviewerInvocationDeps,
): void {
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT OR IGNORE INTO invocation_usage
           (invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invocationId,
        usage.status,
        usage.usage?.promptTokens ?? null,
        usage.usage?.completionTokens ?? null,
        usage.usage?.totalTokens ?? null,
        usage.usage?.cost ?? null,
        usage.usage?.currency ?? null,
        (deps.now?.() ?? new Date()).toISOString(),
      );
  });
}

export function completeReviewerInvocation(
  app: AppDatabase,
  invocationId: string,
  input: {
    result: string;
    probeEvidence?: string;
    /**
     * The role call's VALIDATED usage verdict (provider/usage.ts validated
     * BEFORE recording), persisted atomically with the completion
     * (F5-4 slice 7 review round 1, P2: M0-10's cost/token metrics need
     * durable per-invocation usage). Omitted for legacy callers — the
     * metrics adapter reads the absence as `missing` (unknown, never
     * zero-as-fact). Invalid usage is recorded AS the invalid verdict
     * (fields stay null — invalid evidence is never stored as data).
     */
    usage?: { status: 'recorded' | 'missing' | 'invalid'; usage: InvocationUsage | null };
  },
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'dispatched') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not dispatched — ` +
          'a terminal invocation is final (a late response never revives it)',
      );
    }
    const now = (deps.now?.() ?? new Date()).toISOString();
    app
      .statement(
        'UPDATE reviewer_invocations SET status = ?, result = ?, probe_evidence = ?, terminal_at = ? WHERE id = ?',
      )
      .run('completed', input.result, input.probeEvidence ?? row.probe_evidence, now, invocationId);
    if (input.usage !== undefined) {
      app
        .statement(
          `INSERT INTO invocation_usage
             (invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          invocationId,
          input.usage.status,
          input.usage.usage?.promptTokens ?? null,
          input.usage.usage?.completionTokens ?? null,
          input.usage.usage?.totalTokens ?? null,
          input.usage.usage?.cost ?? null,
          input.usage.usage?.currency ?? null,
          now,
        );
    }
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/** Fail an invocation with a typed code + reason (recorded denial /
 *  provider error / invalid output). Only from 'dispatched'; the failed
 *  event (with the causation link) is written atomically here. When
 *  `probeEvidence` is provided it is persisted WITH the failure — a
 *  recorded capability denial carries its own auditable evidence
 *  (F5-1 review P2-4). */
export function failReviewerInvocation(
  app: AppDatabase,
  invocationId: string,
  input: { code: string; reason: string; probeEvidence?: string },
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'dispatched') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not dispatched — terminal invocations are final`,
      );
    }
    const now = (deps.now?.() ?? new Date()).toISOString();
    app
      .statement(
        'UPDATE reviewer_invocations SET status = ?, failure_code = ?, failure_reason = ?, probe_evidence = COALESCE(?, probe_evidence), terminal_at = ? WHERE id = ?',
      )
      .run('failed', input.code, input.reason, input.probeEvidence ?? null, now, invocationId);
    appendEvent(
      app,
      {
        type: 'review.invocation.failed',
        actor: deps.actor,
        runId: row.run_id,
        causationId: dispatchedEventId(app, invocationId),
        payload: {
          invocationId,
          runId: row.run_id,
          proposalId: row.proposal_id,
          code: input.code,
          reason: input.reason,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/** Cancel an invocation to its TERMINAL 'cancelled' state. Valid FROM:
 *  - 'dispatched' — the PRE-TRANSMISSION case (nothing was sent: a
 *    probe-phase cancellation or an operator cancel before the role call);
 *  - 'cancelling' — a late HTTP response WAS observed: independent support
 *    that the remote provider settled (the late result is never applied and
 *    never advances the run).
 *  Round 3 (P1): a cancel REQUESTED while a role call may be outstanding
 *  never terminalizes by itself — it uses `requestReviewerCancellation`
 *  ('cancelling'), and the invocation terminalizes only on an observed
 *  response or via the documented, explicitly authorized recovery decision
 *  (`abandonUncertainReviewerInvocation`). Terminal invocations are final;
 *  a late provider response can never revive one (complete/fail refuse). */
export function cancelReviewerInvocation(
  app: AppDatabase,
  invocationId: string,
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'dispatched' && row.status !== 'cancelling') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not dispatched — terminal invocations are final`,
      );
    }
    const now = (deps.now?.() ?? new Date()).toISOString();
    app
      .statement('UPDATE reviewer_invocations SET status = ?, terminal_at = ? WHERE id = ?')
      .run('cancelled', now, invocationId);
    appendEvent(
      app,
      {
        type: 'review.invocation.cancelled',
        actor: deps.actor,
        runId: row.run_id,
        causationId: dispatchedEventId(app, invocationId),
        payload: { invocationId, runId: row.run_id, proposalId: row.proposal_id },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/** Load one invocation (typed 404 when missing). */
export function getReviewerInvocation(app: AppDatabase, id: string): ReviewerInvocationRecord {
  return toInvocation(requireInvocation(app, id));
}

/** The run's active ('dispatched') invocation, when it has one. */
export function getActiveReviewerInvocation(
  app: AppDatabase,
  runId: number,
): ReviewerInvocationRecord | undefined {
  const row = app
    .statement<InvocationRow>(
      `SELECT ${INVOCATION_COLUMNS} FROM reviewer_invocations WHERE run_id = ? AND status = 'dispatched' LIMIT 1`,
    )
    .get(runId);
  return row === undefined ? undefined : toInvocation(row);
}

/**
 * The run's invocation holding the single-active barrier — 'dispatched'
 * (the flow owns the claim), 'cancelling' (a cancellation was requested;
 * the remote outcome is unconfirmed) or 'uncertain' (the local call settled
 * without an observed response; the remote provider may still be
 * processing). Undefined when the run has no barrier-holding invocation.
 * F5-1 review round 3 (P1): the durable single-flight barrier query — the
 * slot frees ONLY when remote uncertainty ends (a late response observed,
 * a terminal settlement, or a documented authorized recovery decision).
 */
export function getNonTerminalReviewerInvocation(
  app: AppDatabase,
  runId: number,
): ReviewerInvocationRecord | undefined {
  const row = app
    .statement<InvocationRow>(
      `SELECT ${INVOCATION_COLUMNS} FROM reviewer_invocations
       WHERE run_id = ? AND status IN ('dispatched', 'cancelling', 'uncertain')
       ORDER BY dispatched_at, id LIMIT 1`,
    )
    .get(runId);
  return row === undefined ? undefined : toInvocation(row);
}

/**
 * Request cancellation of an invocation WITHOUT making it terminal: the
 * invocation moves to 'cancelling' (NON-terminal — the single-active barrier
 * holds until the remote outcome is confirmed). F5-1 review round 3 (P1):
 * a LOCAL abort/timeout does NOT establish that the REMOTE provider stopped
 * processing, so a requested cancellation never terminalizes by itself. The
 * owning dispatch flow settles the invocation only when a late HTTP response
 * IS observed (independent support of remote settlement -> 'cancelled'), or
 * records 'uncertain' when the local call settled without one; an operator
 * recovery decision (`abandonUncertainReviewerInvocation`) terminalizes an
 * invocation whose owner can no longer settle it. Idempotent re-request:
 * allowed from 'cancelling' (the request stands; no double transition).
 * The cancelling event is written atomically with the transition.
 */
export function requestReviewerCancellation(
  app: AppDatabase,
  invocationId: string,
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'dispatched' && row.status !== 'cancelling') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not dispatched — ` +
          'a cancellation may only be requested from the active claim',
      );
    }
    if (row.status === 'cancelling') {
      // The cancellation request already stands — idempotent, no event
      // duplication (the barrier holds either way).
      return toInvocation(row);
    }
    app
      .statement('UPDATE reviewer_invocations SET status = ? WHERE id = ?')
      .run('cancelling', invocationId);
    appendEvent(
      app,
      {
        type: 'review.invocation.cancelling',
        actor: deps.actor,
        runId: row.run_id,
        causationId: dispatchedEventId(app, invocationId),
        payload: { invocationId, runId: row.run_id, proposalId: row.proposal_id },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/**
 * Record DURABLE UNCERTAINTY (F5-1 review round 3, P1): the owning flow's
 * LOCAL call settled (abort/timeout/network failure) WITHOUT an observed
 * HTTP response — the remote provider may still be processing the request it
 * received. The invocation moves to 'uncertain' (NON-terminal; from
 * 'cancelling' after a requested cancellation, or from 'dispatched' when the
 * local call failed on its own): the single-active barrier HOLDS, automatic
 * redispatch is blocked, and the late outcome (if any) can never advance the
 * run. Terminalization requires independently supported provider
 * completion/cancellation (a late response -> terminal settlement) or the
 * documented, explicitly authorized recovery decision
 * (`abandonUncertainReviewerInvocation`). The uncertain event records the
 * LOCAL settlement reason — it is never presented as remote confirmation.
 */
export function markUncertainReviewerInvocation(
  app: AppDatabase,
  invocationId: string,
  input: { localSettlementReason: string },
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'cancelling' && row.status !== 'dispatched') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not dispatched/cancelling — ` +
          'durable uncertainty is recorded when the local call settles without an observed response',
      );
    }
    app
      .statement(
        'UPDATE reviewer_invocations SET status = ?, failure_code = ?, failure_reason = ? WHERE id = ?',
      )
      .run('uncertain', 'provider_settlement_uncertain', input.localSettlementReason, invocationId);
    appendEvent(
      app,
      {
        type: 'review.invocation.uncertain',
        actor: deps.actor,
        runId: row.run_id,
        causationId: dispatchedEventId(app, invocationId),
        payload: {
          invocationId,
          runId: row.run_id,
          proposalId: row.proposal_id,
          localSettlementReason: input.localSettlementReason,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/**
 * The documented, explicitly authorized recovery decision (F5-1 review
 * round 3, P1): terminalize an invocation whose remote outcome is uncertain
 * ('cancelling' or 'uncertain') — the operator EXPLICITLY accepts that the
 * provider may have completed the request, that the outcome is NEVER applied,
 * and that a fresh invocation may be dispatched. The decision is DOCUMENTED:
 * a non-empty reason (bounded) is persisted on the invocation and recorded
 * in the abandoned event (actor + reason). Terminal invocations are final;
 * the abandoned invocation can never advance the run (the acceptance gate
 * requires a COMPLETED invocation with a verified review).
 */
export function abandonUncertainReviewerInvocation(
  app: AppDatabase,
  invocationId: string,
  input: { reason: string },
  deps: ReviewerInvocationDeps,
): ReviewerInvocationRecord {
  const reason = input.reason.trim();
  if (reason === '') {
    throw reviewerInvocationConflictError(
      'an abandonment decision requires a documented reason (the operator explicitly accepts the remote uncertainty)',
    );
  }
  if (reason.length > 2000) {
    throw reviewerInvocationConflictError('the abandonment reason exceeds 2000 characters');
  }
  return withWriteTransaction(app, () => {
    const row = requireInvocation(app, invocationId);
    if (row.status !== 'cancelling' && row.status !== 'uncertain') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${invocationId} is ${row.status}, not a non-terminal uncertain/cancelling invocation — ` +
          'an abandonment decision applies only to invocations whose remote outcome is uncertain',
      );
    }
    const now = (deps.now?.() ?? new Date()).toISOString();
    app
      .statement(
        'UPDATE reviewer_invocations SET status = ?, failure_code = ?, failure_reason = ?, terminal_at = ? WHERE id = ?',
      )
      .run('abandoned', 'abandoned_by_decision', reason, now, invocationId);
    appendEvent(
      app,
      {
        type: 'review.invocation.abandoned',
        actor: deps.actor,
        runId: row.run_id,
        causationId: dispatchedEventId(app, invocationId),
        payload: {
          invocationId,
          runId: row.run_id,
          proposalId: row.proposal_id,
          reason,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return toInvocation(requireInvocation(app, invocationId));
  });
}

/** List invocations (optionally filtered by run and/or proposal). */
export function listReviewerInvocations(
  app: AppDatabase,
  filter: { runId?: number; proposalId?: string } = {},
): ReviewerInvocationRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.runId !== undefined) {
    clauses.push('run_id = ?');
    params.push(filter.runId);
  }
  if (filter.proposalId !== undefined) {
    clauses.push('proposal_id = ?');
    params.push(filter.proposalId);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return app
    .statement<InvocationRow>(
      `SELECT ${INVOCATION_COLUMNS} FROM reviewer_invocations${where} ORDER BY dispatched_at, id`,
    )
    .all(...params)
    .map(toInvocation);
}

export interface RecordVerifiedReviewInput {
  proposalId: string;
  invocationId: string;
  outcome: ReviewOutcome;
  findings: Array<{ severity: string; message: string; evidenceRef?: string }>;
  observedCheckIds: number[];
  limitations?: unknown;
  suggestedCorrections?: unknown;
}

/**
 * Record a review LINKED to a completed service-owned invocation — the
 * ONLY write path for the verified link (G8: caller-chosen linkage is
 * impossible; the legacy recordReview never sets the link). The full
 * invariant set is validated first: completed invocation, proposal
 * identity, CURRENT digest, run and plan revision match. The
 * review.recorded event is written atomically with the row.
 */
export function recordVerifiedReview(
  app: AppDatabase,
  input: RecordVerifiedReviewInput,
  deps: ReviewerInvocationDeps,
): ReviewRecord {
  return withWriteTransaction(app, () => {
    const invocationRow = requireInvocation(app, input.invocationId);
    const invocation = toInvocation(invocationRow);
    if (invocation.status !== 'completed') {
      throw reviewerInvocationConflictError(
        `reviewer invocation ${input.invocationId} is ${invocation.status}, not completed — ` +
          'a verified review requires a completed service-owned invocation',
      );
    }
    const proposal = getProposal(app, input.proposalId);
    if (invocation.proposalId !== proposal.id) {
      throw reviewerInvocationConflictError(
        `invocation ${input.invocationId} is bound to proposal ${invocation.proposalId}, not ${input.proposalId}`,
      );
    }
    if (invocation.runId !== proposal.runId) {
      throw reviewerInvocationConflictError(
        `invocation ${input.invocationId} belongs to run ${String(invocation.runId)}, not the proposal's run ${String(proposal.runId)}`,
      );
    }
    if (invocation.planRevisionId !== proposal.planRevisionId) {
      throw reviewerInvocationConflictError(
        `invocation ${input.invocationId} is bound to plan revision ${String(invocation.planRevisionId)}, not the proposal's ${String(proposal.planRevisionId)}`,
      );
    }
    if (invocation.proposalDigest !== proposal.proposalDigest) {
      throw reviewerInvocationConflictError(
        `invocation ${input.invocationId} is bound to proposal digest ${invocation.proposalDigest}, but the proposal's current digest is ${proposal.proposalDigest}`,
      );
    }
    if (invocation.result === null) {
      throw reviewerInvocationConflictError(
        `invocation ${input.invocationId} carries no result — a verified review requires the recorded structured result`,
      );
    }
    const review = recordReview(
      app,
      {
        proposalId: input.proposalId,
        reviewerModel: `${invocation.routeAlias}@${invocation.routeModel}`,
        reviewerInvocationId: input.invocationId,
        outcome: input.outcome,
        findings: input.findings,
        observedCheckIds: input.observedCheckIds,
        ...(input.limitations === undefined ? {} : { limitations: input.limitations }),
        ...(input.suggestedCorrections === undefined
          ? {}
          : { suggestedCorrections: input.suggestedCorrections }),
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    // The verified link is written here — by the service-owned completion
    // path only — after the full invariant set passed.
    app
      .statement('UPDATE reviews SET verified_invocation_id = ? WHERE id = ?')
      .run(input.invocationId, review.id);
    appendEvent(
      app,
      {
        type: 'review.recorded',
        actor: deps.actor,
        runId: proposal.runId,
        payload: {
          reviewId: review.id,
          proposalId: proposal.id,
          runId: proposal.runId,
          proposalDigest: proposal.proposalDigest,
          outcome: input.outcome,
          invocationId: input.invocationId,
          verified: true,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return review;
  });
}

/**
 * J1 (slice-3 review round 5): persist the ORIGINAL run snapshot produced
 * by the review transition — atomically with the review + run completion
 * transaction. The durable, transactional source for the review-time run
 * snapshot: a committed review ALWAYS has its snapshot, so a route
 * receipt-write failure can never reduce the recovered response to the
 * run's later current row (a snapshot persistence failure rolls the review
 * commit back with it). Keyed by the completed invocation.
 */
export function recordReviewCompletionSnapshot(
  app: AppDatabase,
  input: { invocationId: string; runSnapshot: unknown; now?: () => Date },
): void {
  app
    .statement(
      `INSERT OR REPLACE INTO review_completion_snapshots
         (invocation_id, run_snapshot_json, created_at)
       VALUES (?, ?, ?)`,
    )
    .run(
      input.invocationId,
      JSON.stringify(input.runSnapshot),
      (input.now === undefined ? new Date() : input.now()).toISOString(),
    );
}

/**
 * The review-time run snapshot persisted for a completed invocation (J1),
 * or null when none was recorded. The caller casts the snapshot to the
 * RunRecord it was serialized from.
 */
export function getReviewCompletionSnapshot(
  app: AppDatabase,
  invocationId: string,
): Record<string, unknown> | null {
  const row = app
    .statement<{ runSnapshotJson: string }>(
      'SELECT run_snapshot_json AS runSnapshotJson FROM review_completion_snapshots WHERE invocation_id = ?',
    )
    .get(invocationId);
  if (row === undefined) {
    return null;
  }
  return JSON.parse(row.runSnapshotJson) as Record<string, unknown>;
}

export interface VerifiedApprovedReview {
  review: ReviewRecord;
  invocation: ReviewerInvocationRecord;
}

/**
 * The derived verification query behind the outcome-aware acceptance
 * gate (ADR 0007): the proposal's VERIFIED review whose outcome is
 * `approved` — requiring the FULL invariant set:
 * - the review carries a non-null invocation link;
 * - the invocation is COMPLETED with a non-null result;
 * - the invocation matches the proposal's identity: run, plan revision,
 *   proposal id, and the CURRENT proposal digest;
 * - the review is bound to the same current digest.
 * A non-null link alone NEVER confers verification (G8/Q5). Returns null
 * when no such review exists (legacy unverified rows included).
 */
export function findVerifiedApprovedReview(
  app: AppDatabase,
  proposalId: string,
): VerifiedApprovedReview | null {
  const proposal = getProposal(app, proposalId);
  const row = app
    .statement<InvocationRow & { review_id: number }>(
      `SELECT ri.id, ri.run_id, ri.proposal_id, ri.proposal_digest, ri.plan_revision_id, ri.role,
         ri.route_alias, ri.route_model, ri.route_classification, ri.operator_confirmed_local,
         ri.settings_revision, ri.probe_evidence, ri.status, ri.failure_code, ri.failure_reason,
         ri.result, ri.dispatched_at, ri.terminal_at, ri.service_instance,
         r.id AS review_id
       FROM reviews r
       JOIN reviewer_invocations ri ON ri.id = r.verified_invocation_id
       WHERE r.proposal_id = ?
         AND r.verified_invocation_id IS NOT NULL
         AND r.outcome = 'approved'
         AND ri.status = 'completed'
         AND ri.result IS NOT NULL
         AND ri.run_id = ?
         AND ri.proposal_id = r.proposal_id
         AND ri.plan_revision_id = ?
         AND ri.proposal_digest = ?
         AND r.proposal_digest = ?
       ORDER BY r.id DESC
       LIMIT 1`,
    )
    .get(
      proposalId,
      proposal.runId,
      proposal.planRevisionId,
      proposal.proposalDigest,
      proposal.proposalDigest,
    );
  if (row === undefined) {
    return null;
  }
  return { review: getReview(app, row.review_id), invocation: toInvocation(row) };
}

/** The verified link for a changes_requested review (F5-2 consent path). */
export interface VerifiedChangesRequestedReview {
  review: ReviewRecord;
  invocation: ReviewerInvocationRecord;
}

/**
 * The derived verification query behind the F5-2 explicit-consent
 * acceptance (ADR 0008 cycle-cap option (c)): the proposal's VERIFIED
 * review whose outcome is `changes_requested` — the SAME full invariant
 * set as `findVerifiedApprovedReview` (non-null invocation link; the
 * invocation COMPLETED with a non-null result; the invocation matches the
 * proposal identity — run, plan revision, proposal id, CURRENT digest;
 * the review bound to the same digest). The consent path refuses without
 * it: a legacy unverified row or a different outcome never authorizes the
 * explicit acceptance of an unresolved outcome, and the acceptance never
 * converts this review into an approved one (F5-0 §6.1).
 */
export function findVerifiedChangesRequestedReview(
  app: AppDatabase,
  proposalId: string,
): VerifiedChangesRequestedReview | null {
  const proposal = getProposal(app, proposalId);
  const row = app
    .statement<InvocationRow & { review_id: number }>(
      `SELECT ri.id, ri.run_id, ri.proposal_id, ri.proposal_digest, ri.plan_revision_id, ri.role,
         ri.route_alias, ri.route_model, ri.route_classification, ri.operator_confirmed_local,
         ri.settings_revision, ri.probe_evidence, ri.status, ri.failure_code, ri.failure_reason,
         ri.result, ri.dispatched_at, ri.terminal_at, ri.service_instance,
         r.id AS review_id
       FROM reviews r
       JOIN reviewer_invocations ri ON ri.id = r.verified_invocation_id
       WHERE r.proposal_id = ?
         AND r.verified_invocation_id IS NOT NULL
         AND r.outcome = 'changes_requested'
         AND ri.status = 'completed'
         AND ri.result IS NOT NULL
         AND ri.run_id = ?
         AND ri.proposal_id = r.proposal_id
         AND ri.plan_revision_id = ?
         AND ri.proposal_digest = ?
         AND r.proposal_digest = ?
       ORDER BY r.id DESC
       LIMIT 1`,
    )
    .get(
      proposalId,
      proposal.runId,
      proposal.planRevisionId,
      proposal.proposalDigest,
      proposal.proposalDigest,
    );
  if (row === undefined) {
    return null;
  }
  return { review: getReview(app, row.review_id), invocation: toInvocation(row) };
}
