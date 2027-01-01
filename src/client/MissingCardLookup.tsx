import { useState, type JSX } from 'react';
import { restoreCard, searchArchive, type ArchiveSearchHitRecord } from './board-api.js';

/**
 * S12: a card that no longer resolves (archived / removed) offers an
 * authorised archive lookup instead of a dead end. Search is
 * server-authoritative (guarded API, project-scoped); only a hit for
 * exactly this cardId is offered. Restore is revision-bound
 * (expectedRevision + archiveRevision) with a fresh idempotency key,
 * and a failed restore leaves the lookup (and the caller's draft)
 * intact — stale actions are never auto-applied.
 */
export function MissingCardLookup({
  cardId,
  projectId,
  onRestored,
  onDismiss,
}: {
  cardId: number;
  projectId: number;
  onRestored: (cardId: number) => void;
  onDismiss: () => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [hit, setHit] = useState<ArchiveSearchHitRecord | null>(null);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  async function search(): Promise<void> {
    if (query.trim() === '') {
      setError('Enter a title or detail to search the archive.');
      return;
    }
    setError(null);
    setHit(null);
    try {
      const res = await searchArchive(query.trim(), projectId);
      const exact = res.search.hits.find((h) => h.cardId === cardId) ?? null;
      setHit(exact);
      setSearched(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Archive lookup failed');
    }
  }
  async function restore(): Promise<void> {
    if (hit === null || restoring) {
      return;
    }
    setRestoring(true);
    setError(null);
    try {
      await restoreCard(crypto.randomUUID(), cardId, {
        expectedRevision: hit.revision,
        archiveRevision: hit.archiveRevision,
        proposedArea: hit.area,
      });
      setRestoring(false);
      onRestored(cardId);
    } catch (e) {
      setRestoring(false);
      setError(e instanceof Error ? e.message : 'Restore failed');
    }
  }
  return (
    <section aria-label="Missing card archive lookup" data-testid="missing-card-lookup">
      <h2>Card {String(cardId)} is not available</h2>
      <p>It may have been archived. Search the authorised archive for this card to restore it.</p>
      <label>
        Archive search <input value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <button type="button" onClick={() => void search()}>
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
