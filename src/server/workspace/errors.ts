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
