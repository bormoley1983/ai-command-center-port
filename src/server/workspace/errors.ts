/**
 * Typed workspace errors (F2).
 *
 * Follows the F1 AuthError contract exactly: every error carries an HTTP
 * `statusCode`, so the F0 error contract (mapErrorToEnvelope -> sendError)
 * maps them without special cases — 4xx statuses keep their status and a
 * user-safe message, and the envelope code is normalized from the status
 * vocabulary (400 -> bad_request, 409 -> conflict).
 *
 * Status vocabulary for registration:
 * - 400: the input path is missing, not a directory, inaccessible, or the
 *   alias is invalid (empty/oversized).
 * - 409: the registration conflicts with existing state — duplicate alias,
 *   duplicate root, overlapping root, or the application's private data
 *   directory (technical specification: "Reject duplicates, overlapping
 *   registered roots, and aliases of the application's private data
 *   directory.").
 *
 * F4 adds the workspace execution vocabulary (reservations, verification
 * resources, durable operations):
 * - 400: invalid reservation/operation input (run/project mismatch,
 *   missing fields, illegal status transitions, invalid identities).
 * - 404: the reservation/operation does not exist.
 * - 409: the project already has a held reservation from ANOTHER run
 *   ("Reserve the project for each executing or unresolved write
 *   attempt" — writes serialize per project), or a named verification
 *   resource is held by another reservation.
 */

export class WorkspaceError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.statusCode = statusCode;
  }
}

/**
 * The guarded-apply backend is unavailable: no identity-preserving
 * mutation primitive has been demonstrated on this runtime yet (ADR
 * 0014). The engine refuses BEFORE any journal or filesystem mutation.
 */
export function applyBackendUnavailableError(reason: string): WorkspaceError {
  return new WorkspaceError(
    409,
    `Guarded apply backend unavailable — refusing to mutate: ${reason}`,
  );
}

/**
 * A recorded precondition no longer holds at mutation time (concurrent
 * edit, absent move source, multi-link or symlinked target). The engine
 * refuses WITHOUT mutating and leaves the journal state untouched.
 */
export function applyPreconditionError(
  operationId: string,
  relPath: string,
  reason: string,
): WorkspaceError {
  return new WorkspaceError(
    409,
    `Apply precondition failed for operation ${operationId} path ${relPath}: ${reason}`,
  );
}

/** The path does not exist on this filesystem. */
export function pathNotFoundError(path: string): WorkspaceError {
  return new WorkspaceError(400, `Path does not exist: ${path}`);
}

/** The path exists but is not a directory. */
export function notADirectoryError(path: string): WorkspaceError {
  return new WorkspaceError(400, `Not a directory: ${path}`);
}

/** The directory exists but cannot be read (permissions, I/O error). */
export function inaccessibleDirectoryError(path: string): WorkspaceError {
  return new WorkspaceError(400, `Directory is not accessible: ${path}`);
}

/** The project alias is empty or oversized. */
export function invalidAliasError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

/** A project with this alias is already registered. */
export function duplicateAliasError(alias: string): WorkspaceError {
  return new WorkspaceError(409, `A project with the alias "${alias}" is already registered.`);
}

/** This directory (canonical identity) is already registered. */
export function duplicateRootError(): WorkspaceError {
  return new WorkspaceError(409, 'This directory is already registered as a project.');
}

/** This directory overlaps an already-registered project root. */
export function overlappingRootError(): WorkspaceError {
  return new WorkspaceError(
    409,
    'This directory overlaps an already registered project root. Projects must not share or nest inside one another.',
  );
}

/** The path is (or contains) the application's private data directory. */
export function privateDataDirectoryError(): WorkspaceError {
  return new WorkspaceError(
    409,
    'The application data directory holds private state and cannot be registered as a project.',
  );
}

// --- F4: reservations, verification resources, durable operations -----------

/** The reservation/operation input is invalid (mismatch, missing, illegal). */
export function invalidReservationError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

/** The reservation does not exist. */
export function reservationNotFoundError(reservationId: number): WorkspaceError {
  return new WorkspaceError(404, `Reservation ${String(reservationId)} not found.`);
}

/**
 * The project already has a held reservation from ANOTHER run — writes
 * serialize per project ("Reserve the project for each executing or
 * unresolved write attempt"; decision 0002). Typed 409.
 */
export function reservationConflictError(runId: number, holderRunId: number): WorkspaceError {
  return new WorkspaceError(
    409,
    `The project is reserved by run ${String(holderRunId)}; run ${String(runId)} cannot acquire a second write reservation (overlapping writes to the same original are not allowed).`,
  );
}

/**
 * F4 review #8 (P2): the run's held reservation is owned by a DIFFERENT
 * (live or unknown) service instance. Idempotent re-acquisition is only
 * for the SAME verified instance (the recorded `owner_pid`); an
 * ownership transfer requires the explicit reconciliation step
 * (reconcileReservationOwnership). Typed 409.
 */
export function reservationOwnershipError(
  reservationId: number,
  ownerId: number | null,
  requesterPid: number,
): WorkspaceError {
  const owner = ownerId === null ? 'an unknown (pre-v9) owner' : `process ${String(ownerId)}`;
  return new WorkspaceError(
    409,
    `Reservation ${String(reservationId)} for this run is owned by ${owner}; process ${String(requesterPid)} cannot re-acquire it — ownership transfer requires explicit reconciliation (reconcileReservationOwnership).`,
  );
}

/** A named verification resource is held by another reservation. */
export function resourceConflictError(name: string, holderReservationId: number): WorkspaceError {
  return new WorkspaceError(
    409,
    `Verification resource "${name}" is held by reservation ${String(holderReservationId)}.`,
  );
}

