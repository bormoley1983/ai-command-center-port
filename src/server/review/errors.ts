/**
 * Typed review errors (F5-1).
 *
 * Follows the WorkspaceError contract (statusCode + user-safe message;
 * the F0 envelope maps 4xx without special cases).
 */
import { WorkspaceError } from '../workspace/errors.js';

export function reviewerInvocationNotFoundError(id: string): WorkspaceError {
  return new WorkspaceError(404, `reviewer invocation ${id} not found`);
}

export function reviewerInvocationConflictError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * The acceptance-gate refusal: an ordinary acceptance requires a VERIFIED
 * review whose outcome is `approved`, bound to the current proposal digest
 * (ADR 0007 outcome-aware gate). The message stays actionable: re-review
 * the current proposal (a fresh service-owned invocation) or take one of
 * the existing safe transitions.
 */
export function unverifiedReviewError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}
