import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { logout } from './auth.js';
import { cancelRun } from './runs-api.js';
import {
  confirmShutdown,
  reconcileDrain,
  detachViewer,
  fetchActiveWork,
  getDrain,
  requestDrain,
  type ActiveWork,
} from './lifecycle-api.js';
import { handleShortcutKeyDown, SHORTCUTS } from './shortcuts.js';

/**
 * D6c session actions — deliberately distinct:
 * - Sign out: ends this session only; work and drafts are preserved.
 * - Close tab: detaches this viewer only (server record, no shutdown).
 * - Stop task: cancels one run; other work continues.
 * - Shut down host: local-operator only; shows active work and requires
 *   an explicit Keep running / Stop and exit choice, persisting a drain.
 * A tab unload handler is never the sole shutdown gate: shutdown is an
 * explicit drain request; unload only detaches when there is no dirty
 * input (dirty input offers the native unsaved-change warning instead).
 */
export function errMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export interface SessionActionsProps {
  username: string;
  onSignedOut: () => void;
  onCreateTask: () => void;
  onAddProject: () => void;
  /** Resolves the run the operator is looking at, if any. */
  selectedRunPromise?: () => Promise<{ id: number; stateVersion: number } | null>;
  /** True when the board holds unsaved input. */
  hasUnsavedInput?: () => boolean;
  /** Best-effort server-draft persistence before navigation. */
  onPersistDraftBeforeNavigation?: () => Promise<boolean> | boolean | void;
}

