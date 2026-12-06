import { useState, type JSX } from 'react';

/**
 * Synthetic board + idempotent-retry spike (F0 review item 11).
 *
 * Exercises the upstream interaction patterns the port keeps, on a
 * small synthetic board (docs/ui-spike-decisions.md):
 *
 * - K6: cards are semantic <button> elements; clicking a card moves it
 *   between columns (the representative board interaction);
 * - K4: "Sync" submits a mutation with a stable request identity
 *   (crypto.randomUUID). The spike endpoint deterministically fails the
 *   first attempt (simulating a lost response); "Retry" re-sends the
 *   SAME requestId, so the retry resolves to a single logical update —
 *   the applied counter increments exactly once, and duplicate replays
 *   never increment it again;
 * - K2: the action button is disabled while the mutation is in flight;
 * - K8: a failed sync shows an inline error strip with the retryable
 *   message and the (truncated) request identity, and the UI recovers
 *   visibly on retry.
 *
 * The full board arrives with F2; this prototype and its spike endpoint
 * (src/server/routes/spike.ts) are removed together with it.
 */

interface SyncResult {
  requestId: string;
  applied: boolean;
  duplicate: boolean;
}

interface ErrorPayload {
  message?: string;
}

type SyncState =
  | { phase: 'idle' }
  | { phase: 'syncing'; requestId: string }
  | { phase: 'failed'; requestId: string; message: string }
  | { phase: 'synced'; requestId: string };

const COLUMNS = ['Backlog', 'Done'] as const;
type Column = (typeof COLUMNS)[number];

interface Card {
  id: string;
  title: string;
  column: Column;
}

const INITIAL_CARDS: Card[] = [
  { id: 'card-1', title: 'Wire board delivery', column: 'Backlog' },
  { id: 'card-2', title: 'Probe capabilities', column: 'Backlog' },
  { id: 'card-3', title: 'Ship F0 bootstrap', column: 'Done' },
];

/** The spike's fixed representative mutation (see the spike endpoint). */
const SYNC_INTENT = { cardId: 'card-1', toColumn: 'Done' } as const;

/** Short display form of a request identity (full id stays in state). */
function shortId(requestId: string): string {
  return requestId.slice(0, 8);
}

export function BoardSpike(): JSX.Element {
  const [cards, setCards] = useState<Card[]>(INITIAL_CARDS);
  const [sync, setSync] = useState<SyncState>({ phase: 'idle' });
  const [appliedCount, setAppliedCount] = useState(0);

  /** Representative interaction (K6): toggle a card between columns. */
  const moveCard = (cardId: string): void => {
    setCards((prev) =>
      prev.map((card) =>
        card.id === cardId
          ? { ...card, column: card.column === 'Backlog' ? 'Done' : 'Backlog' }
          : card,
      ),
    );
  };

  const submit = async (requestId: string): Promise<void> => {
    setSync({ phase: 'syncing', requestId });
    try {
      const response = await fetch('/api/v1/spike/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, ...SYNC_INTENT }),
      });
      const payload = (await response.json().catch((): ErrorPayload => ({}))) as
        (Partial<SyncResult> & ErrorPayload) | null;
      if (!response.ok) {
        throw new Error(payload?.message ?? `API returned ${response.status}`);
      }
      if (payload?.applied === true) {
        // A duplicate replay (applied: false) never increments: the
        // retry resolved to a single logical update (K4).
        setAppliedCount((count) => count + 1);
      }
      setSync({ phase: 'synced', requestId });
    } catch (error) {
      setSync({
        phase: 'failed',
        requestId,
        message: error instanceof Error ? error.message : 'unreachable',
      });
    }
  };

  const startSync = (): void => {
    void submit(crypto.randomUUID());
  };

  const retrySync = (): void => {
    // K4: retry the SAME request identity — never a new one.
    if (sync.phase === 'failed') {
      void submit(sync.requestId);
    }
  };

  return (
    <section className="board-spike" aria-label="Board spike (synthetic)">
      <h2>Spike board (synthetic)</h2>
      <p data-testid="board-hint">Click a card to move it between columns (K6).</p>
      <div className="board-columns">
        {COLUMNS.map((column) => (
          <div key={column} className="board-column" data-testid={`column-${column}`}>
            <h3>{column}</h3>
            {cards
              .filter((card) => card.column === column)
              .map((card) => (
                <button
                  key={card.id}
                  type="button"
                  data-testid={`card-${card.id}`}
                  onClick={() => moveCard(card.id)}
                >
                  {card.title}
                </button>
              ))}
          </div>
        ))}
      </div>
      <div className="sync-panel">
        <p data-testid="sync-intent">
          Sync intent: {SYNC_INTENT.cardId} → {SYNC_INTENT.toColumn}
        </p>
        <p data-testid="sync-count" aria-live="polite">
          Applied updates: {appliedCount}
        </p>
        {sync.phase === 'idle' && (
          <button type="button" data-testid="sync-button" onClick={startSync}>
            Sync board
          </button>
        )}
        {sync.phase === 'syncing' && (
          // K2: disabled while the mutation is in flight.
          <button type="button" data-testid="sync-button" disabled>
            Syncing…
          </button>
        )}
        {sync.phase === 'failed' && (
          <>
            <p data-testid="sync-error" role="alert">
              Sync failed (retryable): {sync.message} — request {shortId(sync.requestId)}…
            </p>
            <button type="button" data-testid="retry-button" onClick={retrySync}>
              Retry same request
            </button>
          </>
        )}
        {sync.phase === 'synced' && (
          <p data-testid="sync-status" role="status">
            Synced (request {shortId(sync.requestId)}…)
          </p>
        )}
      </div>
    </section>
  );
}
