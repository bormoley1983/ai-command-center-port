import { useCallback, useEffect, useState, type JSX } from 'react';
import { logout } from './auth.js';
import { cancelRun } from './runs-api.js';
import { detachViewer, fetchActiveWork, requestDrain, type ActiveWork } from './lifecycle-api.js';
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
  /** Run to stop, if one is selected. */
  selectedRun?: { id: number; stateVersion: number } | null;
  /** True when the user has unsaved input somewhere. */
  hasUnsavedInput?: boolean;
  /** Best-effort server-draft persistence before navigation. */
  onPersistDraftBeforeNavigation?: () => Promise<void> | void;
}

export function SessionActionsPanel(props: SessionActionsProps): JSX.Element {
  const [activeWork, setActiveWork] = useState<ActiveWork | null>(null);
  const [confirmShutdown, setConfirmShutdown] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const refreshActiveWork = useCallback(async (): Promise<void> => {
    try {
      const { activeWork: work } = await fetchActiveWork();
      setActiveWork(work);
    } catch {
      setActiveWork(null);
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

  useEffect(() => {
    const onUnload = (): void => {
      // Only a plain detach here; shutdown requires the explicit drain.
      if (!props.hasUnsavedInput) {
        void detachViewer();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return (): void => window.removeEventListener('beforeunload', onUnload);
  }, [props.hasUnsavedInput]);

  const handleCloseTab = async (): Promise<void> => {
    if (props.hasUnsavedInput) {
      await props.onPersistDraftBeforeNavigation?.();
      // Native unsaved-change warning where supported.
      if (!window.confirm('You have unsaved input. Close this tab anyway?')) {
        return;
      }
    }
    await detachViewer();
    window.close();
  };

  const handleSignOut = async (): Promise<void> => {
    try {
      await props.onPersistDraftBeforeNavigation?.();
      const result = await logout();
      if (result.ok) {
        props.onSignedOut();
      } else {
        setMessage(result.message ?? 'Sign-out failed');
      }
    } catch {
      setMessage('Sign-out failed. Please try again.');
    }
  };

  const handleStopTask = async (): Promise<void> => {
    if (!props.selectedRun) {
      return;
    }
    try {
      await cancelRun(
        `stop-${String(props.selectedRun.id)}-${String(Date.now())}`,
        props.selectedRun.id,
        {
          expectedStateVersion: props.selectedRun.stateVersion,
          reason: 'stopped from session actions',
        },
      );
      setMessage(`Task ${String(props.selectedRun.id)} stop requested.`);
    } catch (err) {
      setMessage(errMessage(err, 'Stop task failed'));
    }
  };

  const handleStopAndExit = async (): Promise<void> => {
    try {
      const drain = await requestDrain('launcher stop');
      setMessage(
        drain.status === 'uncertain'
          ? `Shutdown uncertain: ${drain.recoveryInstructions}`
          : 'Drain requested. New claims are stopped; reconcile active work before exit.',
      );
      setConfirmShutdown(false);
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
        <button
          type="button"
          onClick={() => void handleStopTask()}
          disabled={!props.selectedRun}
          data-testid="stop-task"
        >
          Stop task
        </button>
        <button type="button" onClick={() => void handleSignOut()} data-testid="sign-out">
          Sign out
        </button>
        <button type="button" onClick={() => void handleCloseTab()} data-testid="close-tab">
          Close tab
        </button>
        <button
          type="button"
          onClick={() => {
            void refreshActiveWork();
            setConfirmShutdown(true);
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
      {confirmShutdown && (
        <div role="dialog" aria-label="Shut down host" data-testid="shutdown-confirm">
          <p>Active work will be reconciled. New claims stop once the drain is persisted.</p>
          <button
            type="button"
            onClick={() => setConfirmShutdown(false)}
            data-testid="keep-running"
          >
            Keep running
          </button>
          <button
            type="button"
            onClick={() => void handleStopAndExit()}
            data-testid="stop-and-exit"
          >
            Stop and exit
          </button>
        </div>
      )}
      {message && (
        <p role="status" data-testid="session-action-message">
          {message}
        </p>
      )}
    </section>
  );
}
