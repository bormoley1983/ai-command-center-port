/**
 * F6-1 durable blocking predicate (F6-0 baseline §4.4 — the SINGLE
 * source for overlap checking and the intent transaction's pre-claim
 * check; round-3 finding 4, round-4 finding 1, round-5 finding 1).
 *
 * `blocksConflictingWork(operation)` =
 *   ACTIVE PATH CLAIMS — ANY path of the operation in `pending`,
 *   `applied` or `restoring` (a claim persists from intent through
 *   apply, rollback and reconciliation; a `restoring` path RETAINS its
 *   claim because rollback must still mutate the path and verify its
 *   preimage — round-5 finding 1)
 *   OR `hasUnresolvedEvidence(operation)` — any path in `uncertain` /
 *   `recovery_required`, OR a `failed`/`reconciled` operation whose
 *   paths lack a VERIFIED outcome (`completed` / `restored` /
 *   `unchanged`), OR the operation itself `recovery_required`.
 *
 * The predicate is INDEPENDENT of the operation's `status` flag alone:
 * a `reconciled` operation WITH unresolved evidence still blocks, and
 * remains blocking after reconciliation until the evidence is resolved.
 * Verified release happens ONLY on `completed` (postimage verified),
 * `restored` (preimage verified) or `unchanged` (expected-outcome
 * verification recorded) — never on an intermediate state such as
 * `restoring`.
 *
 * F6-4 startup reconciliation MUST consult this predicate (not the
 * status flag alone) before admitting any conflicting work; F6-2 consults
 * it at the mutation boundary. F6-1 uses it for the intent transaction's
 * pre-claim overlap check.
 */
import type { AppDatabase } from '../db/database.js';
import { pathsOverlap } from './identity.js';

/** Path states that hold an ACTIVE claim on the path (baseline §4.4). */
export const ACTIVE_CLAIM_PATH_STATES = ['pending', 'applied', 'restoring'] as const;

/** Path states that are unresolved evidence on their own. */
export const UNRESOLVED_EVIDENCE_PATH_STATES = ['uncertain', 'recovery_required'] as const;

/**
 * Path states with a VERIFIED outcome — the only verified release
 * conditions. `skipped` is deliberately NOT here: a policy-skipped path
 * blocks completion until resolved (baseline §4.2, round-2/3 findings).
 */
export const VERIFIED_RELEASE_PATH_STATES = ['completed', 'restored', 'unchanged'] as const;

export interface OperationClaimRow {
  operationId: string;
  relPath: string;
  state: string;
}

export interface BlockingOperation {
  operationId: string;
  status: string;
  claims: OperationClaimRow[];
}

export interface OverlapClaim extends OperationClaimRow {
  /** The blocking reason: an active claim or unresolved evidence. */
  blocking: 'active-claim' | 'unresolved-evidence';
  /**
   * The INCOMING (requested) path this claim overlaps. Collision is
   * component-wise (ancestor containment or equality), so one blocking
   * claim can overlap several requested paths (`src` blocks `src/a.ts`
   * and `src/b.ts`), and each overlapping pair is reported once with the
   * requested path it collides with (round-6 finding 1).
   */
  requestedPath: string;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/');
}

/**
 * Unresolved evidence for one operation (baseline §4.4 second clause):
 * any path in `uncertain`/`recovery_required`; a `failed`/`reconciled`
 * operation with ANY path lacking a verified outcome (unverified
 * postimage/preimage, unrecorded mismatch — conservatively: any path not
 * in a verified-release state); or the operation itself
 * `recovery_required` (the status value F6-2/F6-4 will introduce; the
 * predicate is future-proof and stays correct if it appears).
 */
export function hasUnresolvedEvidence(app: AppDatabase, operationId: string): boolean {
  const paths = app
    .statement<{ state: string }>('SELECT state FROM operation_paths WHERE operation_id = ?')
    .all(operationId);
  if (
    paths.some((row) => (UNRESOLVED_EVIDENCE_PATH_STATES as readonly string[]).includes(row.state))
  ) {
    return true;
  }
  const operation = app
    .statement<{ status: string }>('SELECT status FROM operations WHERE id = ?')
    .get(operationId);
  if (operation === undefined) {
    return false;
  }
  if (operation.status === 'recovery_required') {
    return true;
  }
  if (operation.status === 'failed' || operation.status === 'reconciled') {
    // Failed/reconciled WITH unresolved evidence: any path without a
    // verified outcome keeps the evidence open (a known file state does
    // not by itself establish completion — F6-0 evidence-sufficiency
    // rule; never mark complete on a subset).
    return paths.some(
      (row) => !(VERIFIED_RELEASE_PATH_STATES as readonly string[]).includes(row.state),
    );
  }
  return false;
}

/**
 * THE durable blocking predicate (baseline §4.4). `true` means competing
 * work on overlapping paths is refused: the operation holds active path
 * claims or unresolved evidence. Status-independent by construction.
 */
