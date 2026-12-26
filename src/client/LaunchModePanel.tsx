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
import { BoardApiError } from './board-api.js';
import { getCard } from './board-api.js';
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
  // Ambiguous planning send: key and its immutable payload stored together,
  // independently of placements / later payloads.
  const ambiguousRef = useRef<{ key: string; payload: LaunchPayload } | null>(null);
  const recordedReceiptRef = useRef<TaskLaunchReceipt | null>(null);

  function setRecovery(next: 'idle' | 'unresolved' | 'continuation' | 'failed'): void {
    recoveryStateRef.current = next;
    setRecoveryState(next);
  }

  function retirePending(key?: string): void {
    if (key === undefined || pendingKeyRef.current === key) {
      pendingKeyRef.current = null;
    }
    if (key === undefined || window.sessionStorage.getItem(pendingStorageKey(projectId)) === key) {
      window.sessionStorage.removeItem(pendingStorageKey(projectId));
    }
  }

  // Retire only the resolved key: a key-scoped call must never remove
  // a different durable pending/recorded key (e.g. recorded A when
  // pending B is resolved, or vice versa). Unscoped calls are kept
  // for callers that own the whole recovery state.
  function retireRecorded(key?: string): void {
    const scoped = key !== undefined;
    if (!scoped || recordedKeyRef.current === key) {
      recordedKeyRef.current = null;
      setRecovery('idle');
    }
    if (!scoped || window.sessionStorage.getItem(recordedStorageKey(projectId)) === key) {
      window.sessionStorage.removeItem(recordedStorageKey(projectId));
    }
    if (!scoped || ambiguousRef.current?.key === key) {
      ambiguousRef.current = null;
    }
    if (!scoped || window.sessionStorage.getItem(pendingStorageKey(projectId)) === key) {
      window.sessionStorage.removeItem(pendingStorageKey(projectId));
    }
    if (!scoped) {
      uncertainRef.current = false;
      recordedReceiptRef.current = null;
      window.sessionStorage.removeItem(pendingStorageKey(projectId));
    }
  }

  async function refreshModeAndSummary(): Promise<void> {
    try {
      const [m, s] = await Promise.all([
        getLaunchMode(projectId),
        getLaunchSettingsSummary(projectId),
      ]);
      setMode(m.mode);
      setRevision(m.revision);
      setSummary(s);
    } catch {
      /* keep current preview on refresh failure */
    }
  }
  function lockRecorded(key: string): void {
    recordedKeyRef.current = key;
    window.sessionStorage.setItem(recordedStorageKey(projectId), key);
  }

  function handleRecovered(recovered: RecoveredLaunch | null, stored: string): void {
    if (recovered === null) {
      retireRecorded(stored);
      return;
    }
    recordedReceiptRef.current = recovered.receipt;
    setReceipt(recovered.receipt);
    // Keep freshly loaded mode+revision together; receipt revision is historical.
    if (recovered.planningIntentState === 'failed') {
      lockRecorded(stored);
      setRecovery('failed');
      setError('Planning failed for the recorded launch. Start a new attempt on the same card.');
      return;
    }
    if (recovered.planningIntentState === 'superseded') {
      retireRecorded(stored);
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
      retireRecorded(stored);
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
      if (ambiguousRef.current !== null) {
        const { key: retryKey, payload } = ambiguousRef.current;
        ambiguousRef.current = null;
        const result = await createTaskLaunch(retryKey, projectId, payload);
        setReceipt(result.receipt);
        setDispatch(result.dispatch ?? null);
        if (
          result.dispatch?.outcome === 'uncertain' ||
          result.dispatch?.outcome === 'already-claimed'
        ) {
          uncertainRef.current = true;
          setRecovery('unresolved');
        } else {
          // Successful retry: A is committed. Keep A's recorded key so a
          // reload recovers its receipt (handleRecovered retires it once
          // dispatched); mount recovery prefers a distinct pending key,
          // so a later in-flight planning B still recovers first.
          retirePending(retryKey);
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
        retireRecorded(key);
        const fresh = (continued as { freshSettingsSummary?: LaunchSettingsSummary })
          .freshSettingsSummary;
        if (fresh) {
          setSummary(fresh);
        }
        await refreshModeAndSummary();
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
      const outcome = (continued.dispatch as LaunchDispatchResult | null)?.outcome;
      if (outcome === 'uncertain' || outcome === 'already-claimed') {
        uncertainRef.current = true;
        setRecovery('unresolved');
        setError(
          'Recorded launch is still in flight or its outcome is uncertain. Do not relaunch; Continue re-checks its status.',
        );
      } else {
        retireRecorded(key);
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
      const pendingStored = window.sessionStorage.getItem(pendingStorageKey(projectId));
      const recordedStored = window.sessionStorage.getItem(recordedStorageKey(projectId));
      const candidates = [pendingStored, recordedStored].filter((v): v is string => v !== null);
      const unique = [...new Set(candidates)];
      if (unique.length > 0) {
        recoveringRef.current = true;
        setBusy(true);
        let failedCandidate = unique[0]!;
        const absent: string[] = [];
        try {
          let recovered: RecoveredLaunch | null = null;
          let used = unique[0]!;
          for (const candidate of unique) {
            failedCandidate = candidate;
            recovered = await recoverTaskLaunch(projectId, candidate);
            if (recovered !== null) {
              used = candidate;
              break;
            }
            absent.push(candidate);
          }
          if (recovered === null) {
            // Only the first candidate was checked for absence in a
            // way that resolves it; preserve any other durable key.
            retireRecorded(used);
          } else {
            handleRecovered(recovered, used);
          }
        } catch (err) {
          // Confirmed-absent candidates stay retired; lock the
          // candidate whose lookup actually failed so Continue
          // retries it (e.g. recorded A after pending B 404ed),
          // even when a distinct recorded key already exists.
          for (const candidate of absent) {
            retireRecorded(candidate);
          }
          lockRecorded(failedCandidate);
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
    window.sessionStorage.setItem(pendingStorageKey(projectId), key);
    setBusy(true);
    setError(null);
    try {
      const result = await createTaskLaunch(key, projectId, payload);
      if (!(recordedReceiptRef.current !== null && !payload.startPlanning)) {
        setReceipt(result.receipt);
        setDispatch(result.dispatch ?? null);
      }
      if (payload.startPlanning) {
        // A new planning attempt supersedes any older ambiguous send.
        ambiguousRef.current = null;
      }
      const outcome = result.dispatch?.outcome;
      if (outcome === 'uncertain' || outcome === 'already-claimed') {
        lockRecorded(key);
        uncertainRef.current = true;
        setRecovery('unresolved');
      } else {
        retirePending(key);
        if (payload.startPlanning && result.dispatch?.outcome === 'provider-failed') {
          lockRecorded(key);
          setRecovery('failed');
          setError('Planning failed. Start a new attempt on the same card.');
        } else if (recordedKeyRef.current === null) {
          // placement-only success must not erase recorded launch
        }
      }
    } catch (err) {
      const definitive = err instanceof BoardApiError && err.status >= 400 && err.status < 500;
      if (payload.startPlanning && !definitive) {
        // Genuinely uncertain (dropped/5xx): lock key+immutable payload
        // together; Continue retries exactly this request.
        lockRecorded(key);
        ambiguousRef.current = { key, payload };
        setRecovery('unresolved');
      } else {
        retirePending(key);
        if (definitive) {
          // Definitive validation/stale rejection: never replay; refresh
          // current mode+revision and preview together.
          await refreshModeAndSummary();
        }
      }
      const msg = errorMessage(err, 'Launch failed');
      if (msg.includes('Provider settings changed')) {
        setError(`${msg} Preview refreshed; review the new values before retrying.`);
      } else if (definitive && payload.startPlanning) {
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
            void (async (): Promise<void> => {
              const goal =
                (r.frozenRequest?.goal as string) ?? r.settingsSummary.rows?.[0]?.field ?? 'Card';
              const existing = cards.find((c) => c.id === r.cardId);
              let cardOption: LaunchCardOption | null = existing ?? null;
              if (cardOption === null) {
                try {
                  const fetched = await getCard(r.cardId);
                  cardOption = {
                    id: fetched.card.id,
                    title: fetched.card.title,
                    revision: fetched.card.revision,
                    draftGoal: fetched.card.draftGoal ?? goal,
                  };
                } catch {
                  // Fail closed: never guess a revision after a lookup error.
                  setError(
                    'Card lookup failed; refresh the page and retry before starting a new attempt.',
                  );
                  return;
                }
              }
              retireRecorded();
              // Preserve the original goal even if the card was edited.
              await launchExistingCard({ ...cardOption, draftGoal: goal }, true);
            })();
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
