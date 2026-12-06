import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { BoardSpike } from './BoardSpike.js';

type ApiStatus =
  | { state: 'connecting' }
  | { state: 'online'; version: string }
  | { state: 'offline'; message: string };

interface InfoPayload {
  name?: string;
  version?: string;
  apiVersion?: string;
}

/**
 * Application shell (F0 bootstrap + UI spike prototype).
 *
 * Proves the same-origin delivery path the board builds on (F1/F2):
 * the client fetches the API from its own origin, shows a connection
 * status indicator (upstream pattern K8) and uses the adaptive-poll
 * wiring point (pattern K1). Board, login and card views arrive with
 * F1/F2; decisions are recorded in docs/ui-spike-decisions.md.
 */
export function App(): JSX.Element {
  const [status, setStatus] = useState<ApiStatus>({ state: 'connecting' });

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

  return (
    <main className="app-shell">
      <h1>AI Command Center</h1>
      <p>
        Bootstrap shell — board and account views land with F1/F2 (see docs/ui-spike-decisions.md).
      </p>
      <p data-testid="api-status" aria-live="polite">
        {status.state === 'online' && `API online (v${status.version})`}
        {status.state === 'connecting' && 'Connecting to API…'}
        {status.state === 'offline' && `API offline: ${status.message}`}
      </p>
      <BoardSpike />
    </main>
  );
}
