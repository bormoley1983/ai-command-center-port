import { useEffect, useRef, useState, type JSX } from 'react';
import { fetchAttention, type AttentionItem } from './projection-api.js';

export interface AttentionOrigin {
  projectId: number | null;
  view: string;
  cardId: number | null;
  runId: number | null;
  focusTestId: string | null;
}

export function AttentionPanel({
  onNavigate,
  originProvider,
}: {
  onNavigate: (item: AttentionItem, origin: AttentionOrigin) => void;
  originProvider?: () => AttentionOrigin;
}): JSX.Element {
  const [items, setItems] = useState<AttentionItem[]>([]);
  const [counts, setCounts] = useState<{ pending: number; unread: number; cards: number } | null>(
    null,
  );
  const [next, setNext] = useState<string | null>(null);
  const [asOfSeq, setAsOfSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  const genRef = useRef(0);
  const seqRef = useRef<number | null>(null);
  const originRef = useRef<AttentionOrigin>({
    projectId: null,
    view: 'attention',
    cardId: null,
    runId: null,
    focusTestId: null,
  });

  useEffect(() => {
    const gen = ++genRef.current;
    seqRef.current = null;
    setItems([]);
    setNext(null);
    setError(null);
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const result = await fetchAttention({}); // account-wide: never hide other projects
        if (cancelled || gen !== genRef.current || !result || !Array.isArray(result.items)) {
          return;
        }
        if (seqRef.current === null || result.asOfSeq > seqRef.current) {
          seqRef.current = result.asOfSeq;
          setItems(result.items);
          setCounts(result.counts);
          setNext(result.next ?? null);
          setAsOfSeq(result.asOfSeq);
          setLastChecked(new Date().toISOString());
        }
        setError(null);
      } catch {
        if (!cancelled && gen === genRef.current) {
          setError('Attention unavailable — showing last confirmed data; decisions suspended');
        }
      }
    };
    void load();
    const timer = window.setInterval((): void => void load(), 3000);
    return (): void => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const loadMore = async (): Promise<void> => {
    if (!next) {
      return;
    }
    const gen = genRef.current;
    const expectedSeq = seqRef.current;
    try {
      const result = await fetchAttention({ pageToken: next });
      if (gen !== genRef.current || seqRef.current !== expectedSeq) {
        return; // a newer snapshot replaced the list; this page belongs to the old one
      }
      setItems((prev) => [
        ...prev,
        ...result.items.filter((i) => !prev.some((p) => p.requestId === i.requestId)),
      ]);
      setCounts(result.counts);
      setNext(result.next ?? null);
      setAsOfSeq(result.asOfSeq);
    } catch {
      setError('Attention unavailable — showing last confirmed data; decisions suspended');
    }
  };

  return (
    <section aria-label="Attention">
      <h2>
        Attention {counts ? `(pending ${counts.pending}, unread ${counts.unread})` : ''}{' '}
        {asOfSeq !== null ? `(as of ${asOfSeq})` : ''}
      </h2>
      {lastChecked && <p>Last checked {lastChecked}</p>}
      {error && <p role="alert">{error}</p>}
      {items.length === 0 && !error ? (
        <p>No pending attention.</p>
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.requestId}>
              <button
                type="button"
                disabled={error !== null}
                onClick={() => {
                  originRef.current = originProvider
                    ? originProvider()
                    : {
                        projectId: null,
                        view: 'attention',
                        cardId: null,
                        runId: null,
                        focusTestId: null,
                      };
                  onNavigate(item, originRef.current);
                }}
              >
                {item.reason}: {item.summary} (card {item.cardId}, run {item.runId},{' '}
                {item.actionRef})
              </button>
            </li>
          ))}
        </ul>
      )}
      {next && (
        <button type="button" onClick={() => void loadMore()}>
          Load more attention
        </button>
      )}
    </section>
  );
}
