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
