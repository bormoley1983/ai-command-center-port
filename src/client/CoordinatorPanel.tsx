/** P09 / D2c Coordinator: Active, Waiting and Recovery tabs from the
 *  read-only operations view. Unknown/dead owners stay visible with
 *  recovery reachable text; no consequential action is offered here.
 *  Refresh is a native button; failures are announced. */
import { useCallback, useEffect, useState, type JSX } from 'react';
import {
  clearQueueAction,
  getActiveRuns,
  recheckRunAction,
  removeQueueItemsAction,
  stopRunAction,
  type ActiveRunsViewRecord,
} from './operations-api.js';

type Tab = 'active' | 'waiting' | 'recovery';
type ViewState =
  | { phase: 'loading' }
  | { phase: 'ready'; view: ActiveRunsViewRecord }
  | { phase: 'error'; message: string };

const EMPTY_VIEW: ActiveRunsViewRecord = { active: [], waiting: [], recovery: [], generatedAt: '' };

export function CoordinatorPanel(): JSX.Element {
  const [state, setState] = useState<ViewState>({ phase: 'loading' });
  const [tab, setTab] = useState<Tab>('active');
  const [outcome, setOutcome] = useState('');
  const act = async (fn: () => Promise<unknown>, label: string): Promise<void> => {
    try {
      const r = (await fn()) as { outcome?: string; removedCount?: number };
      setOutcome(`${label}: ${r.outcome ?? `removed ${String(r.removedCount ?? 0)}`}`);
      await load();
    } catch (e) {
      setOutcome(`${label} failed: ${e instanceof Error ? e.message : 'failed'}`);
    }
  };
  const load = useCallback(async (): Promise<void> => {
    setState({ phase: 'loading' });
    try {
      setState({ phase: 'ready', view: await getActiveRuns() });
    } catch (error) {
      setState({
        phase: 'error',
        message: error instanceof Error ? error.message : 'failed to load',
      });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const view = state.phase === 'ready' ? state.view : EMPTY_VIEW;
  return (
    <section aria-label="Coordinator" data-testid="coordinator-panel">
      <h2>Coordinator</h2>
      <div role="tablist" aria-label="Coordinator tabs">
        {(['active', 'waiting', 'recovery'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            data-testid={`coordinator-tab-${t}`}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </div>
      <button type="button" data-testid="coordinator-refresh" onClick={() => void load()}>
        Refresh
      </button>
      {state.phase === 'loading' && <p data-testid="coordinator-loading">Loading…</p>}
      {outcome !== '' && (
        <p role="status" aria-live="polite" data-testid="coordinator-outcome">
          {outcome}
        </p>
      )}
      {state.phase === 'error' && (
        <p role="alert" data-testid="coordinator-error">
          {state.message}
        </p>
      )}
      {tab === 'active' && (
        <ul data-testid="coordinator-active">
          {view.active.map((row) => (
            <li key={row.runId} data-testid={`coordinator-active-${String(row.runId)}`}>
              {`Run ${String(row.runId)}: ${row.goal} (${row.state}) owner ${row.ownerCertainty} reservation ${String(row.reservationId ?? 'none')} ${row.reservationState ?? ''} budget ${String(row.countedBudget)} queue ${String(row.queuePosition ?? 'none')} ${row.stale ? 'stale' : 'fresh'} blocked: ${row.blockingReason ?? 'none'} last observed ${row.lastObservedAt}`}
              <button
                type="button"
                data-testid={`coordinator-stop-${String(row.runId)}`}
                onClick={() =>
                  void act(
                    () =>
                      stopRunAction(row.runId, {
                        expectedReservationId: row.reservationId ?? undefined,
                      }),
                    'Stop',
                  )
                }
              >
                Stop
              </button>
              <button
                type="button"
                data-testid={`coordinator-recheck-${String(row.runId)}`}
                onClick={() =>
                  void act(
                    () =>
                      recheckRunAction(row.runId, {
                        expectedReservationId: row.reservationId ?? undefined,
                      }),
                    'Recheck',
                  )
                }
              >
                Recheck
              </button>
            </li>
          ))}
        </ul>
      )}
      {tab === 'waiting' && (
        <>
          <button
            type="button"
            data-testid="coordinator-clear-queue"
            onClick={() => void act(() => clearQueueAction(), 'Clear queue')}
          >
            Clear queue
          </button>
          <ul data-testid="coordinator-waiting">
            {view.waiting.map((row) => (
              <li key={row.ledgerId} data-testid={`coordinator-waiting-${String(row.ledgerId)}`}>
                {`Queue ${String(row.queuePosition)}: scheduler ${row.schedulerId} amount ${String(row.amount)} run ${String(row.runId ?? 'none')}`}
                <button
                  type="button"
                  data-testid={`coordinator-remove-${String(row.ledgerId)}`}
                  onClick={() => void act(() => removeQueueItemsAction([row.ledgerId]), 'Remove')}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {tab === 'recovery' && (
        <ul data-testid="coordinator-recovery">
          {view.recovery.map((row, i) => (
            <li
              key={`${String(row.reservationId ?? '')}-${String(row.operationId ?? '')}-${String(i)}`}
              data-testid="coordinator-recovery-row"
            >
              {`${row.reason} — owner ${row.ownerCertainty} budget counted ${String(row.budgetCounted)} recovery reachable: ${String(row.recoveryReachable)}`}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
