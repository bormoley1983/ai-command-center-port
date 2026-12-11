/**
 * Typed proposal errors (F4.5).
 *
 * Follows the WorkspaceError contract (statusCode + user-safe message;
 * the F0 envelope maps 4xx without special cases). Status vocabulary:
 * - 400: invalid proposal input (malformed findings, missing analysis
 *   result for an empty patch, illegal status target).
 * - 404: unknown proposal / operation.
 * - 409: conflicts — a review bound to a stale proposal digest, a
 *   review-cycle cap reached (the orchestration turns it into the
 *   pause with options), a check referencing another run's operation.
 */
import { WorkspaceError } from '../workspace/errors.js';

export function invalidProposalError(reason: string): WorkspaceError {
  return new WorkspaceError(400, reason);
}

export function proposalNotFoundError(id: string): WorkspaceError {
  return new WorkspaceError(404, `proposal ${id} not found`);
}

export function proposalConflictError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

export function reviewNotFoundError(id: number): WorkspaceError {
  return new WorkspaceError(404, `review ${String(id)} not found`);
}
