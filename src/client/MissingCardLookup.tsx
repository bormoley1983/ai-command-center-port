import { useEffect, useRef, useState, type JSX } from 'react';
import { restoreCard, searchArchive, type ArchiveSearchHitRecord } from './board-api.js';

/**
 * S12: a card that no longer resolves (archived / removed) offers an
 * authorised archive lookup instead of a dead end. Search is
 * server-authoritative (guarded API, project-scoped) and paged until
 * the exact cardId hit or exhaustion; only that hit is offered.
 * Restore is revision-bound (expectedRevision + archiveRevision) with
 * a fresh idempotency key; any restore failure invalidates the hit so
 * a stale revision is never retried — the user searches again for
 * current revisions. Generation guards ignore superseded search /
 * restore responses. Callers key this component by cardId:projectId
 * so switching cards/projects remounts with no carried-over state.
 */
export function MissingCardLookup({
  cardId,
  projectId,
  onRestored,
  onDismiss,
}: {
  cardId: number;
  projectId: number;
  onRestored: (cardId: number, projectId: number) => void;
  onDismiss: () => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [hit, setHit] = useState<ArchiveSearchHitRecord | null>(null);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect((): void | (() => void) => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  async function search(): Promise<void> {
    // Serialize against an in-flight restore: searching mid-restore
    // would supersede the mutation and strand it in restoring state.
    if (restoring) {
      return;
    }
    if (query.trim() === '') {
      setError('Enter a title or detail to search the archive.');
      return;
    }
    const gen = ++genRef.current;
    setError(null);
    setHit(null);
    try {
      // Follow pagination: the exact hit may be on a later page.
      let cursor: string | undefined;
      for (;;) {
        const res = await searchArchive(query.trim(), projectId, cursor);
        if (!mountedRef.current || genRef.current !== gen) {
          return;
        }
        const exact = res.search.hits.find((h) => h.cardId === cardId) ?? null;
        if (exact !== null) {
          setHit(exact);
          setSearched(true);
          return;
        }
        if (res.search.nextCursor === null) {
          setHit(null);
          setSearched(true);
          return;
        }
        cursor = res.search.nextCursor;
      }
    } catch (e) {
      if (mountedRef.current && genRef.current === gen) {
        setError(e instanceof Error ? e.message : 'Archive lookup failed');
      }
    }
  }

  async function restore(): Promise<void> {
    if (hit === null || restoring) {
      return;
    }
    const gen = ++genRef.current;
    const target = hit;
    setRestoring(true);
    setError(null);
    try {
      await restoreCard(crypto.randomUUID(), cardId, {
        expectedRevision: target.revision,
        archiveRevision: target.archiveRevision,
        proposedArea: target.area,
      });
      if (!mountedRef.current || genRef.current !== gen) {
        return;
      }
      setRestoring(false);
      onRestored(cardId, projectId);
    } catch (e) {
      if (!mountedRef.current || genRef.current !== gen) {
        return;
      }
      setRestoring(false);
      // Stale/conflicting hit: invalidate it so the stale revision is
      // never retried; require a fresh search for current revisions.
      setHit(null);
      setSearched(false);
      setError(
        e instanceof Error
          ? `${e.message} Search again for the current revision.`
          : 'Restore failed — search again for the current revision.',
      );
    }
  }

  return (
    <section aria-label="Missing card archive lookup" data-testid="missing-card-lookup">
      <h2>Card {String(cardId)} is not available</h2>
      <p>It may have been archived. Search the authorised archive for this card to restore it.</p>
      <label>
        Archive search <input value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <button type="button" disabled={restoring} onClick={() => void search()}>
        Search archive
      </button>
      <button type="button" onClick={onDismiss}>
        Dismiss
      </button>
      {error !== null && <p role="alert">{error}</p>}
      {searched && hit === null && error === null && (
        <p role="status">Card {String(cardId)} is not in the archive for this project.</p>
      )}
      {hit !== null && (
        <div>
          <p>
            {hit.title} — archived {hit.archivedAt} · revision {String(hit.revision)}
          </p>
          <button type="button" disabled={restoring} onClick={() => void restore()}>
            {restoring ? 'Restoring…' : 'Restore'}
          </button>
        </div>
      )}
    </section>
  );
}
