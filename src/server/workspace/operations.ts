/**
 * Durable operations (F4.1).
 *
 * Technical specification ("Run and provider contracts" record table):
 * "Durable operation: Operation ID and kind, authorized input identity,
 * intent/start/completion markers, owner evidence, and output or
 * reconciliation status. Application also records per-path before/after
 * identities."
 *
 * Contract:
 * - The INTENT marker is persisted BEFORE any mutation ("Persist
 *   application intent and the expected before/after identities per
 *   path before mutating" — spec: Integration and restart). Status
 *   walks intent -> started -> completed | failed; illegal transitions
 *   are typed 400s.
 * - `authorized_input_identity` binds the operation to the approved
 *   input it acts under (the approved plan revision digest or a
 *   command-grant digest — F4.4/F4.5 supply the digests).
 * - `owner_evidence` records process/service identity evidence;
 *   termination requires verified ownership (F4.4's process adapter
 *   writes it).
 * - Per-path rows (`operation_paths`) carry the project-root-RELATIVE
 *   path, before/after identity documents (JSON — the F4.2 snapshot
 *   identity format) and the per-path state (pending | applied |
 *   restored | unchanged | uncertain — the spec's "verified applied,
 *   restored, unchanged and uncertain paths").
 * - Operation-level STARTUP reconciliation is F6 ("Reconcile
 *   interrupted operations and locks on startup"); this module provides
 *   the durable record the reconciliation reads.
 * - Identities are validated as JSON objects with a string `kind`
 *   (the F4.2 format extends them; the store refuses malformed
 *   documents rather than storing them).
 */
import { randomUUID } from 'node:crypto';
import { proposedContentDir, type ContentStoreOptions } from './content-store.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getRun } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import { invalidOperationError, operationNotFoundError } from './errors.js';

/** Operation lifecycle (migration v7 `operations.status`). */
/**
 * Operation status. `recovery_required` (ADR 0015 §3) is the durable row
 * state for an operation whose effect could not be verified — the
 * `operations.status` column has no CHECK constraint
 * (migrations-workspace.ts), so it persists without a table rebuild.
 */
export type OperationStatus =
  'intent' | 'started' | 'completed' | 'failed' | 'reconciled' | 'recovery_required';

/**
 * Per-path lifecycle — the full `operation_paths.state` CHECK vocabulary
 * (rebuilt by migration 34) the F6-2 guarded-apply/rollback engine writes:
 * pending → applied → completed (postimage verified) or restoring →
 * restored (preimage verified) / unchanged (expected-outcome verification
 * recorded) / uncertain / recovery_required / skipped. Intermediate
 * `restoring` never releases a blocking claim (baseline §4).
 */
export type OperationPathState =
  | 'pending'
  | 'applied'
  | 'completed'
  | 'restoring'
  | 'restored'
  | 'unchanged'
  | 'uncertain'
  | 'recovery_required'
  | 'skipped';

export interface OperationRecord {
  id: string;
  kind: string;
  runId: number;
  projectId: number;
  reservationId: number | null;
  planRevisionId: number | null;
  status: OperationStatus;
  authorizedInputIdentity: string | null;
  intentAt: string;
  startedAt: string | null;
  completedAt: string | null;
  ownerEvidence: string | null;
  output: string | null;
  reconciliationStatus: string | null;
  /** F6-1 (migration 34): the accepted proposal digest this intent binds. */
  proposalDigest: string | null;
  /** F6-1 (migration 34): the acceptance decision id recorded in the SAME transaction. */
  decisionId: string | null;
  /** F6-1 (migration 34): the durable three-way preflight evidence document. */
  preflightResult: string | null;
}

export interface OperationPathRecord {
  id: number;
  operationId: string;
  relPath: string;
  beforeIdentity: string | null;
  afterIdentity: string | null;
  state: OperationPathState;
}

export interface OperationDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
}

interface OperationRow {
  id: string;
  kind: string;
  run_id: number;
  project_id: number;
  reservation_id: number | null;
  plan_revision_id: number | null;
  status: string;
  authorized_input_identity: string | null;
  intent_at: string;
  started_at: string | null;
  completed_at: string | null;
  owner_evidence: string | null;
  output_json: string | null;
  reconciliation_status: string | null;
  proposal_digest: string | null;
  decision_id: string | null;
  preflight_result: string | null;
}

