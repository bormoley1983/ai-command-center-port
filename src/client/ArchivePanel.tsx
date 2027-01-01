import { useEffect, useRef, useState, type JSX } from 'react';
import {
  archiveCard,
  getArchiveSettings,
  getCard,
  previewArchive,
  restoreCard,
  searchArchive,
  updateArchiveSettings,
  type ArchiveSearchHitRecord,
  type ArchiveSettingsRecord,
  type AttemptRecord,
} from './board-api.js';

/** D6a archive: manual archive, settings + auto preview, paged search
 * over archived history, and restore with detail/attempt handoff links.
 * Archiving never deletes history; permanent deletion stays in the
 * separate retention preview flow. Restore never restarts an agent. */
export function ArchivePanel({ projectId }: { projectId: number }): JSX.Element {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ArchiveSearchHitRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursors, setCursors] = useState<(string | undefined)[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [settings, setSettings] = useState<ArchiveSettingsRecord | null>(null);
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [manualId, setManualId] = useState('');
  const [manualRevision, setManualRevision] = useState('');
  const [currentCursor, setCurrentCursor] = useState<string | undefined>(undefined);
  const [hold, setHold] = useState(false);
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<ArchiveSearchHitRecord | null>(null);
  const [attempts, setAttempts] = useState<AttemptRecord[]>([]);
  const [proposedArea, setProposedArea] = useState('');

  useEffect(() => {
    getArchiveSettings(projectId)
      .then((r) => {
        if (r?.settings) {
          setSettings(r.settings);
        }
      })
      .catch(() => undefined);
  }, [projectId]);

  async function runSearch(cursor?: string): Promise<void> {
    setError(null);
    try {
      const res = await searchArchive(query, projectId, cursor);
      setCurrentCursor(cursor);
      setHits(res.search.hits);
      setNextCursor(res.search.nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Archive search failed');
    }
  }
  async function nextPage(): Promise<void> {
    if (nextCursor === null) {
      return;
    }
    setCursors((c) => [...c, nextCursor]);
    await runSearch(nextCursor);
  }
  async function prevPage(): Promise<void> {
    const stack = cursors.slice(0, -1);
    setCursors(stack);
    await runSearch(stack[stack.length - 1]);
  }
  async function openHit(hit: ArchiveSearchHitRecord): Promise<void> {
    setSelected(hit);
    setProposedArea(hit.area);
    try {
      const detail = await getCard(hit.cardId);
      setAttempts(detail.attempts);
    } catch {
      setAttempts([]);
    }
  }
  async function restore(): Promise<void> {
    if (selected === null) {
      return;
    }
    try {
      await restoreCard(crypto.randomUUID(), selected.cardId, {
        expectedRevision: selected.revision,
        archiveRevision: selected.archiveRevision,
        proposedArea,
      });
      setMessage(`Restored card ${String(selected.cardId)}`);
      setSelected(null);
      setHold(false);
      // S16: return to the same result page (same query + cursor),
      // re-running the search server-side rather than filtering locally,
      // and move focus to the results so keyboard users land back there.
      await runSearch(currentCursor);
      resultsRef.current?.focus();
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Restore failed';
      // Protected record: a retention hold blocks restore. Explain the
      // hold and route to it instead of showing only a generic error.
      setHold(/retention hold/i.test(msg));
      setError(msg);
    }
  }
  async function manualArchive(): Promise<void> {
    try {
      const id = Number(manualId);
      const revision = Number(manualRevision);
      if (
        manualId.trim() === '' ||
        manualRevision.trim() === '' ||
        !Number.isSafeInteger(id) ||
        !Number.isSafeInteger(revision)
      ) {
        setError('Enter a card id and its current revision.');
        return;
      }
      await archiveCard(crypto.randomUUID(), id, revision);
      setMessage(`Archived card ${String(id)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Archive failed');
    }
  }
  async function toggleAuto(): Promise<void> {
    if (settings === null) {
      return;
    }
    try {
      const next = await updateArchiveSettings(crypto.randomUUID(), projectId, {
        autoArchiveEnabled: !settings.autoArchiveEnabled,
        autoAfterDays: !settings.autoArchiveEnabled
          ? (settings.autoAfterDays ?? 30)
          : settings.autoAfterDays,
        expectedRevision: settings.revision,
      });
      setSettings(next.settings);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Settings update failed');
    }
  }
  async function showPreview(): Promise<void> {
    try {
      const res = await previewArchive(projectId);
      setPreviewCount(res.preview.items.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Preview failed');
    }
  }

  return (
    <section aria-label="Archive" data-testid="archive-panel">
      <h2>Archive</h2>
      {settings !== null && (
        <p>
          Auto-archive: {settings.autoArchiveEnabled ? 'on' : 'off'}
          {settings.autoAfterDays !== null ? ` after ${String(settings.autoAfterDays)} days` : ''}
        </p>
      )}
      <button type="button" onClick={() => void toggleAuto()}>
        {settings?.autoArchiveEnabled ? 'Disable auto-archive' : 'Enable auto-archive'}
      </button>
      <button type="button" onClick={() => void showPreview()}>
        Preview auto-archive
      </button>
      {previewCount !== null && <p>{String(previewCount)} eligible for auto-archive</p>}
      <label>
        Archive card id <input value={manualId} onChange={(e) => setManualId(e.target.value)} />
      </label>
      <label>
        Revision{' '}
        <input value={manualRevision} onChange={(e) => setManualRevision(e.target.value)} />
      </label>
      <button type="button" onClick={() => void manualArchive()}>
        Archive card
      </button>
      <label>
        Search archived work{' '}
        <input
          data-testid="archive-search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <button type="button" onClick={() => void runSearch(undefined)}>
        Search archive
      </button>
      <button type="button" disabled={cursors.length === 0} onClick={() => void prevPage()}>
        Previous page
      </button>
      <button type="button" disabled={nextCursor === null} onClick={() => void nextPage()}>
        Next page
      </button>
      {error !== null && <p role="alert">{error}</p>}
      {hold && (
        <p role="alert" data-testid="archive-hold-notice">
          This record is protected by an active retention hold, so it cannot be restored until the
          hold is released.{' '}
          <a
            data-testid="archive-hold-link"
            href="#retention-panel"
            onClick={() => {
              document.querySelector('#retention-panel')?.scrollIntoView();
            }}
          >
            View the retention hold
          </a>
        </p>
      )}
      {message !== null && <p role="status">{message}</p>}
      <div ref={resultsRef} data-testid="archive-results" tabIndex={-1}>
        {hits.length === 0 && <p>No archived results on this page.</p>}
        <ul>
          {hits.map((h) => (
            <li key={h.cardId}>
              <span>
                {h.title} — {h.matchedIn}
                {h.turnSeq !== null ? ` turn ${String(h.turnSeq)}` : ''}: {h.snippet}
              </span>
              <button type="button" onClick={() => void openHit(h)}>
                Open
              </button>
            </li>
          ))}
        </ul>
      </div>
      {selected !== null && (
        <div aria-label="Archive detail">
          <h3>{selected.title}</h3>
          <p>
            Area: {selected.area} · Attempts: {String(attempts.length)}
          </p>
          <ul>
            {attempts.map((a) => (
              <li key={a.id}>
                Attempt {String(a.id)} — {a.status}
              </li>
            ))}
          </ul>
          <label>
            Restore into area{' '}
            <input value={proposedArea} onChange={(e) => setProposedArea(e.target.value)} />
          </label>
          <button type="button" onClick={() => void restore()}>
            Restore
          </button>
        </div>
      )}
    </section>
  );
}
