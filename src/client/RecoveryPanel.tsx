/**
 * F6-5 — recovery status view (read-only, session-gated board).
 *
 * Surfaces durable recovery state from GET /api/v1/recovery: per-path
 * classifications and evidence, operation classification, sanitized
 * child-process ownership, pause/resume disposition and safe next
 * steps, held reservations and pending approvals. It offers NO
 * force-success or overwrite action: recovery actions stay on their
 * existing guarded endpoints (resume / approval / resolution), which
 * re-check expected versions, idempotency and policy. Unresolved
 * evidence is shown, never hidden. Refresh is a native button
 * (keyboard-accessible); status changes are announced via aria-live.
 * Latest-request semantics: an older response never overwrites a newer
 * one. The board bumps `refreshSignal` on event batches and on
 * reconnect so the view re-fetches when underlying state may have
 * changed.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { BoardApiError, getRecoveryView, type RecoveryViewRecord } from './board-api.js';

interface RecoveryPanelProps {
  projectId: number;
  refreshSignal?: number;
  /** Open the run in the RunsPanel (card view) instead of a dead-end URL. */
  onSelectRun?: (runId: number) => void;
}

type ViewState =
  | { phase: 'loading' }
  | { phase: 'ready'; view: RecoveryViewRecord }
  | { phase: 'error'; message: string };

const DISPOSITION_LABEL: Record<RecoveryViewRecord['operations'][number]['disposition'], string> = {
  paused: 'PAUSED — operator resolution required (do not replay)',
  resumable: 'resumable via the guarded run resume',
  'applied-verify': 'applied — verify at operation level before completing',
};

export function RecoveryPanel({
  projectId,
  refreshSignal = 0,
  onSelectRun,
}: RecoveryPanelProps): JSX.Element {
  const [state, setState] = useState<ViewState>({ phase: 'loading' });
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    setState({ phase: 'loading' });
    try {
      const view = await getRecoveryView(projectId);
      if (seq !== requestSeq.current) {
        return;
      } // a newer request owns the state
      setState({ phase: 'ready', view });
    } catch (error) {
      if (seq !== requestSeq.current) {
        return;
      }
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

  useEffect(() => {
    if (refreshSignal > 0) {
      void load();
    }
  }, [refreshSignal, load]);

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
                    <span data-testid="recovery-classification">
                      classification: {operation.classification}
                    </span>{' '}
                    <span data-testid="recovery-disposition">
                      {DISPOSITION_LABEL[operation.disposition]}
                    </span>{' '}
                    <span data-testid="recovery-ownership">
                      child-process ownership: {operation.processOwnership}
                    </span>{' '}
                    <span>
                      run{' '}
                      {onSelectRun !== undefined ? (
                        <button
                          type="button"
                          data-testid="recovery-open-run"
                          onClick={() => {
                            onSelectRun(operation.runId);
                          }}
                        >
                          #{operation.runId}
                        </button>
                      ) : (
                        <a href={`/runs/${operation.runId}`}>#{operation.runId}</a>
                      )}
                    </span>
                    {operation.hasUnresolvedEvidence && (
                      <span data-testid="recovery-unresolved">
                        {' '}
                        — unresolved evidence preserved
                      </span>
                    )}
                    {operation.blocksConflictingWork && (
                      <span data-testid="recovery-blocking"> — conflicting work blocked</span>
                    )}
                    <ul>
                      {operation.paths.map((path) => (
                        <li key={path.relPath}>
                          {path.relPath}: {path.recordedState} ({path.classification} —{' '}
                          {path.evidence})
                        </li>
                      ))}
                    </ul>
                    <ul>
                      {operation.safeNextSteps.map((step) => (
                        <li key={step}>{step}</li>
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
