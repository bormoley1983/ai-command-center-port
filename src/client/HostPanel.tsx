import { useEffect, useRef, useState, type JSX } from 'react';
import { fetchHostStatus, fetchReleases, type HostStatus, type ReleaseNote } from './host-api.js';

/**
 * S17 host controls + release history. Host actions are disabled with
 * platform-specific reasons (R1-gated); the only enabled action is a
 * browser-only refresh, which never claims to act on the host.
 */
export function HostPanel(): JSX.Element {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [releases, setReleases] = useState<ReleaseNote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Sequence guard: a superseded response must never overwrite a newer one.
  const loadSeq = useRef(0);
  const load = async (): Promise<void> => {
    const seq = ++loadSeq.current;
    setRefreshing(true);
    try {
      const [s, r] = await Promise.all([fetchHostStatus(), fetchReleases()]);
      if (seq !== loadSeq.current) {
        return;
      }
      setError(null);
      setStatus(s);
      setReleases(r);
    } catch {
      if (seq !== loadSeq.current) {
        return;
      }
      // Never leave stale host state beside an "unknown" alert: clear it.
      setStatus(null);
      setReleases(null);
      setError('Could not load host status. Host state is unknown; nothing was changed.');
    } finally {
      if (seq === loadSeq.current) {
        setRefreshing(false);
      }
    }
  };
  useEffect(() => {
    void load();
  }, []);
  return (
    <section aria-label="Host controls and release history" data-testid="host-panel">
      <h3>Host controls</h3>
      {error && (
        <p role="alert" data-testid="host-error">
          {error}
        </p>
      )}
      {status && (
        <>
          <p data-testid="host-status">
            {status.platform} ({status.architecture}) · version {status.version} ·{' '}
            {status.loopbackOnly ? 'Loopback only' : 'Network exposed'} ·{' '}
            {status.lanEnabled ? 'LAN enabled' : 'LAN not enabled'}
          </p>
          <ul data-testid="host-limitations">
            {status.limitations.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <p data-testid="browser-only-note">
            Browser session actions are separate from host controls. Refreshing this panel is
            browser only and does not change the host.
          </p>
          <div>
            {status.unavailableActions.map((a) => (
              <div key={a.id}>
                <button
                  type="button"
                  data-testid={`host-${a.id}`}
                  disabled
                  aria-describedby={`host-${a.id}-reason`}
                >
                  {a.label}
                </button>{' '}
                <span id={`host-${a.id}-reason`}>{a.reason}</span>
              </div>
            ))}
          </div>
        </>
      )}
      {error ? (
        <button
          type="button"
          data-testid="host-retry"
          onClick={() => void load()}
          disabled={refreshing}
        >
          Retry
        </button>
      ) : (
        <button type="button" data-testid="host-refresh" onClick={() => void load()}>
          Refresh host status (browser only)
        </button>
      )}
      <h3>Release history</h3>
      {releases && (
        <ul>
          {releases.map((r) => (
            <li key={r.version} data-testid={`release-${r.version}`}>
              <strong>{r.version}</strong> — {r.date}
              <ul>
                {r.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
