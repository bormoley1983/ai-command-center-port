/**
 * Signed-in shell (F1): the app chrome shown after a successful sign-in.
 *
 * - Header: "Signed in as {username}" + sign-out button (DELETE the
 *   session with the CSRF header, then the App re-probes and falls back
 *   to the login view).
 * - The F0 API status polling (upstream pattern K8) lives here now: the
 *   shell polls /api/v1/info only while signed in — "do no work on
 *   navigation GETs" also applies client-side (no polling on the login
 *   view).
 * - The F2 board (Board.tsx) is the shell's content; it runs its own
 *   cursor-based event polling (K1) inside.
 */
import { useEffect, useState, type JSX } from 'react';
import { Board } from './Board.js';
import { ProviderSettings } from './ProviderSettings.js';
import { PreferencesPanel } from './PreferencesPanel.js';
import { MetricsDashboard } from './MetricsDashboard.js';
import { CoordinatorPanel } from './CoordinatorPanel.js';
import { logout } from './auth.js';

type ApiStatus =
  | { state: 'connecting' }
  | { state: 'online'; version: string }
  | { state: 'offline'; message: string };

interface InfoPayload {
  name?: string;
  version?: string;
  apiVersion?: string;
}

interface SignedInShellProps {
  username: string;
  /** Called after a successful sign-out so the App re-probes the session. */
  onSignedOut: () => void;
}

export function SignedInShell({ username, onSignedOut }: SignedInShellProps): JSX.Element {
  const [status, setStatus] = useState<ApiStatus>({ state: 'connecting' });
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  // F5-4 slice 8: the shell hosts the board AND the metrics dashboard.
  // A History deep link (runId in the URL) boots straight to Metrics so
  // the dashboard can restore the applied filters instead of landing on
  // the board and dropping the selection.
  const [view, setView] = useState<'board' | 'metrics' | 'provider' | 'operations' | 'preferences'>(
    () =>
      typeof window !== 'undefined' &&
      ['projectId', 'from', 'to', 'model', 'outcome', 'agent', 'service', 'runId', 'timeZone'].some(
        (k) => new URLSearchParams(window.location.search).has(k),
      )
        ? 'metrics'
        : 'board',
  );

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async (): Promise<void> => {
      try {
        const response = await fetch('/api/v1/info', { cache: 'no-store' });
        if (!response.ok) {
          throw new Error(`API returned ${response.status}`);
        }
        const info = (await response.json()) as InfoPayload;
        if (!cancelled) {
          setStatus({ state: 'online', version: info.version ?? 'unknown' });
        }
      } catch (error) {
        if (!cancelled) {
          setStatus({
            state: 'offline',
            message: error instanceof Error ? error.message : 'unreachable',
          });
        }
      }
      if (!cancelled) {
        // K1 adaptive polling placeholder: 3s while idle. F2 switches to
        // cursor-based event polling at 1s during active runs.
        timer = setTimeout(poll, 3000);
      }
    };

    void poll();
    return (): void => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, []);

  const handleLogout = async (): Promise<void> => {
    setSigningOut(true);
    setLogoutError(null);
    try {
      const result = await logout();
      if (result.ok) {
        onSignedOut();
      } else {
        setLogoutError(result.message ?? 'Sign-out failed');
      }
    } catch {
      // Last-resort guard: logout() already converts fetch rejections
      // into failed results, but the busy state must never stick even
      // if something upstream throws (F1 review finding 4).
      setLogoutError('Sign-out failed. Please try again.');
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <section className="workspace">
      <header className="shell-header" data-testid="shell-header">
        <span data-testid="signed-in-as">Signed in as {username}</span>
        <nav aria-label="views">
          <button
            type="button"
            aria-pressed={view === 'board'}
            onClick={() => setView('board')}
            data-testid="view-board"
          >
            Board
          </button>
          <button
            type="button"
            aria-pressed={view === 'provider'}
            onClick={() => setView('provider')}
            data-testid="view-provider"
          >
            Provider setup
          </button>
          <button
            type="button"
            aria-pressed={view === 'metrics'}
            onClick={() => setView('metrics')}
            data-testid="view-metrics"
          >
            Metrics
          </button>
          <button
            type="button"
            aria-pressed={view === 'operations'}
            onClick={() => setView('operations')}
            data-testid="view-operations"
          >
            Coordinator
          </button>
          <button
            type="button"
            aria-pressed={view === 'preferences'}
            onClick={() => setView('preferences')}
            data-testid="view-preferences"
          >
            Preferences
          </button>
        </nav>
        <button
          type="button"
          disabled={signingOut}
          onClick={() => void handleLogout()}
          data-testid="logout-button"
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
        <span className="visually-hidden" role="status">
          {signingOut ? 'Signing out…' : ''}
        </span>
      </header>
      {logoutError !== null && (
        <p role="alert" data-testid="logout-error">
          {logoutError}
        </p>
      )}
      <p
        className="api-status"
        data-state={status.state}
        data-testid="api-status"
        aria-live="polite"
      >
        {status.state === 'online' && `API online (v${status.version})`}
        {status.state === 'connecting' && 'Connecting to API…'}
        {status.state === 'offline' && `API offline: ${status.message}`}
      </p>
      {/* Round-1 P2: the Board stays MOUNTED across view switches
          (hidden, not unmounted) — its project/card selection and draft
          values live only in Board state and must survive a Metrics
          visit. The read-only dashboard mounts fresh (its GETs
          re-derive on every visit). */}
      <div data-testid="board-view" hidden={view !== 'board'}>
        <Board />
      </div>
      {view === 'metrics' && <MetricsDashboard />}
      {view === 'operations' && <CoordinatorPanel />}
      {view === 'provider' && <ProviderSettings />}
      {view === 'preferences' && <PreferencesPanel username={username} />}
    </section>
  );
}
