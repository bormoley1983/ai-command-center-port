/**
 * Start-mode panel (P02): Manual/YOLO switch (placement only — never
 * launches), Create-and-plan, Start/place on existing cards, and the
 * run-settings summary shown before launch. Local-only routing is shown
 * prominently, never hidden. Launches bind the preview's settings
 * revision at commit. A launch whose response is dropped leaves only an
 * opaque pending reference (key, no goal text) in sessionStorage; on
 * mount the panel recovers the receipt via the authenticated lookup and
 * retires the reference. Completed launches clear the reference, so a
 * deliberate identical re-create uses a fresh key.
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  LaunchDispatchResult,
  LaunchMode,
  LaunchSettingsSummary,
  TaskLaunchReceipt,
} from './launch-api.js';
import {
  continueTaskLaunch,
  createTaskLaunch,
  getLaunchMode,
  getLaunchSettingsSummary,
  recoverTaskLaunch,
  setLaunchMode,
  errorMessage,
  type RecoveredLaunch,
} from './launch-api.js';

function nextKey(prefix: string): string {
  // Random action IDs: two tabs submitting identical input in the same
  // millisecond must never share an idempotency key.
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

export interface LaunchCardOption {
  id: number;
  title: string;
  revision: number;
  inQueue?: boolean;
  queueOrder?: number | null;
  draftGoal?: string | null;
}

interface LaunchPayload {
  title?: string;
  cardId?: number;
  expectedCardRevision?: number;
  goal: string;
  inQueue: boolean;
  startPlanning: boolean;
  expectedModeRevision: number;
  requestedRoute?: 'any' | 'local-only';
  expectedSettingsRevision?: number | null;
}

function pendingStorageKey(projectId: number): string {
  return `launch-pending:${String(projectId)}`;
}
function recordedStorageKey(projectId: number): string {
  return `launch-recorded:${String(projectId)}`;
}

export function LaunchModePanel({
  projectId,
  cards = [],
}: {
  projectId: number;
  cards?: LaunchCardOption[];
}): JSX.Element {
  const [mode, setMode] = useState<LaunchMode | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [summary, setSummary] = useState<LaunchSettingsSummary | null>(null);
  const [goal, setGoal] = useState('');
  const [receipt, setReceipt] = useState<TaskLaunchReceipt | null>(null);
  const [dispatch, setDispatch] = useState<LaunchDispatchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingKeyRef = useRef<string | null>(null);
  const recoveringRef = useRef(false);
  // Explicit recovery states: 'unresolved' (lookup failed or send
  // uncertain — retry lookup only), 'continuation' (recorded launch
  // with an unfinished intent — resume only via the Continue button),
  // 'idle' (nothing pending). The recorded key is kept separate from
  // the in-flight pending key so new placement actions never
  // overwrite it.
  const recordedKeyRef = useRef<string | null>(null);
  const [recoveryState, setRecoveryState] = useState<
    'idle' | 'unresolved' | 'continuation' | 'failed'
  >('idle');
  const recoveryStateRef = useRef<'idle' | 'unresolved' | 'continuation' | 'failed'>('idle');
  const uncertainRef = useRef(false);
  const ambiguousKeyRef = useRef<string | null>(null);
  const lastPayloadRef = useRef<LaunchPayload | null>(null);
  const recordedReceiptRef = useRef<TaskLaunchReceipt | null>(null);

  function setRecovery(next: 'idle' | 'unresolved' | 'continuation' | 'failed'): void {
    recoveryStateRef.current = next;
    setRecoveryState(next);
  }

  function retirePending(): void {
    pendingKeyRef.current = null;
  }

  function retireRecorded(): void {
    recordedKeyRef.current = null;
    ambiguousKeyRef.current = null;
    uncertainRef.current = false;
    recordedReceiptRef.current = null;
    setRecovery('idle');
    window.sessionStorage.removeItem(recordedStorageKey(projectId));
    window.sessionStorage.removeItem(pendingStorageKey(projectId));
  }
  function lockRecorded(key: string): void {
    recordedKeyRef.current = key;
    window.sessionStorage.setItem(recordedStorageKey(projectId), key);
  }

  function handleRecovered(recovered: RecoveredLaunch | null, stored: string): void {
    if (recovered === null) {
      retireRecorded();
      return;
    }
    recordedReceiptRef.current = recovered.receipt;
    setReceipt(recovered.receipt);
    setRevision(recovered.receipt.modeRevision);
    if (recovered.planningIntentState === 'failed') {
      lockRecorded(stored);
      setRecovery('failed');
      setError('Planning failed for the recorded launch. Start a new attempt on the same card.');
      return;
    }
    if (recovered.planningIntentState === 'superseded') {
      retireRecorded();
      return;
    }
    if (recovered.uncertain) {
      lockRecorded(stored);
      uncertainRef.current = true;
      setRecovery('unresolved');
      setError(
        'Launch recorded; planning outcome is uncertain and held for reconciliation. Do not relaunch.',
      );
    } else if (
      recovered.planningIntentState === 'pending' ||
      recovered.planningIntentState === 'claimed'
    ) {
      lockRecorded(stored);
      uncertainRef.current = false;
      setRecovery('continuation');
      setError(
        `Launch recorded; planning status: ${recovered.planningIntentState}. Use Continue to resume the recorded launch.`,
      );
    } else {
      retireRecorded();
    }
  }

  async function continueRecorded(): Promise<void> {
    if (recoveringRef.current || recordedKeyRef.current === null) {
      return;
    }
    const key = recordedKeyRef.current;
    setBusy(true);
    setError(null);
    try {
      if (ambiguousKeyRef.current !== null && lastPayloadRef.current !== null) {
        const retryKey = ambiguousKeyRef.current;
        ambiguousKeyRef.current = null;
        const result = await createTaskLaunch(retryKey, projectId, lastPayloadRef.current);
        setReceipt(result.receipt);
        setDispatch(result.dispatch ?? null);
        setRevision(result.receipt.modeRevision);
        if (
          result.dispatch?.outcome === 'uncertain' ||
          result.dispatch?.outcome === 'already-claimed'
        ) {
          uncertainRef.current = true;
          setRecovery('unresolved');
        } else {
          // Keep the recorded key so a reload recovers the receipt
          // (handleRecovered retires it once dispatched); hide Continue.
          setRecovery('idle');
        }
        return;
      }
      if (uncertainRef.current || recoveryStateRef.current === 'unresolved') {
        // Uncertain sends are lookup-only: never resend.
        handleRecovered(await recoverTaskLaunch(projectId, key), key);
        return;
      }
      const continued = await continueTaskLaunch(projectId, key);
      if ((continued as { superseded?: boolean }).superseded) {
        retireRecorded();
        const fresh = (continued as { freshSettingsSummary?: LaunchSettingsSummary })
          .freshSettingsSummary;
        if (fresh) {
          setSummary(fresh);
        }
        setError(
          `Recorded launch superseded (${(continued as { supersededReason?: string }).supersededReason ?? 'settings changed'}). Fresh preview loaded; start a new launch when ready.`,
        );
        return;
      }
      if ((continued as { planningIntentState?: string }).planningIntentState === 'failed') {
        setRecovery('failed');
        setError('Planning failed for the recorded launch. Start a new attempt on the same card.');
        return;
      }
      setReceipt(continued.receipt);
      setDispatch((continued.dispatch ?? null) as LaunchDispatchResult | null);
      setRevision(continued.receipt.modeRevision);
      const outcome = (continued.dispatch as LaunchDispatchResult | null)?.outcome;
      if (outcome === 'uncertain' || outcome === 'already-claimed') {
        uncertainRef.current = true;
        setRecovery('unresolved');
        setError(
          'Recorded launch is still in flight or its outcome is uncertain. Do not relaunch; Continue re-checks its status.',
        );
      } else {
        retireRecorded();
      }
    } catch (err) {
      setError(errorMessage(err, 'Launch recovery failed; retry later'));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void (async (): Promise<void> => {
      try {
        const [m, s] = await Promise.all([
          getLaunchMode(projectId),
          getLaunchSettingsSummary(projectId),
        ]);
        setMode(m.mode);
        setRevision(m.revision);
        setSummary(s);
      } catch (err) {
        setError(errorMessage(err, 'Failed to load launch settings'));
      }
      // Recover a dropped launch response, if any: only an opaque key is
      // stored; the receipt comes from the authenticated lookup. A
      // recovery error (offline, 500) keeps the pending reference.
      const stored =
        window.sessionStorage.getItem(recordedStorageKey(projectId)) ??
        window.sessionStorage.getItem(pendingStorageKey(projectId));
      if (stored !== null) {
        recoveringRef.current = true;
        setBusy(true);
        try {
          handleRecovered(await recoverTaskLaunch(projectId, stored), stored);
        } catch (err) {
          lockRecorded(stored);
          setRecovery('unresolved');
          setError(errorMessage(err, 'Launch recovery failed; retry later'));
        } finally {
          recoveringRef.current = false;
          setBusy(false);
        }
      }
    })();
  }, [projectId]);

  async function switchMode(next: LaunchMode): Promise<void> {
    if (revision === null || mode === next) {
      return;
    }
    if (
      next === 'yolo' &&
      !window.confirm('Enable YOLO? New launches will queue and plan automatically.')
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await setLaunchMode(nextKey('mode-switch'), projectId, {
        mode: next,
        expectedRevision: revision,
      });
      setMode(updated.mode);
      setRevision(updated.revision);
    } catch (err) {
      setError(errorMessage(err, 'Mode switch failed'));
    } finally {
      setBusy(false);
    }
  }

  async function launch(payload: LaunchPayload): Promise<void> {
    if (revision === null || recoveringRef.current) {
      return;
    }
    // A recorded unfinished launch is resumed only by its explicit
    // Continue button. New planning Starts are refused while one is
    // outstanding; placement-only actions use their own fresh key and
    // never touch the recorded launch.
    if (recoveryStateRef.current !== 'idle' && payload.startPlanning) {
      setError('A recorded launch is still unfinished. Use Continue to resume it first.');
      return;
    }
    const key = nextKey('task-launch');
    await launchWithKey(key, payload);
  }

  async function launchWithKey(key: string, payload: LaunchPayload): Promise<void> {
    pendingKeyRef.current = key;
    lastPayloadRef.current = payload;
    window.sessionStorage.setItem(pendingStorageKey(projectId), key);
    setBusy(true);
    setError(null);
    try {
      const result = await createTaskLaunch(key, projectId, payload);
      if (!(recordedReceiptRef.current !== null && !payload.startPlanning)) {
        setReceipt(result.receipt);
        setDispatch(result.dispatch ?? null);
        setRevision(result.receipt.modeRevision);
      }
      const outcome = result.dispatch?.outcome;
      if (outcome === 'uncertain' || outcome === 'already-claimed') {
        lockRecorded(key);
        uncertainRef.current = true;
        setRecovery('unresolved');
      } else {
        retirePending();
        window.sessionStorage.removeItem(pendingStorageKey(projectId));
        if (payload.startPlanning && result.dispatch?.outcome === 'provider-failed') {
          lockRecorded(key);
          setRecovery('failed');
          setError('Planning failed. Start a new attempt on the same card.');
        } else if (recordedKeyRef.current === null) {
          // placement-only success must not erase recorded launch
        }
      }
    } catch (err) {
      if (payload.startPlanning) {
        // Dropped/ambiguous: lock immediately to original key; Continue retries same key.
        lockRecorded(key);
        ambiguousKeyRef.current = key;
        setRecovery('unresolved');
      }
      const msg = errorMessage(err, 'Launch failed');
      if (msg.includes('Provider settings changed')) {
        try {
          setSummary(await getLaunchSettingsSummary(projectId));
        } catch {
          /* keep old preview */
        }
        setError(`${msg} Preview refreshed; review the new values before retrying.`);
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  async function createAndPlan(startPlanning: boolean): Promise<void> {
    if (revision === null || goal.trim() === '') {
      if (revision !== null) {
        setError('Enter a goal before launching.');
      }
      return;
    }
    await launch({
      title: goal.trim().slice(0, 80),
      goal: goal.trim(),
      inQueue: true,
      startPlanning,
      expectedModeRevision: revision,
      requestedRoute: summary?.localOnly ? 'local-only' : 'any',
      expectedSettingsRevision: summary?.settingsRevision ?? null,
    });
  }

  async function launchExistingCard(card: LaunchCardOption, startPlanning: boolean): Promise<void> {
    if (revision === null) {
      return;
    }
    await launch({
      cardId: card.id,
      expectedCardRevision: card.revision,
      // Existing-card actions are bound to this card's saved draft
      // goal (or its title when undrafted) — never the shared
      // new-card goal field, which belongs to a different card.
      goal: card.draftGoal ?? card.title,
      inQueue: true,
      startPlanning,
      expectedModeRevision: revision,
      requestedRoute: summary?.localOnly ? 'local-only' : 'any',
      expectedSettingsRevision: summary?.settingsRevision ?? null,
    });
  }

  const queuedCards = [...cards]
    .filter((card) => card.inQueue)
    .sort(
      (a, b) =>
        (a.queueOrder ?? Number.MAX_SAFE_INTEGER) - (b.queueOrder ?? Number.MAX_SAFE_INTEGER),
    );

  return (
    <section aria-label="Start mode" data-testid="launch-mode-panel">
      <h3>Start mode</h3>
      {mode !== null && (
        <fieldset data-testid="launch-mode-switch">
          <legend>Launch mode (default: Manual)</legend>
          <label>
            <input
              type="radio"
              name="launch-mode"
              checked={mode === 'manual'}
              disabled={busy}
              onChange={() => void switchMode('manual')}
              data-testid="launch-mode-manual"
            />
            Manual — save placement, start when ready
          </label>
          <label>
            <input
              type="radio"
              name="launch-mode"
              checked={mode === 'yolo'}
              disabled={busy}
              onChange={() => void switchMode('yolo')}
              data-testid="launch-mode-yolo"
            />
            YOLO — queue and plan automatically
          </label>
        </fieldset>
      )}
      {summary?.localOnly && (
        <p data-testid="local-only-notice" className="local-only">
          Local-only routing: models run locally only. This is prominent, never hidden.
        </p>
      )}
      {summary?.assignment && (
        <p data-testid="launch-assignment">
          Coordinator: {summary.assignment.coordinator ?? 'unresolved'} · Worker:{' '}
          {summary.assignment.worker ?? 'unresolved'} · Reviewer:{' '}
          {summary.assignment.reviewer ?? 'unresolved'}
        </p>
      )}
      <label htmlFor="launch-goal">Goal</label>
      <input
        id="launch-goal"
        value={goal}
        onChange={(event) => setGoal(event.target.value)}
        data-testid="launch-goal"
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => void createAndPlan(true)}
        data-testid="create-and-plan"
      >
        {mode === 'yolo' ? 'Queue for planning (YOLO)' : 'Create and plan'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => void createAndPlan(false)}
        data-testid="save-placement"
      >
        {mode === 'yolo' ? 'Queue only (no start)' : 'Save placement only'}
      </button>
      {recoveryState !== 'idle' && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void continueRecorded()}
          data-testid="continue-recorded-launch"
        >
          Continue recorded launch
        </button>
      )}
      {recoveryState === 'failed' && receipt !== null && (
        <button
          type="button"
          disabled={busy}
          data-testid="retry-failed-launch"
          onClick={() => {
            const r = receipt;
            retireRecorded();
            void launchExistingCard(
              {
                id: r.cardId,
                title: (r.frozenRequest?.goal as string) ?? 'Card',
                revision: 0,
                draftGoal: (r.frozenRequest?.goal as string) ?? undefined,
              },
              true,
            );
          }}
        >
          Start new attempt on same card
        </button>
      )}
      {cards.length > 0 && (
        <ul data-testid="launch-card-list">
          {cards.map((card) => (
            <li key={card.id}>
              <span>{card.title}</span>{' '}
              <button
                type="button"
                disabled={busy}
                onClick={() => void launchExistingCard(card, true)}
                data-testid={`start-card-${card.id}`}
              >
                Start
              </button>{' '}
              <button
                type="button"
                disabled={busy}
                onClick={() => void launchExistingCard(card, false)}
                data-testid={`place-card-${card.id}`}
              >
                Place only
              </button>
            </li>
          ))}
        </ul>
      )}
      {queuedCards.length > 0 && (
        <ol data-testid="launch-queue">
          {queuedCards.map((card) => (
            <li key={card.id}>{card.title}</li>
          ))}
        </ol>
      )}
      {error !== null && (
        <p data-testid="launch-error" role="alert">
          {error}
        </p>
      )}
      {receipt !== null && (
        <p data-testid="launch-receipt">
          {receipt.placementOnly
            ? `Placement saved (receipt ${receipt.receiptId}) — no planning started.`
            : `Planning requested (receipt ${receipt.receiptId}, run ${receipt.runId}).`}
          {dispatch !== null &&
            (dispatch.dispatched
              ? ` Dispatch: ${dispatch.outcome ?? 'plan-submitted'}.`
              : dispatch.held
                ? ' Dispatch held: settings changed since launch.'
                : ` Dispatch not completed (${dispatch.outcome ?? 'released'}); Start again to retry.`)}
        </p>
      )}
      {summary !== null && (
        <table data-testid="launch-settings-summary">
          <caption>Run settings before launch</caption>
          <thead>
            <tr>
              <th>Setting</th>
              <th>Inherited</th>
              <th>Requested</th>
              <th>Effective</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {summary.rows.map((row) => (
              <tr key={row.field}>
                <td>{row.field}</td>
                <td>{row.inherited}</td>
                <td>{row.requested}</td>
                <td>{row.effective}</td>
                <td>{row.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
