/**
 * Single-use command grant claims (F4 review #2, P1).
 *
 * A command grant authorizes EXACTLY ONE launch. Before this module the
 * gate selected a recorded grant by payload fields WITHOUT consuming it,
 * so one grant authorized unlimited launches.
 *
 * `claimCommandGrant` INSERTs into `command_grant_claims` (migration
 * v10), whose PRIMARY KEY is `decision_id`: a second claim is a UNIQUE
 * violation and is refused with a typed 409 — single-use is atomic at
 * the database level, not a read-then-write convention. The claim
 * binds the grant to the durable operation it authorized AND to the
 * current run, the approved (frozen) plan revision the command came
 * from, and the RESOLVED payload digest (the executable resolved to an
 * absolute path BEFORE approval — the gate never compares the string
 * spawn would resolve later).
 *
 * The gate claims INSIDE the same write transaction as the operation
 * intent, so a claimed grant is always bound to a durable operation and
 * a refused claim leaves no orphaned intent behind (the transaction
 * rolls back together).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { isTerminalRunState, type RunState } from '../runs/lifecycle.js';
import { commandApprovalRequiredError, commandGrantConsumedError } from './errors.js';

export interface GrantClaimInput {
  /** The grant decision being consumed (run_decisions.id). */
  decisionId: string;
  /** The durable operation this launch is authorized under. */
  operationId: string;
  runId: number;
  /** The approved (frozen) plan revision the command came from. */
  planRevisionId: number;
  /**
   * F4 review #2 (P1) — the claim RECHECKS the grant binding INSIDE
   * its transaction: the decision must bind this revision NUMBER
   * (target_plan_revision) and this planned command (command_id).
   */
  targetPlanRevision: number;
  commandId: string;
  /**
   * The RESOLVED payload binding — the later-denial recheck compares
   * denials bound to the same payload (or unbound conservative denials).
   */
  executable: string;
  arguments: readonly string[];
  workingDirectory: string;
  effectivePolicy: string;
  /** Digest of the RESOLVED payload (gate.ts payloadDigest). */
  payloadDigest: string;
}

export interface GrantClaimRecord {
  decisionId: string;
  operationId: string;
  runId: number;
  planRevisionId: number;
  payloadDigest: string;
  claimedAt: string;
}

export interface GrantClaimDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
}

interface GrantClaimRow {
  decision_id: string;
  operation_id: string;
  run_id: number;
  plan_revision_id: number;
  payload_digest: string;
  claimed_at: string;
}

const CLAIM_COLUMNS =
  'decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at';

function toClaim(row: GrantClaimRow): GrantClaimRecord {
  return {
    decisionId: row.decision_id,
    operationId: row.operation_id,
    runId: row.run_id,
    planRevisionId: row.plan_revision_id,
    payloadDigest: row.payload_digest,
    claimedAt: row.claimed_at,
  };
}

/** True for the SQLite UNIQUE-constraint failure of a duplicate claim. */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

/**
 * Atomically claim a command grant for exactly one launch. Raises a
 * typed 409 when the grant is already claimed (the message names the
 * operation holding the claim). The claim composes with the caller's
 * transaction (the outermost `withWriteTransaction` owns
 * BEGIN/COMMIT/ROLLBACK), so the gate binds intent + claim together.
 *
 * F4 review #2 (P1): the claim RECHECKS grant validity INSIDE its
 * transaction — the pre-transaction lookup in the gate is a hint, this
 * is the enforcement. A claim is refused (typed 409, no claim row)
 * when, at claim time:
 *   - the decision is not a recorded command grant bound to THIS
 *     command and revision (superseded/misbound/legacy),
 *   - a LATER denial superseded the grant (insertion order — rowids,
 *     never timestamps/UUIDs), or
 *   - the run is terminal.
 * Only a still-valid grant is consumed.
 */
