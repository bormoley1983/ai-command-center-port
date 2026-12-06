/**
 * Board view (F2) — the real board that replaces the F0 spike
 * (docs/ui-spike-decisions.md is the binding input; patterns referenced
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
  type ProjectDetail,
  type ProjectRecord,
} from './board-api.js';
import { useEventPolling, type PollingStatus } from './board-polling.js';
import './board.css';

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

export function Board(): JSX.Element {
  const [projects, setProjects] = useState<ProjectRecord[] | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [cards, setCards] = useState<CardWithLatest[] | null>(null);
  const [view, setView] = useState<View>({ name: 'board' });
  const [cardDetail, setCardDetail] = useState<{
    card: CardRecord;
    attempts: AttemptRecord[];
  } | null>(null);
  const [loadError, setLoadError] = useState<ErrorInfo | null>(null);
  const [mutation, setMutation] = useState<MutationState>(IDLE_MUTATION);
  const [pollingStatus, setPollingStatus] = useState<PollingStatus>('connected');

  // Registration form state.
  const [regPath, setRegPath] = useState('');
  const [regAlias, setRegAlias] = useState('');
  // New-card form state.
  const [newTitle, setNewTitle] = useState('');
  const [newDetails, setNewDetails] = useState('');
  // Attempt finish controls (card screen).
  const [finishSummary, setFinishSummary] = useState('');

  // K3: request generation — stale responses are discarded.
  const genRef = useRef(0);

  const loadProjects = useCallback(async (): Promise<void> => {
    const gen = ++genRef.current;
    try {
      const { projects: list } = await listProjects();
      if (genRef.current !== gen) {
        return;
      }
      setProjects(list);
      setSelectedProjectId((current) => {
        if (current !== null && list.some((project) => project.id === current)) {
          return current;
        }
        return list.length > 0 ? list[0]!.id : null;
      });
      setLoadError(null);
    } catch (error) {
      if (genRef.current === gen) {
        setLoadError(toErrorInfo(error));
      }
    }
  }, []);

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
      } catch (error) {
        if (genRef.current === gen) {
          setLoadError(toErrorInfo(error));
        }
      }
    })();
  }, [selectedProjectId]);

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
        setCardDetail(detailPage);
        setLoadError(null);
      } catch (error) {
        if (genRef.current === gen) {
          setLoadError(toErrorInfo(error));
        }
      }
    })();
  }, [view]);

  /** Server-authoritative refetch of whatever screen is current (A7). */
  const refreshCurrentView = useCallback(async (): Promise<void> => {
    if (view.name === 'card') {
      const gen = ++genRef.current;
      try {
        const detailPage = await getCard(view.cardId);
        if (genRef.current !== gen) {
          return;
        }
        setCardDetail(detailPage);
      } catch {
        // A failed refresh keeps the last rendered state; the polling
        // indicator + error strip report the connection problem.
      }
      return;
    }
    if (selectedProjectId !== null) {
      const gen = ++genRef.current;
      try {
        const [projectDetail, cardPage] = await Promise.all([
          getProject(selectedProjectId),
          listCards(selectedProjectId),
        ]);
        if (genRef.current !== gen) {
          return;
        }
        setDetail(projectDetail);
        setCards(cardPage.cards);
      } catch {
        // See above.
      }
    }
  }, [view, selectedProjectId]);

  // K1/A1: adaptive cursor polling; any event refetches the current view.
  // activeSignal flips the pending interval when a run starts/stops or a
  // mutation goes busy/idle (the hook reschedules on the change).
  const runningAttemptCount = (cards ?? []).filter(
    (candidate) => candidate.latestAttempt?.status === 'running',
  ).length;
  useEventPolling({
    poll: (afterSeq, limit) => readEvents(afterSeq, limit),
    isActive: () => mutation.busy || runningAttemptCount > 0,
    activeSignal: (mutation.busy ? 1 : 0) + runningAttemptCount,
    onEvents: () => {
      void refreshCurrentView();
    },
    onStatus: setPollingStatus,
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
        setMutation({ busy: false, error: toErrorInfo(error), pending: { key, label, run } });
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
      setMutation({ busy: false, error: toErrorInfo(error), pending });
    }
  }, [mutation, refreshCurrentView]);

  // --- actions -------------------------------------------------------------

  const handleRegister = async (): Promise<void> => {
    await submitMutation('register project', (key) =>
      registerProject(key, { path: regPath.trim(), alias: regAlias.trim() }).then(async () => {
        setRegPath('');
        setRegAlias('');
        await loadProjects();
      }),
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
  const stripVisible = errorStrip !== null || (mutation.busy && mutation.pending !== null);

  return (
    <section className="board" aria-label="Board" data-testid="board">
      <header className="board-header">
        <h2>Board</h2>
        <span className="polling-status" data-testid="polling-status" aria-live="polite">
          {pollingStatus === 'connected' ? 'Live' : 'Reconnecting…'}
        </span>
      </header>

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

      {projects !== null && projects.length === 0 && (
        <section
          className="registration"
          aria-label="Register a project"
          data-testid="registration-panel"
        >
          <h3>No projects yet</h3>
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
          <button
            type="button"
            disabled={mutation.busy || regPath.trim() === '' || regAlias.trim() === ''}
            onClick={() => void handleRegister()}
            data-testid="register-button"
          >
            {mutation.busy ? 'Registering…' : 'Register project'}
          </button>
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
                setView({ name: 'board' });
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
          </div>

          {view.name === 'board' && detail !== null && cards !== null && (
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

              <section aria-label="Default area" data-testid="default-area">
                <h3>Default area</h3>
                {cards.length === 0 && (
                  <p data-testid="no-cards" className="empty-hint">
                    No cards yet — add the first one below.
                  </p>
                )}
                <div className="card-grid">
                  {cards.map((card) => (
                    <button
                      key={card.id}
                      type="button"
                      className="card-button"
                      onClick={() => setView({ name: 'card', cardId: card.id })}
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
            </>
          )}

          {view.name === 'card' && cardDetail !== null && (
            <section aria-label="Card details" data-testid="card-detail">
              <button
                type="button"
                onClick={() => {
                  setCardDetail(null);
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
                data-testid="card-detail-status"
              >
                {STATUS_LABELS[cardDetail.card.status]}
              </span>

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
                <h4>Attempts</h4>
                {cardDetail.attempts.length === 0 && (
                  <p className="empty-hint" data-testid="no-attempts">
                    No attempts yet.
                  </p>
                )}
                <ul className="attempt-list">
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
            </section>
          )}
        </>
      )}
    </section>
  );
}
