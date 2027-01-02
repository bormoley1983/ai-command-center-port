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
import { useEffect, useRef, useState, type JSX } from 'react';
import { Board } from './Board.js';
import { ProviderSettings } from './ProviderSettings.js';
import { PreferencesPanel } from './PreferencesPanel.js';
import { AgentCataloguePanel } from './AgentCataloguePanel.js';
import { MetricsDashboard } from './MetricsDashboard.js';
import { CoordinatorPanel } from './CoordinatorPanel.js';
import { SessionActionsPanel } from './SessionActionsPanel.js';
import { fetchActiveWork, saveLastSafeScreen } from './lifecycle-api.js';
import { getBoardLifecycle } from './d6c-bridge.js';
import {
  parseNavigation,
  writeNavigation,
  restoreNavigation,
  sanitizeInitialUrl,
  type ShellView,
} from './navigation.js';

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
  // F5-4 slice 8: the shell hosts the board AND the metrics dashboard.
  // A History deep link (runId in the URL) boots straight to Metrics so
  // the dashboard can restore the applied filters instead of landing on
  // the board and dropping the selection.
  const [view, setView] = useState<ShellView>(() => {
    if (typeof window === 'undefined') {
      return 'board';
    }
    const nav = parseNavigation(window.location.search, window.location.hash);
    if (nav.view === 'card') {
      return 'board';
    }
    if (nav.view) {
      return nav.view;
    }
    // S17: a bare metrics-filter deep link (no explicit view) still
    // boots straight to Metrics so the dashboard restores the filters.
    const params = new URLSearchParams(window.location.search);
    const metricsKey = ['from', 'to', 'model', 'outcome', 'agent', 'service', 'runId', 'timeZone'];
    return metricsKey.some((k) => params.has(k)) ? 'metrics' : 'board';
  });
  // Capture the implicit Metrics choice for filter-only URLs too:
  // otherwise a delayed lastSafeScreen restore would discard the
  // filters by replacing the URL with a bare view.
  const initialNavView = parseNavigation(window.location.search, window.location.hash).view;
  const initialUrlViewRef = useRef<ShellView | 'card' | undefined>(
    initialNavView ??
      (['from', 'to', 'model', 'outcome', 'agent', 'service', 'runId', 'timeZone'].some((k) =>
        new URLSearchParams(window.location.search).has(k),
      )
        ? 'metrics'
        : undefined),
  );
  useEffect(() => {
    sanitizeInitialUrl();
  }, []);
  const navigate = (next: ShellView): void => {
    userNavigatedRef.current = true;
    // No explicit focus/scroll: writeNavigation records the outgoing
    // screen's scroll + focused element so Back restores the origin.
    writeNavigation({ view: next });
    setView(next);
    // pushState does not dispatch popstate, and Board stays mounted
    // (hidden) across tab clicks: tell it to re-sync its own view
    // from the URL, exactly as traversal would.
    window.dispatchEvent(new CustomEvent('herdr:board-sync'));
  };
  useEffect(() => {
    const onPop = (): void => {
      // Fragment/query cleanup is not mount-only: a same-document
      // #token= link must not survive traversal in the address bar.
      sanitizeInitialUrl();
      const nav = parseNavigation(window.location.search, window.location.hash);
      if (nav.view === 'card') {
        userNavigatedRef.current = true;
        setView('board');
      } else if (nav.view) {
        userNavigatedRef.current = true;
        setView(nav.view);
      } else {
        // Legacy filter-only entries (no view) belong to Metrics,
        // matching the boot rule, so Board never rewrites them.
        const params = new URLSearchParams(window.location.search);
        const metricsKey = [
          'from',
          'to',
          'model',
          'outcome',
          'agent',
          'service',
          'runId',
          'timeZone',
        ];
        if (metricsKey.some((k) => params.has(k))) {
          userNavigatedRef.current = true;
          setView('metrics');
        }
      }
      restoreNavigation(nav);
    };
    window.addEventListener('popstate', onPop);
    return (): void => window.removeEventListener('popstate', onPop);
  }, []);
  // D6c: restore the last safe screen first; only persist view changes
  // after restoration completes, so the default 'board' write cannot
  // race and overwrite the saved screen, and a late response cannot
  // override navigation the user already made.
  const [restored, setRestored] = useState(false);
  // Navigation the user makes before the saved-screen fetch resolves
  // wins: a delayed response must not yank them back.
  const userNavigatedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    let attempts = 0;
    const load = (): void => {
      void fetchActiveWork()
        .then((r) => {
          if (cancelled) {
            return;
          }
          if (
            !userNavigatedRef.current &&
            initialUrlViewRef.current === undefined &&
            r.lastSafeScreen &&
            ['board', 'metrics', 'provider', 'operations', 'preferences', 'catalogue'].includes(
              r.lastSafeScreen,
            )
          ) {
            // Keep the URL deterministic: the boot entry is replaced
            // (not left as view=board while state alone changes).
            writeNavigation({ view: r.lastSafeScreen as typeof view }, 'replace');
            setView(r.lastSafeScreen as typeof view);
          }
          setRestored(true);
        })
        .catch(() => {
          if (cancelled) {
            return;
          }
          attempts += 1;
          // A transient failure must not mark restored: persisting the
          // default 'board' would overwrite the saved screen. Retry
          // once, then stay unrestored (no writes) until next mount.
          if (attempts < 2) {
            setTimeout(load, 1000);
          }
        });
    };
    load();
    return (): void => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (restored) {
      void saveLastSafeScreen(view);
    }
  }, [restored, view]);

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
    <section className="workspace">
      <header className="shell-header" data-testid="shell-header">
        <span data-testid="signed-in-as">Signed in as {username}</span>
        <nav aria-label="views">
          <button
            type="button"
            aria-pressed={view === 'board'}
            onClick={() => navigate('board')}
            data-testid="view-board"
          >
            Board
          </button>
          <button
            type="button"
            aria-pressed={view === 'provider'}
            onClick={() => navigate('provider')}
            data-testid="view-provider"
          >
            Provider setup
          </button>
          <button
            type="button"
            aria-pressed={view === 'metrics'}
            onClick={() => navigate('metrics')}
            data-testid="view-metrics"
          >
            Metrics
          </button>
          <button
            type="button"
            aria-pressed={view === 'operations'}
            onClick={() => navigate('operations')}
            data-testid="view-operations"
          >
            Coordinator
          </button>
          <button
            type="button"
            aria-pressed={view === 'preferences'}
            onClick={() => navigate('preferences')}
            data-testid="view-preferences"
          >
            Preferences
          </button>
          <button
            type="button"
            aria-pressed={view === 'catalogue'}
            onClick={() => {
              userNavigatedRef.current = true;
              setView('catalogue');
            }}
            data-testid="view-catalogue"
          >
            Agent catalogue
          </button>
        </nav>
        <SessionActionsPanel
          username={username}
          onSignedOut={onSignedOut}
          onCreateTask={() => {
            setView('board');
            window.dispatchEvent(new Event('d6c:create-task'));
          }}
          onAddProject={() => {
            setView('board');
            window.dispatchEvent(new Event('d6c:add-project'));
          }}
          selectedRunPromise={() => getBoardLifecycle()?.selectedRun() ?? Promise.resolve(null)}
          hasUnsavedInput={() => getBoardLifecycle()?.hasUnsavedInput() ?? false}
          onPersistDraftBeforeNavigation={() =>
            getBoardLifecycle()?.persistDraft?.() ?? Promise.resolve(true)
          }
        />
      </header>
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
        <Board hidden={view !== 'board'} />
      </div>
      {view === 'metrics' && <MetricsDashboard />}
      {view === 'operations' && <CoordinatorPanel />}
      {view === 'provider' && <ProviderSettings />}
      {view === 'preferences' && <PreferencesPanel username={username} />}
      {/* S15: the catalogue editor stays MOUNTED across view switches
          (hidden, not unmounted) so unsaved template/create drafts
          survive a visit to another view. */}
      <div data-testid="catalogue-view" hidden={view !== 'catalogue'}>
        <AgentCataloguePanel />
      </div>
    </section>
  );
}
