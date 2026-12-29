/**
 * F5-5 slice 4 — scoped deletion executor (ADR 0010 §7c; queue slice 4:
 * "Commit scoped deletion and record pending cleanup durably").
 *
 * The confirmed deletion runs INSIDE ONE write transaction:
 * 1. REVALIDATION at the destructive boundary — the scope is recomputed
 *    and the confirmation token REBOUND to the current state inside the
 *    write transaction (BEGIN IMMEDIATE holds the write lock, so nothing
 *    can change between revalidation and deletion): unknown project 404,
 *    malformed token 400, scope/evidence difference 409 stale, issuedAt
 *    past the TTL 409 expired.
 * 2. FK-SAFE DELETION in child→parent order, deleting ONLY the affected
 *    categories of the eligible terminal scope. Preserved records
 *    (unresolved invocations + their usage, pending retry schedules, open
 *    flow issues, outage chain records, reservations, operations,
 *    attempts, dispatch-bridge recovery artifacts) and everything under
 *    non-terminal runs survive; run rows, proposals and plan revisions
 *    referenced by preserved records are protected (the SAME NOT EXISTS
 *    fragments the preview uses — one source of truth).
 * 3. DURABLE CLEANUP INTENT — a `retention_cleanup_intents` row (the
 *    confirmed token + the canonical scope + the deleted-record counts +
 *    status 'pending' for the slice-5 file-artifact sweeper) written in
 *    the SAME transaction: if the process dies after the commit the
 *    intent survives (that is the point); if the transaction fails,
 *    nothing is recorded and nothing is deleted (atomic — a partial
 *    failure leaves the database exactly as it was).
 * 4. `retention.deletion_started` event (the ADR 0010 §8.6 reserved
 *    vocabulary) in the same transaction; `retention.deletion_completed`
 *    is emitted by the slice-5 sweeper when the intent completes.
 *
 * Idempotency/retries live at the route layer (runIdempotent on the
 * token): a replay returns the stored result; a retry with a NEW key
 * after a committed deletion is stale (the evidence changed) — correct,
 * because there is nothing left to delete in that scope.
 */
import type { AppDatabase } from '../db/database.js';
import { SHA256_HEX } from '../workspace/content-store.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import {
  RETENTION_PREVIEW_TTL_SECONDS,
  UNRESOLVED_INVOCATION_STATUSES,
  UNRESOLVED_SCHEDULE_STATUSES,
  buildRetentionToken,
  computeRetentionScope,
  expiredRetentionTokenError,
  extractTokenIssuedAt,
  preservedPlanRevisionNotExists,
  preservedProposalNotExists,
  staleRetentionTokenError,
} from './preview.js';

export interface RetentionDeletionResult {
  projectId: number;
  /** The confirmed token (the exact evidence the user approved). */
  token: string;
  /** Per-category deleted-record counts (the deletion's effects). */
  deleted: Record<string, number>;
  /** Run rows deleted (the scope's deletable runs). */
  deletedRuns: number[];
  /** Terminal runs whose rows survived (preserved references). */
  protectedRuns: number[];
  /** The durable cleanup-intent row id (slice 5 sweeper consumes it). */
  cleanupIntentId: number;
}

