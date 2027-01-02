/**
 * Board view (F2) — the real board that replaces the F0 spike
 * (docs/ui-design/ui-spike-decisions.md is the binding input; patterns referenced
 * as K#/A# below).
 *
 * Structure (K11): one component, two screens —
 * - board screen: project picker + project strategy strip (Git status,
 *   exclusions, capabilities), the DEFAULT AREA card list (K5 marks:
 *   lifecycle status + latest attempt outcome), the new-card form;
 * - card screen: card details, lifecycle actions, attempt history and
 *   attempt controls, with an explicit back button.
 *
 * Interaction contracts:
 * - K6: every card/action is a semantic <button> (keyboard accessible);
 *   the project picker is a native <select> (keyboard support for free).
 * - K2: action buttons are disabled while their mutation is in flight.
 * - K4: a failed mutation keeps its idempotency key; "Retry same
 *   request" re-sends the SAME key (the server replays the original
 *   result for duplicate key + identical intent).
 * - K3: async results are rendered only when their request generation is
 *   still current (project/card switches mid-flight discard stale
 *   responses).
 * - K8: an inline error strip shows the typed envelope (code, message,
 *   correlation id, retryability); the polling status indicator shows
 *   live/reconnecting.
 * - A1/K1: cursor-based event polling via useEventPolling; any new event
 *   triggers a server-authoritative refetch of the current view (A7 —
 *   the database stays the source of truth; the client never mutates
 *   state optimistically).
 * - K10: React's default escaping; card details render as plain text
 *   (the markdown subset, A4, arrives with the F3 message thread).
 *
 * A6 note: project selection is IN-MEMORY in F2 (defaults to the first
 * project). Server-side persisted selection (app settings) arrives with
 * the settings storage milestone — deliberately NOT localStorage (A6).
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  parseNavigation,
  writeNavigation,
  restoreNavigation,
  currentNavigation,
  sanitizeInitialUrl,
} from './navigation.js';
import { getProviderAvailability, type ProviderAvailability } from './provider-api.js';
import {
  BoardApiError,
  createCard,
  finishAttempt,
  getCard,
  getProject,
  listCards,
  listProjects,
  readEvents,
  registerProject,
  startAttempt,
  updateCard,
  type AttemptFinishStatus,
  type AttemptRecord,
  type CardRecord,
  type CardStatus,
  type CardWithLatest,
  type EventRecord,
  type ProjectDetail,
  type ProjectRecord,
} from './board-api.js';
import { useEventPolling, type PollingStatus } from './board-polling.js';
import { RunsPanel } from './RunsPanel.js';
import { LaunchModePanel } from './LaunchModePanel.js';
import { getRun } from './runs-api.js';
import { fetchDraft, saveDraft } from './conversation-api.js';
import { draftHasUnsavedText, registerBoardLifecycle } from './d6c-bridge.js';
import { RetentionPanel } from './RetentionPanel.js';
import { ArchivePanel } from './ArchivePanel.js';
import { MissingCardLookup } from './MissingCardLookup.js';
import { RecoveryPanel } from './RecoveryPanel.js';
import { AttentionPanel, type AttentionOrigin } from './AttentionPanel.js';
import { ConversationPanel } from './ConversationPanel.js';
import { fetchDesk, type DeskItem, type DeskResult } from './projection-api.js';
import './styles/board.css';

/** The card lifecycle transitions mirrored from the server
 * (src/server/board/cards.ts CARD_TRANSITIONS — pinned by the route
 * tests; `done` is terminal at first-deliverable scope). */
const NEXT_STATUSES: Readonly<Record<CardStatus, readonly CardStatus[]>> = {
  open: ['in_progress'],
  in_progress: ['done', 'open'],
  done: [],
};

const STATUS_LABELS: Readonly<Record<CardStatus, string>> = {
  open: 'Open',
  in_progress: 'In progress',
  done: 'Done',
};

/** A typed error ready for the K8 strip. */
interface ErrorInfo {
  message: string;
  code: string;
  correlationId?: string;
  retryable: boolean;
}

function isStaleDecisionError(error: unknown): boolean {
  return (
    error instanceof BoardApiError &&
    error.status === 409 &&
    (/stale|expected.*version|bound to.*digest|current proposal digest/i.test(error.message) ||
      error.code === 'stale_version')
  );
}

function toErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof BoardApiError) {
    return {
      message: error.message,
      code: error.code,
      ...(error.correlationId === undefined ? {} : { correlationId: error.correlationId }),
      retryable: error.retryable,
    };
  }
  return {
    message: error instanceof Error ? error.message : 'Unexpected error',
    code: 'unexpected',
    retryable: false,
  };
}

type View = { name: 'board' } | { name: 'card'; cardId: number };

/** A pending/failed mutation awaiting (possible) same-key retry (K4). */
interface PendingMutation {
  key: string;
  label: string;
  run: (key: string) => Promise<void>;
}

interface MutationState {
  busy: boolean;
  error: ErrorInfo | null;
  pending: PendingMutation | null;
}

const IDLE_MUTATION: MutationState = { busy: false, error: null, pending: null };

export function retirePendingConversationDraft(
  pending: Map<number, { text: string; revision: number }>,
  cardId: number,
  text: string,
  revision: number,
): void {
  // Retire only the acknowledged version; a dependent newer pending
  // edit survives but advances to the acknowledged revision instead
  // of its stale base.
  const current = pending.get(cardId);
  if (current?.text === text) {
    pending.delete(cardId);
  } else if (current !== undefined) {
    pending.set(cardId, { text: current.text, revision });
  }
}

