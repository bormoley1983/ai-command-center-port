/**
 * Command approvals (F4.7a) — the governed command-approval surface on the
 * run screen.
 *
 * Renders while a run is in `awaiting_command_approval`: the RESOLVED
 * command display the operator must see to decide it (executable,
 * arguments, working directory, purpose, access effects) + the
 * `containmentStatus` probed at request time. The display is the snapshot
 * the worker resolved when approval was requested (server: the
 * `command_approvals` row, migration v12) — NOT a re-resolution — so what
 * the operator approves is exactly what was resolved.
 *
 * Controls: **Approve** (grant) and **Deny**. Both are explicit, and the
 * grant the parent builds binds the EXACT displayed payload (executable /
 * arguments / working directory / effective policy) plus the approved plan
 * revision — the gate re-verifies that binding at execute time, so plan
 * inclusion alone never authorizes a launch (M0-04).
 *
 * Fail closed (M0-04): when `containmentStatus.available === false` (no
 * verified containment adapter on this platform), the component surfaces
 * the **containment-unavailable / pause** state as an alert. The execute
 * path refuses in that state (server-side); the run stays blocked until
 * containment is available or the command is denied.
 *
 * Execution (the post-grant `execute` step) is intentionally NOT here: a
 * grant moves the run back to `executing` and resolves the pending
 * approval, so execution is driven by the worker loop / a separate
 * post-grant surface.
 *
 * Interaction contracts (the board's K/A patterns, as RunsPanel):
 * - K6: semantic <button> controls;
 * - K2: controls disabled while a mutation is in flight (busy);
 * - K4/K8: mutations run through the parent's onSubmit (caller-owned
 *   idempotency key + the board's error strip) — this component only
 *   renders and delegates.
 */
import { useId, type JSX } from 'react';
import type { CommandApprovalRecord } from './runs-api.js';

export interface CommandApprovalsProps {
  /** The pending approval + its resolved display snapshot (run detail). */
  pendingCommand: CommandApprovalRecord;
  /** A board mutation is in flight (K2). */
  busy: boolean;
  /** Approve = grant (the parent binds the grant to the displayed payload). */
  onApprove: () => void;
  /** Deny = explicit denial (resumes the run without the command). */
  onDeny: () => void;
}

export function CommandApprovals(props: CommandApprovalsProps): JSX.Element {
  const { pendingCommand, busy, onApprove, onDeny } = props;
  const headingId = useId();
  const display = pendingCommand.display;
  const containment = display.containmentStatus;
  return (
    <div
      role="group"
      aria-labelledby={headingId}
      className="command-approvals"
      data-testid="command-approvals"
    >
      <h5 id={headingId} data-testid="command-approval-heading">
        Command approval — <span data-testid="command-id">{display.commandId}</span>
      </h5>

      <dl className="command-display" data-testid="command-display">
        <dt>Executable</dt>
        <dd data-testid="command-executable">
          <code>{display.executable}</code>
          {display.executable !== display.plannedExecutable && (
            <span className="command-planned" data-testid="command-planned-executable">
              {' '}
              (planned: {display.plannedExecutable})
            </span>
          )}
        </dd>

        <dt>Arguments</dt>
        <dd data-testid="command-arguments">
          {display.arguments.length > 0 ? display.arguments.join(' ') : '(none)'}
        </dd>

        <dt>Working directory</dt>
        <dd data-testid="command-working-directory">
          <code>{display.workingDirectory}</code>
          {display.workingDirectory !== display.plannedWorkingDirectory && (
            <span className="command-planned" data-testid="command-planned-wd">
              {' '}
              (planned: {display.plannedWorkingDirectory})
            </span>
          )}
        </dd>

        {display.purpose !== null && (
          <>
            <dt>Purpose</dt>
            <dd data-testid="command-purpose">{display.purpose}</dd>
          </>
        )}

        <dt>Containment</dt>
        <dd data-testid="command-containment" className="command-containment-mode">
          {display.containment}
        </dd>
      </dl>

      {display.effectiveAccess ? (
        <div className="command-effective-access" data-testid="command-effective-access">
          <p data-testid="command-effective-requested">
            {display.effectiveAccess.summary.requested}
          </p>
          <p data-testid="command-effective-effective">
            {display.effectiveAccess.summary.effective}
          </p>
          <p data-testid="command-effective-verified">
            {display.effectiveAccess.summary.verifiedOnThisMachine}
          </p>
          {display.effectiveAccess.requiresReview && (
            <p data-testid="command-effective-review" role="alert">
              This override expands beyond project defaults and requires review.
            </p>
          )}
          {display.effectiveAccess.status !== 'ready' &&
            display.effectiveAccess.reasons.length > 0 && (
              <p data-testid="command-effective-blocking" role="alert">
                Blocking: {display.effectiveAccess.reasons.join(' ')}
              </p>
            )}
        </div>
      ) : (
        <p
          className="command-effective-access-legacy"
          data-testid="command-effective-access-legacy"
        >
          Effective access: unavailable (legacy display) — see containment status above.
        </p>
      )}

      {display.accessEffects.length > 0 && (
        <p className="command-access-effects" data-testid="command-access-effects">
          <strong>Access:</strong> {display.accessEffects.join('; ')}
        </p>
      )}

      {/* Fail closed (M0-04): surface the containment-unavailable / pause
          state as an alert — the execute path refuses while it is set. */}
      {!containment.available && (
        <p
          className="command-containment-unavailable"
          role="alert"
          data-testid="command-containment-unavailable"
        >
          Containment unavailable ({containment.mode}): execution is paused until a verified
          containment adapter is available, or deny the command to resume without it.
          {containment.reason !== null && (
            <span data-testid="command-containment-reason"> Reason: {containment.reason}</span>
          )}
        </p>
      )}

      <div className="command-controls">
        <button type="button" disabled={busy} onClick={onApprove} data-testid="approve-command">
          {busy ? 'Working…' : 'Approve'}
        </button>
        <button type="button" disabled={busy} onClick={onDeny} data-testid="deny-command">
          {busy ? 'Working…' : 'Deny'}
        </button>
      </div>
    </div>
  );
}