export function claimCommandGrant(
  app: AppDatabase,
  input: GrantClaimInput,
  deps: GrantClaimDeps = {},
): GrantClaimRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    // 1. RECHECK the grant binding inside the transaction.
    const decision = app
      .statement<{
        kind: string;
        decision: string;
        outcome: string;
        command_id: string | null;
        target_plan_revision: number | null;
      }>(
        'SELECT kind, decision, outcome, command_id, target_plan_revision FROM run_decisions WHERE id = ? AND run_id = ?',
      )
      .get(input.decisionId, input.runId);
    if (
      decision?.kind !== 'command' ||
      decision?.decision !== 'grant' ||
      decision?.outcome !== 'recorded' ||
      decision?.command_id !== input.commandId ||
      decision?.target_plan_revision !== input.targetPlanRevision
    ) {
      throw commandApprovalRequiredError(
        `command grant ${input.decisionId} is not a valid recorded grant bound to command ` +
          `${input.commandId} on approved revision ${String(input.targetPlanRevision)} — ` +
          'record a fresh explicit approval',
      );
    }
    // 2. RECHECK: no LATER denial superseded the grant (insertion
    //    order — rowids; a recorded generic "no" counts as conservative).
    const laterDenials = app
      .statement<{ n: number }>(
        `SELECT COUNT(*) AS n FROM run_decisions
          WHERE run_id = ? AND kind = 'command' AND decision = 'deny' AND outcome = 'recorded'
            AND rowid > (SELECT rowid FROM run_decisions WHERE id = ?)
            AND (executable IS NULL OR (executable = ? AND arguments_json = ? AND working_directory = ? AND effective_policy = ?))`,
      )
      .get(
        input.runId,
        input.decisionId,
        input.executable,
        JSON.stringify(input.arguments),
        input.workingDirectory,
        input.effectivePolicy,
      )!.n;
    if (laterDenials > 0) {
      throw commandApprovalRequiredError(
        `command grant ${input.decisionId} was superseded by a later denial — ` +
          'record a fresh explicit approval',
      );
    }
    // 3. RECHECK: the run is not terminal.
    const run = app
      .statement<{ state: string }>('SELECT state FROM runs WHERE id = ?')
      .get(input.runId);
    if (run === undefined || isTerminalRunState(run.state as RunState)) {
      throw commandApprovalRequiredError(
        `run ${String(input.runId)} is not in an executable state — commands cannot launch`,
      );
    }
    // 4. CLAIM (single-use): the PRIMARY KEY insert is the atomic
    //    consumption — a second claim is a UNIQUE violation.
    try {
      app
        .statement(
          `INSERT INTO command_grant_claims
             (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.decisionId,
          input.operationId,
          input.runId,
          input.planRevisionId,
          input.payloadDigest,
          now,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = app
          .statement<{ operation_id: string }>(
            'SELECT operation_id FROM command_grant_claims WHERE decision_id = ?',
          )
          .get(input.decisionId);
        throw commandGrantConsumedError(
          `command grant ${input.decisionId} already authorizes a launch` +
            (existing === undefined ? '' : ` (operation ${existing.operation_id})`) +
            ' — a grant is SINGLE-USE: record a fresh explicit approval for another launch',
        );
      }
      throw error;
    }
    return getClaim(app, input.decisionId)!;
  });
}

/** The claim for a grant decision (undefined when unclaimed). */
export function getClaim(app: AppDatabase, decisionId: string): GrantClaimRecord | undefined {
  const row = app
    .statement<GrantClaimRow>(
      `SELECT ${CLAIM_COLUMNS} FROM command_grant_claims WHERE decision_id = ?`,
    )
    .get(decisionId);
  return row === undefined ? undefined : toClaim(row);
}

/** All claims (insertion order — the audit trail of consumed grants). */
export function listClaims(app: AppDatabase): GrantClaimRecord[] {
  return app
    .statement<GrantClaimRow>(`SELECT ${CLAIM_COLUMNS} FROM command_grant_claims ORDER BY rowid`)
    .all()
    .map(toClaim);
}