export function SessionActionsPanel(props: SessionActionsProps): JSX.Element {
  const [activeWork, setActiveWork] = useState<ActiveWork | null>(null);
  const [showConfirmShutdown, setShowConfirmShutdown] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<string | null>(null);
  // Stop and exit is only available after a fresh, successful preview
  // of affected work (tasks, releases, external operations).
  const [previewOk, setPreviewOk] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  // Monotonic generation: a slow response from a superseded preview
  // must never win over the current dialog's fetch.
  const previewGenRef = useRef(0);
  const drainPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refreshActiveWork = useCallback(async (forDialog = false): Promise<void> => {
    const gen = ++previewGenRef.current;
    if (forDialog) {
      // Invalidate the previous preview immediately: Stop and exit
      // stays disabled until this dialog's fetch succeeds.
      setPreviewOk(false);
      setActiveWork(null);
    }
    try {
      const payload = await fetchActiveWork();
      if (gen !== previewGenRef.current) {
        return;
      }
      setActiveWork(payload.activeWork);
      setPreviewOk(true);
      const latest = payload.latestDrain;
      if (latest && latest.status !== 'confirmed') {
        setRecovery(
          latest.status === 'uncertain'
            ? `Shutdown uncertain (drain ${String(latest.id)}): ${latest.recoveryInstructions}`
            : `A host drain is ${latest.status} (drain ${String(latest.id)}). New claims are stopped; reconcile active work before exit.`,
        );
      } else {
        setRecovery(null);
      }
    } catch {
      if (gen !== previewGenRef.current) {
        return;
      }
      setActiveWork(null);
      setPreviewOk(false);
    }
  }, []);

  useEffect(() => {
    void refreshActiveWork();
  }, [refreshActiveWork]);

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      void handleShortcutKeyDown(event, {
        'create-task': props.onCreateTask,
        'add-project': props.onAddProject,
      });
    };
    window.addEventListener('keydown', handler);
    return (): void => window.removeEventListener('keydown', handler);
  }, [props]);

  useEffect((): (() => void) => {
    return (): void => {
      if (drainPollRef.current !== null) {
        clearInterval(drainPollRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent): void => {
      // Only a plain detach here; shutdown requires the explicit drain.
      // Dirty input requests the native unsaved-change warning instead
      // of detaching silently.
      if (props.hasUnsavedInput?.() ?? false) {
        event.preventDefault();
        event.returnValue = '';
        return;
      }
      void detachViewer();
    };
    window.addEventListener('beforeunload', onUnload);
    return (): void => window.removeEventListener('beforeunload', onUnload);
  });

  const handleCloseTab = async (): Promise<void> => {
    if (props.hasUnsavedInput?.() ?? false) {
      const saved = await props.onPersistDraftBeforeNavigation?.();
      if (saved === false) {
        setMessage('Unsaved input could not be saved. Keep this tab open to retry.');
        return;
      }
      // Native unsaved-change warning where supported.
      if (!window.confirm('You have unsaved input. Close this tab anyway?')) {
        return;
      }
    }
    await detachViewer();
    window.close();
  };

  const handleSignOut = async (): Promise<void> => {
    setSigningOut(true);
    try {
      const saved = await props.onPersistDraftBeforeNavigation?.();
      if (saved === false) {
        setSigningOut(false);
        setMessage('Unsaved input could not be saved. Sign-out aborted so the draft is not lost.');
        return;
      }
      const result = await logout();
      if (result.ok) {
        props.onSignedOut();
      } else {
        setSigningOut(false);
        setMessage(result.message ?? 'Sign-out failed');
      }
    } catch {
      setSigningOut(false);
      setMessage('Sign-out failed. Please try again.');
    }
  };

  const handleStopTask = async (): Promise<void> => {
    const selectedRun = (await props.selectedRunPromise?.()) ?? null;
    if (!selectedRun) {
      return;
    }
    try {
      await cancelRun(`stop-${String(selectedRun.id)}-${String(Date.now())}`, selectedRun.id, {
        expectedStateVersion: selectedRun.stateVersion,
        reason: 'stopped from session actions',
      });
      setMessage(`Task ${String(selectedRun.id)} stop requested.`);
    } catch (err) {
      setMessage(errMessage(err, 'Stop task failed'));
    }
  };

  const handleStopAndExit = async (): Promise<void> => {
    // The button is disabled until a fresh preview succeeds.
    try {
      const drain = await requestDrain('launcher stop');
      setShowConfirmShutdown(false);
      setMessage('Drain requested. New claims are stopped; reconcile active work before exit.');
      // Check immediately, then poll the persisted drain until it
      // leaves the draining state so proof expiry (uncertain) is
      // surfaced on this session, not only on the initial response.
      // Drive the drain to shutdown: when no active runs or live
      // leases remain, reconcile; when reconciled, confirm. The claim
      // gate stays closed through confirmation until the operator
      // releases it after a safe restart. Proof expiry (uncertain)
      // is surfaced on this session instead of only on reconnect.
      const stopPolling = (): void => {
        if (drainPollRef.current !== null) {
          clearInterval(drainPollRef.current);
          drainPollRef.current = null;
        }
      };
      const pollDrain = async (): Promise<void> => {
        try {
          const refreshed = await getDrain(drain.id);
          if (refreshed.status === 'uncertain') {
            setMessage(`Shutdown uncertain: ${refreshed.recoveryInstructions}`);
            setRecovery(
              `Shutdown uncertain (drain ${String(drain.id)}): ${refreshed.recoveryInstructions}`,
            );
            return;
          }
          if (refreshed.status === 'confirmed' || refreshed.status === 'released') {
            setMessage(
              `Shutdown confirmed (drain ${String(drain.id)}). Claim gate remains closed until released after a safe restart.`,
            );
            stopPolling();
            return;
          }
          if (refreshed.status === 'reconciled') {
            await confirmShutdown(drain.id);
            setMessage(
              `Shutdown confirmed (drain ${String(drain.id)}). Claim gate remains closed until released after a safe restart.`,
            );
            stopPolling();
            return;
          }
          const work = await fetchActiveWork();
          if (work.activeWork.activeRuns === 0 && work.activeWork.activeLeases === 0) {
            const reconciled = await reconcileDrain(drain.id);
            if (reconciled.status === 'reconciled') {
              await confirmShutdown(drain.id);
              setMessage(
                `Shutdown confirmed (drain ${String(drain.id)}). Claim gate remains closed until released after a safe restart.`,
              );
              stopPolling();
            }
          }
        } catch {
          // Reconcile/confirm rejected while work is still active:
          // keep polling; the drain stays gated and visible.
        }
      };
      await pollDrain();
      stopPolling();
      drainPollRef.current = setInterval(pollDrain, 5000);
    } catch (err) {
      setMessage(errMessage(err, 'Shutdown request failed (host-only, local operator required)'));
    }
  };

  return (
    <section aria-label="Session actions" data-testid="session-actions">
      <div role="group" aria-label="Actions">
        {SHORTCUTS.map((s) => (
          <button
            key={s.action}
            type="button"
            onClick={() =>
              s.action === 'create-task' ? props.onCreateTask() : props.onAddProject()
            }
            data-testid={`shortcut-${s.action}`}
            aria-keyshortcuts={`${s.modifiers.join('+')}+${s.key.toUpperCase()}`}
            title={`${s.label} (${s.modifiers.join('+')}+${s.key.toUpperCase()})`}
          >
            {s.label}
          </button>
        ))}
        <button type="button" onClick={() => void handleStopTask()} data-testid="stop-task">
          Stop task
        </button>
        <button
          type="button"
          disabled={signingOut}
          onClick={() => void handleSignOut()}
          data-testid="sign-out"
        >
          Sign out
        </button>
        <span className="visually-hidden" role="status">
          {signingOut ? 'Signing out…' : ''}
        </span>
        <button type="button" onClick={() => void handleCloseTab()} data-testid="close-tab">
          Close tab
        </button>
        <button
          type="button"
          onClick={() => {
            void refreshActiveWork(true);
            setShowConfirmShutdown(true);
          }}
          data-testid="shut-down-host"
        >
          Shut down host
        </button>
      </div>
      {activeWork && (
        <p data-testid="active-work-counts">
          Active: {activeWork.activeRuns} runs, {activeWork.activeLeases} leases,{' '}
          {activeWork.openReleases} releases, {activeWork.pendingCommandDecisions} pending command
          decisions, {activeWork.openQuestions} open questions, {activeWork.activeSessions}{' '}
          sessions, {activeWork.drafts} drafts
        </p>
      )}
      {showConfirmShutdown && (
        <div role="dialog" aria-label="Shut down host" data-testid="shutdown-confirm">
          <p>Active work will be reconciled. New claims stop once the drain is persisted.</p>
          <button
            type="button"
            onClick={() => setShowConfirmShutdown(false)}
            data-testid="keep-running"
          >
            Keep running
          </button>
          <button
            type="button"
            disabled={!previewOk}
            onClick={() => void handleStopAndExit()}
            data-testid="stop-and-exit"
          >
            Stop and exit
          </button>
        </div>
      )}
      {recovery && (
        <p role="alert" data-testid="drain-recovery">
          {recovery}
        </p>
      )}
      {message && (
        <p role="status" data-testid="session-action-message">
          {message}
        </p>
      )}
    </section>
  );
}
