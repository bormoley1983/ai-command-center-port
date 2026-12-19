/**
 * F6-5 — recovery status view (read-only, session-gated board).
 *
 * Surfaces durable recovery state from GET /api/v1/recovery: in-flight
 * and reconciled operations with per-path recorded evidence, held
 * reservations and pending approvals. It offers NO force-success or
 * overwrite action: recovery actions stay on their existing guarded
 * endpoints (resume / approval / resolution), which re-check expected
 * versions, idempotency and policy. Unresolved evidence is shown, never
 * hidden. Refresh is a native button (keyboard-accessible); status
 * changes are announced via aria-live.
 */
import { useCallback, useEffect, useState, type JSX } from 'react';
import { BoardApiError, getRecoveryView, type RecoveryViewRecord } from './board-api.js';

interface RecoveryPanelProps {
  projectId: number;
}

type ViewState =
  | { phase: 'loading' }
  | { phase: 'ready'; view: RecoveryViewRecord }
  | { phase: 'error'; message: string };

export function RecoveryPanel({ projectId }: RecoveryPanelProps): JSX.Element {
  const [state, setState] = useState<ViewState>({ phase: 'loading' });

  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    try {
      setState({ phase: 'ready', view: await getRecoveryView(projectId) });
    } catch (error) {
      setState({
        phase: 'error',
        message:
          error instanceof BoardApiError && error.status === 0
            ? 'Recovery status is unreachable. Retry shortly; nothing was changed.'
            : 'Recovery status could not be loaded. Retry shortly; nothing was changed.',
      });
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section aria-label="Recovery status" data-testid="recovery-panel">
      <h2>Recovery status</h2>
      <p>
        In-flight and reconciled operations, held reservations and pending approvals. This view
        never changes state — recovery actions use their guarded endpoints and re-check version,
        idempotency and policy. Unresolved evidence is preserved here until reconciled.
      </p>
      <button type="button" onClick={() => void load()}>
        Refresh recovery status
      </button>
      <div aria-live="polite">
        {state.phase === 'loading' && <p>Loading recovery status…</p>}
        {state.phase === 'error' && <p role="alert">{state.message}</p>}
        {state.phase === 'ready' && (
          <>
            <p data-testid="recovery-summary">
              {state.view.heldReservations} held reservation(s), {state.view.pendingApprovals}{' '}
              pending approval(s), {state.view.operations.length} operation(s) needing attention.
            </p>
            {state.view.operations.length === 0 ? (
              <p>No in-flight or reconciled operations need attention.</p>
            ) : (
              <ul>
                {state.view.operations.map((operation) => (
                  <li key={operation.operationId}>
                    <strong>{operation.kind}</strong> — status {operation.status}
                    {operation.reconciliationStatus !== null &&
                      ` (reconciled: ${operation.reconciliationStatus})`}{' '}
                    <ul>
                      {operation.paths.map((path) => (
                        <li key={path.relPath}>
                          {path.relPath}: {path.recordedState}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
            <p>
              <small>Generated at {state.view.generatedAt}.</small>
            </p>
          </>
        )}
      </div>
    </section>
  );
}
