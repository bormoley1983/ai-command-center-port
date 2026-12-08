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
import { commandGrantConsumedError } from './errors.js';

export interface GrantClaimInput {
  /** The grant decision being consumed (run_decisions.id). */
  decisionId: string;
  /** The durable operation this launch is authorized under. */
  operationId: string;
  runId: number;
  /** The approved (frozen) plan revision the command came from. */
  planRevisionId: number;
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
 */
export function claimCommandGrant(
  app: AppDatabase,
  input: GrantClaimInput,
  deps: GrantClaimDeps = {},
): GrantClaimRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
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