interface OperationPathRow {
  id: number;
  operation_id: string;
  rel_path: string;
  before_identity: string | null;
  after_identity: string | null;
  state: string;
}

const OPERATION_COLUMNS = `id, kind, run_id, project_id, reservation_id, plan_revision_id,
  status, authorized_input_identity, intent_at, started_at, completed_at,
  owner_evidence, output_json, reconciliation_status,
  proposal_digest, decision_id, preflight_result`;
const PATH_COLUMNS = 'id, operation_id, rel_path, before_identity, after_identity, state';

function toOperation(row: OperationRow): OperationRecord {
  return {
    id: row.id,
    kind: row.kind,
    runId: row.run_id,
    projectId: row.project_id,
    reservationId: row.reservation_id,
    planRevisionId: row.plan_revision_id,
    status: row.status as OperationStatus,
    authorizedInputIdentity: row.authorized_input_identity,
    intentAt: row.intent_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    ownerEvidence: row.owner_evidence,
    output: row.output_json,
    reconciliationStatus: row.reconciliation_status,
    proposalDigest: row.proposal_digest,
    decisionId: row.decision_id,
    preflightResult: row.preflight_result,
  };
}

function toPath(row: OperationPathRow): OperationPathRecord {
  return {
    id: row.id,
    operationId: row.operation_id,
    relPath: row.rel_path,
    beforeIdentity: row.before_identity,
    afterIdentity: row.after_identity,
    state: row.state as OperationPathState,
  };
}

/**
 * Validate an identity document: a JSON object with a string `kind`
 * (extra fields allowed — the F4.2 snapshot identity format extends
 * them). Malformed documents are refused (400), never stored.
 */
function validateIdentity(value: unknown, label: string): string {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as { kind?: unknown }).kind !== 'string'
  ) {
    throw invalidOperationError(`${label} must be a JSON object with a string "kind"`);
  }
  return JSON.stringify(value);
}

function requireOperation(app: AppDatabase, operationId: string): OperationRow {
  const row = app
    .statement<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM operations WHERE id = ?`)
    .get(operationId);
  if (row === undefined) {
    throw operationNotFoundError(operationId);
  }
  return row;
}

/**
 * Record the operation INTENT (persisted BEFORE any mutation). The run
 * must exist (typed 404) and belong to the project; an optional
 * reservation must exist, be held, and belong to the project AND the
 * run (F4 review #9 — project-only matching would let an operation bind
 * a reservation held by another run of the same project); an optional
 * plan revision must exist and belong to the run.
 */
export function recordOperationIntent(
  app: AppDatabase,
  input: {
    kind: string;
    runId: number;
    projectId: number;
    reservationId?: number;
    planRevisionId?: number;
    authorizedInputIdentity?: unknown;
    /**
     * F6-1 (migration 34, ADR 0013): the apply-intent extension. These
     * three fields are ONLY set by the F6 apply-intent route (the sole
     * intent writer, baseline §4.1); they persist the accepted proposal
     * digest, the acceptance decision recorded in the SAME transaction,
     * and the durable three-way preflight evidence. The UNIQUE
     * (run_id, proposal_digest) index enforces one operation per
     * accepted digest per run at the storage level.
     */
    proposalDigest?: string;
    decisionId?: string;
    preflightResult?: unknown;
  },
  deps: OperationDeps = {},
): OperationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const id = randomUUID();
  const authorized =
    input.authorizedInputIdentity === undefined
      ? null
      : validateIdentity(input.authorizedInputIdentity, 'authorized_input_identity');
  const preflight =
    input.preflightResult === undefined
      ? null
      : validateIdentity(input.preflightResult, 'preflight_result');
  return withWriteTransaction(app, () => {
    const run = getRun(app, input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    if (run.projectId !== input.projectId) {
      throw invalidOperationError(
        `run ${String(input.runId)} belongs to project ${String(run.projectId)}, not ${String(input.projectId)}`,
      );
    }
    if (input.reservationId !== undefined) {
      const reservation = app
        .statement<{ state: string; project_id: number; run_id: number }>(
          'SELECT state, project_id, run_id FROM reservations WHERE id = ?',
        )
        .get(input.reservationId);
      if (reservation === undefined) {
        throw invalidOperationError(`reservation ${String(input.reservationId)} not found`);
      }
      if (reservation.state !== 'held') {
        throw invalidOperationError(
          `reservation ${String(input.reservationId)} is ${reservation.state}; operations require a held reservation`,
        );
      }
      if (reservation.project_id !== input.projectId) {
        throw invalidOperationError(
          `reservation ${String(input.reservationId)} belongs to another project`,
        );
      }
      // F4 review #9 (P2): the reservation must belong to THIS RUN too —
      // project-only matching let an operation bind a reservation held
      // by another run of the same project (misassigned ownership).
      if (reservation.run_id !== input.runId) {
        throw invalidOperationError(
          `reservation ${String(input.reservationId)} belongs to run ${String(reservation.run_id)}, not run ${String(input.runId)}`,
        );
      }
    }
    if (input.planRevisionId !== undefined) {
      const revision = app
        .statement<{ run_id: number }>('SELECT run_id FROM plan_revisions WHERE id = ?')
        .get(input.planRevisionId);
      // Optional chain: an unknown revision (undefined) never matches
      // the run id — same refusal, one expression (lint contract).
      if (revision?.run_id !== input.runId) {
        throw invalidOperationError(
          `plan revision ${String(input.planRevisionId)} does not belong to run ${String(input.runId)}`,
        );
      }
    }
    app
      .statement(
        `INSERT INTO operations
           (id, kind, run_id, project_id, reservation_id, plan_revision_id, status,
            authorized_input_identity, intent_at, proposal_digest, decision_id, preflight_result)
         VALUES (?, ?, ?, ?, ?, ?, 'intent', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.runId,
        input.projectId,
        input.reservationId ?? null,
        input.planRevisionId ?? null,
        authorized,
        now,
        input.proposalDigest ?? null,
        input.decisionId ?? null,
        preflight,
      );
    return toOperation(requireOperation(app, id));
  });
}

