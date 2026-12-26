import { useEffect, useRef, useState, type JSX } from 'react';
import { fetchAttention, retainSelected, type AttentionItem } from './projection-api.js';

export interface AttentionOrigin {
  projectId: number | null;
  view: string;
  cardId: number | null;
}

export function AttentionPanel({
  projectId,
  onNavigate,
}: {
  projectId: number | null;
  onNavigate: (item: AttentionItem, origin: AttentionOrigin) => void;
}): JSX.Element {
  const [items, setItems] = useState<AttentionItem[]>([]);
  const [asOfSeq, setAsOfSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedRef = useRef<number | null>(null);
  const seqRef = useRef<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const result = await fetchAttention(projectId === null ? {} : { projectId });
        if (cancelled || !result || !Array.isArray(result.items)) {
          return;
        }
        // Scoped watermark: only advance on a newer snapshot; keep selection by ID.
        if (seqRef.current === null || result.asOfSeq > seqRef.current) {
          seqRef.current = result.asOfSeq;
          setItems(result.items);
          setAsOfSeq(result.asOfSeq);
          selectedRef.current = retainSelected(result.items, selectedRef.current);
        }
        setError(null);
      } catch {
        if (!cancelled) {
          setError('Attention unavailable');
        }
      }
    };
    void load();
    const timer = window.setInterval((): void => void load(), 3000);
    return (): void => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId]);
  if (error) {
    return (
      <section aria-label="Attention" role="alert">
        {error}
      </section>
    );
  }
  return (
    <section aria-label="Attention">
      <h2>Attention {asOfSeq !== null ? `(as of ${asOfSeq})` : ''}</h2>
      {items.length === 0 ? (
        <p>No pending attention.</p>
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.requestId}>
              <button
                type="button"
                onClick={() =>
                  onNavigate(item, { projectId, view: 'attention', cardId: selectedRef.current })
                }
              >
                {item.reason}: {item.summary} (card {item.cardId}, run {item.runId})
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
