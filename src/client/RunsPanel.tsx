/**
 * Runs panel (F3.5) — the approval & replan UI on the card screen.
 *
 * The run lifecycle surface (src/server/routes/runs.ts): run list per
 * card (retry history), run detail (state + version), plan revisions
 * (the U3-adapted WritePlan steps), and the decision controls:
 *
 * - draft: "Start planning" (planner flow; optional local-only flag —
 *   the server denies local-only planning BEFORE any state change);
 * - awaiting_plan_approval: Approve / Reject / Reject & terminate
 *   (targeting the LATEST plan revision, expected run version carried);
 * - awaiting_answer: the open question + answer field (once-only);
 * - paused: Resume (to the recorded resume state);
 * - every non-terminal state: Cancel.
 *
 * Interaction contracts (the board's K/A patterns):
 * - K6: every control is a semantic <button>; inputs are labelled;
 * - K2: controls are disabled while a mutation is in flight (busy prop);
 * - K4: mutations go through the board's submitMutation (caller-owned
 *   idempotency key, same-key retry on failure);
 * - K8: mutation errors surface in the board's error strip; panel LOAD
 *   errors render inline (the strip belongs to the board/card screens);
 * - K3: async results render only for the current request generation
 *   (card switches / refresh ticks mid-flight discard stale responses);
 * - A7: the board bumps `refreshTick` on every event-driven refresh;
 *   the panel refetches runs + the selected run's detail (server stays
 *   the source of truth — no optimistic state).
 *
 * Provider failures are OUTCOMES, not throws: the planner route returns
 * 200 {outcome: 'provider-failed'} with the reason — the panel shows it
 * inline under the failed run ("Report provider failure separately from
 * a worker or reviewer finding").
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { CommandApprovals } from './CommandApprovals.js';
import { ReviewSurface } from './ReviewSurface.js';
import { PendingExecution } from './PendingExecution.js';
import {
  answerQuestion,
  applyCycleDecision,
  cancelRun,
  createRun,
  acceptAnalysis,
  decide,
  dispatchReview,
  executeCommand,
  getCycleCap,
  getRun,
  listRuns,
  planRun,
  resumeRun,
  proceedRun,
  requestWorkerStep,
  resumeWorkerStep,
  type CycleCapOptions,
  type CycleDecision,
  type PlanRevisionRecord,
  type RunDetail,
  type RunRecord,
  type RunState,
} from './runs-api.js';

/** Mirrors the server terminal states (runs/lifecycle.ts TERMINAL_RUN_STATES). */
const TERMINAL_STATES: readonly RunState[] = ['accepted', 'failed', 'cancelled', 'rejected'];

const STATE_LABELS: Readonly<Record<RunState, string>> = {
  draft: 'Draft',
  planning: 'Planning',
  awaiting_plan_approval: 'Awaiting plan approval',
  executing: 'Executing',
  reviewing: 'Reviewing',
  awaiting_acceptance: 'Awaiting acceptance',
  applying: 'Applying',
  accepted: 'Accepted',
  awaiting_command_approval: 'Awaiting command approval',
  awaiting_answer: 'Awaiting answer',
  paused: 'Paused',
  conflicted: 'Conflicted',
  recovery_required: 'Recovery required',
  failed: 'Failed',
  cancelled: 'Cancelled',
  rejected: 'Rejected',
};

function stateLabel(state: RunState): string {
  // STATE_LABELS is a total Record over RunState (TS enforces
  // completeness — no runtime fallback branch to leave uncovered).
  return STATE_LABELS[state];
}

/** The latest plan revision (highest revision number), if any. */
function latestRevision(detail: RunDetail): PlanRevisionRecord | null {
  if (detail.planRevisions.length === 0) {
    return null;
  }
  return detail.planRevisions.reduce((best, current) =>
    current.revision > best.revision ? current : best,
  );
}

export interface RunsPanelProps {
  cardId: number;
  projectId: number;
  /** A board mutation is in flight (K2). */
  busy: boolean;
  /** The board's mutation runner (K4 idempotency + K8 error strip). */
  onSubmit: (label: string, run: (key: string) => Promise<void>) => Promise<void>;
  /** Bumped by the board on every event-driven refresh (A7). */
  refreshTick: number;
  /** Run to open on arrival (recovery deep-link). */
  focusedRunId?: number | null;
  /** Attention actionRef the run was opened for (`question-<id>` for answers). */
  focusedActionRef?: string | null;
  /** Run state version the attention item was resolved at. */
  focusedRevision?: number | null;
  /** Draft text restored when returning to this card (P07). */
  initialDraft?: { newGoal: string; answers: Record<string, string> };
  /** Reports the live manual selection so the board can return to it. */
  onSelectedRunChange?: (runId: number | null) => void;
  /** Reports draft edits so the board can preserve them across navigation. */
  onDraftChange?: (draft: { newGoal: string; answers: Record<string, string> }) => void;
}

