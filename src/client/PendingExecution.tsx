/**
 * Pending execution (F4 post-grant Execute surface) — the governed
 * post-grant execution control on the run screen.
 *
 * Renders while a run is `executing` with one or more GRANTED-but-NOT-
 * YET-EXECUTED commands (server: run detail `pendingExecution` — command
 * approvals resolved to `granted` whose single-use grant claim is
 * unconsumed). Each command shows the resolved display snapshot the
 * operator approved + an explicit **Execute** control.
 *
 * This is a SEPARATE surface from CommandApprovals by design (the
 * follow-up-control rule): a grant moves the run back to `executing` and
 * resolves the pending approval, so CommandApprovals (which renders in
 * `awaiting_command_approval`) has unmounted by the time a command is
 * granted — an Execute button there could never be clicked. Execution is
 * an explicit user action here (the design doc's recommended governed-
 * surface path). The GATE stays authoritative at execute time (exact-
 * payload grant binding, current revision, single-use claim, containment
 * fail-closed), so this list is a UI affordance only — a stale or later-
 * denied grant is refused (409) server-side when Execute is pressed.
 *
 * Fail closed (M0-04): a command whose `containmentStatus.available ===
 * false` surfaces the containment-unavailable alert; the execute path
 * refuses server-side in that state (the control stays enabled — the
 * server is the authority, and the refusal is the honest feedback).
 *
 * Interaction contracts (the board's K/A patterns, as CommandApprovals):
 * - K6: semantic <button> controls;
 * - K2: controls disabled while a mutation is in flight (busy);
 * - K4/K8: mutations run through the parent's onSubmit (caller-owned
 *   idempotency key + the board's error strip) — this component only
 *   renders and delegates.
 */
import { useId, type JSX } from 'react';
import type { CommandApprovalRecord } from './runs-api.js';

export interface PendingExecutionProps {
  /** The granted-but-not-executed commands (run detail pendingExecution). */
  commands: CommandApprovalRecord[];
  /** A board mutation is in flight (K2). */
  busy: boolean;
  /** Execute one command (the parent calls the execute route via onSubmit). */
  onExecute: (commandId: string) => void;
}

export function PendingExecution(props: PendingExecutionProps): JSX.Element {
  const { commands, busy, onExecute } = props;
  const headingId = useId();
  return (
    <div
      role="group"
      aria-labelledby={headingId}
      className="pending-execution"
      data-testid="pending-execution"
    >
      <h5 id={headingId} data-testid="pending-execution-heading">
        Granted — ready to execute
      </h5>
      <ul className="pending-execution-list" data-testid="pending-execution-list">
        {commands.map((approval) => {
          const display = approval.display;
          const containment = display.containmentStatus;
          return (
            <li
              key={String(approval.id)}
              className="pending-execution-item"
              data-testid={`pending-execution-item-${approval.commandId}`}
            >
              <dl className="command-display" data-testid="pending-execution-display">
                <dt>Executable</dt>
                <dd data-testid="pending-execution-executable">
                  <code>{display.executable}</code>
                </dd>

                <dt>Arguments</dt>
                <dd data-testid="pending-execution-arguments">
                  {display.arguments.length > 0 ? display.arguments.join(' ') : '(none)'}
                </dd>

                <dt>Working directory</dt>
                <dd data-testid="pending-execution-working-directory">
                  <code>{display.workingDirectory}</code>
                </dd>

                {display.purpose !== null && (
                  <>
                    <dt>Purpose</dt>
                    <dd data-testid="pending-execution-purpose">{display.purpose}</dd>
                  </>
                )}
              </dl>

              {/* Fail closed (M0-04): surface the containment-unavailable
                  state — the execute path refuses server-side while set. */}
              {!containment.available && (
                <p
                  className="command-containment-unavailable"
                  role="alert"
                  data-testid="pending-execution-containment-unavailable"
                >
                  Containment unavailable ({containment.mode}): execution is refused until a
                  verified containment adapter is available.
                  {containment.reason !== null && (
                    <span data-testid="pending-execution-containment-reason">
                      {' '}
                      Reason: {containment.reason}
                    </span>
                  )}
                </p>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => onExecute(approval.commandId)}
                data-testid={`execute-command-${approval.commandId}`}
              >
                {busy ? 'Working…' : 'Execute'}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
