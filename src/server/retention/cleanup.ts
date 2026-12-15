/**
 * F5-5 slice 5 — bounded artifact cleanup + intent reconciliation
 * (ADR 0010 §6/§7d; queue slice 5: "Reconcile artifact cleanup and
 * metrics after deletion").
 *
 * The deletion executor (slice 4) commits the scoped database deletion +
 * a durable `retention_cleanup_intents` row recording the deleted
 * proposals' content-store digests. This module is the reviewed BOUNDED
 * cleanup path that reconciles those intents:
 *
 * - Bounded: at most RETENTION_CLEANUP_MAX_INTENTS_PER_PASS intents per
 *   pass; at most RETENTION_CLEANUP_MAX_ATTEMPTS attempts per intent —
 *   an intent that keeps failing becomes 'failed' (surfaced, never
 *   silently retried forever).
 * - Shared-content references: a digest is unlinked ONLY when NO retained
 *   record references it (retained proposals' base/proposal digests,
 *   retained reviews, retained invocations — the unresolved-evidence
 *   rule). Identical content hashes to the same object, so a retained
 *   reference always preserves the bytes (ADR 0010 §3/§8: reference-
 *   counted deletion, never directory sweeps).
 * - Unsafe paths under project policy: a digest that is not a sha256 hex
 *   string can never address a content-store object — it fails the
 *   intent immediately (no retry, nothing outside the store is touched).
 *   The store directory itself comes from the project's own resolver
 *   (proposedContentDir — registration already rejects project/private-
 *   data overlap, so content is never reachable through a project root).
 * - Retry after interruption + restart: file work is idempotent (an
 *   already-gone object counts as removed); a partial failure leaves the
 *   intent 'pending' with attempts + last_error, and the NEXT pass (or
 *   after a restart — the intent is a durable DB row) completes it. The
 *   status transition + the `retention.deletion_completed` event commit
 *   in one write transaction.
 * - F6-owned recovery categories stay PROTECTED: this sweeper only ever
 *   unlinks objects under `<privateDataDir>/proposal-content/` recorded
 *   in an intent's deletedDigests. Snapshot/worktree artifacts belong to
 *   retained command-safety operations and F6-owned categories — they
 *   are never touched here until their contract is available.
 *
 * Incomplete cleanup is SURFACED, never hidden: the intent row keeps
 * status/attempts/last_error, `listRetentionCleanupIntents` exposes it
 * (read-only route), and the pass summary reports pending/failed counts.
 */
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * A content object survives while ANY retained record references its
 * digest (reference-counted deletion — ADR 0010 §3/§8). Retained
 * sources: proposals (base + proposal digests), reviews (the review
 * evidence) and invocations (the unresolved-invocation evidence rule).
 */
function digestReferencedByRetained(db: AppDatabase, digest: string): boolean {
  const row = db
    .statement(
      `SELECT 1 AS found FROM proposals WHERE proposal_digest = ? OR base_digest = ?
       UNION ALL SELECT 1 FROM reviews WHERE proposal_digest = ?
       UNION ALL SELECT 1 FROM reviewer_invocations WHERE proposal_digest = ?
       LIMIT 1`,
    )
    .get(digest, digest, digest, digest);
  return row !== undefined;
}

/**
 * Reconcile pending cleanup intents (bounded pass). Returns the pass
 * summary; incomplete work stays visible on the intent rows.
 */
export function reconcileRetentionCleanup(db: AppDatabase, deps: CleanupDeps): CleanupSummary {
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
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
    let scope: { deletedDigests?: unknown };
    try {
      scope = JSON.parse(intent.scope_json);
    } catch {
      scope = {};
    }
    const digests = Array.isArray(scope.deletedDigests) ? scope.deletedDigests : [];
    const intentRemoved: string[] = [];
    const intentPreserved: string[] = [];
    let failure: string | null = null;
    let unsafe = false;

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
      if (digestReferencedByRetained(db, digest)) {
        intentPreserved.push(digest);
        continue; // shared reference — the bytes survive
      }
      const path = join(proposedContentDir(db, deps.contentStore), digest);
      try {
        unlinkSync(path);
        intentRemoved.push(digest);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // Already gone — an idempotent retry treats absence as success.
          intentRemoved.push(digest);
        } else {
          failure = `artifact cleanup failed: ${String(err)}`;
        }
      }
    }

    // The status transition + the completed event commit atomically.
    withWriteTransaction(db, () => {
      if (failure === null) {
        db.statement(
          `UPDATE retention_cleanup_intents SET status = 'completed', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?`,
        ).run(nowIso, intent.id);
        appendEvent(
          db,
          {
            type: 'retention.deletion_completed',
            actor: deps.actor,
            payload: {
              projectId: intent.project_id,
              cleanupIntentId: intent.id,
              digestsRemoved: intentRemoved,
              digestsPreserved: intentPreserved,
            },
          },
          deps.now === undefined ? {} : { now: deps.now },
        );
        completed += 1;
      } else {
        const attempts = intent.attempts + 1;
        const status: RetentionCleanupStatus =
          unsafe || attempts >= RETENTION_CLEANUP_MAX_ATTEMPTS ? 'failed' : 'pending';
        db.statement(
          `UPDATE retention_cleanup_intents SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?`,
        ).run(status, attempts, failure, nowIso, intent.id);
        if (status === 'failed') {
          failed += 1;
        }
      }
    });
    allRemoved.push(...intentRemoved);
    allPreserved.push(...intentPreserved);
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
