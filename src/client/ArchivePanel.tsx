import { useState, type JSX } from 'react';
import { restoreCard, searchArchive, type ArchiveSearchHitRecord } from './board-api.js';

/** D6a archive search/restore. Archiving never deletes history; permanent
 * deletion stays in the separate retention preview flow. */
export function ArchivePanel({ projectId }: { projectId: number }): JSX.Element {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ArchiveSearchHitRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [restored, setRestored] = useState<string | null>(null);
  async function runSearch(): Promise<void> {
    setError(null);
    try {
      const res = await searchArchive(query, projectId);
      setHits(res.search.hits);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Archive search failed');
    }
  }
  async function restore(hit: ArchiveSearchHitRecord): Promise<void> {
    try {
      await restoreCard(crypto.randomUUID(), hit.cardId, {
        expectedRevision: hit.revision,
        archiveRevision: hit.archiveRevision,
      });
      setRestored(`Restored card ${String(hit.cardId)}`);
      setHits((h) => h.filter((x) => x.cardId !== hit.cardId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Restore failed');
    }
  }
  return (
    <section aria-label="Archive">
      <h2>Archive</h2>
      <label>
        Search archived work <input value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <button type="button" onClick={() => void runSearch()}>
        Search archive
      </button>
      {error !== null && <p role="alert">{error}</p>}
      {restored !== null && <p>{restored}</p>}
      <ul>
        {hits.map((h) => (
          <li key={h.cardId}>
            <span>
              {h.title} — {h.matchedIn}
              {h.turnSeq !== null ? ` turn ${String(h.turnSeq)}` : ''}: {h.snippet}
            </span>
            <button type="button" onClick={() => void restore(h)}>
              Restore
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