/** Load an operation (typed 404 when missing). */
export function getOperation(app: AppDatabase, operationId: string): OperationRecord {
  return toOperation(requireOperation(app, operationId));
}

/**
 * Mark the operation STARTED (intent -> started). `ownerEvidence`
 * records the process/service identity evidence (F4.4's adapter writes
 * it; termination requires verified ownership). Illegal transitions
 * are typed 400s.
 */
export function markOperationStarted(
  app: AppDatabase,
  operationId: string,
  input: { ownerEvidence?: unknown },
  deps: OperationDeps = {},
): OperationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const owner =
    input.ownerEvidence === undefined
      ? null
      : validateIdentity(input.ownerEvidence, 'owner_evidence');
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'intent') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; only an intent operation can start`,
      );
    }
    app
      .statement(
        `UPDATE operations SET status = 'started', started_at = ?, owner_evidence = ? WHERE id = ?`,
      )
      .run(now, owner, operationId);
    return toOperation(requireOperation(app, operationId));
  });
}

/**
 * Hold a completed operation for recovery: aggregate verification ran
 * after the engine committed, and a mismatch must still become a
 * durable, recoverable state rather than a completed journal.
 */
export function holdCompletedOperationForRecovery(
  app: AppDatabase,
  operationId: string,
): OperationRecord {
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'completed') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; only a completed operation can be held for recovery`,
      );
    }
    app
      .statement(`UPDATE operations SET status = 'recovery_required' WHERE id = ?`)
      .run(operationId);
    return toOperation(requireOperation(app, operationId));
  });
}

/**
 * Mark the operation COMPLETED (started -> completed) with the output
 * and/or reconciliation status. Illegal transitions are typed 400s.
 */
