/**
 * Start-mode panel (P02): Manual/YOLO switch (placement only — never
 * launches), Create-and-plan, and the run-settings summary shown before
 * launch. Local-only routing is shown prominently, never hidden.
 */
import { useEffect, useState, type JSX } from 'react';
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

export function LaunchModePanel({ projectId }: { projectId: number }): JSX.Element {
  const [mode, setMode] = useState<LaunchMode | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [summary, setSummary] = useState<LaunchSettingsSummary | null>(null);
  const [goal, setGoal] = useState('');
  const [receipt, setReceipt] = useState<TaskLaunchReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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

  async function createAndPlan(startPlanning: boolean): Promise<void> {
    if (revision === null || goal.trim() === '') {
      setError('Enter a goal before launching.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await createTaskLaunch(nextKey('task-launch'), projectId, {
        title: goal.trim().slice(0, 80),
        goal: goal.trim(),
        inQueue: true,
        startPlanning,
        expectedModeRevision: revision,
      });
      setReceipt(result);
      setRevision(result.modeRevision);
    } catch (err) {
      setError(errorMessage(err, 'Launch failed'));
    } finally {
      setBusy(false);
    }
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
        Create and plan
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => void createAndPlan(false)}
        data-testid="save-placement"
      >
        Save placement only
      </button>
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
