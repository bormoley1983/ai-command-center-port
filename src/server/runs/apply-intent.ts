/**
 * F6-1 authorized apply intent (F6-0 baseline §4.1, ADR 0013; plan
 * F6-1: "Bind operation ID, run, approved plan, verified review,
 * acceptance decision, proposal digest, reservation owner and effective
 * policy. Validate current state and identities atomically with durable
 * intent/event creation; serialize competing applies, reject stale
 * decisions and handle repeated idempotency keys with identical intent
 * without starting another operation.").
 *
 * ATOMICITY (baseline §4.1, review round 1 finding 1): the acceptance
 * decision and the durable apply intent are recorded in ONE transaction
 * — `withWriteTransaction(app, ...)` wraps the whole flow. A decision
 * persisted without its intent, or an intent without a verified decision,
 * is a crash-recovery case F6-4 must classify; this module never creates
 * either state alone. The intent references a decision VERIFIED and
 * WRITTEN within the same transaction — never a pre-existing or
 * synthesized decision.
 *
 * SOLE INTENT WRITER (baseline §2.5 / G1, round-4/5 unification): this
 * module is the ONLY route that records a patch-bearing intent. The
 * dedicated `/acceptance` endpoint and the generic `/decisions` endpoint
 * keep `patchRequired` unset (policy step 3 refuses patch-bearing
 * proposals there) — they stay analysis-only refusal seams.
 *
 * FAIL-CLOSED ORDER (every refusal is typed; NOTHING is persisted on a
 * throw — the transaction rolls back):
 *   1. run exists (404) + state `awaiting_acceptance` + the caller's
 *      `expectedRunVersion` matches the live state version (stale
 *      decisions refused — `staleRunVersionError`);
 *   2. the ONE acceptance policy with `patchRequired: true` (current
 *      proposal, exact digest binding, patch-bearing proposal with
 *      operations present, VERIFIED approved review bound to the digest);
 *   3. duplicate-intent guard: an existing operation for the same
 *      (run, proposal digest) — unresolved evidence ⇒ typed
 *      recovery-required error (reservation/holds stay intact);
 *      otherwise typed `operationExistsError` carrying the existing
 *      operation id (the UNIQUE index is the storage backstop);
 *   4. a HELD reservation for this run + project (the plan's
 *      "missing reservation" refusal — no intent without ownership);
 *   5. the frozen plan revision exists and belongs to the run (the
 *      "approved plan" binding);
 *   6. the FULL three-way preflight (read-only): any conflict ⇒ typed
 *      preflight error listing ALL conflicts — no intent, no decision,
 *      no state change, no original patch effect;
 *   7. record the acceptance decision (kind `acceptance`, decision
 *      `accept`, digest-bound) + transition the run to `applying` +
 *      record the intent (kind `file_apply`) with the bound identity +
 *      the per-path journal (preimage/postimage expectations) +
 *      causation-chained events (`operation.preflight.passed` then
 *      `operation.intent.recorded`, chained decision → preflight →
 *      intent).
 *
 * Idempotency: the route wraps this in the synchronous idempotency
 * ledger (resourceType `run.apply-intent`): a repeated key with an
 * identical intent returns the recorded result WITHOUT starting another
 * operation; a repeated key with a different intent hash gets the typed
 * `idempotencyConflictError`. Stale-claim reclamation is NOT a safety
 * net here (the sync variant never reclaims; and this callback re-reads
 * durable operation state first — baseline §4.4).
 *
 * The run moves to `applying` and STAYS there: F6-2 owns the guarded
 * application, rollback and the `accepted` transition. An intent-only
 * operation (no mutation yet) survives restart by design — F6-4
 * reconciliation classifies it (baseline §4.5: paused, never replayed).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import type { ContentStoreOptions } from '../workspace/content-store.js';
import { appendEvent } from '../board/events.js';
import { listProposalOperations, type ProposalRecord } from '../proposals/store.js';
import {
  recordDecision,
  transitionRun,
  getRun,
  type DecisionRecord,
  type RunRecord,
} from './store.js';
import { evaluateAcceptancePolicy } from './acceptance-policy.js';
import { invalidRunStateError, runNotFoundError, staleRunVersionError } from './errors.js';
import {
  invalidOperationError,
  invalidReservationError,
  operationExistsError,
  preflightConflictError,
  recoveryRequiredError,
} from '../workspace/errors.js';
import { getProject } from '../workspace/registration.js';
import { listHeldReservations, type ReservationRecord } from '../workspace/reservations.js';
import {
  recordOperationIntent,
  recordOperationPaths,
  type OperationRecord,
  type OperationPathRecord,
} from '../workspace/operations.js';
import { preflightProposal, type PreflightResult } from '../workspace/preflight.js';
import {
  policySnapshot,
  resolveEffectivePolicy,
  type ResolvePolicyOptions,
} from '../workspace/policy.js';
import { hasUnresolvedEvidence } from '../workspace/conflicts.js';
import { invalidProposalError } from '../proposals/errors.js';

export interface ApplyIntentInput {
  runId: number;
  /** The exact accepted proposal digest (reviewed revision). */
  proposalDigest: string;
  /** The run state version the caller acted against (stale => typed 409). */
  expectedRunVersion: number;
}

