/**
 * F5-5 slice 5 — bounded artifact cleanup + intent reconciliation
 * (ADR 0010 §6/§7d/§7e; queue slice 5: "Reconcile artifact cleanup and
 * metrics after deletion"). Round-1 review remediation: production
 * content identities, lifecycle wiring, transaction-bound serialization
 * with the publication grace window, and containment/identity guards at
 * the destructive boundary.
 *
 * The deletion executor (slice 4) commits the scoped database deletion +
 * a durable `retention_cleanup_intents` row recording the ACTUAL
 * content-object identities of the deleted scope — the per-file byte
 * hashes recorded in the operation path identities (before/after) of the
 * eligible runs' operations. (Proposal base/proposal digests are
 * canonical BINDING hashes over identity lists — NOT content-object
 * names; queueing them would unlink nothing while leaving the real
 * artifacts behind.) This module is the reviewed BOUNDED cleanup path:
 *
 * - Bounded: at most RETENTION_CLEANUP_MAX_INTENTS_PER_PASS intents per
 *   pass; at most RETENTION_CLEANUP_MAX_ATTEMPTS attempts per intent —
 *   an intent that keeps failing becomes 'failed' (surfaced with
 *   attempts + last_error, never retried forever).
 * - Serialized + transaction-bound: each intent is processed INSIDE one
 *   write transaction (BEGIN IMMEDIATE holds the write lock): the status
 *   is REVALIDATED inside the transaction (a competing pass that already
 *   completed it is skipped — completion can never happen twice), and
 *   references are RE-CHECKED at unlink time under the same lock.
 * - Publication grace window (ADR 0010 §8.8): an object published or
 *   updated within RETENTION_PUBLICATION_GRACE_MS is NEVER an unlink
 *   candidate — a publisher committing a reference to bytes the cleanup
 *   just removed is impossible; the intent defers (pending, no attempt
 *   burn) and the next pass re-evaluates once the object ages out.
 * - Shared-content references: a digest is unlinked ONLY when NO retained
 *   record references it — operation path identities (INCLUDING protected
 *   operations in other projects), retained proposals/reviews/invocations
 *   (conservative). Identical content hashes to the same object, so a
 *   retained reference always preserves the bytes (reference-counted
 *   deletion, never directory sweeps — ADR 0010 §3/§8).
 * - Containment + identity at the destructive boundary: the store
 *   directory and the object are lstat-ed (a symlink/junction redirect —
 *   at the store directory OR the object — fails the intent, touching
 *   nothing), the object's realpath must equal its in-store path, and a
 *   non-sha256-hex digest can never address an object (fails the intent
 *   immediately). An absent object counts as removed (idempotent retry).
 * - Retry after interruption + restart: intents are durable rows; a
 *   partial failure leaves the intent 'pending' with attempts +
 *   last_error; the service lifecycle (startup pass + interval pass,
 *   index.ts) re-processes them without a direct caller. The status
 *   transition + the `retention.deletion_completed` event commit in one
 *   write transaction.
 * - F6-owned recovery categories stay PROTECTED: the sweeper only ever
 *   unlinks objects under `<privateDataDir>/proposal-content/` recorded
 *   in an intent's digests. Snapshot/worktree artifacts belong to
 *   retained command-safety operations and F6-owned categories — never
 *   touched here until their contract is available.
 *
 * Incomplete cleanup is SURFACED, never hidden: the intent row keeps
 * status/attempts/last_error, `listRetentionCleanupIntents` exposes it
 * (read-only route), and the pass summary reports the counts.
 */
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import {
  SHA256_HEX,
  proposedContentDir,
  type ContentStoreOptions,
} from '../workspace/content-store.js';

/** Bounded pass size (material choice, ADR 0010 §7d). */
export const RETENTION_CLEANUP_MAX_INTENTS_PER_PASS = 20;
/** Bounded retries before an intent is surfaced as failed. */
export const RETENTION_CLEANUP_MAX_ATTEMPTS = 5;
/**
 * Publication grace window (ADR 0010 §8.8): objects published/updated
 * within this window are never unlink candidates.
 */
