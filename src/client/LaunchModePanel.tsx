/**
 * Start-mode panel (P02): Manual/YOLO switch (placement only — never
 * launches), Create-and-plan, Start on an existing card, and the
 * run-settings summary shown before launch. Local-only routing is shown
 * prominently, never hidden. Idempotency keys are retained per payload
 * (sessionStorage) so a retry after a lost response replays the same
 * receipt instead of creating a duplicate.
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { LaunchMode, LaunchSettingsSummary, TaskLaunchReceipt } from './launch-api.js';
import {
  createTaskLaunch,
  getLaunchMode,
  getLaunchSettingsSummary,
  setLaunchMode,
  errorMessage,
} from './launch-api.js';

let launchKeySeq = 0;
function nextKey(prefix: string): string {
  launchKeySeq += 1;
  return `${prefix}-${Date.now()}-${launchKeySeq}`;
}

export interface LaunchCardOption {
  id: number;
  title: string;
  revision: number;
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keyCache = useRef(new Map<string, string>());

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

  function keyFor(payload: LaunchPayload): string {
    const scope = `${projectId}:${JSON.stringify(payload)}`;
    const cached = keyCache.current.get(scope);
    if (cached !== undefined) {
      return cached;
    }
    const stored = window.sessionStorage.getItem(`launch-key:${scope}`);
    if (stored !== null) {
      keyCache.current.set(scope, stored);
      return stored;
    }
    const key = nextKey('task-launch');
    keyCache.current.set(scope, key);
    window.sessionStorage.setItem(`launch-key:${scope}`, key);
    return key;
  }

  async function launch(payload: LaunchPayload): Promise<void> {
    if (revision === null) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await createTaskLaunch(keyFor(payload), projectId, payload);
      setReceipt(result);
      setRevision(result.modeRevision);
    } catch (err) {
      setError(errorMessage(err, 'Launch failed'));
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
    });
  }

  async function startExistingCard(card: LaunchCardOption): Promise<void> {
    if (revision === null) {
      return;
    }
    await launch({
      cardId: card.id,
      expectedCardRevision: card.revision,
      goal: goal.trim() || card.title,
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: revision,
      requestedRoute: summary?.localOnly ? 'local-only' : 'any',
    });
  }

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
        Save placement only
      </button>
      {cards.length > 0 && (
        <ul data-testid="launch-card-list">
          {cards.map((card) => (
            <li key={card.id}>
              <span>{card.title}</span>{' '}
              <button
                type="button"
                disabled={busy}
                onClick={() => void startExistingCard(card)}
                data-testid={`start-card-${card.id}`}
              >
                Start
              </button>
            </li>
          ))}
        </ul>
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