export function blocksConflictingWork(app: AppDatabase, operationId: string): boolean {
  const paths = app
    .statement<{ state: string }>('SELECT state FROM operation_paths WHERE operation_id = ?')
    .all(operationId);
  if (paths.some((row) => (ACTIVE_CLAIM_PATH_STATES as readonly string[]).includes(row.state))) {
    return true;
  }
  return hasUnresolvedEvidence(app, operationId);
}

/**
 * Every operation of the project for which `blocksConflictingWork` is
 * true, with its path claims (F6-4 startup reconciliation and F6-5
 * recovery views consume this; the overlap check uses
 * `findOverlappingClaims`).
 */
export function listBlockingOperations(app: AppDatabase, projectId: number): BlockingOperation[] {
  const operations = app
    .statement<{ id: string; status: string }>(
      'SELECT id, status FROM operations WHERE project_id = ?',
    )
    .all(projectId);
  const blocking: BlockingOperation[] = [];
  for (const operation of operations) {
    if (!blocksConflictingWork(app, operation.id)) {
      continue;
    }
    const claims = app
      .statement<{ operation_id: string; rel_path: string; state: string }>(
        'SELECT operation_id, rel_path, state FROM operation_paths WHERE operation_id = ?',
      )
      .all(operation.id);
    blocking.push({
      operationId: operation.id,
      status: operation.status,
      claims: claims.map((row) => ({
        operationId: row.operation_id,
        relPath: normalizeRelPath(row.rel_path),
        state: row.state,
      })),
    });
  }
  return blocking;
}

/**
 * Overlap check for the intent transaction's pre-claim validation
 * (baseline §4.4): a second intent FAILS preflight when its paths collide
 * with ANY operation of the same project for which
 * `blocksConflictingWork` is true — ordinary active operations (even
 * before any mutation), operations with a `restoring` path, and
 * `uncertain`/`recovery_required`/failed-with-evidence/reconciled-with-
 * evidence operations alike. The collision set is defined by active
 * claims plus unresolved evidence, NEVER by the status flag alone.
 *
 * Matching uses the project's collision semantics (`pathsOverlap` in
 * identity.ts): component-wise equality OR ancestor containment in
 * either direction, with platform-aware case folding (case-insensitive
 * on Windows, case-sensitive elsewhere). A blocking claim on a directory
 * therefore blocks an incoming file under it, a claim on a file blocks an
 * incoming ancestor directory, and `Foo` blocks `foo` on a
 * case-insensitive file system (round-6 finding 1). Each returned claim
 * carries the `requestedPath` it collides with, so callers attach the
 * conflict to the INCOMING path, not the stored claim path. Case
 * collisions WITHIN the incoming proposal remain a preflight concern
 * (preflight.ts, C5 rules).
 */
export function findOverlappingClaims(
  app: AppDatabase,
  projectId: number,
  relPaths: readonly string[],
): OverlapClaim[] {
  if (relPaths.length === 0) {
    return [];
  }
  // Normalize separators and deduplicate the incoming paths; matching
  // itself is component-wise via pathsOverlap (not set membership).
  const wanted = [...new Set(relPaths.map(normalizeRelPath))];
  const rows = app
    .statement<{ operation_id: string; rel_path: string; state: string; status: string }>(
      `SELECT p.operation_id AS operation_id, p.rel_path AS rel_path, p.state AS state,
              o.status AS status
         FROM operation_paths p
         JOIN operations o ON o.id = p.operation_id
        WHERE o.project_id = ?`,
    )
    .all(projectId);
  const claims: OverlapClaim[] = [];
  const byOperation = new Map<string, typeof rows>();
  for (const row of rows) {
    const bucket = byOperation.get(row.operation_id) ?? [];
    bucket.push(row);
    byOperation.set(row.operation_id, bucket);
  }
  for (const [operationId, operationRows] of byOperation) {
    // The predicate is status-independent: evaluate it on the operation.
    if (!blocksConflictingWork(app, operationId)) {
      continue;
    }
    const overlapping = operationRows.filter((row) => {
      const claimPath = normalizeRelPath(row.rel_path);
      return wanted.some((requested) => pathsOverlap(claimPath, requested));
    });
    if (overlapping.length === 0) {
      continue;
    }
    const hasUnresolved = hasUnresolvedEvidence(app, operationId);
    for (const row of overlapping) {
      const relPath = normalizeRelPath(row.rel_path);
      const rowActive = (ACTIVE_CLAIM_PATH_STATES as readonly string[]).includes(row.state);
      const blocking = rowActive
        ? 'active-claim'
        : hasUnresolved
          ? 'unresolved-evidence'
          : 'active-claim';
      for (const requested of wanted) {
        if (pathsOverlap(relPath, requested)) {
          claims.push({
            operationId,
            relPath,
            state: row.state,
            blocking,
            requestedPath: requested,
          });
        }
      }
    }
  }
  return claims;
}