export function markOperationCompleted(
  app: AppDatabase,
  operationId: string,
  input: { output?: unknown; reconciliationStatus?: string },
  deps: OperationDeps = {},
): OperationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const output = input.output === undefined ? null : JSON.stringify(input.output as object);
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'started') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; only a started operation can complete`,
      );
    }
    app
      .statement(
        `UPDATE operations SET status = 'completed', completed_at = ?, output_json = ?, reconciliation_status = ?
         WHERE id = ?`,
      )
      .run(now, output, input.reconciliationStatus ?? null, operationId);
    return toOperation(requireOperation(app, operationId));
  });
}

export interface ChildIdentityInput {
  /** The child's process id (verified: the spawn handle is ours). */
  pid: number;
  /** The server instance identity (ownership evidence). */
  serviceInstance: string;
  /** The launch token the started record carries. */
  launchToken: string;
  /** When the child identity was verified/persisted (ISO). */
  verifiedAt: string;
}

/**
 * Record the VERIFIED CHILD identity on a started operation (F4 review
 * #3, P1): the pre-launch record identifies the SERVICE; this merges
 * the child's durable identity (pid + service instance + launch token
 * + verification time) into `owner_evidence`. The gate calls it between
 * spawn and release — a failed record fails the launch CLOSED (the
 * child never runs unrecorded). Requires status 'started' (the owner
 * evidence written by markOperationStarted); illegal transitions are
 * typed 400s.
 */
export function recordOperationChildIdentity(
  app: AppDatabase,
  operationId: string,
  input: ChildIdentityInput,
): OperationRecord {
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'started') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; child identity records on a started operation`,
      );
    }
    // Merge onto the existing owner evidence (the service identity the
    // gate wrote at start). A missing/invalid base is refused loudly —
    // the started record must carry the service evidence.
    let owner: Record<string, unknown> = {};
    if (row.owner_evidence !== null) {
      const parsed = JSON.parse(row.owner_evidence) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw invalidOperationError(
          `operation ${operationId} owner_evidence is not an identity document`,
        );
      }
      owner = parsed as Record<string, unknown>;
    }
    const merged = {
      ...owner,
      child: {
        pid: input.pid,
        serviceInstance: input.serviceInstance,
        launchToken: input.launchToken,
        verifiedAt: input.verifiedAt,
      },
    };
    app
      .statement('UPDATE operations SET owner_evidence = ? WHERE id = ?')
      .run(validateIdentity(merged, 'owner_evidence'), operationId);
    return toOperation(requireOperation(app, operationId));
  });
}

/**
 * Mark the operation FAILED (intent|started -> failed) with the output
 * and/or reconciliation status ("A running or uncertain child, patch,
 * external request or approval pauses with its evidence"). Illegal
 * transitions are typed 400s.
 */
