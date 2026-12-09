/**
 * Typed command-execution errors (F4.4).
 *
 * Follows the WorkspaceError contract (statusCode + user-safe message;
 * the F0 envelope maps 4xx without special cases). Status vocabulary:
 * - 403: the unrestricted-mode risk acknowledgment is missing (an
 *   explicit security decision the caller must supply).
 * - 409: approval/precondition conflicts — no fresh explicit approval,
 *   a grant that does not match the resolved payload ("verify exact
 *   payload identity"), or containment capabilities unavailable
 *   ("Contained modes fail closed if the advertised capabilities are
 *   not available" — the orchestration turns this into a run pause).
 * - 500: the process adapter failed to launch or communicate with the
 *   child (an environment/infrastructure failure, not a user error).
 */
import { WorkspaceError } from '../workspace/errors.js';

/** The command lacks a fresh explicit approval (or it does not match). */
export function commandApprovalRequiredError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * A recorded grant does not bind the EXACT resolved payload — spec:
 * "Before approval show the resolved executable, arguments, working
 * directory, containment capability and access effects" + "verify exact
 * payload identity": a grant for a different executable/arguments/
 * working directory/policy never authorizes this command.
 */
export function commandPayloadMismatchError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * Containment (or the basic process capabilities) are unavailable on
 * this platform: contained mode FAILS CLOSED ("Contained modes fail
 * closed if the advertised capabilities are not available"); the
 * orchestration surfaces a pause (M0-04: "If containment is not
 * available, surface a pause").
 */
export function commandContainmentUnavailableError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * Command launch is UNAVAILABLE on this platform/host (F4 review #3,
 * P1): the launch barrier requires a verified suspended-start adapter
 * where the platform has no inherent suspended-spawn path (Windows).
 * Restart reconciliation cannot prevent early execution, so launch
 * fails closed until the adapter is verified — the orchestration
 * surfaces a pause (same semantics as the containment-unavailable
 * error).
 */
export function commandLaunchUnavailableError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/**
 * Unrestricted execution requires a persisted risk acknowledgment
 * ("Unrestricted execution requires explicit opt-in, separate command
 * approval, persisted risk acknowledgment, and observed side effects").
 */
export function commandRiskAcknowledgmentError(reason: string): WorkspaceError {
  return new WorkspaceError(403, reason);
}

/**
 * The grant was already claimed by a previous launch (F4 review #2,
 * P1): a command grant authorizes EXACTLY ONE launch — "fresh,
 * explicit approval" per command. The claim is atomic at the database
 * level (migration v10 `command_grant_claims`, PRIMARY KEY
 * decision_id). Record a fresh explicit approval for another launch.
 */
export function commandGrantConsumedError(reason: string): WorkspaceError {
  return new WorkspaceError(409, reason);
}

/** The process adapter failed (spawn/communication) — infrastructure. */
export function commandExecutionError(reason: string): WorkspaceError {
  return new WorkspaceError(500, reason);
}
