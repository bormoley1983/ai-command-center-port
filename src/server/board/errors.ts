/**
 * Typed board errors (F2).
 *
 * Same contract as the F1 AuthError / F2 WorkspaceError: every error
 * carries an HTTP `statusCode`, so the F0 error contract
 * (mapErrorToEnvelope -> sendError) maps them without special cases.
 *
 * Status vocabulary for board mutations (technical specification routes):
 * - 400: invalid input (empty/oversized title, unknown status, invalid
 *   transition, bad idempotency key).
 * - 404: unknown card / attempt / project.
 * - 409: conflict with existing state — stale expected revision
 *   ("stale approval returns a typed 409"), idempotency-key reuse with a
 *   different intent, attempt already finished.
 */

export class BoardError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'BoardError';
    this.statusCode = statusCode;
  }
}

/** The referenced card does not exist. */
export function cardNotFoundError(cardId: number): BoardError {
  return new BoardError(404, `Card not found: ${String(cardId)}`);
}

/** The referenced attempt does not exist. */
export function attemptNotFoundError(attemptId: number): BoardError {
  return new BoardError(404, `Attempt not found: ${String(attemptId)}`);
}

/** The referenced project does not exist. */
export function projectNotFoundError(projectId: number): BoardError {
  return new BoardError(404, `Project not found: ${String(projectId)}`);
}

/** The card title is empty or oversized. */
export function invalidTitleError(reason: string): BoardError {
  return new BoardError(400, reason);
}

/** The requested card status is not part of the lifecycle vocabulary. */
export function invalidStatusError(status: string): BoardError {
  return new BoardError(400, `Unknown card status: ${status}`);
}

/** The status transition is not allowed by the lifecycle table. */
export function invalidTransitionError(from: string, to: string): BoardError {
  return new BoardError(400, `Invalid card transition: ${from} -> ${to}`);
}

/**
 * The mutation carried an expected revision that no longer matches the
 * stored card — someone else changed it in between (typed 409 per the
 * technical specification: "stale approval returns a typed 409").
 */
export function staleRevisionError(expected: number, actual: number): BoardError {
  return new BoardError(
    409,
    `Card was modified since it was read (expected revision ${String(expected)}, found ${String(actual)}). Reload and retry.`,
  );
}

/**
 * The idempotency key is already recorded with a DIFFERENT intent — the
 * key is bound to one intent (K4 contract, technical specification:
 * "conflicting reuse ... returns a typed 409").
 */
export function idempotencyConflictError(): BoardError {
  return new BoardError(
    409,
    'Idempotency key is already recorded with a different intent. Use a new key.',
  );
}

/** The client-supplied idempotency key is empty or oversized. */
export function invalidIdempotencyKeyError(): BoardError {
  return new BoardError(
    400,
    'Idempotency key must be a non-empty string of at most 128 characters.',
  );
}

/**
 * A request with the same idempotency key is still applying (the async
 * ledger's claim phase — F3's plan flow awaits a provider call outside
 * the writer transaction). Typed 409 — retry later; the in-flight
 * request owns the key until it completes or fails.
 */
export function idempotencyInProgressError(): BoardError {
  return new BoardError(
    409,
    'A request with this idempotency key is still in progress. Retry later.',
  );
}

/** The attempt is not in a state that allows this mutation. */
export function attemptNotRunningError(attemptId: number): BoardError {
  return new BoardError(
    409,
    `Attempt ${String(attemptId)} is not running (already finished or invalid state).`,
  );
}

/** The attempt finish status is not 'succeeded' or 'failed'. */
export function invalidAttemptStatusError(status: string): BoardError {
  return new BoardError(400, `Unknown attempt finish status: ${status}`);
}

/** The card update carried no changes (revision bump alone is meaningless). */
export function noChangesError(): BoardError {
  return new BoardError(
    400,
    'Card update requires at least one change (title, details or status).',
  );
}

/** The attempt result summary is oversized. */
export function invalidResultSummaryError(): BoardError {
  return new BoardError(400, 'Attempt result summary must be at most 4000 characters.');
}

/** A route id parameter is not a positive integer (never reaches SQLite). */
export function invalidIdError(raw: string): BoardError {
  return new BoardError(400, `Invalid id: ${raw}`);
}
