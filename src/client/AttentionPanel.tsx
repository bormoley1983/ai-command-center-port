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
  const [reconnectNotice, setReconnectNotice] = useState<string | null>(null);
  // Monotonic announcement counter: remounts the live region so an
  // identical recovery message still registers as a new announcement.
  const [noticeSeq, setNoticeSeq] = useState(0);
  const [filter, setFilter] = useState<'all' | 'approval' | 'answer' | 'unread' | 'recovery'>(
    'all',
  );
  const [viewedRefs, setViewedRefs] = useState<ReadonlySet<string>>(new Set());
  const [nextWaiting, setNextWaiting] = useState<number | null>(null);
  const visibleItems = items.filter((item) =>
    filter === 'all'
      ? true
      : filter === 'unread'
        ? Boolean(item.resultRef) && !viewedRefs.has(item.resultRef!)
        : item.reason === filter,
  );
  const captureOrigin = (): AttentionOrigin =>
    originProvider
      ? originProvider()
      : { projectId: null, view: 'attention', cardId: null, runId: null, focusTestId: null };
  const errorRef = useRef<string | null>(null);
  // Last confirmed pending count before an outage; retained across
  // failures so recovery can announce the net change once.
  const prevPendingRef = useRef<number | null>(null);
  const reconnectAnnouncedRef = useRef(false);
  const genRef = useRef(0);
  const snapshotVersionRef = useRef(0);
  const forceRef = useRef(false);
  const seqRef = useRef(-1);
  const viewedRevRef = useRef(-1);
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
      try {
        const result = await fetchAttention({}); // account-wide: never hide other projects
        if (cancelled || gen !== genRef.current || !result || !Array.isArray(result.items)) {
          return;
        }
        const rev = result.viewedRev;
        if (
          forceRef.current ||
          result.asOfSeq > seqRef.current ||
          (result.asOfSeq === seqRef.current && rev > viewedRevRef.current)
        ) {
          const wasError = errorRef.current !== null;
          const wasPending = prevPendingRef.current;
          forceRef.current = false;
          viewedRevRef.current = rev;
          snapshotVersionRef.current += 1;
          seqRef.current = result.asOfSeq;
          setItems(result.items);
          setCounts(result.counts);
          prevPendingRef.current = result.counts.pending;
          setNext(result.next ?? null);
          setAsOfSeq(result.asOfSeq);
          setLastChecked(new Date().toISOString());
          errorRef.current = null;
          setError(null);
          if (wasError && !reconnectAnnouncedRef.current) {
            reconnectAnnouncedRef.current = true;
            setNoticeSeq((n) => n + 1);
            setReconnectNotice(
              wasPending === null
                ? `Reconnected — pending ${String(result.counts.pending)}`
                : `Reconnected — pending ${String(result.counts.pending)} (was ${String(wasPending)})`,
            );
          } else if (!wasError) {
            setReconnectNotice(null);
          }
        } else if (result.asOfSeq === seqRef.current && rev === viewedRevRef.current) {
          // Equal confirmation of the current snapshot: clear the error
          // and advance Last checked without reinstalling paged rows.
          // Announce recovery once per outage, against the pre-outage
          // confirmed count (unchanged counts announce the same total).
          if (errorRef.current !== null && !reconnectAnnouncedRef.current) {
            reconnectAnnouncedRef.current = true;
            setNoticeSeq((n) => n + 1);
            const was = prevPendingRef.current;
            setReconnectNotice(
              was === null
                ? `Reconnected — pending ${String(result.counts.pending)}`
                : `Reconnected — pending ${String(result.counts.pending)} (was ${String(was)})`,
            );
          } else {
            // Healthy equal poll: clear any stale recovery notice.
            setReconnectNotice(null);
          }
          setLastChecked(new Date().toISOString());
          errorRef.current = null;
          setError(null);
        }
        // Lower sequences are ignored entirely (no error clear).
      } catch {
        if (!cancelled && gen === genRef.current) {
          errorRef.current =
            'Attention unavailable — showing last confirmed data; decisions suspended';
          reconnectAnnouncedRef.current = false;
          setReconnectNotice(null);
          setError(errorRef.current);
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
    const baseViewedRev = viewedRevRef.current;
    const version = snapshotVersionRef.current;
    const token = next;
    try {
      const result = await fetchAttention({ pageToken: token });
      if (gen !== genRef.current || version !== snapshotVersionRef.current) {
        return; // snapshot replaced; discard the late continuation
      }
      if (result.asOfSeq < baseSeq) {
        return; // late lower snapshot; keep the confirmed page
      }
      if (
        result.asOfSeq !== baseSeq ||
        result.viewedRev !== baseViewedRev ||
        (result.items.length === 0 && result.next === null)
      ) {
        // Watermark/receipt moved, or a restarted first page: replace, do not append.
        snapshotVersionRef.current += 1;
        viewedRevRef.current = result.viewedRev;
        setItems(result.items);
        setCounts(result.counts);
        prevPendingRef.current = result.counts.pending;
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
      if (gen === genRef.current && version === snapshotVersionRef.current) {
        // A failed Load more is an outage too: record it so the next
        // successful poll announces recovery instead of skipping it.
        errorRef.current =
          'Attention unavailable — showing last confirmed data; decisions suspended';
        reconnectAnnouncedRef.current = false;
        setReconnectNotice(null);
        setError(errorRef.current);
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
      {reconnectNotice && (
        <p key={noticeSeq} role="status" data-testid="attention-reconnected">
          {reconnectNotice}
        </p>
      )}
      <div role="group" aria-label="Attention filters">
        {(['all', 'approval', 'answer', 'unread', 'recovery'] as const).map((f) => (
          <button
            key={f}
            type="button"
            data-testid={`attention-filter-${f}`}
            aria-pressed={filter === f}
            onClick={() => {
              setFilter(f);
              setNextWaiting(null);
            }}
          >
            {f === 'all'
              ? 'All'
              : f === 'approval'
                ? 'Decisions'
                : f === 'answer'
                  ? 'Questions'
                  : f === 'unread'
                    ? 'Unread'
                    : 'Recovery'}
          </button>
        ))}
      </div>
      {nextWaiting !== null && visibleItems[nextWaiting] && (
        <button
          type="button"
          data-testid="attention-next-waiting"
          disabled={error !== null}
          onClick={() => {
            const target = visibleItems[nextWaiting];
            if (target) {
              originRef.current = captureOrigin();
              onNavigate(target, originRef.current);
              setNextWaiting((idx) =>
                idx === null ? null : (idx + 1) % Math.max(1, visibleItems.length),
              );
            }
          }}
        >
          Next waiting
        </button>
      )}
      {visibleItems.length === 0 && !error ? (
        <p>No pending attention.</p>
      ) : (
        <ul>
          {visibleItems.map((item, idx) => (
            <li key={item.requestId}>
              <button
                type="button"
                data-testid={`attention-${item.actionRef}`}
                disabled={error !== null}
                onClick={() => {
                  originRef.current = captureOrigin();
                  onNavigate(item, originRef.current);
                  if (visibleItems.length > 1) {
                    setNextWaiting((idx + 1) % visibleItems.length);
                  }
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
                    const receiptVersion = snapshotVersionRef.current;
                    try {
                      await markViewed(item.resultRef!);
                      onViewed?.();
                      setViewedRefs((prev) => new Set(prev).add(item.resultRef!));
                      if (visibleItems.length > 1) {
                        setNextWaiting(0);
                      }
                      // The receipt is authoritative for this snapshot;
                      // do not let a stale poll bypass the comparisons.
                      const result = await fetchAttention({});
                      if (
                        result.asOfSeq === seqRef.current &&
                        result.viewedRev >= viewedRevRef.current
                      ) {
                        snapshotVersionRef.current += 1;
                        seqRef.current = result.asOfSeq;
                        setItems(result.items);
                        setCounts(result.counts);
                        setNext(result.next ?? null);
                        setAsOfSeq(result.asOfSeq);
                        viewedRevRef.current = result.viewedRev;
                        setError(null);
                      }
                    } catch {
                      // A late receipt failure must not override a newer poll.
                      if (receiptVersion === snapshotVersionRef.current) {
                        errorRef.current =
                          'Attention unavailable — showing last confirmed data; decisions suspended';
                        reconnectAnnouncedRef.current = false;
                        setReconnectNotice(null);
                        setError(errorRef.current);
                      }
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
