/**
 * Application shell (F1): session-gated entry point.
 *
 * On load (and after every sign-in/sign-out) the shell probes
 * GET /api/v1/session and renders exactly one view:
 *
 * - checking:    the probe is in flight.
 * - no_account:  fresh install — instructions for the host setup
 *                command (M0-01: "boots with no existing account").
 * - anonymous:   the login form (account exists, no valid session).
 * - authenticated: the signed-in shell (header + API status + board).
 * - error:       the account service could not be reached (with retry).
 *
 * The F0 API status polling moved into SignedInShell: the login and
 * first-run views do no background work ("do no work on navigation
 * GETs" applies client-side too). The F2 board (projects, default
 * area, cards, card history, event polling) renders inside the
 * signed-in shell (docs/ui-design/ui-spike-decisions.md).
 */
import { useCallback, useEffect, useState, type JSX } from 'react';
import { fetchSessionStatus } from './auth.js';
import { setUnauthorizedHandler } from './board-api.js';
import { LoginForm } from './LoginForm.js';
import { SignedInShell } from './SignedInShell.js';
import './styles/tokens.css';
import './styles/foundations.css';
import './styles/first-run.css';
import './styles/workspace.css';

type SessionPhase =
  | { phase: 'checking' }
  | { phase: 'no_account' }
  | { phase: 'anonymous' }
  | { phase: 'authenticated'; username: string }
  | { phase: 'error'; message: string };

function FirstRunPanel(): JSX.Element {
  return (
    <section
      className="first-run-panel"
      aria-labelledby="first-run-heading"
      data-testid="first-run-panel"
    >
      <h2 id="first-run-heading">No account yet</h2>
      <p>Create the local account with the host command:</p>
      <pre>
        <code>npm run account:setup</code>
      </pre>
      <p>Then reload this page to sign in.</p>
    </section>
  );
}

interface ErrorPanelProps {
  message: string;
  onRetry: () => void;
}

function ErrorPanel({ message, onRetry }: ErrorPanelProps): JSX.Element {
  return (
    <section className="session-panel" data-testid="session-error">
      <p role="alert">Cannot reach the account service: {message}</p>
      <button type="button" onClick={onRetry} data-testid="retry-button">
        Retry
      </button>
    </section>
  );
}

export function App(): JSX.Element {
  const [session, setSession] = useState<SessionPhase>({ phase: 'checking' });

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const status = await fetchSessionStatus();
      if (status.status === 'authenticated' && status.username !== undefined) {
        setSession({ phase: 'authenticated', username: status.username });
      } else if (status.status === 'no_account') {
        setSession({ phase: 'no_account' });
      } else {
        setSession({ phase: 'anonymous' });
      }
    } catch (error) {
      setSession({
        phase: 'error',
        message: error instanceof Error ? error.message : 'unreachable',
      });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // F2 review finding 7: an expired or revoked session surfaces as a 401
  // from ANY board request — re-probe the session (which falls back to
  // the login view) instead of leaving the signed-in board open under a
  // "Reconnecting" indicator.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      void refresh();
    });
    return (): void => {
      setUnauthorizedHandler(null);
    };
  }, [refresh]);

  return (
    <main className={session.phase === 'authenticated' ? 'app-shell' : 'app-shell session-shell'}>
      <h1>AI Command Center</h1>
      {session.phase === 'checking' && (
        <p data-testid="session-checking" aria-live="polite">
          Checking sign-in…
        </p>
      )}
      {session.phase === 'no_account' && <FirstRunPanel />}
      {session.phase === 'anonymous' && <LoginForm onSignedIn={() => void refresh()} />}
      {session.phase === 'authenticated' && (
        <SignedInShell username={session.username} onSignedOut={() => void refresh()} />
      )}
      {session.phase === 'error' && (
        <ErrorPanel message={session.message} onRetry={() => void refresh()} />
      )}
    </main>
  );
}
