/**
 * Typed run errors (F3).
 *
 * Same contract as the F1 AuthError / F2 WorkspaceError / BoardError /
 * F3 ProviderError: every error carries an HTTP `statusCode`, so the
 * F0 error contract maps them without special cases.
 *
 * Status vocabulary (board precedent):
 * - 400: invalid input (unknown state, illegal transition, missing
 *   resume state on a blocker, malformed decision).
 * - 404: unknown run.
 * - 409: stale expected version (the expected-revision contract for
 *   run mutations and decisions — spec: "expected run version";
 *   "stale approval returns a typed 409").
 */

export class RunError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RunError';
    this.statusCode = statusCode;
  }
}

/** The referenced run does not exist (404). */
export function runNotFoundError(runId: number): RunError {
  return new RunError(404, `Run ${String(runId)} not found.`);
}

/**
 * The lifecycle transition is not allowed by the run transition table
 * (400 — board precedent for illegal lifecycle transitions).
 */
export function invalidRunTransitionError(from: string, to: string): RunError {
  return new RunError(400, `Run transition ${from} -> ${to} is not allowed.`);
}

/**
 * The mutation carried an expected state version that no longer
 * matches the stored run (typed 409 — "approvals for old revisions do
 * not start extra work", M0-03).
 */
export function staleRunVersionError(expected: number, actual: number): RunError {
  return new RunError(
    409,
    `Run was modified since it was read (expected state version ${String(expected)}, found ${String(actual)}). Reload and retry.`,
  );
}

/**
 * Entering a blocker state (paused) requires recording WHERE to resume
 * and WHY (spec: "Record the resume state and reason for each
 * blocker") — 400 when missing.
 */
export function missingResumeStateError(state: string): RunError {
  return new RunError(
    400,
    `Entering ${state} requires a resume state (the blocker's resume target).`,
  );
}

/** The run state is not part of the lifecycle vocabulary (400). */
export function invalidRunStateError(state: string): RunError {
  return new RunError(400, `Unknown run state: ${state}`);
}

/**
 * The referenced plan revision is already frozen, or the decision
 * targets a revision that does not belong to the run (409/400 per
 * caller — frozen-edit conflicts are 409).
 */
export function planRevisionConflictError(message: string): RunError {
  return new RunError(409, message);
}

/**
 * A coordinator planning call is already in flight for this run
 * (409 — F3 review P2): a second request with a fresh idempotency key
 * would reach the provider a second time while only one result can
 * commit (the loser's transaction hits a stale run version). Refuse
 * the duplicate before it spends provider quota.
 */
export function planAlreadyInProgressError(runId: number): RunError {
  return new RunError(
    409,
    `A planning call is already in progress for run ${String(runId)}; wait for it to settle.`,
  );
}

/**
 * The decision payload is malformed for its kind (e.g. a command grant
 * without the executable/arguments/working-directory/effective-policy
 * bindings — spec: "Command grants additionally bind executable,
 * arguments, working directory identity and effective policy").
 */
export function invalidDecisionError(reason: string): RunError {
  return new RunError(400, `Invalid decision: ${reason}`);
}

/** The question is not in a state that allows this operation (409). */
export function questionStateConflictError(message: string): RunError {
  return new RunError(409, message);
}

/** The referenced question does not exist (404). */
export function questionNotFoundError(questionId: number): RunError {
  return new RunError(404, `Question ${String(questionId)} not found.`);
}

/** The referenced plan revision does not exist (404). */
export function planRevisionNotFoundError(runId: number, revision: number): RunError {
  return new RunError(404, `Plan revision ${String(revision)} of run ${String(runId)} not found.`);
}

/** The run input is malformed (empty goal, bad resume state, ...) (400). */
export function invalidRunInputError(reason: string): RunError {
  return new RunError(400, `Invalid run input: ${reason}`);
}
