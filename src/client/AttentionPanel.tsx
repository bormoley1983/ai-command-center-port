import { useEffect, useRef, useState, type JSX } from 'react';
import { fetchAttention, markViewed, type AttentionItem } from './projection-api.js';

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
  onViewed,
}: {
  onNavigate: (item: AttentionItem, origin: AttentionOrigin) => void;
  originProvider?: () => AttentionOrigin;
  onViewed?: () => void;
}): JSX.Element {
  const [items, setItems] = useState<AttentionItem[]>([]);
  const [counts, setCounts] = useState<{
    pending: number;
    unread: number;
    cards: number;
    active?: number;
  } | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [asOfSeq, setAsOfSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  const genRef = useRef(0);
  const snapshotVersionRef = useRef(0);
  const loadMoreGenRef = useRef(0);
  const forceRef = useRef(false);
  const seqRef = useRef(-1);
  const viewedRevRef = useRef(-1);
  const loadGenRef = useRef(0);
  const originRef = useRef<AttentionOrigin>({
    projectId: null,
    view: 'attention',
    cardId: null,
    runId: null,
    focusTestId: null,
  });

  useEffect(() => {
    const gen = ++genRef.current;
    seqRef.current = -1;
    setItems([]);
    setNext(null);
    setError(null);
    let cancelled = false;
    const load = async (): Promise<void> => {
      const loadId = ++loadGenRef.current;
      try {
        const result = await fetchAttention({}); // account-wide: never hide other projects
        if (cancelled || gen !== genRef.current || !result || !Array.isArray(result.items)) {
          return;
        }
        const rev = result.viewedRev ?? 0;
        if (
          forceRef.current ||
          result.asOfSeq > seqRef.current ||
          (result.asOfSeq === seqRef.current && rev > viewedRevRef.current)
        ) {
          forceRef.current = false;
          viewedRevRef.current = rev;
          snapshotVersionRef.current += 1;
          seqRef.current = result.asOfSeq;
          setItems(result.items);
          setCounts(result.counts);
          setNext(result.next ?? null);
          setAsOfSeq(result.asOfSeq);
          setLastChecked(new Date().toISOString());
          setError(null);
        }
      } catch {
        if (!cancelled && gen === genRef.current && loadId === loadGenRef.current) {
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
    const baseSeq = seqRef.current;
    const version = snapshotVersionRef.current;
    const myGen = ++loadMoreGenRef.current;
    const token = next;
    try {
      const result = await fetchAttention({ pageToken: token });
      if (
        gen !== genRef.current ||
        version !== snapshotVersionRef.current ||
        myGen !== loadMoreGenRef.current
      ) {
        return; // snapshot replaced or a newer continuation started; discard
      }
      if (result.asOfSeq < baseSeq) {
        return; // late lower snapshot; keep the confirmed page
      }
      if (result.asOfSeq !== baseSeq || (result.items.length === 0 && result.next === null)) {
        // Watermark moved, or a restarted first page: replace, do not append.
        snapshotVersionRef.current += 1;
        setItems(result.items);
        setCounts(result.counts);
        setNext(result.next ?? null);
        seqRef.current = result.asOfSeq;
        setAsOfSeq(result.asOfSeq);
        return;
      }
      setItems((prev) => [
        ...prev,
        ...result.items.filter((i) => !prev.some((p) => p.requestId === i.requestId)),
      ]);
      setCounts(result.counts);
      setNext(result.next ?? null);
      setAsOfSeq(result.asOfSeq);
    } catch {
      if (
        gen === genRef.current &&
        version === snapshotVersionRef.current &&
        myGen === loadMoreGenRef.current
      ) {
        setError('Attention unavailable — showing last confirmed data; decisions suspended');
      }
    }
  };

  return (
    <section aria-label="Attention">
      <h2>
        Attention{' '}
        {counts
          ? `(pending ${counts.pending}, unread ${counts.unread}, active ${counts.active ?? 0})`
          : ''}{' '}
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
                data-testid={`attention-${item.actionRef}`}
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
                {item.actionRef}){item.cycleCap ? ' [cycle cap]' : ''}
              </button>
              {item.resultRef && (
                <button
                  type="button"
                  disabled={error !== null}
                  onClick={async () => {
                    try {
                      await markViewed(item.resultRef!);
                      onViewed?.();
                      // The receipt is authoritative for this snapshot;
                      // do not let a stale poll bypass the comparisons.
                      const result = await fetchAttention({});
                      if (
                        result.asOfSeq === seqRef.current &&
                        (result.viewedRev ?? 0) >= viewedRevRef.current
                      ) {
                        snapshotVersionRef.current += 1;
                        seqRef.current = result.asOfSeq;
                        setItems(result.items);
                        setCounts(result.counts);
                        setNext(result.next ?? null);
                        setAsOfSeq(result.asOfSeq);
                        if (result.viewedRev !== undefined) {
                          viewedRevRef.current = result.viewedRev;
                        }
                        setError(null);
                      }
                    } catch {
                      setError(
                        'Attention unavailable — showing last confirmed data; decisions suspended',
                      );
                    }
                  }}
                >
                  Mark viewed
                </button>
              )}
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