export const RETENTION_PUBLICATION_GRACE_MS = 60_000;
/**
 * The service-lifecycle interval pass (index.ts): intents are processed
 * during the server's whole life, not only at startup (the retry
 * scheduler's K1 pattern — a single startup pass strands intents that
 * become due later).
 */
export const RETENTION_CLEANUP_INTERVAL_MS = 60_000;

export type RetentionCleanupStatus = 'pending' | 'completed' | 'failed';

export interface CleanupIntentRow {
  id: number;
  projectId: number;
  token: string;
  status: RetentionCleanupStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CleanupSummary {
  /** Intents this pass considered. */
  processed: number;
  completed: number;
  failed: number;
  /** Intents still pending after the pass (attempts below the cap). */
  pending: number;
  digestsRemoved: string[];
  digestsPreserved: string[];
}

export interface CleanupDeps {
  actor: string;
  now?: () => Date;
  /** Content-store override (tests isolate the private directory). */
  contentStore?: ContentStoreOptions;
  /** Grace-window override (tests shrink the window). */
  graceMs?: number;
}

/** The outcome of processing one intent (inside its write transaction). */
export type IntentOutcome =
  | 'completed'
  | 'failed'
  | 'deferred' // grace window or retryable failure — pending, see error
  | 'skipped'; // no longer pending (a competing pass finished it)

export interface IntentProcessResult {
  outcome: IntentOutcome;
  removed: string[];
  preserved: string[];
  error?: string;
}

interface IntentRow {
  id: number;
  project_id: number;
  token: string;
  scope_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

/** A redirect (symlink/junction) or containment escape at the boundary. */
class UnsafeArtifactError extends Error {}

/**
 * A content object survives while ANY retained record references its
 * digest (reference-counted deletion — ADR 0010 §3/§8). The authoritative
 * source is the OPERATION PATH IDENTITIES (the per-file byte hashes —
 * including protected operations in OTHER projects); proposals/reviews/
 * invocations are checked conservatively as well.
 */
function digestReferencedByRetained(db: AppDatabase, digest: string): boolean {
  const like = `%"digest":"${digest}"%`;
  const row = db
    .statement(
      `SELECT 1 AS found FROM operation_paths
        WHERE after_identity LIKE ? OR before_identity LIKE ?
       UNION ALL SELECT 1 FROM proposals WHERE proposal_digest = ? OR base_digest = ?
       UNION ALL SELECT 1 FROM reviews WHERE proposal_digest = ?
       UNION ALL SELECT 1 FROM reviewer_invocations WHERE proposal_digest = ?
       LIMIT 1`,
    )
    .get(like, like, digest, digest, digest, digest);
  return row !== undefined;
}

/**
 * F5-5 slice 5 round-2: an ACTIVE publication claim protects the digest
 * (published/reused within the grace window, registration not yet
 * committed). A claim older than the grace window is stale (the publisher
 * is presumed dead) — the reference check still protects referenced
 * objects; never a blind unlink of a referenced object.
 */
function activeContentClaim(
  db: AppDatabase,
  digest: string,
  nowMs: number,
  graceMs: number,
): boolean {
  const row = db
    .statement(
      `SELECT 1 AS found FROM retention_content_claims
       WHERE digest = ? AND status = 'claimed'
         AND ? - CAST(strftime('%s', created_at) AS INTEGER) * 1000 < ?`,
    )
    .get(digest, nowMs, graceMs);
  return row !== undefined;
}

/**
 * Containment + identity guard and the per-artifact decision, all under
 * the caller's write lock. Returns 'removed' | 'preserved' | 'deferred';
 * throws UnsafeArtifactError on a redirect/containment escape (the caller
 * fails the intent — nothing outside the store is touched).
 */
function cleanupOneArtifact(
  db: AppDatabase,
  digest: string,
  nowMs: number,
  deps: CleanupDeps,
): 'removed' | 'preserved' | 'deferred' {
  const dir = proposedContentDir(db, deps.contentStore);
  let dirLstat;
  try {
    dirLstat = lstatSync(dir);
  } catch {
    // No store directory at all: nothing was ever stored here (or it was
    // already removed) — the idempotent 'removed' result.
    return 'removed';
  }
  if (dirLstat.isSymbolicLink()) {
    throw new UnsafeArtifactError(
      `content store directory is a redirect (symlink/junction): ${dir}`,
    );
  }
  const realDir = realpathSync(dir);
  // A junction/symlink redirect can resolve consistently (the realpath
  // containment of the OBJECT would pass) — so also verify the DIRECTORY
  // itself resolves to its own parent's child (a redirect resolves
  // elsewhere). This catches junctions even where lstat does not report
  // them as symlinks.
  const realParent = realpathSync(dirname(dir));
  if (realDir !== join(realParent, basename(dir))) {
    throw new UnsafeArtifactError(`content store directory is a redirect: ${dir}`);
  }
  const path = join(dir, digest);
  let objLstat;
  try {
    objLstat = lstatSync(path);
  } catch {
    return 'removed'; // absent = idempotent success
  }
  if (objLstat.isSymbolicLink()) {
    throw new UnsafeArtifactError(`content object is a redirect: ${digest.slice(0, 12)}…`);
  }
  const realPath = realpathSync(path);
  if (realPath !== join(realDir, digest)) {
    throw new UnsafeArtifactError(`content object escapes the store: ${digest.slice(0, 12)}…`);
  }
  const graceMs = deps.graceMs ?? RETENTION_PUBLICATION_GRACE_MS;
  // F5-5 slice 5 round-2 (P1 — the reuse race): an ACTIVE protection
  // claim — a publisher published or REUSED this object within the grace
  // window and has not committed its reference yet. The object is never
  // a candidate until registration releases the claim (recordOperationPaths)
  // or the claim ages out (publisher presumed dead; the reference check
  // still protects). This closes the reuse gap the mtime window alone
  // cannot (content-addressed dedup never rewrites, so a reused object's
  // mtime never changes).
  if (activeContentClaim(db, digest, nowMs, graceMs)) {
    return 'deferred';
  }
  // Publication grace window (ADR 0010 §8.8): a recently published/updated
  // object is never a candidate — the publisher's reference commit is safe.
  if (objLstat.mtimeMs > nowMs - graceMs) {
    return 'deferred';
  }
  // Reference re-check at unlink time, under the write lock.
  if (digestReferencedByRetained(db, digest)) {
    return 'preserved';
  }
  unlinkSync(realPath);
  return 'removed';
}

/**
 * Process ONE cleanup intent inside ONE write transaction: revalidate the
 * status (competing passes skip), evaluate every recorded digest under the
 * lock (containment + grace + reference re-check + unlink), then transition
 * the status + emit the completed event atomically. Exported for the
 * competing-pass regression coverage; the pass loop calls it per intent.
 */
export function processRetentionCleanupIntent(
  db: AppDatabase,
  intentId: number,
  deps: CleanupDeps,
): IntentProcessResult {
  return withWriteTransaction(db, () => {
    const now = deps.now?.() ?? new Date();
    const nowIso = now.toISOString();
    // Revalidate INSIDE the write lock (BEGIN IMMEDIATE serializes
    // competing passes: the second waits, then sees the transition).
    const fresh = db
      .statement(
        'SELECT status, attempts, scope_json, project_id FROM retention_cleanup_intents WHERE id = ?',
      )
      .get(intentId) as
      { status: string; attempts: number; scope_json: string; project_id: number } | undefined;
    if (fresh?.status !== 'pending' || fresh.attempts >= RETENTION_CLEANUP_MAX_ATTEMPTS) {
      return { outcome: 'skipped', removed: [], preserved: [] };
    }
    let scope: { deletedDigests?: unknown };
    try {
      scope = JSON.parse(fresh.scope_json);
    } catch {
      scope = {};
    }
    const digests = Array.isArray(scope.deletedDigests) ? scope.deletedDigests : [];
    const removed: string[] = [];
    const preserved: string[] = [];
    let failure: string | null = null;
    let unsafe = false;
    let deferred = false;

    for (const digest of digests) {
      if (failure !== null) {
        break; // bounded: stop at the first failure; the retry redoes the rest
      }
      if (!isDigest(digest)) {
        // Policy violation: a non-digest can never address a content-store
        // object — fail the intent immediately, touch nothing.
        failure = `unsafe digest outside the content-store policy: ${String(digest).slice(0, 64)}`;
        unsafe = true;
        break;
      }
      try {
        const result = cleanupOneArtifact(db, digest, now.getTime(), deps);
        if (result === 'removed') {
          removed.push(digest);
        } else if (result === 'preserved') {
          preserved.push(digest);
        } else {
          deferred = true; // grace window — not a failure, not a removal
        }
      } catch (err) {
        if (err instanceof UnsafeArtifactError) {
          failure = err.message;
          unsafe = true;
          break;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          removed.push(digest); // already gone — idempotent success
        } else {
          failure = `artifact cleanup failed: ${String(err)}`;
        }
      }
    }

    if (failure === null) {
      if (deferred) {
        // Grace window: leave pending WITHOUT burning an attempt; the next
        // pass re-evaluates once the object ages out.
        return { outcome: 'deferred', removed, preserved };
      }
      db.statement(
        `UPDATE retention_cleanup_intents SET status = 'completed', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
      ).run(nowIso, intentId);
      appendEvent(
        db,
        {
          type: 'retention.deletion_completed',
          actor: deps.actor,
          payload: {
            projectId: fresh.project_id,
            cleanupIntentId: intentId,
            digestsRemoved: removed,
            digestsPreserved: preserved,
          },
        },
        deps.now === undefined ? {} : { now: deps.now },
      );
      return { outcome: 'completed', removed, preserved };
    }

    const attempts = fresh.attempts + 1;
    const status: RetentionCleanupStatus =
      unsafe || attempts >= RETENTION_CLEANUP_MAX_ATTEMPTS ? 'failed' : 'pending';
    db.statement(
      `UPDATE retention_cleanup_intents SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(status, attempts, failure, nowIso, intentId);
    return {
      outcome: status === 'failed' ? 'failed' : 'deferred',
      removed,
      preserved,
      error: failure,
    };
  });
}

/**
 * Reconcile pending cleanup intents (bounded pass). Returns the pass
 * summary; incomplete work stays visible on the intent rows.
 */
export function reconcileRetentionCleanup(db: AppDatabase, deps: CleanupDeps): CleanupSummary {
  const intents = db
    .statement(
      `SELECT id, project_id, token, scope_json, status, attempts, last_error, created_at, updated_at
       FROM retention_cleanup_intents
       WHERE status = 'pending' AND attempts < ?
       ORDER BY id
       LIMIT ?`,
    )
    .all(RETENTION_CLEANUP_MAX_ATTEMPTS, RETENTION_CLEANUP_MAX_INTENTS_PER_PASS) as IntentRow[];

  let completed = 0;
  let failed = 0;
  const allRemoved: string[] = [];
  const allPreserved: string[] = [];

  for (const intent of intents) {
    const result = processRetentionCleanupIntent(db, intent.id, deps);
    if (result.outcome === 'completed') {
      completed += 1;
    } else if (result.outcome === 'failed') {
      failed += 1;
    }
    allRemoved.push(...result.removed);
    allPreserved.push(...result.preserved);
  }

  const pending = Number(
    (
      db
        .statement(
          `SELECT COUNT(*) AS c FROM retention_cleanup_intents WHERE status = 'pending' AND attempts < ?`,
        )
        .get(RETENTION_CLEANUP_MAX_ATTEMPTS) as { c: number }
    ).c,
  );

  return {
    processed: intents.length,
    completed,
    failed,
    pending,
    digestsRemoved: allRemoved,
    digestsPreserved: allPreserved,
  };
}

/**
 * Read-only listing of cleanup intents (the surface for incomplete
 * cleanup): newest first, optionally scoped to one project.
 */
export function listRetentionCleanupIntents(
  db: AppDatabase,
  projectId?: number,
): CleanupIntentRow[] {
  const rows =
    projectId === undefined
      ? (db
          .statement(
            `SELECT id, project_id, token, status, attempts, last_error, created_at, updated_at
             FROM retention_cleanup_intents ORDER BY id DESC`,
          )
          .all() as IntentRow[])
      : (db
          .statement(
            `SELECT id, project_id, token, status, attempts, last_error, created_at, updated_at
             FROM retention_cleanup_intents WHERE project_id = ? ORDER BY id DESC`,
          )
          .all(projectId) as IntentRow[]);
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    token: row.token,
    status: row.status as RetentionCleanupStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}