export function Board(props: { hidden?: boolean }): JSX.Element {
  const hidden = props.hidden ?? false;
  const [projects, setProjects] = useState<ProjectRecord[] | null>(null);
  const initialNav = parseNavigation(window.location.search, window.location.hash);
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(
    initialNav.projectId ?? null,
  );
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [cards, setCards] = useState<CardWithLatest[] | null>(null);
  const [view, setView] = useState<View>(
    initialNav.view === 'card' && initialNav.cardId
      ? { name: 'card', cardId: initialNav.cardId }
      : { name: 'board' },
  );
  const [attentionOrigin, setAttentionOrigin] = useState<AttentionOrigin | null>(null);
  const [deskItems, setDeskItems] = useState<DeskItem[]>([]);
  const [deskNext, setDeskNext] = useState<string | null>(null);
  const [deskStale, setDeskStale] = useState(false);
  // Bumped on every event batch and on reconnect so the read-only
  // RecoveryPanel re-fetches evidence that may have changed.
  const [recoveryRefresh, setRecoveryRefresh] = useState(0);
  // Recovery deep-link target, SCOPED to its card: RunsPanel only
  // receives it while viewing that card, so a stale request can
  // never initialize an unrelated card's selection.
  const [focusedRun, setFocusedRun] = useState<{
    runId: number | null;
    cardId: number;
    actionRef?: string;
    revision?: number;
  } | null>(null);
  const openRunSeqRef = useRef(0);
  // True while a run lookup is validating ownership; RunsPanel reports
  // during this window must not publish a selection before validation.
  const validatingRunRef = useRef(false);
  // Dedicated to loadProjects: sharing genRef with the cards/desk
  // effects let a concurrent load discard this one's response when
  // initialNav preselects a project on reload.
  const projectsGenRef = useRef(0);
  const pendingFocusRef = useRef<string | null>(null);
  const pendingFocusRunRef = useRef<number | null>(null);
  const lastFocusRef = useRef<string>('board-heading');
  const lastFocusSeenRef = useRef(false);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent): void => {
      const el = event.target as HTMLElement | null;
      // Navigation during an asynchronous load supersedes its return target.
      pendingFocusRef.current = null;
      pendingFocusRunRef.current = null;
      const id = el?.dataset?.testid;
      if (id !== undefined && !id.startsWith('attention-')) {
        lastFocusRef.current = id;
        lastFocusSeenRef.current = true;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return (): void => document.removeEventListener('focusin', onFocusIn);
  }, []);
  useEffect(() => {
    if (pendingFocusRef.current === null) {
      return;
    }
    const candidates = [pendingFocusRef.current];
    if (pendingFocusRunRef.current !== null) {
      candidates.push(`run-${String(pendingFocusRunRef.current)}`);
    }
    candidates.push('run-answer');
    // board-heading is always mounted, so it may only be used when the
    // origin view is the board itself or it was the recorded target;
    // otherwise the restored input must win once the detail mounts.
    if (view.name === 'board' || pendingFocusRef.current === 'board-heading') {
      candidates.push('board-heading');
    }
    for (const candidate of candidates) {
      const el = document.querySelector(`[data-testid="${candidate}"]`);
      if (el !== null) {
        el.scrollIntoView?.();
        (el as HTMLElement).focus?.();
        // Only clear the pending target once focus actually landed;
        // hidden or disabled elements must not consume it.
        if (document.activeElement === el) {
          pendingFocusRef.current = null;
          pendingFocusRunRef.current = null;
          return;
        }
      }
    }
    // Target not mounted yet; keep it for the next render.
  });
  const draftsRef = useRef(new Map<number, { newGoal: string; answers: Record<string, string> }>());
  // Project each dirty draft belongs to, so persistence never saves a
  // card's draft under whichever project happens to be selected.
  const draftProjectsRef = useRef(new Map<number, number>());
  // S12: pending ConversationPanel drafts held in Board so an archived
  // refresh unmounting the panel inside the 500ms autosave window
  // cannot lose typed text; restored via initialDraft on remount.
  const pendingConversationDraftsRef = useRef(
    new Map<number, { text: string; revision: number }>(),
  );
  const draftRevisionsRef = useRef(new Map<number, number>());
  const dirtyDraftsRef = useRef(new Set<number>());

  // Recovery deep-link: resolve the run's card, open the card view,
  // and let RunsPanel select the run (no /runs/:id route exists).
  const openRun = useCallback((runId: number, expectedCardId?: number) => {
    const seq = ++openRunSeqRef.current;
    validatingRunRef.current = true;
    void (async (): Promise<void> => {
      try {
        const detail = await getRun(runId);
        if (openRunSeqRef.current !== seq) {
          return; // a newer navigation superseded this response
        }
        // A run bound to a different card must not yank the user
        // onto that card while keeping the requested project.
        if (expectedCardId !== undefined && detail.run.cardId !== expectedCardId) {
          setFocusedRun(null); // roll back: never keep an unvalidated selection
          return;
        }
        setFocusedRun({ runId, cardId: detail.run.cardId });
        setView({ name: 'card', cardId: detail.run.cardId });
      } catch {
        if (openRunSeqRef.current === seq) {
          setFocusedRun(null); // roll back on failure
        }
        // Leave the board where it is; the error strip belongs to
        // mutations, and recovery remains readable here.
      } finally {
        if (openRunSeqRef.current === seq) {
          validatingRunRef.current = false;
        }
      }
    })();
  }, []);
  const navWrittenRef = useRef<string | null>(null);
  const navBootRef = useRef(true);
  const navTraversingRef = useRef(false);
  // Keep the current board history entry's focus/scroll in sync when
  // a card is focused, so Back from the card lands on an entry that
  // points at that card (the boot entry predates any interaction).
  useEffect(() => {
    if (view.name !== 'board' || hidden) {
      return;
    }
    const isCardEntry = (id: string | undefined): boolean =>
      id?.startsWith('desk-card-') === true || id?.startsWith('card-') === true;
    const syncEntry = (): void => {
      const id = lastFocusRef.current;
      if (!isCardEntry(id)) {
        return;
      }
      writeNavigation(
        {
          view: 'board',
          focus: id,
          scroll: window.scrollY,
          ...(selectedProjectId !== null ? { projectId: selectedProjectId } : {}),
        },
        'replace',
      );
    };
    const onFocusIn = (event: FocusEvent): void => {
      const id = (event.target as HTMLElement | null)?.dataset?.testid;
      if (isCardEntry(id)) {
        syncEntry();
      }
    };
    // Scrolling after keyboard navigation must also be captured,
    // not only the focus event itself.
    let scrollRaf = 0;
    const onScroll = (): void => {
      if (scrollRaf !== 0) {
        return;
      }
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        syncEntry();
      });
    };
    // Capture the scroll position synchronously on activation, before
    // the view switch can cancel the queued animation frame.
    const onActivate = (): void => {
      syncEntry();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onActivate, true);
    document.addEventListener('mousedown', onActivate, true);
    window.addEventListener('scroll', onScroll, { passive: true });
    return (): void => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onActivate, true);
      document.removeEventListener('mousedown', onActivate, true);
      window.removeEventListener('scroll', onScroll);
      if (scrollRaf !== 0) {
        cancelAnimationFrame(scrollRaf);
      }
    };
  }, [view, selectedProjectId, hidden]);
  useEffect(() => {
    // Board unmounts when the shell switches views, so on Back the
    // shell handles popstate first and this instance mounts afterwards
    // with no listener registered yet. Restore from the entry we
    // mounted on (deferred/retried by restoreNavigation).
    if (initialNav.focus !== undefined || initialNav.scroll !== undefined) {
      restoreNavigation(initialNav);
    }
    // Initial deep link only.
  }, []);
  useEffect(() => {
    if (
      initialNav.runId !== undefined &&
      view.name === 'card' &&
      view.cardId === initialNav.cardId
    ) {
      openRun(initialNav.runId, initialNav.cardId);
    }
    // Initial deep link only.
  }, []);
  useEffect(() => {
    // A hidden board (shell shows another view) must never write
    // navigation: it would clobber e.g. legacy ?runId/?from filters.
    if (hidden || projects === null) {
      return;
    }
    const curView = currentNavigation().view;
    if (curView !== undefined && curView !== 'board' && curView !== 'card') {
      return;
    }
    if (navTraversingRef.current) {
      navTraversingRef.current = false;
      return;
    }
    // Consume the boot phase on every canonicalize run, including an
    // already-canonical URL: later user transitions must push.
    const isBoot = navBootRef.current;
    navBootRef.current = false;
    // The originating element unmounts with the view switch, so
    // activeElement is body by effect time; use the tracked last
    // focused testid instead (writeNavigation's capture is a fallback).
    const focusToWrite = lastFocusSeenRef.current ? lastFocusRef.current : initialNav.focus;
    const next =
      view.name === 'card'
        ? {
            view: 'card' as const,
            cardId: view.cardId,
            ...(focusToWrite !== undefined ? { focus: focusToWrite } : {}),
            ...(selectedProjectId !== null ? { projectId: selectedProjectId } : {}),
            ...((focusedRun?.runId ??
            (isBoot && view.cardId === initialNav.cardId ? initialNav.runId : undefined))
              ? {
                  runId: focusedRun?.runId ?? initialNav.runId,
                }
              : {}),
          }
        : {
            view: 'board' as const,
            ...(focusToWrite !== undefined ? { focus: focusToWrite } : {}),
            ...(selectedProjectId !== null ? { projectId: selectedProjectId } : {}),
          };
    const key = JSON.stringify(next);
    if (navWrittenRef.current === key || JSON.stringify(currentNavigation()) === key) {
      navWrittenRef.current = key;
      return;
    }
    navWrittenRef.current = key;
    // Boot canonicalization replaces, never pushes, so Back never lands
    // on a duplicate boot entry.
    writeNavigation(next, isBoot ? 'replace' : 'push');
  }, [view, selectedProjectId, focusedRun?.runId, hidden, projects]);
  // Tab clicks (shell navigate) pushState without popstate: re-sync
  // from the URL the same way traversal does.
  useEffect(() => {
    const onSync = (): void => {
      openRunSeqRef.current += 1;
      // Traversal/tab-sync supersedes the last written entry: drop the
      // cache so the next user navigation is not suppressed by a stale key.
      navWrittenRef.current = null;
      const nav = currentNavigation();
      if (nav.view === 'card' && nav.cardId) {
        if (view.name !== 'card' || view.cardId !== nav.cardId) {
          navTraversingRef.current = true;
          setView({ name: 'card', cardId: nav.cardId });
        }
        if (nav.runId !== undefined) {
          // Suppress the canonicalize write for the cleared selection;
          // it re-runs once openRun publishes the validated run.
          navTraversingRef.current = true;
          // Clear first; openRun publishes only after ownership validates.
          setFocusedRun(null);
          openRun(nav.runId, nav.cardId);
        } else if (focusedRun !== null) {
          setFocusedRun(null);
        }
      } else if (nav.view === 'board') {
        if (view.name !== 'board') {
          navTraversingRef.current = true;
          setView({ name: 'board' });
        }
        if (focusedRun !== null) {
          setFocusedRun(null);
        }
      }
    };
    window.addEventListener('herdr:board-sync', onSync);
    return (): void => window.removeEventListener('herdr:board-sync', onSync);
  }, [openRun, view, focusedRun]);
  useEffect(() => {
    const onPop = (): void => {
      sanitizeInitialUrl();
      // Invalidate any pending run lookup: Back/Forward supersedes it.
      openRunSeqRef.current += 1;
      // Traversal supersedes the last written entry: drop the cache so
      // reopening the same card pushes again instead of being suppressed.
      navWrittenRef.current = null;
      const nav = parseNavigation(window.location.search, window.location.hash);
      // Suppress the next canonicalize write only when the rendered
      // state actually changes; otherwise the flag would stick and
      // swallow the following user navigation.
      const runChanges =
        nav.view === 'card' &&
        nav.cardId !== undefined &&
        (focusedRun?.runId ?? null) !== (nav.runId ?? null);
      const stateChanges =
        (nav.view === 'card' &&
          nav.cardId !== undefined &&
          (view.name !== 'card' || view.cardId !== nav.cardId || runChanges)) ||
        (nav.view === 'board' && view.name !== 'board') ||
        (nav.projectId !== undefined && nav.projectId !== selectedProjectId);
      if (stateChanges) {
        navTraversingRef.current = true;
      }
      if (nav.projectId !== undefined) {
        setSelectedProjectId(nav.projectId);
      }
      if (nav.view === 'card' && nav.cardId) {
        setView({ name: 'card', cardId: nav.cardId });
        if (nav.runId !== undefined) {
          // Clear first so the previous run never lingers; openRun
          // publishes the selection only after ownership validates.
          setFocusedRun(null);
          openRun(nav.runId, nav.cardId);
        } else {
          setFocusedRun(null);
        }
      } else if (nav.view === 'board') {
        setView({ name: 'board' });
        setFocusedRun(null);
      }
      restoreNavigation(nav);
    };
    window.addEventListener('popstate', onPop);
    return (): void => window.removeEventListener('popstate', onPop);
  }, [openRun, view, selectedProjectId, focusedRun]);
  const [cardDetail, setCardDetail] = useState<{
    card: CardRecord;
    attempts: AttemptRecord[];
  } | null>(null);
  const [loadError, setLoadError] = useState<ErrorInfo | null>(null);
  // S10: set when the selected project returns 404 (removed/unauthorised);
  // the board reroutes to the next authorised project and clears stale state.
  const [missingProjectRecovery, setMissingProjectRecovery] = useState<string | null>(null);
  // S12: card detail returned 404 (archived/removed) — offer archive lookup.
  // Local drafts in draftsRef are intentionally preserved.
  const [missingCardId, setMissingCardId] = useState<number | null>(null);
  const [mutation, setMutation] = useState<MutationState>(IDLE_MUTATION);
  const retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The busy button can lose focus while the retry appears above the form.
    if (!mutation.busy && mutation.pending !== null && document.activeElement === document.body) {
      retryButton.current?.focus();
    }
  }, [mutation]);
  const [pollingStatus, setPollingStatus] = useState<PollingStatus>('connected');
  // F3.5: bumped on every event-driven refresh — the runs panel refetches
  // runs + the selected run's detail (A7: the server stays the source
  // of truth; the panel never mutates state optimistically).
  const [runsTick, setRunsTick] = useState(0);
  const [deskRefreshKey, setDeskRefreshKey] = useState(0);
  const deskGenRef = useRef(0);
  const deskConfirmTimerRef = useRef<number | null>(null);
  const deskTokenRef = useRef<string | null>(null);
  const deskSeqRef = useRef(-1);
  const deskViewedRevRef = useRef(-1);
  const deskProjectRef = useRef<number | null>(null);
  const pendingDeskRef = useRef<DeskResult | null>(null);
  // Number of pages currently displayed (first page + continuations).
  // Tracked independently of deskNext so a fully loaded desk (next null)
  // still rebuilds its range on confirmation.
  const deskLoadedPagesRef = useRef(0);
  // Requested depth (survives confirm/failure until a coherent rebuild
  // commits), committed depth, and rebuild ownership. A rebuild is
  // keyed by deskRebuildIdRef so an equal first-page refresh does not
  // invalidate an in-flight continuation.
  const deskTargetPagesRef = useRef(0);
  const deskDisplayedPagesRef = useRef(0);
  const deskRebuildIdRef = useRef(0);
  const deskRebuildActiveRef = useRef(false);

  const startDeskRebuild = (
    projectId: number,
    baseline: { asOfSeq: number; viewedRev: number },
    token: string,
    target: number,
  ): void => {
    const rebuildId = ++deskRebuildIdRef.current;
    deskRebuildActiveRef.current = true;
    deskTargetPagesRef.current = target;
    void (async (): Promise<void> => {
      let currentBase = baseline;
      // Ownership is judged against the live baseline: after a restart
      // accepts a newer first page, continuations must be checked
      // against that newer tuple, not the original confirmation.
      const isOwner = (activeToken: string | null = currentToken): boolean =>
        deskRebuildIdRef.current === rebuildId &&
        deskProjectRef.current === projectId &&
        deskTokenRef.current === activeToken &&
        deskSeqRef.current === currentBase.asOfSeq &&
        deskViewedRevRef.current === currentBase.viewedRev;
      const releaseOwned = (): void => {
        if (deskRebuildIdRef.current === rebuildId) {
          deskRebuildActiveRef.current = false;
        }
      };
      let currentToken: string | null = token;
      let fetched = deskDisplayedPagesRef.current; // pages already committed
      let restarts = 0;
      while (currentToken !== null && fetched < target && restarts < 3) {
        let cont;
        try {
          cont = await fetchDesk(projectId, { pageToken: currentToken });
        } catch {
          const owned = isOwner(currentToken);
          releaseOwned();
          if (owned) {
            setDeskStale(true); // keep committed pages; mark unconfirmed tail
          }
          return;
        }
        if (!isOwner(currentToken)) {
          releaseOwned();
          return; // superseded by a newer generation/project/install
        }
        if (
          cont.projectId !== projectId ||
          cont.asOfSeq !== currentBase.asOfSeq ||
          cont.viewedRev !== currentBase.viewedRev
        ) {
          restarts += 1;
          let fresh;
          try {
            fresh = await fetchDesk(projectId);
          } catch {
            const owned = isOwner(currentToken);
            releaseOwned();
            if (owned) {
              setDeskStale(true);
            }
            return;
          }
          // Reject a fresh first page that is older than the watermark
          // a concurrent Load more already installed, or that arrives
          // after the restart token stopped being active.
          if (
            !isOwner(currentToken) ||
            fresh.projectId !== projectId ||
            fresh.asOfSeq < deskSeqRef.current ||
            (fresh.asOfSeq === deskSeqRef.current && fresh.viewedRev < deskViewedRevRef.current)
          ) {
            releaseOwned();
            return;
          }
          currentBase = { asOfSeq: fresh.asOfSeq, viewedRev: fresh.viewedRev };
          deskSeqRef.current = fresh.asOfSeq;
          deskViewedRevRef.current = fresh.viewedRev;
          setDeskItems(fresh.items);
          setDeskNext(fresh.next);
          deskTokenRef.current = fresh.next;
          deskDisplayedPagesRef.current = 1;
          currentToken = fresh.next;
          fetched = 1;
          continue;
        }
        setDeskItems((prev) => {
          const seen = new Set(prev.map((i) => i.cardId));
          return [...prev, ...cont.items.filter((i) => !seen.has(i.cardId))];
        });
        setDeskNext(cont.next);
        deskTokenRef.current = cont.next;
        fetched += 1;
        deskDisplayedPagesRef.current = fetched;
        currentToken = cont.next;
      }
      if (deskRebuildIdRef.current === rebuildId) {
        if (currentToken !== null && fetched < target) {
          // Retry bound exhausted with a cursor still outstanding:
          // retain the previous requested range (deskLoadedPagesRef
          // still holds the target) and mark stale so an equal refresh
          // can resume the tail instead of treating this as complete.
          deskRebuildActiveRef.current = false;
          setDeskStale(true);
          return;
        }
        deskLoadedPagesRef.current = fetched;
        deskDisplayedPagesRef.current = fetched;
        deskRebuildActiveRef.current = false;
        setDeskStale(false);
      }
    })();
  };

  useEffect(() => {
    let cancelled = false;
    const gen = ++deskGenRef.current;
    if (selectedProjectId === null) {
      deskProjectRef.current = null;
      setDeskItems([]);
      setDeskNext(null);
      return;
    }
    if (deskProjectRef.current !== null && deskProjectRef.current !== selectedProjectId) {
      // Genuine project change: clear other-project rows and watermarks.
      // A transient null (projects still loading) must not reset the
      // watermark, or a late first-page fetch can reinstall over paged rows.
      deskProjectRef.current = selectedProjectId;
      deskSeqRef.current = -1;
      deskViewedRevRef.current = -1;
      pendingDeskRef.current = null;
      deskLoadedPagesRef.current = 0;
      deskTargetPagesRef.current = 0;
      deskDisplayedPagesRef.current = 0;
      deskRebuildIdRef.current += 1;
      deskRebuildActiveRef.current = false;
      setDeskItems([]);
      setDeskNext(null);
      deskTokenRef.current = null;
    } else {
      deskProjectRef.current = selectedProjectId;
    }
    void fetchDesk(selectedProjectId)
      .then((r: DeskResult): void => {
        if (cancelled || gen !== deskGenRef.current || r.projectId !== selectedProjectId) {
          return; // stale response for a previous generation/project
        }
        const pending = pendingDeskRef.current;
        if (
          pending !== null &&
          (r.asOfSeq < pending.asOfSeq ||
            (r.asOfSeq === pending.asOfSeq && r.viewedRev < pending.viewedRev))
        ) {
          return; // regression against the highest pending tuple; never replace it
        }
        const tupleLess =
          r.asOfSeq < deskSeqRef.current ||
          (r.asOfSeq === deskSeqRef.current && r.viewedRev < deskViewedRevRef.current);
        if (tupleLess) {
          return; // older (seq, viewedRev) snapshot; keep last confirmed rows
        }
        if (r.asOfSeq === deskSeqRef.current && r.viewedRev <= deskViewedRevRef.current) {
          // Resume a rebuild truncated by a failed tail: the requested
          // depth is preserved until a coherent rebuild commits.
          if (
            pending === null &&
            !deskRebuildActiveRef.current &&
            deskLoadedPagesRef.current > deskDisplayedPagesRef.current &&
            deskNext !== null &&
            deskTokenRef.current !== null
          ) {
            startDeskRebuild(
              selectedProjectId,
              { asOfSeq: r.asOfSeq, viewedRev: r.viewedRev },
              deskTokenRef.current,
              deskLoadedPagesRef.current,
            );
            return;
          }
          if (pending === null) {
            setDeskStale(false); // confirmed equality: reconnect cleared the stale label
          }
          // While a pending revision is held, an equal confirmed
          // snapshot must not clear the stale label: Load more stays
          // blocked until the pending revision is confirmed.
          return;
        }
        if (deskItems.length > 0 && (deskNext !== null || deskLoadedPagesRef.current > 1)) {
          if (
            pending !== null &&
            r.asOfSeq === pending.asOfSeq &&
            r.viewedRev >= pending.viewedRev
          ) {
            // Second sighting of this revision (explicit refresh, poll,
            // or the scheduled confirmation): rebuild the visible range
            // from page one and advance rows and token together.
            // Capture the displayed range before resetting the count:
            // the rebuild below re-fetches exactly this many pages.
            const targetPages = deskLoadedPagesRef.current;
            pendingDeskRef.current = null;
            deskSeqRef.current = r.asOfSeq;
            deskViewedRevRef.current = r.viewedRev;
            setDeskItems(r.items);
            setDeskNext(r.next);
            deskTokenRef.current = r.next;
            deskDisplayedPagesRef.current = 1;
            // Preserve the requested depth until a coherent rebuild
            // commits; do not drop a multi-page desk to one page here.
            setDeskStale(false);
            if (r.next !== null && targetPages > 1) {
              startDeskRebuild(
                selectedProjectId,
                { asOfSeq: r.asOfSeq, viewedRev: r.viewedRev },
                r.next,
                targetPages,
              );
            } else {
              deskRebuildIdRef.current += 1;
              deskRebuildActiveRef.current = false;
              deskLoadedPagesRef.current = 1;
            }
            return;
          }
          deskRebuildIdRef.current += 1;
          deskRebuildActiveRef.current = false;
          // Hold the newer revision as pending without advancing the
          // confirmed watermark; actions stay disabled until confirmed.
          // Schedule an automatic confirmation fetch so a quiet event
          // stream still converges without another manual refresh.
          pendingDeskRef.current = r;
          setDeskStale(true);
          if (deskConfirmTimerRef.current !== null) {
            window.clearTimeout(deskConfirmTimerRef.current);
          }
          deskConfirmTimerRef.current = window.setTimeout((): void => {
            deskConfirmTimerRef.current = null;
            if (!cancelled) {
              setDeskRefreshKey((k) => k + 1);
            }
          }, 800);
          return;
        }
        pendingDeskRef.current = null;
        deskRebuildIdRef.current += 1;
        deskRebuildActiveRef.current = false;
        deskSeqRef.current = r.asOfSeq;
        deskViewedRevRef.current = r.viewedRev;
        setDeskItems(r.items);
        setDeskNext(r.next);
        deskTokenRef.current = r.next;
        deskDisplayedPagesRef.current = 1;
        deskLoadedPagesRef.current = 1;
        setDeskStale(false);
      })
      .catch((): void => {
        if (!cancelled && gen === deskGenRef.current) {
          setDeskStale(true); // keep last confirmed desk, marked stale
        }
      });
    return (): void => {
      cancelled = true;
      if (deskConfirmTimerRef.current !== null) {
        window.clearTimeout(deskConfirmTimerRef.current);
        deskConfirmTimerRef.current = null;
      }
    };
  }, [selectedProjectId, runsTick, pollingStatus, deskRefreshKey]);

  const loadMoreDesk = async (): Promise<void> => {
    if (!deskNext) {
      return;
    }
    const gen = deskGenRef.current;
    const projectId = selectedProjectId;
    const token = deskNext;
    if (pendingDeskRef.current !== null) {
      return; // a newer first page is held pending; explicit refresh confirms it
    }
    if (deskRebuildActiveRef.current) {
      return; // a rebuild owns the cursor until it commits or is superseded
    }
    try {
      const r = await fetchDesk(projectId ?? 0, { pageToken: token });
      // A continuation is valid only while its token is the active one;
      // a newer first page (refresh or selection change) supersedes it.
      if (
        deskTokenRef.current !== token ||
        r.projectId !== projectId ||
        r.asOfSeq < deskSeqRef.current ||
        pendingDeskRef.current !== null
      ) {
        return;
      }
      if (
        r.asOfSeq !== deskSeqRef.current ||
        r.viewedRev !== deskViewedRevRef.current ||
        r.items.length === 0
      ) {
        // Watermark/receipt moved or restarted first page: replace, do not append.
        pendingDeskRef.current = null;
        deskRebuildIdRef.current += 1;
        deskRebuildActiveRef.current = false;
        deskSeqRef.current = r.asOfSeq;
        deskViewedRevRef.current = r.viewedRev;
        setDeskItems(r.items);
        setDeskNext(r.next);
        deskTokenRef.current = r.next;
        deskDisplayedPagesRef.current = 1;
        deskLoadedPagesRef.current = 1;
        return;
      }
      setDeskItems((prev) => {
        const seen = new Set(prev.map((p) => p.cardId));
        return [...prev, ...r.items.filter((i) => !seen.has(i.cardId))];
      });
      setDeskNext(r.next);
      deskTokenRef.current = r.next;
      deskDisplayedPagesRef.current += 1;
      deskLoadedPagesRef.current = Math.max(
        deskLoadedPagesRef.current,
        deskDisplayedPagesRef.current,
      );
    } catch {
      if (
        gen === deskGenRef.current &&
        deskProjectRef.current === projectId &&
        deskTokenRef.current === token
      ) {
        setDeskStale(true);
      }
    }
  };

  // D6c: expose live draft/selection state to the shell's session
  // actions, and honour Create task / Add project shortcut events.
  useEffect(() => {
    const onCreateTask = (): void => {
      setView({ name: 'board' });
      window.setTimeout(() => {
        document.getElementById('new-title')?.focus();
      }, 0);
    };
    const onAddProject = (): void => {
      setAddProjectOpen(true);
    };
    window.addEventListener('d6c:create-task', onCreateTask);
    window.addEventListener('d6c:add-project', onAddProject);
    return (): void => {
      window.removeEventListener('d6c:create-task', onCreateTask);
      window.removeEventListener('d6c:add-project', onAddProject);
    };
  }, []);
  useEffect(() => {
    const unregister = registerBoardLifecycle({
      hasUnsavedInput: () => [...draftsRef.current.values()].some(draftHasUnsavedText),
      persistDraft: async (): Promise<boolean> => {
        // Persist every dirty draft under its own project/card, not
        // just the last one under the currently selected project.
        // Report failure so callers can keep the local copy instead
        // of signing out or closing with unsaved input discarded.
        let allSaved = true;
        for (const cardId of [...dirtyDraftsRef.current]) {
          const draft = draftsRef.current.get(cardId);
          const projectId = draftProjectsRef.current.get(cardId);
          if (draft === undefined || projectId === undefined) {
            continue;
          }
          try {
            // Save only local edits, against the revision loaded for
            // this card: a stale tab gets a 409 instead of overwriting
            // another session's newer text.
            const saved = await saveDraft(
              projectId,
              cardId,
              'd6c-board',
              JSON.stringify(draft),
              draftRevisionsRef.current.get(cardId) ?? 0,
            );
            draftRevisionsRef.current.set(cardId, saved.draft.revision);
            dirtyDraftsRef.current.delete(cardId);
          } catch {
            // Conflict or transient failure: keep the draft dirty and
            // in memory and report failure to the caller.
            allSaved = false;
          }
        }
        return allSaved;
      },
      selectedRun: async () => {
        if (focusedRun?.runId === null || focusedRun?.runId === undefined) {
          return null;
        }
        try {
          const detail = await getRun(focusedRun.runId);
          return { id: detail.run.id, stateVersion: detail.run.stateVersion };
        } catch {
          return null;
        }
      },
    });
    return unregister;
  }, [focusedRun]);
  // Restore a previously persisted server draft for a newly opened card
  // (authorized re-login / reopen path): only when no local draft yet
  // exists for that card.
  useEffect(() => {
    if (cardDetail === null || draftsRef.current.has(cardDetail.card.id)) {
      return;
    }
    const { card } = cardDetail;
    void fetchDraft(card.projectId, card.id, 'd6c-board')
      .then(({ draft }) => {
        if (draft === null || draftsRef.current.has(card.id)) {
          return;
        }
        try {
          const parsed = JSON.parse(draft.body) as {
            newGoal: string;
            answers: Record<string, string>;
          };
          draftsRef.current.set(card.id, parsed);
          draftProjectsRef.current.set(card.id, card.projectId);
          draftRevisionsRef.current.set(card.id, draft.revision);
          // Re-render so RunsPanel mounts with initialDraft (hydration).
          setRunsTick((tick) => tick + 1);
        } catch {
          // Corrupt saved draft: ignore; local editing starts fresh.
        }
      })
      .catch(() => undefined);
  }, [cardDetail]);
  // Registration form state.
  const registrationForm = useRef<HTMLElement>(null);
  const [regPath, setRegPath] = useState('');
  const [regAlias, setRegAlias] = useState('');
  // F2 review finding 1: the registration form must stay reachable once
  // projects exist ("Add project" toggle) — the browser can register a
  // second workspace without dropping to the API.
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  // New-card form state.
  const [newTitle, setNewTitle] = useState('');
  const [newDetails, setNewDetails] = useState('');
  // Attempt finish controls (card screen).
  const [finishSummary, setFinishSummary] = useState('');

  // K3: request generation — stale responses are discarded.
  const genRef = useRef(0);

  // F2 review (P2): view-refresh callbacks must act on the CURRENT
  // selection — an in-flight mutation or a delayed event batch outlives
  // project switches. This mirror is updated during render so it is
  // fresh before any promise callback runs.
  const selectionRef = useRef({ view, selectedProjectId });
  selectionRef.current = { view, selectedProjectId };

  /** S10: selected project returned 404 (removed/unauthorised), or an
   *  authoritative project list dropped it. Clear all stale content
   *  (including unsaved new-card input, which must not leak into the
   *  replacement project), then route from a fresh server-authoritative
   *  list only. Returns false on list failure: stale content stays
   *  cleared, the selection is kept on the missing project so refreshes
   *  retry, a retryable error is shown, and the recovery banner offers
   *  a retry. The replacement notice is announced only after a
   *  selection is actually made. */
  const recoverMissingProject = useCallback(async (projectId: number): Promise<boolean> => {
    if (selectionRef.current.selectedProjectId !== projectId) {
      return false;
    }
    setDetail(null);
    setCards(null);
    setCardDetail(null);
    setView({ name: 'board' });
    setLoadError(null);
    setNewTitle('');
    setNewDetails('');
    let remaining: ProjectRecord[];
    try {
      remaining = (await listProjects()).projects.filter((p) => p.id !== projectId);
    } catch (error) {
      if (selectionRef.current.selectedProjectId !== projectId) {
        return false;
      }
      setMissingProjectRecovery(
        'The selected project is no longer available, but the project list could not be refreshed. Use Retry to find the next available project.',
      );
      setLoadError(toErrorInfo(error));
      return false;
    }
    if (selectionRef.current.selectedProjectId !== projectId) {
      return false;
    }
    setProjects(remaining);
    if (remaining.length > 0) {
      setMissingProjectRecovery(
        'The selected project is no longer available. Showing the next available project.',
      );
      pendingFocusRef.current = 'project-select';
      setSelectedProjectId(remaining[0]!.id);
    } else {
      setMissingProjectRecovery(
        'The selected project is no longer available. No projects remain — register a project to continue.',
      );
      pendingFocusRef.current = 'reg-path';
      setSelectedProjectId(null);
    }
    return true;
  }, []);

  /** Apply a fresh authoritative project list. If it drops the current
   *  selection, run the same cleanup as a 404 (drafts, card view, notice)
   *  instead of silently repointing at another project. Returns true
   *  when recovery handled the switch. */
  const applyAuthoritativeList = useCallback(
    async (list: ProjectRecord[]): Promise<boolean> => {
      setProjects(list);
      const current = selectionRef.current.selectedProjectId;
      if (current !== null && !list.some((project) => project.id === current)) {
        return recoverMissingProject(current);
      }
      setSelectedProjectId((previous) => {
        if (previous !== null && list.some((project) => project.id === previous)) {
          return previous;
        }
        return list.length > 0 ? list[0]!.id : null;
      });
      return false;
    },
    [recoverMissingProject],
  );

  const loadProjects = useCallback(async (): Promise<void> => {
    const gen = ++projectsGenRef.current;
    try {
      const { projects: list } = await listProjects();
      if (projectsGenRef.current !== gen) {
        return;
      }
      const recovered = await applyAuthoritativeList(list);
      if (!recovered && projectsGenRef.current === gen) {
        setLoadError(null);
      }
    } catch (error) {
      if (projectsGenRef.current === gen) {
        setLoadError(toErrorInfo(error));
      }
    }
  }, [applyAuthoritativeList]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  // Load the selected project's strategy + cards (board screen).
  useEffect(() => {
    if (selectedProjectId === null) {
      return;
    }
    const gen = ++genRef.current;
    const projectId = selectedProjectId;
    void (async (): Promise<void> => {
      try {
        const [projectDetail, cardPage] = await Promise.all([
          getProject(projectId),
          listCards(projectId),
        ]);
        if (genRef.current !== gen) {
          return;
        }
        setDetail(projectDetail);
        setCards(cardPage.cards);
        setLoadError(null);
        // Keep the S10 recovery notice until the user picks a project;
        // clearing it here would erase it in the same reroute render.
      } catch (error) {
        if (error instanceof BoardApiError && error.status === 404) {
          // S10 recovery; shared with event-driven refreshes. If a
          // newer selection superseded this load, the helper no-ops.
          await recoverMissingProject(projectId);
          return;
        }
        if (genRef.current === gen) {
          setLoadError(toErrorInfo(error));
        }
      }
    })();
  }, [selectedProjectId, recoverMissingProject]);

  // Load the card screen (card + attempt history).
  useEffect(() => {
    if (view.name !== 'card') {
      return;
    }
    const gen = ++genRef.current;
    const cardId = view.cardId;
    void (async (): Promise<void> => {
      try {
        const detailPage = await getCard(cardId);
        if (genRef.current !== gen) {
          return;
        }
        if (detailPage.card.archived) {
          // S12: archived under the open view — offer lookup, keep draft.
          setCardDetail(null);
          setLoadError(null);
          setMissingCardId(cardId);
          return;
        }
        setCardDetail(detailPage);
        setLoadError(null);
        setMissingCardId(null);
      } catch (error) {
        if (genRef.current === gen) {
          if (error instanceof BoardApiError && error.status === 404) {
            setCardDetail(null);
            setLoadError(null);
            setMissingCardId(cardId);
          } else {
            setLoadError(toErrorInfo(error));
          }
        }
      }
    })();
  }, [view]);

  /**
   * Server-authoritative refetch of the current screen (A7). STRICT
   * variant: failures PROPAGATE so the event-polling layer can hold the
   * cursor and re-deliver the same events (F2 review finding 3 — a
   * failed refresh must not strand the board on stale data under
   * "Live"). A stale-response discard (generation moved on) is NOT a
   * failure: it resolves normally. Reads the CURRENT selection at call
   * time (F2 review P2) — stable identity, no stale closures.
   */
  const refreshCurrentViewStrict = useCallback(async (): Promise<void> => {
    const current = selectionRef.current;
    if (current.view.name === 'card') {
      const gen = ++genRef.current;
      try {
        const detailPage = await getCard(current.view.cardId);
        if (genRef.current !== gen) {
          return;
        }
        if (detailPage.card.archived) {
          setCardDetail(null);
          setLoadError(null);
          setMissingCardId(current.view.cardId);
          return;
        }
        // Authoritative active detail (e.g. restored by another tab):
        // clear any stale missing-card lookup for this view.
        setMissingCardId(null);
        setCardDetail(detailPage);
      } catch (error) {
        // S12: card archived/removed under the open view (e.g. another
        // tab) — offer the archive lookup instead of stranding on stale
        // content; drafts are preserved.
        if (genRef.current === gen && error instanceof BoardApiError && error.status === 404) {
          setCardDetail(null);
          setLoadError(null);
          setMissingCardId(current.view.cardId);
          return;
        }
        throw error;
      }
      setRunsTick((tick) => tick + 1);
      return;
    }
    if (current.selectedProjectId !== null) {
      const gen = ++genRef.current;
      const projectId = current.selectedProjectId;
      try {
        const [projectDetail, cardPage] = await Promise.all([
          getProject(projectId),
          listCards(projectId),
        ]);
        if (genRef.current !== gen) {
          return;
        }
        setDetail(projectDetail);
        setCards(cardPage.cards);
        setRunsTick((tick) => tick + 1);
      } catch (error) {
        if (error instanceof BoardApiError && error.status === 404) {
          // S10: an already-displayed project disappeared. Recover;
          // if the replacement list cannot be fetched, propagate so
          // the poller holds the cursor and re-delivers for retry
          // instead of advancing past the failure.
          if (await recoverMissingProject(projectId)) {
            return;
          }
          throw error;
        }
        throw error;
      }
    }
  }, [recoverMissingProject]);

  /** Lenient variant for the mutation path: keeps the last rendered
   *  state on failure (the mutation result itself is already applied). */
  const refreshCurrentView = useCallback(async (): Promise<void> => {
    try {
      await refreshCurrentViewStrict();
    } catch {
      // A failed refresh keeps the last rendered state; the polling
      // indicator + error strip report the connection problem.
    }
  }, [refreshCurrentViewStrict]);

  /**
   * Apply one event batch (F2 review finding 3): a `project.registered`
   * event from ANYWHERE (another tab, the host CLI) reloads the project
   * list; the current view always refetches. Failures propagate so the
   * poller holds the cursor and re-delivers.
   */
  const applyEvents = useCallback(
    async (events: EventRecord[]): Promise<void> => {
      if (events.some((event) => event.type === 'project.registered')) {
        const { projects: list } = await listProjects();
        if (await applyAuthoritativeList(list)) {
          // Recovery already cleared stale content and selected a
          // replacement; the selection effect loads it.
          return;
        }
      }
      await refreshCurrentViewStrict();
      setRecoveryRefresh((current) => current + 1);
    },
    [applyAuthoritativeList, refreshCurrentViewStrict],
  );

  // F2 review (P2): a failed INITIAL project-list load used to strand
  // the board forever — projects stayed null, the registration panel
  // (gated on projects !== null) stayed hidden, and nothing retried the
  // list even after the connection came back. When polling reports the
  // connection RECOVERED (disconnected -> connected), retry the initial
  // load so the board becomes usable again.
  const pollingStatusRef = useRef<PollingStatus>('connected');
  const handlePollingStatus = useCallback(
    (status: PollingStatus): void => {
      if (status === 'connected' && pollingStatusRef.current === 'disconnected') {
        void loadProjects();
        setRecoveryRefresh((current) => current + 1);
      }
      pollingStatusRef.current = status;
      setPollingStatus(status);
    },
    [loadProjects],
  );

  // K1/A1: adaptive cursor polling; any event refetches the current view.
  // activeSignal flips the pending interval when a run starts/stops or a
  // mutation goes busy/idle (the hook applies it at the end of the
  // in-flight tick — single flight, F2 review finding 4).
  const runningAttemptCount = (cards ?? []).filter(
    (candidate) => candidate.latestAttempt?.status === 'running',
  ).length;
  useEventPolling({
    poll: (afterSeq, limit) => readEvents(afterSeq, limit),
    isActive: () => mutation.busy || runningAttemptCount > 0,
    activeSignal: (mutation.busy ? 1 : 0) + runningAttemptCount,
    onEvents: applyEvents,
    onStatus: handlePollingStatus,
  });

  /** Run one mutation with K2 busy state, K4 same-key retry and K8 errors. */
  const submitMutation = useCallback(
    async (label: string, run: (key: string) => Promise<void>): Promise<void> => {
      const key = crypto.randomUUID();
      setMutation({ busy: true, error: null, pending: null });
      try {
        await run(key);
        await refreshCurrentView();
        setMutation(IDLE_MUTATION);
      } catch (error) {
        const stale = isStaleDecisionError(error);
        setMutation({
          busy: false,
          error: toErrorInfo(error),
          ...(stale ? { pending: null } : { pending: { key, label, run } }),
        });
      }
    },
    [refreshCurrentView],
  );

  /** K4: retry the SAME idempotency key after a failed mutation. */
  const retryMutation = useCallback(async (): Promise<void> => {
    const pending = mutation.pending;
    if (pending === null || mutation.busy) {
      return;
    }
    setMutation({ busy: true, error: null, pending });
    try {
      await pending.run(pending.key);
      await refreshCurrentView();
      setMutation(IDLE_MUTATION);
    } catch (error) {
      setMutation({
        busy: false,
        error: toErrorInfo(error),
        ...(isStaleDecisionError(error) ? { pending: null } : { pending }),
      });
    }
  }, [mutation, refreshCurrentView]);

  // --- actions -------------------------------------------------------------

  const handleRegister = async (): Promise<void> => {
    await submitMutation('register project', (key) =>
      registerProject(key, { path: regPath.trim(), alias: regAlias.trim() }).then(
        async (result) => {
          setRegPath('');
          setRegAlias('');
          // Select the freshly registered project (the user just added
          // it) and close the form when projects already existed.
          setSelectedProjectId(result.project.id);
          // Firefox can keep the disabled submit or retry button active
          // until React removes it when the form closes.
          const active = document.activeElement;
          if (
            active === document.body ||
            active === retryButton.current ||
            registrationForm.current?.contains(active)
          ) {
            pendingFocusRef.current = 'project-select';
          }
          setAddProjectOpen(false);
          await loadProjects();
        },
      ),
    );
  };

  const handleCreateCard = async (): Promise<void> => {
    if (selectedProjectId === null) {
      return;
    }
    const projectId = selectedProjectId;
    await submitMutation('create card', (key) =>
      createCard(key, projectId, { title: newTitle.trim(), details: newDetails.trim() }).then(
        () => {
          setNewTitle('');
          setNewDetails('');
        },
      ),
    );
  };

  const handleStatusChange = async (card: CardRecord, status: CardStatus): Promise<void> => {
    await submitMutation(`move card to ${status}`, (key) =>
      updateCard(key, card.id, { status }, card.revision).then(() => undefined),
    );
  };

  const handleStartAttempt = async (cardId: number): Promise<void> => {
    await submitMutation('start attempt', (key) => startAttempt(key, cardId).then(() => undefined));
  };

  const handleFinishAttempt = async (
    attemptId: number,
    status: AttemptFinishStatus,
  ): Promise<void> => {
    await submitMutation(`finish attempt ${status}`, (key) =>
      finishAttempt(key, attemptId, {
        status,
        ...(finishSummary.trim() === '' ? {} : { resultSummary: finishSummary.trim() }),
      }).then(() => {
        setFinishSummary('');
      }),
    );
  };

  // --- render ---------------------------------------------------------------

  const errorStrip = loadError ?? mutation.error;
  // During a retry the error is cleared but the strip stays visible
  // (busy feedback, K2) — it shows the pending label instead.
  // P01 readiness: LiteLLM configured? (probe verdict lives in Provider setup)
  const [readiness, setReadiness] = useState<ProviderAvailability | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getProviderAvailability()
      .then((a) => {
        if (!cancelled) {
          setReadiness(a);
        }
      })
      .catch(() => {
        /* readiness is advisory; board still works */
      });
    return (): void => {
      cancelled = true;
    };
  }, []);
  const stripVisible = errorStrip !== null || (mutation.busy && mutation.pending !== null);

  return (
    <section className="board" aria-label="Board" data-testid="board">
      <header className="board-header">
        <h2 tabIndex={-1} data-testid="board-heading">
          Board
        </h2>
        <span className="polling-status" data-testid="polling-status" aria-live="polite">
          {pollingStatus === 'connected' ? 'Live' : 'Reconnecting…'}
        </span>
      </header>

      <AttentionPanel
        onViewed={() => setDeskRefreshKey((k) => k + 1)}
        originProvider={() => ({
          projectId: selectedProjectId,
          view: view.name,
          cardId: view.name === 'card' ? view.cardId : null,
          runId: focusedRun?.runId ?? null,
          focusTestId: lastFocusRef.current,
        })}
        onNavigate={(item, origin) => {
          setAttentionOrigin(origin);
          setSelectedProjectId(item.projectId);
          setFocusedRun({
            runId: item.runId,
            cardId: item.cardId,
            actionRef: item.actionRef,
            revision: item.revision,
          });
          setView({ name: 'card', cardId: item.cardId });
        }}
      />
      {attentionOrigin && (
        <button
          type="button"
          data-testid="attention-return"
          onClick={() => {
            const o = attentionOrigin;
            setSelectedProjectId(o.projectId);
            setFocusedRun(o.cardId !== null ? { runId: o.runId, cardId: o.cardId } : null);
            setView(o.cardId !== null ? { name: 'card', cardId: o.cardId } : { name: 'board' });
            setAttentionOrigin(null);
            pendingFocusRef.current = o.focusTestId;
            pendingFocusRunRef.current = o.runId;
          }}
        >
          Return to previous view
        </button>
      )}
      {deskItems.length > 0 && (
        <section aria-label="Desk projection">
          <h2>Desk {deskStale ? '(stale)' : ''}</h2>
          <button
            type="button"
            data-testid="desk-refresh"
            onClick={() => setDeskRefreshKey((k) => k + 1)}
          >
            Refresh desk
          </button>
          <ul>
            {deskItems.map((i) => (
              <li key={i.cardId}>
                <button
                  type="button"
                  data-testid={`desk-card-${i.cardId}`}
                  disabled={deskStale}
                  onClick={() => setView({ name: 'card', cardId: i.cardId })}
                >
                  {i.title} — {i.lane}
                  {i.reason ? ` (${i.reason})` : ''}
                  {i.cycleCap ? ' [cycle cap]' : ''}
                  {(i.pendingCount ?? 0) > 1 ? ` — ${i.pendingCount} pending` : ''}
                </button>
              </li>
            ))}
          </ul>
          {deskNext && (
            <button type="button" onClick={() => void loadMoreDesk()}>
              Load more desk
            </button>
          )}
        </section>
      )}
      {missingProjectRecovery !== null && (
        <p role="status" data-testid="missing-project-recovery">
          {missingProjectRecovery}
          {selectedProjectId !== null && (
            <button
              type="button"
              data-testid="recovery-retry"
              onClick={() => {
                const current = selectionRef.current.selectedProjectId;
                if (current !== null) {
                  void recoverMissingProject(current);
                }
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
      {readiness?.litellm !== undefined && !readiness.litellm.available && (
        <p role="status" data-testid="board-provider-readiness">
          No provider configured — choose a model in Provider setup to start planning.
        </p>
      )}
      {readiness?.litellm !== undefined && readiness.litellm.available && (
        <p role="status" data-testid="board-provider-readiness">
          Provider configured: {readiness.litellm.destination ?? 'LiteLLM'} — test readiness in
          Provider setup.
        </p>
      )}
      {stripVisible && (
        <div className="error-strip" role="alert" data-testid="error-strip">
          {errorStrip !== null ? (
            <p>
              {errorStrip.message}{' '}
              <span className="error-code">
                [{errorStrip.code}
                {errorStrip.correlationId === undefined
                  ? ''
                  : `, ${errorStrip.correlationId.slice(0, 8)}`}
                {errorStrip.retryable ? ', retryable' : ''}]
              </span>
            </p>
          ) : (
            <p data-testid="mutation-busy">Retrying pending request…</p>
          )}
          {mutation.pending !== null && (
            <button
              type="button"
              disabled={mutation.busy}
              ref={retryButton}
              onClick={() => void retryMutation()}
              data-testid="retry-mutation"
            >
              {mutation.busy ? 'Retrying…' : 'Retry same request'}
            </button>
          )}
        </div>
      )}

      {projects === null && loadError === null && (
        <p data-testid="board-loading" aria-live="polite">
          Loading projects…
        </p>
      )}

      {projects !== null && (projects.length === 0 || addProjectOpen) && (
        <section
          ref={registrationForm}
          className="registration"
          aria-label="Register a project"
          data-testid="registration-panel"
        >
          <h3>{projects.length === 0 ? 'No projects yet' : 'Add project'}</h3>
          <p>Register an existing directory (Git or non-Git) to start a board:</p>
          <label htmlFor="reg-path">Directory path</label>
          <input
            id="reg-path"
            type="text"
            value={regPath}
            onChange={(event) => setRegPath(event.target.value)}
            data-testid="reg-path"
            placeholder="D:/DEV/my-project"
          />
          <label htmlFor="reg-alias">Project name</label>
          <input
            id="reg-alias"
            type="text"
            value={regAlias}
            onChange={(event) => setRegAlias(event.target.value)}
            data-testid="reg-alias"
            placeholder="My Project"
          />
          <div className="registration-actions">
            <button
              type="button"
              disabled={mutation.busy || regPath.trim() === '' || regAlias.trim() === ''}
              onClick={() => void handleRegister()}
              data-testid="register-button"
            >
              {mutation.busy ? 'Registering…' : 'Register project'}
            </button>
            {projects.length > 0 && (
              <button
                type="button"
                disabled={mutation.busy}
                onClick={() => {
                  pendingFocusRef.current = 'add-project-button';
                  setAddProjectOpen(false);
                  setRegPath('');
                  setRegAlias('');
                }}
                data-testid="cancel-register-button"
              >
                Cancel
              </button>
            )}
          </div>
        </section>
      )}

      {projects !== null && projects.length > 0 && (
        <>
          <div className="project-picker">
            <label htmlFor="project-select">Project</label>
            <select
              id="project-select"
              value={selectedProjectId ?? ''}
              onChange={(event) => {
                const next = Number(event.target.value);
                // F2 review finding 2: the previous record's state is NOT
                // cleared here — re-selecting the CURRENT project bails
                // out of setSelectedProjectId (no effect re-run), and a
                // clear would strand the board on "Loading…". The render
                // gates (detail.project.id === selectedProjectId,
                // cardDetail.card.id === view.cardId) hide controls of
                // any record that does not match the selection while the
                // new record loads (or fails to load).
                // Ordinary navigation invalidates any pending recovery
                // deep-link lookup, so its late response cannot replace
                // the newer selection (possibly from another project).
                openRunSeqRef.current++;
                setFocusedRun(null);
                setMissingProjectRecovery(null);
                setView({ name: 'board' });
                pendingFocusRef.current = null;
                pendingFocusRunRef.current = null;
                setSelectedProjectId(next);
              }}
              data-testid="project-select"
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.alias}
                </option>
              ))}
            </select>
            {!addProjectOpen && (
              <button
                type="button"
                onClick={() => {
                  pendingFocusRef.current = 'reg-path';
                  setAddProjectOpen(true);
                }}
                data-testid="add-project-button"
              >
                Add project
              </button>
            )}
          </div>

          {view.name === 'board' &&
            selectedProjectId !== null &&
            loadError === null &&
            (detail === null || cards === null || detail.project.id !== selectedProjectId) && (
              <p data-testid="project-loading" aria-live="polite">
                Loading project…
              </p>
            )}

          {view.name === 'board' &&
            detail !== null &&
            detail.project.id === selectedProjectId &&
            cards !== null && (
              <>
                <section
                  className="project-strip"
                  aria-label="Project strategy"
                  data-testid="project-strip"
                >
                  <p data-testid="project-root">{detail.project.rootPath}</p>
                  <span className="badge" data-testid="git-badge">
                    {detail.project.gitDetected ? 'Git repository' : 'Not a Git repository'}
                  </span>
                  <p className="exclusions" data-testid="exclusions">
                    Excluded from workspace views:{' '}
                    {detail.exclusions.static.map((rule) => rule.component).join(', ')}
                  </p>
                  <p className="capabilities" data-testid="capabilities">
                    {detail.capabilities
                      .map((capability) => `${capability.id}: ${capability.status}`)
                      .join(' · ')}
                  </p>
                </section>

                <LaunchModePanel
                  projectId={detail.project.id}
                  cards={
                    cards.length > 0 && detail.project.id === selectedProjectId
                      ? cards.map((card) => ({
                          id: card.id,
                          title: card.title,
                          revision: card.revision,
                          inQueue: card.inQueue,
                          queueOrder: card.queueOrder,
                          draftGoal: card.draftGoal,
                        }))
                      : []
                  }
                />

                <section aria-label="Default area" data-testid="default-area">
                  <h3>Default area</h3>
                  {cards.length === 0 && (
                    <p data-testid="no-cards" className="empty-hint">
                      No cards yet.{' '}
                      <button
                        type="button"
                        data-testid="empty-create-task"
                        onClick={() => {
                          pendingFocusRef.current = 'new-title';
                          document.getElementById('new-title')?.focus();
                        }}
                      >
                        Create task
                      </button>
                    </p>
                  )}
                  <div className="card-grid">
                    {cards.map((card) => (
                      <button
                        key={card.id}
                        type="button"
                        className="card-button"
                        onClick={() => {
                          // F2 review finding 2: no cardDetail clear here —
                          // the render gate (cardDetail.card.id ===
                          // view.cardId) hides the previous card's controls
                          // while this one loads.
                          openRunSeqRef.current++;
                          setFocusedRun({ cardId: card.id, runId: null });
                          pendingFocusRef.current = 'back-to-board';
                          setView({ name: 'card', cardId: card.id });
                        }}
                        data-testid={`card-${card.id}`}
                      >
                        <span className="card-title">{card.title}</span>
                        <span
                          className={`badge status-${card.status}`}
                          data-testid={`card-status-${card.id}`}
                        >
                          {STATUS_LABELS[card.status]}
                        </span>
                        <span className="card-outcome" data-testid={`card-outcome-${card.id}`}>
                          {card.latestAttempt === null
                            ? 'No attempts yet'
                            : card.latestAttempt.status === 'running'
                              ? 'Attempt running'
                              : `Latest: ${card.latestAttempt.status}${
                                  card.latestAttempt.resultSummary === undefined
                                    ? ''
                                    : ` — ${card.latestAttempt.resultSummary}`
                                }`}
                        </span>
                        <span className="card-time">Updated {card.updatedAt}</span>
                      </button>
                    ))}
                  </div>
                </section>

                <section aria-label="New card" data-testid="new-card-form">
                  <h3>New card</h3>
                  <label htmlFor="new-title">Title</label>
                  <input
                    id="new-title"
                    type="text"
                    value={newTitle}
                    onChange={(event) => setNewTitle(event.target.value)}
                    data-testid="new-title"
                  />
                  <label htmlFor="new-details">Details</label>
                  <textarea
                    id="new-details"
                    value={newDetails}
                    onChange={(event) => setNewDetails(event.target.value)}
                    data-testid="new-details"
                  />
                  <button
                    type="button"
                    disabled={mutation.busy || newTitle.trim() === ''}
                    onClick={() => void handleCreateCard()}
                    data-testid="create-card-button"
                  >
                    {mutation.busy ? 'Adding…' : 'Add card'}
                  </button>
                </section>

                {/* F5-5 slice 6: the project retention surface (settings,
                    preview, confirmation, cleanup status) — project-scoped,
                    inside the session-gated board (access controls preserved;
                    the panel adds no new access path). */}
                <RetentionPanel projectId={selectedProjectId} />
                <ArchivePanel projectId={selectedProjectId} />
                {/* F6-5: read-only recovery status (in-flight operations,
                    held reservations, pending approvals); actions stay on
                    their guarded endpoints. */}
                <RecoveryPanel
                  projectId={selectedProjectId}
                  refreshSignal={recoveryRefresh}
                  onSelectRun={openRun}
                />
              </>
            )}

          {view.name === 'card' &&
            missingCardId !== null &&
            view.cardId === missingCardId &&
            selectedProjectId !== null && (
              <MissingCardLookup
                key={`${String(missingCardId)}:${String(selectedProjectId)}`}
                cardId={missingCardId}
                projectId={selectedProjectId}
                onRestored={(restoredCardId, restoredProjectId) => {
                  // Guard against an obsolete view: only re-enter the
                  // card if it is still the current selection.
                  const current = selectionRef.current;
                  if (
                    current.view.name !== 'card' ||
                    current.view.cardId !== restoredCardId ||
                    current.selectedProjectId !== restoredProjectId
                  ) {
                    return;
                  }
                  // Return to the same card/result page: re-enter the view;
                  // the load effect refetches server-authoritative detail
                  // and restores the preserved draft.
                  setMissingCardId(null);
                  pendingFocusRef.current = 'back-to-board';
                  setView({ name: 'card', cardId: restoredCardId });
                }}
                onDismiss={() => {
                  setMissingCardId(null);
                  setView({ name: 'board' });
                }}
              />
            )}
          {view.name === 'card' &&
            missingCardId === null &&
            loadError === null &&
            cardDetail?.card.id !== view.cardId && (
              <p data-testid="card-loading" aria-live="polite">
                Loading card…
              </p>
            )}

          {view.name === 'card' &&
            cardDetail !== null &&
            cardDetail.card.id === view.cardId &&
            cardDetail.card.projectId === selectedProjectId && (
              <section aria-label="Card details" data-testid="card-detail">
                <button
                  type="button"
                  onClick={() => {
                    openRunSeqRef.current++;
                    setFocusedRun(null);
                    setCardDetail(null);
                    pendingFocusRef.current = `card-${String(view.cardId)}`;
                    setView({ name: 'board' });
                  }}
                  data-testid="back-to-board"
                >
                  ← Back to board
                </button>
                <h3 data-testid="card-detail-title">{cardDetail.card.title}</h3>
                <p className="card-details-text" data-testid="card-detail-details">
                  {cardDetail.card.details === '' ? '(no details)' : cardDetail.card.details}
                </p>
                <span
                  className={`badge status-${cardDetail.card.status}`}
                  role="status"
                  data-testid="card-detail-status"
                >
                  {STATUS_LABELS[cardDetail.card.status]}
                </span>
                <ConversationPanel
                  projectId={cardDetail.card.projectId}
                  cardId={cardDetail.card.id}
                  initialDraft={pendingConversationDraftsRef.current.get(cardDetail.card.id)?.text}
                  initialDraftRevision={
                    pendingConversationDraftsRef.current.get(cardDetail.card.id)?.revision
                  }
                  onDraftChange={(text, revision) => {
                    pendingConversationDraftsRef.current.set(cardDetail.card.id, {
                      text,
                      revision,
                    });
                  }}
                  onDraftSaved={(text, revision) =>
                    retirePendingConversationDraft(
                      pendingConversationDraftsRef.current,
                      cardDetail.card.id,
                      text,
                      revision,
                    )
                  }
                />

                <div className="lifecycle-actions">
                  {NEXT_STATUSES[cardDetail.card.status].map((status) => (
                    <button
                      key={status}
                      type="button"
                      disabled={mutation.busy}
                      onClick={() => void handleStatusChange(cardDetail.card, status)}
                      data-testid={`move-${status}`}
                    >
                      {mutation.busy ? 'Working…' : `Move to ${STATUS_LABELS[status]}`}
                    </button>
                  ))}
                  {NEXT_STATUSES[cardDetail.card.status].length === 0 && (
                    <span className="empty-hint">This card is done.</span>
                  )}
                </div>

                <section aria-label="Attempts" data-testid="attempts-section">
                  <h3>Attempts</h3>
                  {cardDetail.attempts.length === 0 && (
                    <p className="empty-hint" data-testid="no-attempts">
                      No attempts yet.
                    </p>
                  )}
                  <ul className="attempt-list" aria-live="polite" aria-relevant="additions text">
                    {cardDetail.attempts.map((attempt) => (
                      <li key={attempt.id} data-testid={`attempt-${attempt.id}`}>
                        <span className={`badge attempt-${attempt.status}`}>{attempt.status}</span>{' '}
                        started {attempt.startedAt}
                        {attempt.finishedAt === undefined ? '' : `, finished ${attempt.finishedAt}`}
                        {attempt.resultSummary === undefined ? '' : ` — ${attempt.resultSummary}`}
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    disabled={mutation.busy}
                    onClick={() => void handleStartAttempt(cardDetail.card.id)}
                    data-testid="start-attempt"
                  >
                    {mutation.busy ? 'Starting…' : 'Start attempt'}
                  </button>
                  {cardDetail.attempts.some((attempt) => attempt.status === 'running') && (
                    <div className="finish-controls" data-testid="finish-controls">
                      <label htmlFor="finish-summary">Result summary</label>
                      <input
                        id="finish-summary"
                        type="text"
                        value={finishSummary}
                        onChange={(event) => setFinishSummary(event.target.value)}
                        data-testid="finish-summary"
                      />
                      {cardDetail.attempts
                        .filter((attempt) => attempt.status === 'running')
                        .map((attempt) => (
                          <span key={attempt.id} className="finish-buttons">
                            <button
                              type="button"
                              disabled={mutation.busy}
                              onClick={() => void handleFinishAttempt(attempt.id, 'succeeded')}
                              data-testid={`finish-succeeded-${attempt.id}`}
                            >
                              Mark succeeded
                            </button>
                            <button
                              type="button"
                              disabled={mutation.busy}
                              onClick={() => void handleFinishAttempt(attempt.id, 'failed')}
                              data-testid={`finish-failed-${attempt.id}`}
                            >
                              Mark failed
                            </button>
                          </span>
                        ))}
                    </div>
                  )}
                </section>

                {/* F3.5: the runs panel (approval & replan UI) lives on the
                  card screen — runs belong to their card (identities stay
                  separate; the panel owns its own load/generation state). */}
                <RunsPanel
                  key={cardDetail.card.id}
                  initialDraft={draftsRef.current.get(cardDetail.card.id)}
                  onDraftChange={(draft) => {
                    draftsRef.current.set(cardDetail.card.id, draft);
                    draftProjectsRef.current.set(cardDetail.card.id, cardDetail.card.projectId);
                    dirtyDraftsRef.current.add(cardDetail.card.id);
                  }}
                  cardId={cardDetail.card.id}
                  projectId={cardDetail.card.projectId}
                  busy={mutation.busy}
                  onSubmit={submitMutation}
                  refreshTick={runsTick}
                  onSelectedRunChange={(runId) => {
                    if (validatingRunRef.current) {
                      return; // openRun is validating; do not publish yet
                    }
                    if (
                      focusedRun !== null &&
                      focusedRun.cardId === cardDetail.card.id &&
                      runId === focusedRun.runId
                    ) {
                      return; // same run: keep any attention actionRef/revision
                    }
                    setFocusedRun({ cardId: cardDetail.card.id, runId });
                  }}
                  focusedRunId={
                    focusedRun !== null && focusedRun.cardId === cardDetail.card.id
                      ? focusedRun.runId
                      : null
                  }
                  focusedActionRef={
                    focusedRun !== null && focusedRun.cardId === cardDetail.card.id
                      ? (focusedRun.actionRef ?? null)
                      : null
                  }
                  focusedRevision={
                    focusedRun !== null && focusedRun.cardId === cardDetail.card.id
                      ? (focusedRun.revision ?? null)
                      : null
                  }
                />
              </section>
            )}
        </>
      )}
    </section>
  );
}
