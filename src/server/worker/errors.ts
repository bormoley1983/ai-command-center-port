/**
 * Typed worker correction handoff errors (F5 remediation slice 2 —
 * full-scope review finding 1, P1).
 *
 * Follows the WorkspaceError contract (statusCode + user-safe message;
 * the F0 envelope maps 4xx without special cases). 409 — the handoff
 * cannot start in this state (no fix cycle pending, an active handoff
 * already holds the barrier).
 */
import { WorkspaceError } from '../workspace/errors.js';

export function workerHandoffError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}