/** The operation input is invalid (mismatch, missing, illegal transition). */
export function invalidOperationError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

/** The operation does not exist. */
export function operationNotFoundError(operationId: string): WorkspaceError {
  return new WorkspaceError(404, `Operation ${operationId} not found.`);
}

/**
 * The live tree changed during capture (after the bounded retries):
 * "If source files change during capture, retry or fail; do not mix
 * snapshots" — the failure is typed so no partial snapshot is ever
 * recorded.
 */
export function snapshotUnstableError(attempts: number): WorkspaceError {
  return new WorkspaceError(
    409,
    `Source files changed during capture (${String(attempts)} attempts); no snapshot was recorded — snapshots never mix live states.`,
  );
}

/**
 * The materialized tree does not match the snapshot (content drift
 * between capture and materialization, or a materialization failure):
 * the tree is NOT exposed to the worker ("Verify the resulting tree
 * before exposing it to the worker").
 */
export function snapshotVerifyError(relPath: string, reason: string): WorkspaceError {
  return new WorkspaceError(
    409,
    `Materialized tree verification failed for ${relPath}: ${reason}.`,
  );
}

// --- F4.3b: bounded tool dispatch -------------------------------------------

/**
 * The calling role may not perform the action — "The coordinator and
 * reviewer are read-only. Workers can use bounded read/list/search and
 * propose writes within the approved snapshot." Typed 403.
 */
export function toolRoleError(role: string, action: string): WorkspaceError {
  return new WorkspaceError(
    403,
    `role '${role}' may not perform '${action}' (coordinator and reviewer are read-only)`,
  );
}

/**
 * The path is outside the approved scope — "New scopes require approval
 * by default." Typed 403.
 */
export function toolScopeError(relPath: string, scope: string): WorkspaceError {
  return new WorkspaceError(
    403,
    `path '${relPath}' is outside the approved ${scope} — new scopes require approval`,
  );
}

/**
 * The plan precondition for the tool is not met (no plan revision /
 * no approved revision for a write). Typed 409.
 */
export function toolPlanError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * The tool payload exceeds its bound ("bounded read/list/search").
 * Typed 400.
 */
export function toolBoundError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

/**
 * Map a path-guard refusal to a typed error: shape refusals (the
 * supplied path is malformed) are 400s; identity/security refusals
 * (unverifiable or forbidden path identity) are 403s — "If safe
 * mutation cannot be established, block that operation."
 */
export function pathRefusalError(reason: string, detail: string): WorkspaceError {
  const shapeReasons = new Set([
    'empty',
    'absolute',
    'device-path',
    'alternate-stream',
    'reserved-name',
    'traversal',
    'not-found',
    'case-collision',
  ]);
  const statusCode = shapeReasons.has(reason) ? 400 : 403;
  return new WorkspaceError(statusCode, `${reason}: ${detail}`);
}

// --- F6-1: apply-intent authorization, preflight and recovery vocabulary ----
//
// The F6-0 baseline §4.1/§4.4 concurrency rules and the ADR 0015 typed
// recovery-required error contract. Every error below is a typed 409:
// the apply-intent route refuses BEFORE any original mutation, and the
// envelope maps 409 -> conflict without special cases (F0 error
// contract).

/**
 * A durable operation already exists for this (run, proposal digest)
 * pair — the UNIQUE (run_id, proposal_digest) index is the storage
 * invariant behind it. A DIFFERENT request key targeting the same
 * accepted digest is REFUSED with this typed error carrying the existing
 * operation id: it never starts a second operation and never silently
 * returns success (baseline §4.4). Same-key replays are handled by the
 * idempotency ledger (recorded result), not by this error.
 */
export function operationExistsError(operationId: string, proposalDigest: string): WorkspaceError {
  return new WorkspaceError(
    409,
    `Operation ${operationId} already exists for run proposal digest ${proposalDigest}; a second apply intent for the same accepted digest is refused (the durable unique key (run_id, proposal_digest) rejects duplicates). Re-rereview the proposal (new digest) to authorize a new operation.`,
  );
}

/**
 * ADR 0015 typed recovery-required error: the operation (or one of its
 * paths) carries unresolved evidence — `uncertain`/`recovery_required`
 * states, a failed/reconciled operation whose paths lack verified
 * outcomes, or a digest mismatch discovered at apply time. The
 * reservation and content holds stay INTACT (baseline §4.4 release
 * rule); resolution requires explicit operator action recorded in the
 * durable journal (F6-4/F6-5 own the resolution surface). Never
 * synthesized as a silent success.
 */
export function recoveryRequiredError(operationId: string, reason: string): WorkspaceError {
  return new WorkspaceError(
    409,
    `Operation ${operationId} requires operator recovery: ${reason}. The reservation and content holds remain intact until an explicit resolution is recorded (ADR 0015 recovery-required contract).`,
  );
}

/**
 * The full three-way preflight found conflicts BEFORE any original
 * mutation (baseline §4.1/F6-1: "all target conflicts found before
 * writes"). ALL conflicts are collected and reported together (never
 * fail-fast on the first) so one review resolves every target; details
 * carry paths/kind/digests only — never file content or secrets.
 */
export function preflightConflictError(details: readonly string[]): WorkspaceError {
  return new WorkspaceError(
    409,
    `Preflight refused the apply intent: ${String(details.length)} conflict(s) found before any write — ${details.join('; ')}. Fix every listed conflict and submit a new intent (a reduced patch requires a new proposal + verified review + acceptance).`,
  );
}