export function markOperationFailed(
  app: AppDatabase,
  operationId: string,
  input: { output?: unknown; reconciliationStatus?: string },
  deps: OperationDeps = {},
): OperationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const output = input.output === undefined ? null : JSON.stringify(input.output as object);
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'intent' && row.status !== 'started') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; only an intent or started operation can fail`,
      );
    }
    app
      .statement(
        `UPDATE operations SET status = 'failed', completed_at = ?, output_json = ?, reconciliation_status = ?
         WHERE id = ?`,
      )
      .run(now, output, input.reconciliationStatus ?? null, operationId);
    return toOperation(requireOperation(app, operationId));
  });
}

/**
 * Record per-path identities for an operation (the expected
 * preimage/postimage identities, persisted BEFORE mutating — spec:
 * "Persist application intent and the expected before/after identities
 * per path before mutating"). `afterIdentity` is the INTENDED
 * postimage recorded at intent time (F4.3b/F4.5); F6 overwrites it
 * with the OBSERVED postimage at application time (a mismatch is the
 * F6 conflict signal). Duplicate rel_paths within one operation
 * conflict (typed 400).
 */
export function recordOperationPaths(
  app: AppDatabase,
  operationId: string,
  paths: Array<{ relPath: string; beforeIdentity?: unknown; afterIdentity?: unknown }>,
  options: ContentStoreOptions = {},
): OperationPathRecord[] {
  return withWriteTransaction(app, () => {
    // F5-5 slice 5 round-3 (P1): FENCE registration against missing
    // bytes — a reference to missing bytes can never be committed. A
    // writer that paused past the claim's grace window may find the
    // object already cleaned up; the registration is rejected (typed
    // error) instead of committing a dangling reference. Under the SAME
    // write lock as cleanup (BEGIN IMMEDIATE) the two cannot interleave:
    // either the reference commits (bytes verified present) or cleanup
    // unlinks first and this registration is rejected.
    assertContentBytesPresent(app, paths, options);
    requireOperation(app, operationId);
    for (const entry of paths) {
      if (entry.relPath.trim() === '') {
        throw invalidOperationError('operation paths must be non-empty');
      }
      const existing = app
        .statement('SELECT 1 AS one FROM operation_paths WHERE operation_id = ? AND rel_path = ?')
        .get(operationId, entry.relPath);
      if (existing !== undefined) {
        // Duplicate rel_paths within one operation conflict (the UNIQUE
        // constraint would surface as a raw SQLite error otherwise).
        throw invalidOperationError(
          `operation ${operationId} already records path ${entry.relPath}`,
        );
      }
      const before =
        entry.beforeIdentity === undefined
          ? null
          : validateIdentity(entry.beforeIdentity, 'before_identity');
      const after =
        entry.afterIdentity === undefined
          ? null
          : validateIdentity(entry.afterIdentity, 'after_identity');
      app
        .statement(
          `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
           VALUES (?, ?, ?, ?, 'pending')`,
        )
        .run(operationId, entry.relPath, before, after);
    }
    // F5-5 slice 5 round-2 (P1 — the reuse race): registration RELEASES
    // the publication protection claims — the committed operation-path
    // references protect the objects from here on (cleanup's reference
    // check takes over). Same transaction as the path inserts: the claim
    // can never be released before the references commit, nor survive
    // them.
    releaseContentClaims(app, paths);
    return listOperationPaths(app, operationId);
  });
}

/**
 * F5-5 slice 5 round-2: release the publication claims for the digests
 * registered by a path recording (before + after identities). Identities
 * arrive as objects (the tool flow) or JSON strings (defensive); a
 * malformed identity carries no evidence and releases nothing.
 */
function releaseContentClaims(
  app: AppDatabase,
  paths: Array<{ relPath: string; beforeIdentity?: unknown; afterIdentity?: unknown }>,
): void {
  const digests = new Set<string>();
  for (const entry of paths) {
    for (const identity of [entry.beforeIdentity, entry.afterIdentity]) {
      // Round-5 scope: release ONLY the claims of identities that are
      // actually proposal-content store references (contentStore: true).
      const digest = contentStoreIdentityDigest(identity);
      if (digest !== undefined) {
        digests.add(digest);
      }
    }
  }
  if (digests.size === 0) {
    return;
  }
  const placeholders = [...digests].map(() => '?').join(', ');
  // The claim row is NOT deleted — it is the permanent marker that the
  // digest IS a proposal-content object (the fence below scopes itself to
  // claim-row digests, so ordinary snapshot identities — hashes of
  // workspace files, never published — are never fenced). The row stays
  // with status 'registered'; only 'claimed' rows within the grace window
  // defer cleanup (activeContentClaim).
  app
    .statement(
      `UPDATE retention_content_claims SET status = 'registered', updated_at = ? WHERE digest IN (${placeholders})`,
    )
    .run(new Date().toISOString(), ...digests);
}

/**
 * F5-5 slice 5 (round-5 review): the digest of an identity that ACTUALLY
 * references the proposal-content store — marked with `contentStore: true`
 * at publication (tools.ts). Ordinary workspace/snapshot identities (no
 * marker) are never store references — even when their hash coincides with
 * a published object's digest (content-addressed collision).
 */
function contentStoreIdentityDigest(identity: unknown): string | undefined {
  const hexDigest = /^([0-9a-f]{64})$/;
  let obj: unknown = identity;
  if (typeof identity === 'string') {
    try {
      obj = JSON.parse(identity);
    } catch {
      return undefined; // malformed identity: no evidence
    }
  }
  if (obj === null || typeof obj !== 'object') {
    return undefined;
  }
  const record = obj as { contentStore?: unknown; digest?: unknown };
  if (record.contentStore !== true) {
    return undefined; // not a store reference
  }
  return typeof record.digest === 'string' && hexDigest.test(record.digest)
    ? record.digest
    : undefined;
}

/**
 * F5-5 slice 5 round-3: every registered content digest must resolve to
 * bytes present in the content store — a dangling reference can never be
 * committed. When the database has no derivable content store (in-memory
 * test databases), there are no content objects to reference and the
 * fence is vacuous.
 */
function assertContentBytesPresent(
  app: AppDatabase,
  paths: Array<{ relPath: string; beforeIdentity?: unknown; afterIdentity?: unknown }>,
  options: ContentStoreOptions,
): void {
  // Scope the fence to identities that ACTUALLY reference proposal-content:
  // the claim table is the registry of published content digests (a row
  // exists for every digest storeProposedContent ever published). Ordinary
  // snapshot identities — hashes of workspace files, never published — have
  // no claim row and are never fenced (round-4 review P1: a normal snapshot
  // containing an unpublished file must still register).
  const digests = new Set<string>();
  for (const entry of paths) {
    for (const identity of [entry.beforeIdentity, entry.afterIdentity]) {
      // Round-5 scope: ONLY identities marked as proposal-content store
      // references (contentStore: true) are fenced. A workspace/snapshot
      // identity whose hash coincides with a published object's digest is
      // NOT a store reference — its registration is never blocked by the
      // store's state.
      const digest = contentStoreIdentityDigest(identity);
      if (digest !== undefined) {
        digests.add(digest);
      }
    }
  }
  if (digests.size === 0) {
    return; // no store-referencing identities: nothing to verify
  }
  const placeholders = [...digests].map(() => '?').join(', ');
  const claimed = new Set(
    (
      app
        .statement(`SELECT digest FROM retention_content_claims WHERE digest IN (${placeholders})`)
        .all(...digests) as Array<{ digest: string }>
    ).map((row) => row.digest),
  );
  if (claimed.size === 0) {
    return; // no proposal-content identities: nothing to verify
  }
  let dir: string;
  try {
    dir = proposedContentDir(app, options);
  } catch {
    return; // no content store (in-memory without an override): nothing to verify
  }
  const missing = new Set<string>();
  for (const digest of claimed) {
    if (!existsSync(join(dir, digest))) {
      missing.add(digest);
    }
  }
  if (missing.size > 0) {
    const first = [...missing][0]!;
    throw new Error(
      `cannot register operation paths: content bytes missing for ${missing.size} digest(s) (first: ${first.slice(0, 12)}…) — republish the content and retry`,
    );
  }
}

/**
 * Update a path's identities/state (the observed postimage + the
 * per-path outcome: applied | restored | unchanged | uncertain).
 */
export function updateOperationPath(
  app: AppDatabase,
  operationId: string,
  relPath: string,
  input: {
    beforeIdentity?: unknown;
    afterIdentity?: unknown;
    state?: OperationPathState;
  },
): OperationPathRecord {
  return withWriteTransaction(app, () => {
    const row = app
      .statement<OperationPathRow>(
        `SELECT ${PATH_COLUMNS} FROM operation_paths
         WHERE operation_id = ? AND rel_path = ?`,
      )
      .get(operationId, relPath);
    if (row === undefined) {
      throw invalidOperationError(`operation ${operationId} has no recorded path ${relPath}`);
    }
    const before =
      input.beforeIdentity === undefined
        ? row.before_identity
        : validateIdentity(input.beforeIdentity, 'before_identity');
    const after =
      input.afterIdentity === undefined
        ? row.after_identity
        : validateIdentity(input.afterIdentity, 'after_identity');
    const state = input.state ?? (row.state as OperationPathState);
    app
      .statement(
        `UPDATE operation_paths SET before_identity = ?, after_identity = ?, state = ?
         WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(before, after, state, operationId, relPath);
    const updated = app
      .statement<OperationPathRow>(
        `SELECT ${PATH_COLUMNS} FROM operation_paths
         WHERE operation_id = ? AND rel_path = ?`,
      )
      .get(operationId, relPath);
    return toPath(updated!);
  });
}