export interface DeletionDeps {
  actor: string;
  now?: () => Date;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** The content-object digest inside a path identity JSON, when evidenced. */
function identityDigest(identity: string | null): string | undefined {
  if (identity === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(identity);
    if (parsed !== null && typeof parsed === 'object' && 'digest' in parsed) {
      const digest = (parsed as { digest: unknown }).digest;
      return typeof digest === 'string' ? digest : undefined;
    }
  } catch {
    // Malformed identity: no evidence, never guessed.
  }
  return undefined;
}

/**
 * Commit the confirmed scoped deletion. Throws the typed retention
 * errors (400/404/409) BEFORE any deletion when the confirmation is
 * malformed, the project is unknown, the scope/evidence changed, or the
 * preview expired. On success the deletion, the cleanup intent and the
 * started event commit atomically.
 */
export function deleteProjectRetentionHistory(
  db: AppDatabase,
  projectId: number,
  token: string,
  deps: DeletionDeps,
): RetentionDeletionResult {
  return withWriteTransaction(db, () => {
    // 1. Revalidate the scope at the destructive boundary (inside the
    //    write transaction — the lock closes the race).
    const scope = computeRetentionScope(db, projectId); // unknown project -> 404
    const issuedAt = extractTokenIssuedAt(token); // malformed -> 400
    if (buildRetentionToken(scope, projectId, issuedAt) !== token) {
      throw staleRetentionTokenError(
        'the previewed scope or current evidence changed (concurrent activity, eligibility or state change) — re-preview before confirming',
      );
    }
    const now = deps.now?.() ?? new Date();
    const ageMs = now.getTime() - Date.parse(issuedAt);
    if (ageMs < 0) {
      throw staleRetentionTokenError('the preview issuedAt is in the future — re-preview');
    }
    if (ageMs > RETENTION_PREVIEW_TTL_SECONDS * 1000) {
      throw expiredRetentionTokenError(
        `the preview is older than ${RETENTION_PREVIEW_TTL_SECONDS}s — re-preview before confirming`,
      );
    }

    // 2. FK-safe deletion, child → parent. ONLY the affected categories
    //    of the eligible scope; preserved records and non-terminal-run
    //    records are never touched.
    const eligible = scope.eligibleRuns;
    const ids = placeholders(eligible.length);
    const unresolvedInv = placeholders(UNRESOLVED_INVOCATION_STATUSES.length);
    const unresolvedSched = placeholders(UNRESOLVED_SCHEDULE_STATUSES.length);
    const deleted: Record<string, number> = {};

    const runDelete = (category: string, sql: string, params: Array<number | string>): void => {
      const result = db.statement(sql).run(...params);
      deleted[category] = Number(result.changes);
    };

    // usage rows of terminal invocations first (FK -> invocations).
    runDelete(
      'invocation_usage',
      `DELETE FROM invocation_usage WHERE invocation_id IN (SELECT id FROM reviewer_invocations WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedInv}))`,
      [...eligible, ...UNRESOLVED_INVOCATION_STATUSES],
    );
    runDelete(
      'reviewer_invocations',
      `DELETE FROM reviewer_invocations WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedInv})`,
      [...eligible, ...UNRESOLVED_INVOCATION_STATUSES],
    );
    // F5 remediation slice 2, round 1 (P2-4): the worker handoff usage
    // rows of TERMINAL handoffs first (FK -> handoffs), then the terminal
    // handoffs themselves. Dispatched handoffs hold the single-active
    // barrier and are PRESERVED — their runs are protected from
    // eligibility by protectedRunNotExists, so a dispatched handoff's
    // evidence never dies with the project history before settlement or
    // the explicit cancellation (ADR 0010 §4 as amended by ADR 0012).
    runDelete(
      'worker_handoff_usage',
      `DELETE FROM worker_handoff_usage WHERE handoff_id IN (SELECT id FROM worker_handoffs WHERE run_id IN (${ids}) AND status IN ('completed', 'failed', 'cancelled'))`,
      eligible,
    );
    runDelete(
      'worker_handoffs',
      `DELETE FROM worker_handoffs WHERE run_id IN (${ids}) AND status IN ('completed', 'failed', 'cancelled')`,
      eligible,
    );
    runDelete(
      'retry_schedules',
      `DELETE FROM reviewer_retry_schedule WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedSched})`,
      [...eligible, ...UNRESOLVED_SCHEDULE_STATUSES],
    );
    runDelete(
      'flow_issues',
      `DELETE FROM flow_issues WHERE run_id IN (${ids}) AND status = 'resolved'`,
      eligible,
    );
    runDelete('events', `DELETE FROM events WHERE run_id IN (${ids})`, eligible);
    runDelete('run_decisions', `DELETE FROM run_decisions WHERE run_id IN (${ids})`, eligible);
    runDelete('run_questions', `DELETE FROM run_questions WHERE run_id IN (${ids})`, eligible);
    runDelete(
      'verification_resources',
      `DELETE FROM verification_resources WHERE run_id IN (${ids})`,
      eligible,
    );
    // Capture the ACTUAL content-object identities of the deleted scope:
    // the per-file byte hashes recorded in the OPERATION PATH IDENTITIES
    // (before/after) of the eligible runs' operations. Proposal base/
    // proposal digests are canonical BINDING hashes over identity lists —
    // NOT content-object names; queueing them would unlink nothing (ENOENT
    // reads as success) while leaving the real artifacts behind (round-1
    // review P1). Malformed identity JSON carries no evidence and is
    // skipped (never guessed); non-hex values are filtered here (the
    // cleanup fails unsafe values at the destructive boundary).
    const pathIdentityRows = db
      .statement(
        `SELECT op.before_identity, op.after_identity FROM operation_paths op JOIN operations o ON o.id = op.operation_id WHERE o.run_id IN (${ids})`,
      )
      .all(...eligible) as Array<{ before_identity: string | null; after_identity: string | null }>;
    const deletedDigests = [
      ...new Set(
        pathIdentityRows
          .flatMap((row) => [
            identityDigest(row.before_identity),
            identityDigest(row.after_identity),
          ])
          .filter(
            (digest): digest is string => typeof digest === 'string' && SHA256_HEX.test(digest),
          ),
      ),
    ];

    // proposals/plan_revisions referenced by preserved records survive
    // (the SAME NOT EXISTS fragments the preview counts with).
    runDelete(
      'proposals',
      `DELETE FROM proposals WHERE run_id IN (${ids}) AND ${preservedProposalNotExists(unresolvedSched)}`,
      [...eligible, ...UNRESOLVED_SCHEDULE_STATUSES],
    );
    runDelete(
      'plan_revisions',
      `DELETE FROM plan_revisions WHERE run_id IN (${ids}) AND ${preservedPlanRevisionNotExists(unresolvedSched)}`,
      [...eligible, ...UNRESOLVED_SCHEDULE_STATUSES, ...UNRESOLVED_SCHEDULE_STATUSES],
    );
    // Release children FK-reference runs (restrictive): reservations
    // before releases, before the run rows.
    runDelete(
      'worker_step_reservations',
      `DELETE FROM worker_step_reservations WHERE run_id IN (${ids}) AND state <> 'reserved'`,
      eligible,
    );
    runDelete(
      'execution_releases',
      `DELETE FROM execution_releases WHERE run_id IN (${ids}) AND state NOT IN ('held', 'pending') AND NOT EXISTS (SELECT 1 FROM worker_step_reservations w WHERE w.release_id = execution_releases.id AND w.state = 'reserved')`,
      eligible,
    );
    // run rows: exactly the scope's deletable runs (protected runs keep
    // their row — preserved records FK-reference them).
    runDelete(
      'runs',
      `DELETE FROM runs WHERE id IN (${placeholders(scope.deletableRuns.length)})`,
      scope.deletableRuns,
    );

    // 3. Durable cleanup intent — SAME transaction (survives a partial
    //    failure after commit; absent when the transaction fails).
    const nowIso = now.toISOString();
    const scopeEvidence = {
      deletedDigests,
      eligibleRuns: scope.eligibleRuns,
      deletableRuns: scope.deletableRuns,
      protectedRuns: scope.protectedRuns,
      inProgressRuns: scope.inProgressRuns,
      affected: scope.affected,
      excluded: scope.excluded.map((entry) => ({ category: entry.category, count: entry.count })),
      projectEventCount: scope.projectEventCount,
      projectEventMaxSeq: scope.projectEventMaxSeq,
    };
    const intentResult = db
      .statement(
        `INSERT INTO retention_cleanup_intents
           (project_id, token, scope_json, deleted_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        projectId,
        token,
        JSON.stringify(scopeEvidence),
        JSON.stringify(deleted),
        nowIso,
        nowIso,
      );
    const cleanupIntentId = Number(intentResult.lastInsertRowid);

    // 4. The reserved retention vocabulary, emitted in the same
    //    transaction (project-level event; run_id omitted).
    appendEvent(
      db,
      {
        type: 'retention.deletion_started',
        actor: deps.actor,
        payload: {
          projectId,
          token,
          cleanupIntentId,
          deleted,
          deletedRuns: scope.deletableRuns,
          protectedRuns: scope.protectedRuns,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );

    return {
      projectId,
      token,
      deleted,
      deletedRuns: scope.deletableRuns,
      protectedRuns: scope.protectedRuns,
      cleanupIntentId,
    };
  });
}