export function RunsPanel(props: RunsPanelProps): JSX.Element {
  const {
    cardId,
    projectId,
    busy,
    onSubmit,
    refreshTick,
    focusedRunId = null,
    focusedActionRef = null,
    focusedRevision = null,
    onSelectedRunChange,
    initialDraft,
    onDraftChange,
  } = props;
  const [runs, setRuns] = useState<RunRecord[] | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const onSelectedRunChangeRef = useRef(onSelectedRunChange);
  onSelectedRunChangeRef.current = onSelectedRunChange;
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newGoal, setNewGoal] = useState(initialDraft?.newGoal ?? '');
  const [localOnly, setLocalOnly] = useState(false);
  const [answerText, setAnswerText] = useState('');
  // F5-2: the cycle-cap confirmation content (loaded while the selected
  // run is paused) + the explicit consent for the accept-unresolved
  // option (the confirmation shows the findings / failed + skipped
  // checks / limitations / digest; consent is explicit and persisted).
  // P2-2: the consent is a KEY bound to the confirmation's identity
  // (run id + the confirmation's own run version + proposal digest) — a
  // refreshed confirmation for a different pause invalidates an older
  // consent, so a stale checkmark can never authorize a new revision.
  const draftRef = useRef(initialDraft);
  const userEditedRef = useRef(false);
  const goalEditedRef = useRef(false);
  const editedAnswerKeysRef = useRef(new Set<string>());
  // Hydrate from a delayed server draft: the goal when untouched, and
  // every answer key the user has not edited locally. Local edits
  // always win per-field, so a goal typed before the GET resolves
  // still receives the draft's answers.
  useEffect(() => {
    if (initialDraft === undefined) {
      return;
    }
    const local = draftRef.current;
    const mergedAnswers = { ...initialDraft.answers };
    for (const key of editedAnswerKeysRef.current) {
      if (local?.answers?.[key] !== undefined) {
        mergedAnswers[key] = local.answers[key]!;
      }
    }
    const next = {
      newGoal: goalEditedRef.current
        ? (local?.newGoal ?? initialDraft.newGoal)
        : initialDraft.newGoal,
      answers: mergedAnswers,
    };
    if (JSON.stringify(next) !== JSON.stringify(local)) {
      draftRef.current = next;
      if (!goalEditedRef.current && initialDraft.newGoal !== newGoal) {
        setNewGoal(initialDraft.newGoal);
      }
      onDraftChange?.(next);
    }
  }, [initialDraft, newGoal, onDraftChange]);

  const reportDraft = useCallback(
    (goal: string, answerKey: string | null, answer: string): void => {
      userEditedRef.current = true;
      if (goal !== (draftRef.current?.newGoal ?? '')) {
        goalEditedRef.current = true;
      }
      if (answerKey) {
        editedAnswerKeysRef.current.add(answerKey);
      }
      const next = {
        newGoal: goal,
        answers: {
          ...(draftRef.current?.answers ?? {}),
          ...(answerKey ? { [answerKey]: answer } : {}),
        },
      };
      draftRef.current = next;
      onDraftChange?.(next);
    },
    [onDraftChange],
  );
  const clearSubmittedDraft = useCallback(
    (submittedGoal: string | null, answerKey: string | null, answer: string): void => {
      const current = draftRef.current ?? { newGoal: '', answers: {} };
      const answers = { ...current.answers };
      if (answerKey && answers[answerKey] === answer) {
        delete answers[answerKey];
      }
      const next = {
        newGoal: submittedGoal !== null && current.newGoal === submittedGoal ? '' : current.newGoal,
        answers,
      };
      draftRef.current = next;
      onDraftChange?.(next);
    },
    [onDraftChange],
  );
  const [cycleCap, setCycleCap] = useState<CycleCapOptions | null>(null);
  const [cycleConsentKey, setCycleConsentKey] = useState<string | null>(null);
  const cycleCapGenRef = useRef(0);

  // K3: request generation — stale responses are discarded. The runs
  // list and the run detail get SEPARATE counters: a detail load must
  // not invalidate an in-flight list load (they interleave on every
  // refresh tick).
  const runsGenRef = useRef(0);
  const detailGenRef = useRef(0);

  const loadRuns = useCallback(async (): Promise<void> => {
    const gen = ++runsGenRef.current;
    try {
      const { runs: list } = await listRuns(cardId);
      if (runsGenRef.current !== gen) {
        return;
      }
      setRuns(list);
      // Auto-select the latest run once (retry history: newest last),
      // and report it so the parent origin keeps the live selection.
      const nextSelection =
        selectedRunId !== null && list.some((run) => run.id === selectedRunId)
          ? selectedRunId
          : list.length > 0
            ? list[list.length - 1]!.id
            : null;
      setSelectedRunId(nextSelection);
      onSelectedRunChangeRef.current?.(nextSelection);
      setLoadError(null);
    } catch (error) {
      if (runsGenRef.current === gen) {
        setLoadError(error instanceof Error ? error.message : 'Failed to load runs');
      }
    }
  }, [cardId, selectedRunId]);

  // Load runs on card mount + every event-driven refresh tick (the
  // loadRuns identity changes with cardId, so a card switch refetches).
  useEffect(() => {
    void loadRuns();
  }, [loadRuns, refreshTick]);

  const loadDetail = useCallback(
    async (runId: number): Promise<void> => {
      const gen = ++detailGenRef.current;
      try {
        const runDetail = await getRun(runId);
        if (detailGenRef.current !== gen) {
          return;
        }
        // A run belonging to another card must never render under this one.
        if (runDetail.run.cardId !== cardId) {
          setDetail(null);
          return;
        }
        setDetail(runDetail);
        setLoadError(null);
      } catch (error) {
        if (detailGenRef.current === gen) {
          setLoadError(error instanceof Error ? error.message : 'Failed to load the run');
        }
      }
    },
    [cardId],
  );

  // Card switch: reset the selection/state (the list effect above
  // refetches via the loadRuns identity change).
  useEffect(() => {
    setSelectedRunId(focusedRunId);
    setDetail(null);
    setAnswerText('');
    setCycleCap(null);
    setCycleConsentKey(null);
  }, [cardId, focusedRunId]);

  useEffect(() => {
    if (selectedRunId === null) {
      return;
    }
    void loadDetail(selectedRunId);
  }, [selectedRunId, refreshTick, loadDetail]);

  // F5-2: the cycle-cap confirmation content loads while the SELECTED
  // run is paused (the cycle-cap options exist only at the cap pause);
  // K3 generation guard + a quiet failure (the generic Resume control
  // stays available — the options surface is additive).
  const selectedRunState =
    detail !== null && selectedRunId !== null && detail.run.id === selectedRunId
      ? detail.run.state
      : null;
  useEffect(() => {
    if (selectedRunState !== 'paused' || selectedRunId === null) {
      setCycleCap(null);
      setCycleConsentKey(null);
      return;
    }
    const gen = ++cycleCapGenRef.current;
    void getCycleCap(selectedRunId).then(
      (options) => {
        if (cycleCapGenRef.current === gen) {
          setCycleCap(options);
        }
      },
      () => {
        if (cycleCapGenRef.current === gen) {
          setCycleCap(null);
        }
      },
    );
  }, [selectedRunState, selectedRunId, refreshTick]);

  /**
   * P2-2: the identity of the CURRENT confirmation (run id + the
   * confirmation's OWN run version + proposal digest). The consent
   * checkbox binds to this key; when a refresh replaces the confirmation
   * (a different pause/revision of the same run), the key changes and an
   * older consent no longer matches — the operator must consent again.
   */
  const currentCapKey =
    cycleCap !== null &&
    cycleCap.available &&
    cycleCap.proposal !== undefined &&
    typeof cycleCap.runStateVersion === 'number'
      ? `${String(cycleCap.runId ?? selectedRunId ?? -1)}:${String(cycleCap.runStateVersion)}:${cycleCap.proposal.proposalDigest}`
      : null;
  const consentMatchesCurrent =
    currentCapKey !== null && cycleConsentKey !== null && cycleConsentKey === currentCapKey;

  // --- mutations -----------------------------------------------------------

  const handleCreateRun = async (): Promise<void> => {
    const rawGoal = newGoal;
    const goal = rawGoal.trim();
    if (goal === '') {
      return;
    }
    await onSubmit('create run', (key) =>
      createRun(key, { cardId, projectId, goal }).then(async (result) => {
        setNewGoal((current) => (current === rawGoal ? '' : current));
        clearSubmittedDraft(rawGoal, null, '');
        setSelectedRunId(result.run.id);
        onSelectedRunChangeRef.current?.(result.run.id);
        await loadRuns();
      }),
    );
  };

  const handlePlan = async (run: RunRecord): Promise<void> => {
    await onSubmit('plan run', (key) =>
      planRun(key, run.id, {
        expectedStateVersion: run.stateVersion,
        ...(localOnly ? { localOnly: true } : {}),
      }).then(async () => {
        // The provider-failure reason is persisted server-side (on the
        // run's failed-transition event) and surfaces through the
        // refetched detail — it is NOT held in component state (F3
        // review P3, gap 12), so reopening a failed run recovers it.
        await loadDetail(run.id);
      }),
    );
  };

  const handleProceed = async (): Promise<void> => {
    if (
      detail === null ||
      detail.nextAction?.kind !== 'release-approved-step' ||
      detail.nextAction.releaseId === undefined ||
      detail.nextAction.expectedRunVersion === undefined
    ) {
      return;
    }
    const run = detail.run;
    const releaseId = detail.nextAction.releaseId;
    const expectedRunVersion = detail.nextAction.expectedRunVersion;
    await onSubmit('proceed', () =>
      proceedRun(run.id, releaseId, expectedRunVersion).then(async () => {
        // Proceed authorized execution: drive exactly one first worker
        // step (idempotent per release). No worker call before this.
        // Failures surface via onSubmit (not swallowed): the run stays
        // executing and a reload offers the durable resume step.
        await requestWorkerStep(run.id, releaseId);
        await loadDetail(run.id);
      }),
    );
  };

  const handleResumeWorkerStep = async (): Promise<void> => {
    if (
      detail === null ||
      detail.nextAction?.kind !== 'resume-worker-step' ||
      detail.nextAction.releaseId === undefined
    ) {
      return;
    }
    const run = detail.run;
    const releaseId = detail.nextAction.releaseId;
    await onSubmit('resume-worker-step', () =>
      resumeWorkerStep(
        run.id,
        releaseId,
        detail.nextAction?.stepId,
        detail.nextAction?.expectedApprovalCount,
      ).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  const handleDecision = async (run: RunRecord, decision: string): Promise<void> => {
    const revision = detail === null ? null : latestRevision(detail);
    if (revision === null) {
      return;
    }
    await onSubmit(`decision ${decision}`, (key) =>
      decide(key, run.id, {
        kind: 'plan',
        decision,
        expectedRunVersion: run.stateVersion,
        targetPlanRevision: revision.revision,
      }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  const handleAnswer = async (run: RunRecord, questionId: number): Promise<void> => {
    const rawAnswer = answerText;
    const answer = rawAnswer.trim();
    if (answer === '') {
      return;
    }
    await onSubmit('answer question', (key) =>
      answerQuestion(key, run.id, questionId, {
        answer,
        expectedStateVersion: run.stateVersion,
      }).then(async () => {
        setAnswerText((current) => (current === rawAnswer ? '' : current));
        clearSubmittedDraft(null, `${run.id}:${questionId}`, rawAnswer);
        await loadDetail(run.id);
      }),
    );
  };

  const handleCancel = async (run: RunRecord): Promise<void> => {
    await onSubmit('cancel run', (key) =>
      cancelRun(key, run.id, { expectedStateVersion: run.stateVersion }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  const handleResume = async (run: RunRecord): Promise<void> => {
    await onSubmit('resume run', (key) =>
      resumeRun(key, run.id, { expectedStateVersion: run.stateVersion }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  // --- F5-2 cycle-cap decisions ----------------------------------------------

  /**
   * Apply one of the three cycle-cap options (ADR 0008). The decision is
   * bound to the CURRENT proposal digest + the expected run version (the
   * server refuses stale bindings); the accept-unresolved option requires
   * the explicit consent checkbox (the confirmation shows the findings,
   * the failed + skipped checks, the limitations and the digest). K4:
   * the board's submitMutation owns the idempotency key; K8: errors
   * surface in the board's error strip.
   */
  const handleCycleDecision = async (run: RunRecord, decision: CycleDecision): Promise<void> => {
    if (cycleCap === null || !cycleCap.available || cycleCap.proposal === undefined) {
      return;
    }
    // P2-2: the decision binds to the CONFIRMATION's own run version
    // (never to an independently refreshed run detail), and the
    // accept-unresolved option requires the consent checkmark to match
    // the CURRENT confirmation's identity key.
    const version = cycleCap.runStateVersion;
    if (version === undefined) {
      return;
    }
    if (decision === 'accept-unresolved' && !consentMatchesCurrent) {
      return;
    }
    const digest = cycleCap.proposal.proposalDigest;
    await onSubmit(`cycle decision ${decision}`, (key) =>
      applyCycleDecision(key, run.id, {
        decision,
        targetDigest: digest,
        expectedRunVersion: version,
        ...(decision === 'accept-unresolved'
          ? {
              reason:
                'Explicit consent: the unresolved outcome is accepted as-is for proposal digest ' +
                `${digest}; no verified-review provenance is conferred and the findings are not marked resolved.`,
            }
          : {}),
      }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  // --- command approvals (F4.7a) --------------------------------------------

  /**
   * Approve = grant the pending command. The grant binds the EXACT
   * displayed payload (resolved executable / arguments / working directory
   * / effective policy) PLUS the approved plan revision, so the gate
   * re-verifies the binding at execute time (M0-04: plan inclusion alone
   * never authorizes a launch).
   */
  const handleCommandApprove = async (run: RunRecord): Promise<void> => {
    const pending = detail?.pendingCommand;
    const revision = detail === null ? null : latestRevision(detail);
    if (pending === undefined || revision === null) {
      return;
    }
    await onSubmit('approve command', (key) =>
      decide(key, run.id, {
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: run.stateVersion,
        targetPlanRevision: revision.revision,
        grant: {
          commandId: pending.commandId,
          executable: pending.display.executable,
          arguments: pending.display.arguments,
          workingDirectory: pending.display.workingDirectory,
          effectivePolicy: pending.display.containment,
        },
      }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  /** Deny = an explicit denial; the run resumes without the command. */
  const handleCommandDeny = async (run: RunRecord): Promise<void> => {
    await onSubmit('deny command', (key) =>
      decide(key, run.id, {
        kind: 'command',
        decision: 'deny',
        expectedRunVersion: run.stateVersion,
      }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  /**
   * Execute = run a GRANTED command through the gate (F4 post-grant
   * Execute surface). The gate re-verifies the exact-payload grant + the
   * single-use claim + containment fail-closed at execute time, so a
   * stale or later-denied grant is refused (409) and surfaces through the
   * board's error strip (K8). Contained mode fails closed without a
   * verified containment adapter (M0-04) — the honest refusal IS the
   * feedback; this control never bypasses the gate.
   */
  const handleExecuteCommand = async (run: RunRecord, commandId: string): Promise<void> => {
    await onSubmit('execute command', (key) =>
      executeCommand(key, run.id, commandId, {}).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  const handleAcceptAnalysis = async (digest: string): Promise<void> => {
    if (run === null) {
      return;
    }
    await onSubmit('accept analysis', (key) =>
      acceptAnalysis(key, run.id, digest).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };
  const handleRejectProposal = async (digest: string): Promise<void> => {
    if (run === null) {
      return;
    }
    await onSubmit('reject proposal', (key) =>
      decide(key, run.id, {
        kind: 'acceptance',
        decision: 'reject',
        expectedRunVersion: run.stateVersion,
        ...(digest !== undefined ? { targetDigest: digest } : {}),
      }).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };
  const handleRerunReview = async (): Promise<void> => {
    if (run === null) {
      return;
    }
    await onSubmit('rerun review', (key) =>
      dispatchReview(key, run.id).then(async () => {
        await loadDetail(run.id);
      }),
    );
  };

  // --- render ----------------------------------------------------------------

  const run = detail?.run ?? null;
  // F2 review finding 2 pattern: controls render only when the loaded
  // detail matches the current selection.
  const detailMatches = run !== null && selectedRunId !== null && run.id === selectedRunId;
  const revision = detailMatches && detail !== null ? latestRevision(detail) : null;
  const preferredQuestionId =
    focusedActionRef?.startsWith('question-') === true
      ? Number(focusedActionRef.slice('question-'.length))
      : null;
  const focusedQuestion =
    preferredQuestionId !== null && detailMatches && detail !== null
      ? (detail.questions.find((question) => question.id === preferredQuestionId) ?? null)
      : null;
  // A still-open question survives a state-version change and must
  // stay visible; only an answered/absent exact question is stale.
  const focusedQuestionAnswered = focusedQuestion !== null && focusedQuestion.state !== 'open';
  const focusedQuestionSuperseded =
    preferredQuestionId !== null &&
    focusedQuestion === null &&
    detailMatches &&
    detail !== null &&
    focusedRevision !== null &&
    focusedRevision !== run?.stateVersion;
  const openQuestion =
    detailMatches && detail !== null
      ? preferredQuestionId !== null
        ? focusedQuestion?.state === 'open'
          ? focusedQuestion
          : null
        : (detail.questions.find((question) => question.state === 'open') ?? null)
      : null;
  const activeAnswerKey = openQuestion !== null ? `${run!.id}:${openQuestion.id}` : null;
  // Restore before the input is interactive. A passive effect can overwrite
  // the first edit when a question arrives during keyboard navigation.
  // A delayed draft arriving after the question mounted also restores,
  // unless the user has already edited this answer.
  useLayoutEffect(() => {
    if (activeAnswerKey === null || editedAnswerKeysRef.current.has(activeAnswerKey)) {
      return;
    }
    setAnswerText(initialDraft?.answers?.[activeAnswerKey] ?? '');
    // Restore on question change and when the draft arrives; typing
    // reports through reportDraft and marks the key edited.
  }, [activeAnswerKey, initialDraft]);
  // F3 review P3 (gap 12): the failed-run reason comes from the SERVER
  // detail (persisted on the failed-transition event), not component
  // state — so reopening a failed run recovers the actionable reason.
  const failureReason = detailMatches && detail !== null ? detail.failureReason : null;

  return (
    <section className="runs-panel" aria-label="Runs" data-testid="runs-panel">
      {focusedQuestionAnswered && focusedQuestion !== null && (
        <p data-testid="attention-link-resolved" role="status">
          The question you opened was answered: {focusedQuestion.answer ?? 'resolved'}. Showing the
          current run state.
        </p>
      )}
      {focusedQuestionSuperseded && (
        <p data-testid="attention-link-superseded" role="status">
          The question you opened is no longer present at this run version; pick a current question
          explicitly before answering.
        </p>
      )}
      <h4>Runs</h4>

      {loadError !== null && (
        <p className="runs-load-error" role="alert" data-testid="runs-load-error">
          {loadError}
        </p>
      )}

      {runs === null && loadError === null && (
        <p data-testid="runs-loading" aria-live="polite">
          Loading runs…
        </p>
      )}

      {runs !== null && runs.length === 0 && (
        <p className="empty-hint" data-testid="no-runs">
          No runs yet — create the first one below.
        </p>
      )}

      {runs !== null && runs.length > 0 && (
        <ul className="run-list">
          {runs.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={item.id === selectedRunId ? 'run-button run-selected' : 'run-button'}
                onClick={() => {
                  setSelectedRunId(item.id);
                  onSelectedRunChangeRef.current?.(item.id);
                  setAnswerText('');
                }}
                data-testid={`run-${item.id}`}
              >
                <span className="run-id">Run {String(item.id)}</span>
                <span
                  className={`badge run-state run-state-${item.state}`}
                  data-testid={`run-state-${item.id}`}
                >
                  {stateLabel(item.state)}
                </span>
                <span className="run-goal">{item.goal}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* New run form (goal input; the card supplies ids). */}
      <div className="new-run-form">
        <label htmlFor="new-run-goal">Goal</label>
        <input
          id="new-run-goal"
          type="text"
          value={newGoal}
          onChange={(event) => {
            setNewGoal(event.target.value);
            reportDraft(event.target.value, null, '');
          }}
          data-testid="new-run-goal"
          placeholder="What should this run achieve?"
        />
        <button
          type="button"
          disabled={busy || newGoal.trim() === ''}
          onClick={() => void handleCreateRun()}
          data-testid="create-run-button"
        >
          {busy ? 'Creating…' : 'Create run'}
        </button>
      </div>

      {detailMatches && run !== null && (
        <div className="run-detail" data-testid="run-detail">
          <p>
            <span
              className={`badge run-state run-state-${run.state}`}
              role="status"
              data-testid="run-detail-state"
            >
              {stateLabel(run.state)}
            </span>{' '}
            version {String(run.stateVersion)} — {run.goal}
          </p>
          {run.state === 'paused' && run.resumeReason !== null && (
            <p className="run-resume-reason" data-testid="run-resume-reason">
              Paused: {run.resumeReason} (resume to {run.resumeState ?? 'unknown'})
            </p>
          )}

          {failureReason !== null && run.state === 'failed' && (
            <p className="run-provider-failure" role="alert" data-testid="run-provider-failure">
              {failureReason}
            </p>
          )}

          {/* Plan revisions (latest first). */}
          {revision !== null && (
            <div className="plan-revision" data-testid="plan-revision">
              <h5>
                Plan revision {String(revision.revision)}
                {revision.frozen && (
                  <span className="badge frozen" data-testid="plan-frozen">
                    frozen (approved)
                  </span>
                )}
              </h5>
              <p className="plan-goal">{revision.goal}</p>
              {/* F3 review P2 (gap 11): the approval screen shows the
                  FULL plan — role assignments and read scope are part of
                  what the operator approves, not just paths/executables. */}
              <p className="plan-roles" data-testid="plan-roles">
                Roles: coordinator {revision.roleAssignments.coordinator}, worker{' '}
                {revision.roleAssignments.worker}, reviewer {revision.roleAssignments.reviewer}
              </p>
              {revision.readScope.length > 0 && (
                <p className="plan-read-scope" data-testid="plan-read-scope">
                  Read scope: {revision.readScope.join(', ')}
                </p>
              )}
              <ul className="plan-steps">
                {revision.steps.map((step, index) => (
                  <li key={String(index)} data-testid={`plan-step-${String(index)}`}>
                    <span className="plan-step-kind">{step.kind}</span>{' '}
                    {step.changes
                      .map((change) =>
                        // F3 review P2 (gap 11): a move's destination is
                        // part of the change being approved — show
                        // source → destination, not just the source path.
                        change.operation === 'move' && typeof change.destination === 'string'
                          ? `${change.path} → ${change.destination}`
                          : change.path,
                      )
                      .join(', ')}
                    {step.reason === '' ? '' : ` — ${step.reason}`}
                  </li>
                ))}
              </ul>
              {revision.commands.length > 0 && (
                <p className="plan-commands" data-testid="plan-commands">
                  Commands:{' '}
                  {revision.commands
                    .map((command) =>
                      // F3 review P2 (gap 11): the command's ARGUMENTS are
                      // part of what is being approved — show them, not
                      // just the executable name.
                      command.arguments.length > 0
                        ? `${command.executable} ${command.arguments.join(' ')}`
                        : command.executable,
                    )
                    .join(', ')}{' '}
                  (each needs a fresh approval at execution)
                </p>
              )}
            </div>
          )}

          {/* Command approvals (F4.7a): the resolved pending-command
              display + Approve/Deny, while the run awaits command approval
              (the server exposes pendingCommand only in this state). */}
          {run.state === 'awaiting_command_approval' && detail?.pendingCommand !== undefined && (
            <CommandApprovals
              pendingCommand={detail.pendingCommand}
              busy={busy}
              onApprove={() => void handleCommandApprove(run)}
              onDeny={() => void handleCommandDeny(run)}
            />
          )}

          {/* Pending execution (F4 post-grant Execute surface): the
              granted-but-not-executed commands + an Execute control each,
              while the run is `executing` (the server exposes
              pendingExecution only in this state). A SEPARATE surface from
              CommandApprovals by design — the grant that enabled execution
              moves the run out of `awaiting_command_approval` and unmounts
              the approval card (the follow-up-control rule). */}
          {run.state === 'executing' &&
            detail?.pendingExecution !== undefined &&
            detail.pendingExecution.length > 0 && (
              <PendingExecution
                commands={detail.pendingExecution}
                busy={busy}
                onExecute={(commandId) => void handleExecuteCommand(run, commandId)}
              />
            )}

          {/* F5-2 cycle-cap options: the confirmation shows the specific
              findings, the failed + skipped recorded checks, the review
              limitations and the selected proposal digest; the three
              options (ADR 0008) are keyboard-accessible semantic
              controls (K6) and the accept-unresolved option requires the
              explicit consent checkbox. The generic Resume control below
              stays available (the options surface is additive). */}
          {run.state === 'paused' &&
            cycleCap !== null &&
            cycleCap.available &&
            cycleCap.proposal !== undefined && (
              <div
                className="cycle-cap-panel"
                data-testid="cycle-cap-panel"
                role="group"
                aria-label="Review cycle cap options"
              >
                <h5>Review cycle cap reached</h5>
                <p data-testid="cycle-cap-budget">
                  Cycles consumed {String(cycleCap.consumed ?? 0)} of{' '}
                  {String(cycleCap.effectiveBudget ?? 0)}
                  {(cycleCap.cycleExtension ?? 0) > 0
                    ? ` (base ${String(cycleCap.baseBudget ?? 0)} + ${String(cycleCap.cycleExtension ?? 0)} counted continuation)`
                    : ''}
                </p>
                <p data-testid="cycle-cap-digest">
                  Proposal digest: {cycleCap.proposal.proposalDigest}
                </p>
                {cycleCap.review !== null &&
                  cycleCap.review !== undefined &&
                  cycleCap.review.findings !== null &&
                  cycleCap.review.findings.length > 0 && (
                    <div data-testid="cycle-cap-findings">
                      <h6>Findings</h6>
                      <ul>
                        {cycleCap.review.findings.map((finding, index) => (
                          <li key={String(index)} data-testid={`cycle-finding-${String(index)}`}>
                            [{finding.severity}] {finding.message}
                            {finding.evidenceRef === undefined ? '' : ` (${finding.evidenceRef})`}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                {(cycleCap.failedChecks ?? []).length > 0 && (
                  <p data-testid="cycle-cap-failed-checks">
                    Failed checks:{' '}
                    {(cycleCap.failedChecks ?? [])
                      .map((check) => `${check.checkKind} (${check.observedStatus})`)
                      .join(', ')}
                  </p>
                )}
                {(cycleCap.skippedChecks ?? []).length > 0 && (
                  <p data-testid="cycle-cap-skipped-checks">
                    Skipped checks:{' '}
                    {(cycleCap.skippedChecks ?? [])
                      .map((check) => `${check.checkKind} (${check.observedStatus})`)
                      .join(', ')}
                  </p>
                )}
                {cycleCap.review?.limitations !== null &&
                  cycleCap.review?.limitations !== undefined && (
                    <p data-testid="cycle-cap-limitations">
                      Limitations: {cycleCap.review.limitations}
                    </p>
                  )}
                <div className="cycle-cap-controls">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCycleDecision(run, 'continue')}
                    data-testid="cycle-continue-button"
                  >
                    {busy ? 'Working…' : 'Approve bounded continuation (+1 cycle)'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCycleDecision(run, 'reject')}
                    data-testid="cycle-reject-button"
                  >
                    {busy ? 'Working…' : 'Reject proposal'}
                  </button>
                  <label htmlFor="cycle-consent" className="cycle-consent">
                    <input
                      id="cycle-consent"
                      type="checkbox"
                      checked={consentMatchesCurrent}
                      onChange={(event) =>
                        setCycleConsentKey(event.target.checked ? currentCapKey : null)
                      }
                      data-testid="cycle-consent-checkbox"
                    />{' '}
                    I explicitly consent to accept the unresolved outcome (no verified-review
                    provenance is conferred; the findings are not marked resolved)
                  </label>
                  <button
                    type="button"
                    disabled={busy || !consentMatchesCurrent}
                    onClick={() => void handleCycleDecision(run, 'accept-unresolved')}
                    data-testid="cycle-accept-unresolved-button"
                  >
                    {busy ? 'Working…' : 'Accept unresolved outcome'}
                  </button>
                </div>
              </div>
            )}

          {/* State-specific controls. */}
          <div className="run-controls">
            {(run.state === 'draft' || run.state === 'planning') && (
              <>
                <label htmlFor="run-local-only" className="run-local-only">
                  <input
                    id="run-local-only"
                    type="checkbox"
                    checked={localOnly}
                    onChange={(event) => setLocalOnly(event.target.checked)}
                    data-testid="run-local-only"
                  />{' '}
                  Local only (operator-confirmed local model required)
                </label>
                {/* draft -> first plan; planning -> REPLAN (the rejection
                    flow returns the run to `planning`; the same endpoint
                    re-runs the planner from there). */}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handlePlan(run)}
                  data-testid="start-planning"
                >
                  {busy ? 'Planning…' : run.state === 'draft' ? 'Start planning' : 'Replan'}
                </button>
              </>
            )}

            {run.state === 'awaiting_plan_approval' && revision !== null && (
              <div className="decision-controls">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDecision(run, 'approve')}
                  data-testid="approve-plan"
                >
                  {busy ? 'Working…' : 'Approve plan'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDecision(run, 'reject')}
                  data-testid="reject-plan"
                >
                  {busy ? 'Working…' : 'Reject (replan)'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDecision(run, 'reject-terminate')}
                  data-testid="reject-terminate-plan"
                >
                  {busy ? 'Working…' : 'Reject & terminate'}
                </button>
              </div>
            )}

            {openQuestion !== null && run.state !== 'awaiting_answer' && (
              <div data-testid="open-question-readonly">
                <p className="open-question" data-testid="open-question">
                  {openQuestion.question}
                </p>
              </div>
            )}
            {detail?.nextAction?.kind === 'release-approved-step' && (
              <div className="decision-controls">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleProceed()}
                  data-testid="proceed-approved-plan"
                >
                  Proceed — run approved plan
                </button>
              </div>
            )}

            {detail?.nextAction?.kind === 'resume-worker-step' && (
              <div className="decision-controls">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleResumeWorkerStep()}
                  data-testid="resume-worker-step"
                >
                  Resume worker step
                </button>
              </div>
            )}

            {run.state === 'awaiting_answer' && openQuestion !== null && (
              <div className="question-controls" data-testid="question-controls">
                <p className="open-question" data-testid="open-question">
                  {openQuestion.question}
                </p>
                <label htmlFor="run-answer">Answer</label>
                <input
                  id="run-answer"
                  type="text"
                  value={answerText}
                  onChange={(event) => {
                    setAnswerText(event.target.value);
                    reportDraft(newGoal, `${run.id}:${openQuestion.id}`, event.target.value);
                  }}
                  data-testid="run-answer"
                />
                <button
                  type="button"
                  disabled={busy || answerText.trim() === ''}
                  onClick={() => void handleAnswer(run, openQuestion.id)}
                  data-testid="answer-question"
                >
                  {busy ? 'Working…' : 'Answer'}
                </button>
              </div>
            )}

            {detailMatches &&
              (run.state === 'reviewing' ||
                run.state === 'awaiting_acceptance' ||
                run.state === 'paused') && (
                <ReviewSurface
                  runId={run.id}
                  pinnedVersion={run.stateVersion}
                  onRefreshPin={async () => {
                    await loadDetail(run.id);
                  }}
                  busy={busy}
                  onAcceptAnalysis={handleAcceptAnalysis}
                  onRejectProposal={handleRejectProposal}
                  onRerunReview={handleRerunReview}
                />
              )}
            {run.state === 'paused' && detail?.cycleCapPause !== true && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleResume(run)}
                data-testid="resume-run"
              >
                {busy ? 'Working…' : 'Resume'}
              </button>
            )}

            {!TERMINAL_STATES.includes(run.state) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancel(run)}
                data-testid="cancel-run"
              >
                {busy ? 'Working…' : 'Cancel run'}
              </button>
            )}

            {TERMINAL_STATES.includes(run.state) && (
              <span className="empty-hint" data-testid="run-terminal">
                This run is {stateLabel(run.state).toLowerCase()} — retries start a new run.
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