/** List an operation's paths (insertion order). */
export function listOperationPaths(app: AppDatabase, operationId: string): OperationPathRecord[] {
  return app
    .statement<OperationPathRow>(
      `SELECT ${PATH_COLUMNS} FROM operation_paths WHERE operation_id = ? ORDER BY id`,
    )
    .all(operationId)
    .map(toPath);
}

/** List operations (optionally filtered by run and/or status).
 *  Ordered by INSERTION (rowid) — the append-only log order: `id` is a
 *  random UUID (lexicographic order would be meaningless), and
 *  `intent_at` ties under an injected fixed clock. Proposal assembly
 *  depends on this order (the worker's proposal sequence). */
export function listOperations(
  app: AppDatabase,
  filter: { runId?: number; status?: OperationStatus } = {},
): OperationRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.runId !== undefined) {
    clauses.push('run_id = ?');
    params.push(filter.runId);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return app
    .statement<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM operations${where} ORDER BY rowid`)
    .all(...params)
    .map(toOperation);
}

/** Migration-35 apply-plan + checkpoint view of an operation path. */
export interface OperationPlanRecord extends OperationPathRecord {
  operationType: string | null;
  orderIndex: number | null;
  expectedPostimageDigest: string | null;
  expectedMode: number | null;
  sourceRelPath: string | null;
  preimageDigest: string | null;
  preimageContentRef: string | null;
  appliedDigest: string | null;
  appliedMode: number | null;
  appliedAt: string | null;
  /** Round-10 (migration 36): observed post-mutation target identity (JSON). */
  appliedIdentity: string | null;
  /** Round-10 (migration 36): observed pre-mutation mode bits. */
  preimageMode: number | null;
}

interface OperationPlanRow extends OperationPathRow {
  operationType: string | null;
  orderIndex: number | null;
  expectedPostimageDigest: string | null;
  expectedMode: number | null;
  sourceRelPath: string | null;
  preimageDigest: string | null;
  preimageContentRef: string | null;
  appliedDigest: string | null;
  appliedMode: number | null;
  appliedAt: string | null;
  appliedIdentity: string | null;
  preimageMode: number | null;
}

const PLAN_COLUMNS = `${PATH_COLUMNS}, operation_type AS operationType, order_index AS orderIndex,
  expected_postimage_digest AS expectedPostimageDigest, expected_mode AS expectedMode,
  source_rel_path AS sourceRelPath, preimage_digest AS preimageDigest,
  preimage_content_ref AS preimageContentRef, applied_digest AS appliedDigest,
  applied_mode AS appliedMode, applied_at AS appliedAt,
  applied_identity AS appliedIdentity, preimage_mode AS preimageMode`;

function toPlan(row: OperationPlanRow): OperationPlanRecord {
  return {
    ...toPath(row),
    operationType: row.operationType,
    orderIndex: row.orderIndex,
    expectedPostimageDigest: row.expectedPostimageDigest,
    expectedMode: row.expectedMode,
    sourceRelPath: row.sourceRelPath,
    preimageDigest: row.preimageDigest,
    preimageContentRef: row.preimageContentRef,
    appliedDigest: row.appliedDigest,
    appliedMode: row.appliedMode,
    appliedAt: row.appliedAt,
    appliedIdentity: row.appliedIdentity,
    preimageMode: row.preimageMode,
  };
}

const APPLY_OPERATION_TYPES = ['create', 'edit', 'delete', 'move'] as const;

/**
 * Record the ordered apply plan columns (migration 35) on existing
 * operation_paths rows (F6-2 S3). Fails closed on unknown operation types,
 * invalid order indexes, or paths that were never recorded.
 */
export function recordApplyPlan(
  app: AppDatabase,
  operationId: string,
  plan: Array<{
    relPath: string;
    operationType: string;
    orderIndex: number;
    expectedPostimageDigest?: string | null;
    expectedMode?: number | null;
    sourceRelPath?: string | null;
  }>,
): void {
  withWriteTransaction(app, () => {
    requireOperation(app, operationId);
    for (const entry of plan) {
      if (
        !APPLY_OPERATION_TYPES.includes(
          entry.operationType as (typeof APPLY_OPERATION_TYPES)[number],
        )
      ) {
        throw invalidOperationError(`unknown apply operation type: ${entry.operationType}`);
      }
      if (!Number.isInteger(entry.orderIndex) || entry.orderIndex < 0) {
        throw invalidOperationError(
          `order_index must be a non-negative integer for path ${entry.relPath}`,
        );
      }
      const result = app
        .statement(
          `UPDATE operation_paths
              SET operation_type = ?, order_index = ?, expected_postimage_digest = ?,
                  expected_mode = ?, source_rel_path = ?
            WHERE operation_id = ? AND rel_path = ?`,
        )
        .run(
          entry.operationType,
          entry.orderIndex,
          entry.expectedPostimageDigest ?? null,
          entry.expectedMode ?? null,
          entry.sourceRelPath ?? null,
          operationId,
          entry.relPath,
        );
      if (result.changes === 0) {
        throw invalidOperationError(
          `operation ${operationId} has no recorded path ${entry.relPath}`,
        );
      }
    }
  });
}

/** The operation's plan rows in application order (order_index, then id). */
export function listOperationPlans(app: AppDatabase, operationId: string): OperationPlanRecord[] {
  return app
    .statement<OperationPlanRow>(
      `SELECT ${PLAN_COLUMNS} FROM operation_paths WHERE operation_id = ?
       ORDER BY (order_index IS NULL), order_index, id`,
    )
    .all(operationId)
    .map(toPlan);
}

/**
 * Journal a checkpoint on one operation path (F6-2 S3/S4): state and/or
 * preimage/applied facts. Identity columns are never touched here — they
 * belong to the recorded plan (recordOperationPaths).
 */
export function checkpointOperationPath(
  app: AppDatabase,
  operationId: string,
  relPath: string,
  patch: {
    state?: OperationPathState;
    preimageDigest?: string | null;
    preimageContentRef?: string | null;
    appliedDigest?: string | null;
    appliedMode?: number | null;
    appliedAt?: string | null;
    appliedIdentity?: string | null;
    preimageMode?: number | null;
  },
): void {
  const assignments: string[] = [];
  const params: Array<string | number | null> = [];
  if (patch.state !== undefined) {
    assignments.push('state = ?');
    params.push(patch.state);
  }
  if (patch.preimageDigest !== undefined) {
    assignments.push('preimage_digest = ?');
    params.push(patch.preimageDigest);
  }
  if (patch.preimageContentRef !== undefined) {
    assignments.push('preimage_content_ref = ?');
    params.push(patch.preimageContentRef);
  }
  if (patch.appliedDigest !== undefined) {
    assignments.push('applied_digest = ?');
    params.push(patch.appliedDigest);
  }
  if (patch.appliedMode !== undefined) {
    assignments.push('applied_mode = ?');
    params.push(patch.appliedMode);
  }
  if (patch.appliedAt !== undefined) {
    assignments.push('applied_at = ?');
    params.push(patch.appliedAt);
  }
  if (patch.appliedIdentity !== undefined) {
    assignments.push('applied_identity = ?');
    params.push(patch.appliedIdentity);
  }
  if (patch.preimageMode !== undefined) {
    assignments.push('preimage_mode = ?');
    params.push(patch.preimageMode);
  }
  if (assignments.length === 0) {
    return;
  }
  withWriteTransaction(app, () => {
    const result = app
      .statement(
        `UPDATE operation_paths SET ${assignments.join(', ')}
         WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(...params, operationId, relPath);
    if (result.changes === 0) {
      throw invalidOperationError(`operation ${operationId} has no recorded path ${relPath}`);
    }
  });
}

/**
 * Transition a started operation to recovery_required (F6-2 S3): a
 * mutation attempt could not be verified. Blocking — no automatic retry;
 * reservation and content holds remain intact (ADR 0015).
 */
export function markOperationRecoveryRequired(
  app: AppDatabase,
  operationId: string,
  input: { reason?: string } = {},
  deps: OperationDeps = {},
): OperationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = requireOperation(app, operationId);
    if (row.status !== 'started') {
      throw invalidOperationError(
        `operation ${operationId} is ${row.status}; only a started operation can enter recovery_required`,
      );
    }
    let priorOwner: Record<string, unknown> = {};
    if (row.owner_evidence !== null) {
      try {
        priorOwner = JSON.parse(row.owner_evidence) as Record<string, unknown>;
      } catch {
        priorOwner = {};
      }
    }
    app
      .statement(
        `UPDATE operations SET status = 'recovery_required', owner_evidence = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify({
          ...priorOwner,
          recoveryRequiredAt: now,
          recoveryReason: input.reason ?? 'unverifiable postimage',
        }),
        operationId,
      );
    return toOperation(requireOperation(app, operationId));
  });
}