export interface ApplyIntentDeps {
  actor: string;
  now?: () => Date;
  contentOptions?: ContentStoreOptions;
  /**
   * Effective-policy override for the ONE resolution per transaction
   * (tests: narrow the exclusion rules to prove enforcement before
   * acceptance). Production leaves this undefined; the policy resolves
   * from the current app state + content-store private-data dir.
   */
  policy?: ResolvePolicyOptions;
}

export interface ApplyIntentResult {
  run: RunRecord;
  decision: DecisionRecord;
  operation: OperationRecord;
  paths: OperationPathRecord[];
  preflight: PreflightResult;
  proposal: ProposalRecord;
  reservation: ReservationRecord;
}

/** The F6 operation kind for guarded file application (F6-2 applies it). */
export const FILE_APPLY_OPERATION_KIND = 'file_apply';

/**
 * Record the authorized apply intent in ONE transaction (see header).
 * Throws typed refusals; on any throw NOTHING is persisted (the
 * transaction rolls back) and no original patch effect can exist.
 */
export function applyIntent(
  app: AppDatabase,
  input: ApplyIntentInput,
  deps: ApplyIntentDeps,
): ApplyIntentResult {
  return withWriteTransaction(app, () => {
    // --- 1. run state + stale-decision refusal ---------------------------
    const run = getRun(app, input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    if (run.state !== 'awaiting_acceptance') {
      throw invalidRunStateError(
        `run ${String(run.id)} is in state ${run.state}; apply-intent requires awaiting_acceptance (stale or advanced decisions never record an intent)`,
      );
    }
    if (input.expectedRunVersion !== run.stateVersion) {
      throw staleRunVersionError(input.expectedRunVersion, run.stateVersion);
    }

    // --- 2. the ONE acceptance policy (patchRequired on this route only) -
    const policy = evaluateAcceptancePolicy(app, input.runId, {
      requireDigest: true,
      targetDigest: input.proposalDigest,
      patchRequired: true,
    });
    const proposal = policy.proposal;
    if (proposal.projectId !== run.projectId) {
      throw invalidProposalError(
        `proposal ${proposal.id} belongs to project ${String(proposal.projectId)}, not run ${String(run.id)}'s project ${String(run.projectId)}`,
      );
    }

    // --- 3. duplicate-intent guard (UNIQUE index is the storage backstop) -
    const existing = app
      .statement<{ id: string }>(
        'SELECT id FROM operations WHERE run_id = ? AND proposal_digest = ?',
      )
      .get(input.runId, input.proposalDigest);
    if (existing !== undefined) {
      if (hasUnresolvedEvidence(app, existing.id)) {
        // Unresolved evidence: typed recovery-required; the reservation
        // and content holds stay INTACT (baseline §4.4 release rule).
        throw recoveryRequiredError(
          existing.id,
          'an operation for this accepted proposal digest carries unresolved evidence',
        );
      }
      throw operationExistsError(existing.id, input.proposalDigest);
    }

    // --- 4. held reservation for this run + project -----------------------
    const reservation = listHeldReservations(app).find(
      (held) => held.runId === input.runId && held.projectId === run.projectId,
    );
    if (reservation === undefined) {
      throw invalidReservationError(
        `run ${String(input.runId)} has no held reservation for project ${String(run.projectId)}; a guarded apply intent requires workspace ownership (the reservation stays held by this run until a verified terminal state or recorded operator resolution)`,
      );
    }

    // --- 5. frozen plan revision binding ----------------------------------
    const revision = app
      .statement<{ run_id: number; frozen: number }>(
        'SELECT run_id, frozen FROM plan_revisions WHERE id = ?',
      )
      .get(proposal.planRevisionId);
    // Optional chain: an unknown revision (undefined) never matches the
    // run id — same refusal, one expression (lint contract).
    if (revision?.run_id !== input.runId || revision.frozen !== 1) {
      throw invalidOperationError(
        `proposal ${proposal.id} is not bound to a frozen (approved) plan revision of run ${String(input.runId)} (plan_revision_id ${String(proposal.planRevisionId)})`,
      );
    }

    // --- 6. full three-way preflight (read-only; ALL conflicts collected) -
    const operations = listProposalOperations(app, proposal.id);
    const project = getProject(app, run.projectId);
    if (project === undefined) {
      throw invalidOperationError(
        `run ${String(input.runId)} belongs to unknown project ${String(run.projectId)}`,
      );
    }
    // Round-7 finding 2: resolve the effective workspace policy ONCE per
    // transaction; the preflight guard below enforces exactly these rules
    // on every reviewed path, and their identity + snapshot are persisted
    // in the authorized input identity — enforced rules and persisted
    // binding cannot drift.
    const workspacePolicy = resolveEffectivePolicy(app, {
      privateDataDir: deps.contentOptions?.privateDataDir,
      ...(deps.policy ?? {}),
    });
    const preflight = preflightProposal(app, {
      projectId: run.projectId,
      rootPath: project.rootPath,
      operations,
      contentOptions: deps.contentOptions,
      policy: workspacePolicy,
      now: deps.now,
    });
    if (!preflight.ok) {
      throw preflightConflictError(
        preflight.conflicts.map((c) => `${c.relPath}: ${c.kind} — ${c.detail}`),
      );
    }

    // --- 7. decision + intent + journal + events (ONE transaction) --------
    const decision = recordDecision(
      app,
      {
        runId: input.runId,
        kind: 'acceptance',
        decision: 'accept',
        expectedRunVersion: input.expectedRunVersion,
        targetPlanRevision: proposal.planRevisionId,
        targetDigest: proposal.proposalDigest,
        reason: `F6-1 apply intent: accepting proposal ${proposal.id} (digest ${proposal.proposalDigest}) and recording the guarded apply intent`,
      },
      { actor: deps.actor, now: deps.now },
    );
    // Causation chain root (baseline §4.3): the decision event.
    const decisionEvent = app
      .statement<{ event_id: string }>(
        `SELECT event_id FROM events
          WHERE type = 'decision.recorded'
            AND json_extract(payload, '$.decisionId') = ?
          ORDER BY seq DESC`,
      )
      .get(decision.id);

    const advanced = transitionRun(
      app,
      input.runId,
      {
        to: 'applying',
        expectedStateVersion: input.expectedRunVersion,
        reason: `F6-1 apply intent recorded (operation pending; proposal ${proposal.id})`,
      },
      { actor: deps.actor, now: deps.now },
    );

    const authorizedInputIdentity = {
      flow: 'F6',
      kind: FILE_APPLY_OPERATION_KIND,
      runId: input.runId,
      projectId: run.projectId,
      proposalId: proposal.id,
      proposalDigest: proposal.proposalDigest,
      verifiedReviewId: policy.verifiedReviewId,
      decisionId: decision.id,
      planRevisionId: proposal.planRevisionId,
      reservationId: reservation.id,
      reservationOwnerPid: reservation.ownerPid,
      policy: 'f6-1-acceptance',
      // Round-7 finding 2: bind the ACTUAL effective policy (exclusion
      // rules + volume case rules) by identity and snapshot, not just a
      // constant label. A narrowed/flipped policy after review changes
      // the digest — the mismatch is detectable, never silent.
      policyDigest: workspacePolicy.digest,
      policySnapshot: policySnapshot(workspacePolicy),
    };
    const operation = recordOperationIntent(
      app,
      {
        kind: FILE_APPLY_OPERATION_KIND,
        runId: input.runId,
        projectId: run.projectId,
        reservationId: reservation.id,
        planRevisionId: proposal.planRevisionId,
        authorizedInputIdentity,
        proposalDigest: proposal.proposalDigest,
        decisionId: decision.id,
        // Durable preflight evidence (validateIdentity requires a string
        // `kind`; the evidence document carries the full three-way result
        // plus the policy identity the guard enforced).
        preflightResult: {
          kind: 'f6-three-way-preflight',
          ...preflight,
          policyDigest: workspacePolicy.digest,
        },
      },
      { now: deps.now },
    );

    // Per-path journal: expected preimage/postimage identities for EVERY
    // path of the reviewed proposal (F6-2 applies under these; the
    // completion check covers every path — none may be dropped).
    const paths = recordOperationPaths(
      app,
      operation.id,
      operations.map((op) => ({
        relPath: op.relPath,
        beforeIdentity: op.baseIdentity === null ? undefined : JSON.parse(op.baseIdentity),
        afterIdentity: op.proposedIdentity === null ? undefined : JSON.parse(op.proposedIdentity),
      })),
      deps.contentOptions ?? {},
    );

    // Causation-chained intake events (baseline §4.3, ADR 0015).
    const preflightEvent = appendEvent(
      app,
      {
        type: 'operation.preflight.passed',
        actor: deps.actor,
        runId: input.runId,
        causationId: decisionEvent?.event_id,
        payload: {
          runId: input.runId,
          operationId: operation.id,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          conflictCount: 0,
          pathCount: preflight.results.length,
          checkedAt: preflight.checkedAt,
        },
      },
      { now: deps.now },
    );
    appendEvent(
      app,
      {
        type: 'operation.intent.recorded',
        actor: deps.actor,
        runId: input.runId,
        causationId: preflightEvent.eventId,
        payload: {
          runId: input.runId,
          operationId: operation.id,
          kind: FILE_APPLY_OPERATION_KIND,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          decisionId: decision.id,
          verifiedReviewId: policy.verifiedReviewId,
          planRevisionId: proposal.planRevisionId,
          reservationId: reservation.id,
          pathCount: paths.length,
        },
      },
      { now: deps.now },
    );

    return {
      run: advanced,
      decision,
      operation,
      paths,
      preflight,
      proposal,
      reservation,
    };
  });
}
