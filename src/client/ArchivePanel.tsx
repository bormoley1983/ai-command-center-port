import { useEffect, useRef, useState, type JSX } from 'react';
import {
  archiveCard,
  getArchiveSettings,
  getCard,
  previewArchive,
  previewRetentionSurfaces,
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
  const [heldSurfaces, setHeldSurfaces] = useState<string[]>([]);
  const [submittedQuery, setSubmittedQuery] = useState('');
  const selectedRef = useRef<ArchiveSearchHitRecord | null>(null);
  const currentCursorRef = useRef<string | undefined>(undefined);
  const attemptGenRef = useRef(0);
  const searchSeqRef = useRef(0);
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

  async function runSearch(
    submitted = query,
    cursor?: string,
    history: 'reset' | 'push' | 'pop' | 'preserve' = 'reset',
  ): Promise<'ok' | 'failed' | 'superseded'> {
    setError(null);
    const seq = searchSeqRef.current + 1;
    searchSeqRef.current = seq;
    try {
      const res = await searchArchive(submitted, projectId, cursor);
      if (searchSeqRef.current !== seq) {
        return 'superseded';
      }
      setSubmittedQuery(submitted);
      // Commit page history only on success, by explicit mode: fresh
      // resets, Next pushes the previous cursor, Previous pops the
      // stack top, restore refresh preserves it.
      if (history === 'reset') {
        setCursors([]);
      } else if (history === 'push') {
        const previous = currentCursorRef.current;
        setCursors((c) => [...c, previous]);
      } else if (history === 'pop') {
        setCursors((c) => c.slice(0, -1));
      }
      currentCursorRef.current = cursor;
      setCurrentCursor(cursor);
      attemptGenRef.current += 1;
      setSelected(null);
      selectedRef.current = null;
      setHold(false);
      setHeldSurfaces([]);
      setHits(res.search.hits);
      setNextCursor(res.search.nextCursor);
      return 'ok';
    } catch (e) {
      if (searchSeqRef.current !== seq) {
        return 'superseded';
      }
      setError(e instanceof Error ? e.message : 'Archive search failed');
      return 'failed';
    }
  }
  async function nextPage(): Promise<void> {
    if (nextCursor === null) {
      return;
    }
    await runSearch(submittedQuery, nextCursor, 'push');
  }
  async function prevPage(): Promise<void> {
    if (cursors.length === 0) {
      return;
    }
    await runSearch(submittedQuery, cursors[cursors.length - 1], 'pop');
  }
  async function openHit(hit: ArchiveSearchHitRecord): Promise<void> {
    attemptGenRef.current += 1;
    searchSeqRef.current += 1; // invalidate any pending restore refresh
    selectedRef.current = hit;
    setError(null);
    setHold(false);
    setHeldSurfaces([]);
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
    const restoredId = selected.cardId;
    const restoreQuery = submittedQuery;
    const restoreCursor = currentCursor;
    const attemptGen = attemptGenRef.current;
    try {
      await restoreCard(crypto.randomUUID(), restoredId, {
        expectedRevision: selected.revision,
        archiveRevision: selected.archiveRevision,
        proposedArea,
      });
      // The restore committed server-side even if the user moved on:
      // remove exactly this archive entry (id + archiveRevision) so it
      // cannot be reopened or re-restored with obsolete revisions.
      const committedArchiveRevision = selected.archiveRevision;
      setHits((h) =>
        h.filter(
          (x) => !(x.cardId === restoredId && x.archiveRevision === committedArchiveRevision),
        ),
      );
      if (
        selectedRef.current?.cardId === restoredId &&
        selectedRef.current.archiveRevision === committedArchiveRevision
      ) {
        // The same entry was reselected while the restore was in flight:
        // its detail is obsolete even though the generation changed.
        setSelected(null);
        selectedRef.current = null;
      }
      if (attemptGenRef.current !== attemptGen) {
        return; // stale success: selection/search moved on
      }
      setMessage(`Restored card ${String(restoredId)}`);
      setSelected(null);
      selectedRef.current = null;
      setHold(false);
      setHeldSurfaces([]);
      const refresh = await runSearch(restoreQuery, restoreCursor, 'preserve');
      if (refresh === 'superseded') {
        return; // newer navigation owns results, selection, history, focus
      }
      if (refresh === 'failed') {
        // Restore committed server-side: never leave the restored hit
        // actionable even if the result-page refresh fails.
        setHits((h) => h.filter((x) => x.cardId !== restoredId));
        setError('Restored, but refreshing the result page failed. Search again.');
      }
      resultsRef.current?.focus();
    } catch (e) {
      if (attemptGenRef.current !== attemptGen) {
        return; // stale attempt: search/selection moved on
      }
      const msg = e instanceof Error ? e.message : 'Restore failed';
      if (/retention hold/i.test(msg)) {
        setHold(true);
        setHeldSurfaces([]);
        previewRetentionSurfaces(projectId)
          .then((r) => {
            if (
              attemptGenRef.current === attemptGen &&
              selectedRef.current?.cardId === restoredId
            ) {
              setHeldSurfaces(r.preview.held);
            }
          })
          .catch(() => undefined);
      }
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
          {heldSurfaces.length > 0 && (
            <span>
              Held surface{heldSurfaces.length === 1 ? '' : 's'}: {heldSurfaces.join(', ')}.
            </span>
          )}{' '}
          <a
            data-testid="archive-hold-link"
            href="#retention-panel"
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent('retention-holds-refresh', { detail: projectId }),
              );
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
