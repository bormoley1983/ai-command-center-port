/**
 * Run store (F3 durable run state).
 *
 * Technical specification: "Keep card and run identities separate so
 * retries preserve prior outcomes"; "Write state and events together";
 * "Record the resume state and reason for each blocker"; the Plan
 * revision / Decision / Event record contracts ("Run and provider
 * contracts"). This module is the only database surface for runs,
 * plan revisions, blocked questions and decisions:
 *
 * - createRun / transitionRun / savePlanRevision / freezePlanRevision /
 *   addQuestion / answerQuestion / recordDecision write their row AND
 *   their event in ONE transaction (the F2 card-store pattern).
 * - transitionRun enforces the lifecycle transition table
 *   (runs/lifecycle.ts) AND the expected state version (typed 409 on
 *   stale — "approvals for old revisions do not start extra work",
 *   M0-03). Entering `paused` requires the resume state; leaving a
 *   blocker clears the recorded resume fields (the columns mirror the
 *   CURRENT blocker; the events keep the history).
 * - recordDecision checks the expected RUN version before recording
 *   (spec: "Decision ... expected run version"), binds command grants
 *   (executable, arguments, working directory identity, effective
 *   policy) and records the decision with an explicit outcome.
 * - Plan revisions are numbered per run (max+1), pinned to
 *   PLAN_SCHEMA_VERSION (U3 explicit versioning) and FREEZABLE: an
 *   approved revision is frozen and never edited (the store offers no
 *   edit path at all — a new revision supersedes).
 * - Events are run-scoped (`events.run_id`, migration v6); board
 *   events keep run_id NULL and the global seq remains the cursor
 *   basis for both streams.
 *
 * Idempotency is layered ON TOP by the route/service layer
 * (runIdempotent) — the store itself is the plain mutation, the same
 * split as the F2 board store.
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import { cardNotFoundError, projectNotFoundError } from '../board/errors.js';
import type { ResolvedCommandDisplay } from '../commands/gate.js';
import {
  PLAN_SCHEMA_VERSION,
  type PlannedCommand,
  type PlanRevisionInput,
  type WritePlanStep,
} from './plan-schema.js';
import {
  canRunTransition,
  isBlockerRunState,
  isRunState,
  isTerminalRunState,
  type RunState,
} from './lifecycle.js';
import { resolveOpenFlowIssues } from '../review/flow-issues.js';
import {
  invalidDecisionError,
  invalidRunInputError,
  invalidRunStateError,
  missingResumeStateError,
  invalidRunTransitionError,
  planRevisionConflictError,
  planRevisionNotFoundError,
  questionNotFoundError,
  questionStateConflictError,
  runNotFoundError,
  staleRunVersionError,
} from './errors.js';

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface RunRecord {
  id: number;
  cardId: number;
  projectId: number;
  goal: string;
  state: RunState;
  stateVersion: number;
  resumeState: RunState | null;
  resumeReason: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The durable COUNTED continuation budget (F5-2, ADR 0008): each
   * explicit `continue` cycle decision adds one unit; the effective
   * review-cycle budget is REVIEW_CYCLE_LIMIT + this counter. Durable
   * (migration v18) — visible in run history after restart.
   */
  cycleExtension: number;
}

export interface PlanRevisionRecord {
  id: number;
  runId: number;
  revision: number;
  schemaVersion: number;
  goal: string;
  steps: WritePlanStep[];
  roleAssignments: PlanRevisionInput['roleAssignments'];
  readScope: string[];
  commands: PlannedCommand[];
  createdAt: string;
  frozen: boolean;
  frozenAt: string | null;
}

export const QUESTION_STATES = ['open', 'answered', 'superseded'] as const;
export type QuestionState = (typeof QUESTION_STATES)[number];

export interface QuestionRecord {
  id: number;
  runId: number;
  planRevisionId: number;
  question: string;
  askedAt: string;
  answeredAt: string | null;
  answer: string | null;
  state: QuestionState;
}

export const DECISION_KINDS = ['plan', 'command', 'question', 'acceptance', 'cycle'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export const DECISION_OUTCOMES = ['recorded', 'denied', 'expired', 'superseded'] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export interface DecisionRecord {
  id: string;
  runId: number;
  actor: string;
  kind: DecisionKind;
  decision: string;
  targetPlanRevision: number | null;
  targetDigest: string | null;
  expectedRunVersion: number;
  reason: string | null;
  createdAt: string;
  outcome: DecisionOutcome;
  /** Command-grant bindings (spec: grants bind executable, arguments, working directory identity and effective policy). */
  executable: string | null;
  arguments: string[] | null;
  workingDirectory: string | null;
  effectivePolicy: string | null;
  /**
   * The planned command a command grant binds (F4 review #2, P1) —
   * null for decisions that are not command grants.
   */
  commandId: string | null;
}

export interface RunDeps {
  /** Who performs the mutation (recorded on the event / decision). */
  actor: string;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface RunRow {
  id: number;
  cardId: number;
  projectId: number;
  goal: string;
  state: string;
  stateVersion: number;
  resumeState: string | null;
  resumeReason: string | null;
  createdAt: string;
  updatedAt: string;
  cycleExtension: number;
}

const RUN_SELECT = `
  SELECT id, card_id AS cardId, project_id AS projectId, goal, state,
         state_version AS stateVersion, resume_state AS resumeState,
         resume_reason AS resumeReason, created_at AS createdAt,
         updated_at AS updatedAt, cycle_extension AS cycleExtension
  FROM runs
`;

interface PlanRevisionRow {
  id: number;
  runId: number;
  revision: number;
  schemaVersion: number;
  goal: string;
  stepsJson: string;
  roleAssignmentsJson: string;
  readScopeJson: string;
  commandsJson: string;
  createdAt: string;
  frozen: number;
  frozenAt: string | null;
}

const PLAN_REVISION_SELECT = `
  SELECT id, run_id AS runId, revision, schema_version AS schemaVersion,
         goal, steps_json AS stepsJson,
         role_assignments_json AS roleAssignmentsJson,
         read_scope_json AS readScopeJson, commands_json AS commandsJson,
         created_at AS createdAt, frozen, frozen_at AS frozenAt
  FROM plan_revisions
`;

interface QuestionRow {
  id: number;
  runId: number;
  planRevisionId: number;
  question: string;
  askedAt: string;
  answeredAt: string | null;
  answer: string | null;
  state: string;
}

const QUESTION_SELECT = `
  SELECT id, run_id AS runId, plan_revision_id AS planRevisionId,
         question, asked_at AS askedAt, answered_at AS answeredAt,
         answer, state
  FROM run_questions
`;

interface DecisionRow {
  id: string;
  runId: number;
  actor: string;
  kind: string;
  decision: string;
  targetPlanRevision: number | null;
  targetDigest: string | null;
  expectedRunVersion: number;
  reason: string | null;
  createdAt: string;
  outcome: string;
  executable: string | null;
  argumentsJson: string | null;
  workingDirectory: string | null;
  effectivePolicy: string | null;
  commandId: string | null;
}

const DECISION_SELECT = `
  SELECT id, run_id AS runId, actor, kind, decision,
         target_plan_revision AS targetPlanRevision,
         target_digest AS targetDigest,
         expected_run_version AS expectedRunVersion, reason,
         created_at AS createdAt, outcome, executable,
         arguments_json AS argumentsJson,
         working_directory AS workingDirectory,
         effective_policy AS effectivePolicy,
         command_id AS commandId
  FROM run_decisions
`;

function rowToRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    cardId: row.cardId,
    projectId: row.projectId,
    goal: row.goal,
    state: row.state as RunState,
    stateVersion: row.stateVersion,
    resumeState: row.resumeState === null ? null : (row.resumeState as RunState),
    resumeReason: row.resumeReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cycleExtension: row.cycleExtension,
  };
}

function rowToPlanRevision(row: PlanRevisionRow): PlanRevisionRecord {
  return {
    id: row.id,
    runId: row.runId,
    revision: row.revision,
    schemaVersion: row.schemaVersion,
    goal: row.goal,
    steps: JSON.parse(row.stepsJson) as WritePlanStep[],
    roleAssignments: JSON.parse(row.roleAssignmentsJson) as PlanRevisionInput['roleAssignments'],
    readScope: JSON.parse(row.readScopeJson) as string[],
    commands: JSON.parse(row.commandsJson) as PlannedCommand[],
    createdAt: row.createdAt,
    frozen: row.frozen === 1,
    frozenAt: row.frozenAt,
  };
}

function rowToQuestion(row: QuestionRow): QuestionRecord {
  return {
    id: row.id,
    runId: row.runId,
    planRevisionId: row.planRevisionId,
    question: row.question,
    askedAt: row.askedAt,
    answeredAt: row.answeredAt,
    answer: row.answer,
    state: row.state as QuestionState,
  };
}

function rowToDecision(row: DecisionRow): DecisionRecord {
  return {
    id: row.id,
    runId: row.runId,
    actor: row.actor,
    kind: row.kind as DecisionKind,
    decision: row.decision,
    targetPlanRevision: row.targetPlanRevision,
    targetDigest: row.targetDigest,
    expectedRunVersion: row.expectedRunVersion,
    reason: row.reason,
    createdAt: row.createdAt,
    outcome: row.outcome as DecisionOutcome,
    executable: row.executable,
    arguments: row.argumentsJson === null ? null : (JSON.parse(row.argumentsJson) as string[]),
    workingDirectory: row.workingDirectory,
    effectivePolicy: row.effectivePolicy,
    commandId: row.commandId,
  };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export interface CreateRunInput {
  cardId: number;
  projectId: number;
  goal: string;
}

/**
 * Create a run for a card in an existing project (state 'draft').
 * The run row and its `run.created` event are written in one
 * transaction. Throws RunError/BoardError (400 empty goal, 404 unknown
 * card/project).
 */
export function createRun(app: AppDatabase, input: CreateRunInput, deps: RunDeps): RunRecord {
  const goal = input.goal.trim();
  if (goal === '') {
    throw invalidRunInputError('goal must not be empty');
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const card = app
      .statement<{ id: number }>('SELECT id FROM cards WHERE id = ?')
      .get(input.cardId);
    if (card === undefined) {
      throw cardNotFoundError(input.cardId);
    }
    const project = app
      .statement<{ id: number }>('SELECT id FROM projects WHERE id = ?')
      .get(input.projectId);
    if (project === undefined) {
      throw projectNotFoundError(input.projectId);
    }
    const result = app
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at)
         VALUES (?, ?, ?, 'draft', 1, ?, ?)`,
      )
      .run(input.cardId, input.projectId, goal, now, now);
    const runId = Number(result.lastInsertRowid);
    appendEvent(
      app,
      {
        type: 'run.created',
        actor: deps.actor,
        runId,
        payload: {
          runId,
          cardId: input.cardId,
          projectId: input.projectId,
          goal,
          state: 'draft',
        },
      },
      { now: deps.now },
    );
    return {
      id: runId,
      cardId: input.cardId,
      projectId: input.projectId,
      goal,
      state: 'draft' as const,
      stateVersion: 1,
      resumeState: null,
      resumeReason: null,
      createdAt: now,
      updatedAt: now,
      cycleExtension: 0,
    };
  });
}

/** One run by id, or undefined. */
export function getRun(app: AppDatabase, runId: number): RunRecord | undefined {
  const row = app.statement<RunRow>(`${RUN_SELECT} WHERE id = ?`).get(runId);
  return row === undefined ? undefined : rowToRun(row);
}

/** All runs of a card (retry history — "retries preserve prior outcomes"). */
export function listRunsForCard(app: AppDatabase, cardId: number): RunRecord[] {
  const rows = app.statement<RunRow>(`${RUN_SELECT} WHERE card_id = ? ORDER BY id`).all(cardId);
  return rows.map(rowToRun);
}

/**
 * The reason a run entered `failed` (F3 review P3, gap 12): the reason
 * recorded on the run's `run.transitioned` event for the `failed`
 * transition — the provider failure message. It is PERSISTED with the
 * event, so reopening a failed run recovers the actionable reason
 * (it must not live only in component state, which a reselect or a
 * remount would drop). `failed` is terminal, so at most one such event
 * exists; the scan is defensive. Returns null when the run never
 * failed (or the event carried no reason).
 */
export function getRunFailureReason(app: AppDatabase, runId: number): string | null {
  const rows = app
    .statement<{ payload: string }>(
      `SELECT payload FROM events WHERE run_id = ? AND type = 'run.transitioned' ORDER BY seq`,
    )
    .all(runId);
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { to?: unknown; reason?: unknown };
    if (payload.to === 'failed' && typeof payload.reason === 'string') {
      return payload.reason;
    }
  }
  return null;
}

export interface TransitionRunInput {
  to: RunState;
  /** The state version the caller read; a mismatch is a typed 409. */
  expectedStateVersion: number;
  /** Required when entering `paused` (and allowed for blockers). */
  resumeState?: RunState;
  resumeReason?: string;
  /** Recorded on the event (trigger/decision reference). */
  reason?: string;
}

/**
 * Transition a run's lifecycle state: enforce the transition table
 * (runs/lifecycle.ts), the expected state version (typed 409), the
 * paused resume-state requirement, bump the version and write the
 * `run.transitioned` event — all in one transaction.
 */
export function transitionRun(
  app: AppDatabase,
  runId: number,
  input: TransitionRunInput,
  deps: RunDeps,
): RunRecord {
  if (!isRunState(input.to)) {
    throw invalidRunStateError(input.to);
  }
  if (input.to === 'paused' && input.resumeState === undefined) {
    throw missingResumeStateError('paused');
  }
  if (input.resumeState !== undefined && !isRunState(input.resumeState)) {
    throw invalidRunInputError(`unknown resume state: ${input.resumeState}`);
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const row = app.statement<RunRow>(`${RUN_SELECT} WHERE id = ?`).get(runId);
    if (row === undefined) {
      throw runNotFoundError(runId);
    }
    if (input.expectedStateVersion !== row.stateVersion) {
      throw staleRunVersionError(input.expectedStateVersion, row.stateVersion);
    }
    const from = row.state as RunState;
    const context = { resumeState: row.resumeState as RunState | null };
    if (!canRunTransition(from, input.to, context)) {
      throw invalidRunTransitionError(from, input.to);
    }
    const nextVersion = row.stateVersion + 1;
    // The resume columns mirror the CURRENT blocker: entering a blocker
    // records them, leaving one clears them (events keep the history).
    const enteringBlocker = isBlockerRunState(input.to);
    const nextResumeState = enteringBlocker
      ? (input.resumeState ?? (from === 'paused' ? context.resumeState : null))
      : null;
    const nextResumeReason = enteringBlocker ? (input.resumeReason ?? null) : null;

    const updated = app
      .statement(
        `UPDATE runs
         SET state = ?, state_version = ?, resume_state = ?, resume_reason = ?, updated_at = ?
         WHERE id = ? AND state_version = ?`,
      )
      .run(input.to, nextVersion, nextResumeState, nextResumeReason, now, runId, row.stateVersion);
    if (Number(updated.changes) !== 1) {
      // Re-check failed under the write lock — a logic bug; fail loudly.
      throw staleRunVersionError(input.expectedStateVersion, row.stateVersion);
    }

    appendEvent(
      app,
      {
        type: 'run.transitioned',
        actor: deps.actor,
        runId,
        payload: {
          runId,
          from,
          to: input.to,
          stateVersion: nextVersion,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(nextResumeState === null ? {} : { resumeState: nextResumeState }),
          ...(nextResumeReason === null ? {} : { resumeReason: nextResumeReason }),
        },
      },
      { now: deps.now },
    );

    // F5-2 (D7): a run entering a TERMINAL state resolves its open flow
    // issues (extended cycles / outage records) in the SAME transaction —
    // no terminal run keeps a stale open issue, whatever path reached the
    // terminal state (cap rejection, consent acceptance, cancellation,
    // failure). The resolution text records the terminal state.
    if (isTerminalRunState(input.to)) {
      // P03: free the worker slot atomically on ANY terminal
      // transition — reserved worker-step reservations settle and
      // outstanding held/pending releases supersede, so cancellation
      // (before or after Proceed, while awaiting approval) can never
      // leak project capacity or leave an orphaned release.
      app
        .statement(
          "UPDATE worker_step_reservations SET state = 'settled' WHERE run_id = ? AND state = 'reserved'",
        )
        .run(runId);
      app
        .statement(
          "UPDATE execution_releases SET state = 'superseded' WHERE run_id = ? AND state IN ('held', 'pending')",
        )
        .run(runId);
      resolveOpenFlowIssues(app, runId, `run ${input.to}`, {
        actor: deps.actor,
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
    }

    return {
      ...rowToRun(row),
      state: input.to,
      stateVersion: nextVersion,
      resumeState: nextResumeState,
      resumeReason: nextResumeReason,
      updatedAt: now,
    };
  });
}

// ---------------------------------------------------------------------------
// Plan revisions
// ---------------------------------------------------------------------------

export interface SavePlanRevisionInput {
  runId: number;
  plan: PlanRevisionInput;
}

/**
 * Persist a new plan revision for a run (numbered max+1, pinned to
 * PLAN_SCHEMA_VERSION, unfrozen). The revision row and its
 * `plan.revision-submitted` event are written in one transaction.
 * Frozen revisions are never edited — a new revision supersedes
 * ("Freeze an approved revision").
 */
export function savePlanRevision(
  app: AppDatabase,
  input: SavePlanRevisionInput,
  deps: RunDeps,
): PlanRevisionRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const run = app.statement<{ id: number }>('SELECT id FROM runs WHERE id = ?').get(input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    const nextRow = app
      .statement<{ maxRevision: number | null }>(
        'SELECT MAX(revision) AS maxRevision FROM plan_revisions WHERE run_id = ?',
      )
      .get(input.runId);
    const revision = (nextRow?.maxRevision ?? 0) + 1;
    const result = app
      .statement(
        `INSERT INTO plan_revisions
           (run_id, revision, schema_version, goal, steps_json,
            role_assignments_json, read_scope_json, commands_json, created_at, frozen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        input.runId,
        revision,
        PLAN_SCHEMA_VERSION,
        input.plan.goal,
        JSON.stringify(input.plan.steps),
        JSON.stringify(input.plan.roleAssignments),
        JSON.stringify(input.plan.readScope),
        JSON.stringify(input.plan.commands),
        now,
      );
    const revisionId = Number(result.lastInsertRowid);
    appendEvent(
      app,
      {
        type: 'plan.revision-submitted',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          runId: input.runId,
          revision,
          schemaVersion: PLAN_SCHEMA_VERSION,
          goal: input.plan.goal,
          stepCount: input.plan.steps.length,
          commandCount: input.plan.commands.length,
        },
      },
      { now: deps.now },
    );
    return {
      id: revisionId,
      runId: input.runId,
      revision,
      schemaVersion: PLAN_SCHEMA_VERSION,
      goal: input.plan.goal,
      steps: input.plan.steps,
      roleAssignments: input.plan.roleAssignments,
      readScope: input.plan.readScope,
      commands: input.plan.commands,
      createdAt: now,
      frozen: false,
      frozenAt: null,
    };
  });
}

/** One plan revision (run + revision), or undefined. */
export function getPlanRevision(
  app: AppDatabase,
  runId: number,
  revision: number,
): PlanRevisionRecord | undefined {
  const row = app
    .statement<PlanRevisionRow>(`${PLAN_REVISION_SELECT} WHERE run_id = ? AND revision = ?`)
    .get(runId, revision);
  return row === undefined ? undefined : rowToPlanRevision(row);
}

/** All plan revisions of a run, in revision order. */
export function listPlanRevisions(app: AppDatabase, runId: number): PlanRevisionRecord[] {
  const rows = app
    .statement<PlanRevisionRow>(`${PLAN_REVISION_SELECT} WHERE run_id = ? ORDER BY revision`)
    .all(runId);
  return rows.map(rowToPlanRevision);
}

/**
 * Freeze an approved revision (idempotent: re-freezing keeps the
 * original frozen_at and writes no second event). The freeze and its
 * `plan.revision-frozen` event are written in one transaction.
 */
export function freezePlanRevision(
  app: AppDatabase,
  runId: number,
  revision: number,
  deps: RunDeps,
): PlanRevisionRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const row = app
      .statement<PlanRevisionRow>(`${PLAN_REVISION_SELECT} WHERE run_id = ? AND revision = ?`)
      .get(runId, revision);
    if (row === undefined) {
      throw planRevisionNotFoundError(runId, revision);
    }
    if (row.frozen === 1) {
      return rowToPlanRevision(row);
    }
    app
      .statement('UPDATE plan_revisions SET frozen = 1, frozen_at = ? WHERE id = ?')
      .run(now, row.id);
    appendEvent(
      app,
      {
        type: 'plan.revision-frozen',
        actor: deps.actor,
        runId,
        payload: { runId, revision, frozenAt: now },
      },
      { now: deps.now },
    );
    return { ...rowToPlanRevision(row), frozen: true, frozenAt: now };
  });
}

// ---------------------------------------------------------------------------
// Blocked questions
// ---------------------------------------------------------------------------

export interface AddQuestionInput {
  runId: number;
  planRevisionId: number;
  question: string;
}

/**
 * Ask a blocking question against a plan revision of the run. The
 * question row and its `question.asked` event are written in one
 * transaction.
 */
export function addQuestion(
  app: AppDatabase,
  input: AddQuestionInput,
  deps: RunDeps,
): QuestionRecord {
  const question = input.question.trim();
  if (question === '') {
    throw invalidRunInputError('question must not be empty');
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const run = app.statement<{ id: number }>('SELECT id FROM runs WHERE id = ?').get(input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    const revision = app
      .statement<{ id: number; run_id: number }>(
        'SELECT id, run_id FROM plan_revisions WHERE id = ?',
      )
      .get(input.planRevisionId);
    if (revision?.run_id !== input.runId) {
      throw planRevisionConflictError(
        `Plan revision ${String(input.planRevisionId)} does not belong to run ${String(input.runId)}.`,
      );
    }
    const result = app
      .statement(
        `INSERT INTO run_questions (run_id, plan_revision_id, question, asked_at, state)
         VALUES (?, ?, ?, ?, 'open')`,
      )
      .run(input.runId, input.planRevisionId, question, now);
    const questionId = Number(result.lastInsertRowid);
    appendEvent(
      app,
      {
        type: 'question.asked',
        actor: deps.actor,
        runId: input.runId,
        payload: { runId: input.runId, questionId, planRevisionId: input.planRevisionId },
      },
      { now: deps.now },
    );
    return {
      id: questionId,
      runId: input.runId,
      planRevisionId: input.planRevisionId,
      question,
      askedAt: now,
      answeredAt: null,
      answer: null,
      state: 'open' as const,
    };
  });
}

/**
 * Answer an open question (once-only: an answered question conflicts
 * with a second answer — typed 409). The answer and its
 * `question.answered` event are written in one transaction.
 */
export function answerQuestion(
  app: AppDatabase,
  questionId: number,
  input: { answer: string },
  deps: RunDeps,
): QuestionRecord {
  const answer = input.answer.trim();
  if (answer === '') {
    throw invalidRunInputError('answer must not be empty');
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const row = app.statement<QuestionRow>(`${QUESTION_SELECT} WHERE id = ?`).get(questionId);
    if (row === undefined) {
      throw questionNotFoundError(questionId);
    }
    if (row.state !== 'open') {
      throw questionStateConflictError(
        `Question ${String(questionId)} is already ${row.state}; answering again is not allowed.`,
      );
    }
    app
      .statement(
        "UPDATE run_questions SET answered_at = ?, answer = ?, state = 'answered' WHERE id = ?",
      )
      .run(now, answer, questionId);
    appendEvent(
      app,
      {
        type: 'question.answered',
        actor: deps.actor,
        runId: row.runId,
        payload: { runId: row.runId, questionId },
      },
      { now: deps.now },
    );
    return { ...rowToQuestion(row), answeredAt: now, answer, state: 'answered' as const };
  });
}

/** All questions of a run, in ask order. */
export function listQuestions(app: AppDatabase, runId: number): QuestionRecord[] {
  const rows = app
    .statement<QuestionRow>(`${QUESTION_SELECT} WHERE run_id = ? ORDER BY id`)
    .all(runId);
  return rows.map(rowToQuestion);
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface CommandGrantBindings {
  /**
   * The planned command the grant authorizes (F4 review #2, P1): a
   * grant binds the EXACT planned command, not just the payload fields
   * — a grant recorded for one command never authorizes a different
   * command, even with identical executable/arguments/working
   * directory/policy.
   */
  commandId: string;
  executable: string;
  arguments: string[];
  /** Working directory identity (relative to the project root at F3). */
  workingDirectory: string;
  effectivePolicy: string;
}

export interface RecordDecisionInput {
  runId: number;
  kind: DecisionKind;
  /** Vocabulary owned by the caller per kind (approve/reject/grant/deny/answer/accept...). */
  decision: string;
  /** The run's state version the decision was made against (typed 409 on stale). */
  expectedRunVersion: number;
  targetPlanRevision?: number;
  targetDigest?: string;
  reason?: string;
  /** Required (and validated) for command grants. */
  grant?: CommandGrantBindings;
}

/**
 * Record a decision (spec Decision record). The expected RUN version
 * is checked BEFORE recording — stale decisions are refused, never
 * applied ("approvals for old revisions do not start extra work",
 * M0-03). Command grants must bind executable, arguments, working
 * directory identity and effective policy. The decision row and its
 * `decision.recorded` event are written in one transaction.
 */
export function recordDecision(
  app: AppDatabase,
  input: RecordDecisionInput,
  deps: RunDeps,
): DecisionRecord {
  if (input.decision.trim() === '') {
    throw invalidDecisionError('decision must not be empty');
  }
  if (input.kind === 'command' && input.decision === 'grant') {
    const grant = input.grant;
    if (
      grant === undefined ||
      grant.commandId.trim() === '' ||
      grant.executable.trim() === '' ||
      grant.workingDirectory.trim() === '' ||
      grant.effectivePolicy.trim() === ''
    ) {
      throw invalidDecisionError(
        'command grants must bind the planned command (commandId), executable, arguments, ' +
          'working directory identity and effective policy',
      );
    }
    // F4 review #2 (P1): a grant must also bind the APPROVED plan
    // revision it authorizes — a grant recorded against an older
    // revision is stale and never authorizes a launch on a newer
    // approved revision.
    if (input.targetPlanRevision === undefined) {
      throw invalidDecisionError(
        'command grants must bind the approved plan revision they authorize (targetPlanRevision)',
      );
    }
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const run = app.statement<RunRow>(`${RUN_SELECT} WHERE id = ?`).get(input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    if (input.expectedRunVersion !== run.stateVersion) {
      throw staleRunVersionError(input.expectedRunVersion, run.stateVersion);
    }
    if (input.targetPlanRevision !== undefined) {
      const revision = app
        .statement<{ run_id: number }>(
          'SELECT run_id FROM plan_revisions WHERE run_id = ? AND revision = ?',
        )
        .get(input.runId, input.targetPlanRevision);
      if (revision === undefined) {
        throw invalidDecisionError(
          `target plan revision ${String(input.targetPlanRevision)} does not belong to run ${String(input.runId)}`,
        );
      }
    }
    const decisionId = randomUUID();
    app
      .statement(
        `INSERT INTO run_decisions
           (id, run_id, actor, kind, decision, target_plan_revision, target_digest,
            expected_run_version, reason, created_at, outcome,
            executable, arguments_json, working_directory, effective_policy, command_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?, ?)`,
      )
      .run(
        decisionId,
        input.runId,
        deps.actor,
        input.kind,
        input.decision,
        input.targetPlanRevision ?? null,
        input.targetDigest ?? null,
        input.expectedRunVersion,
        input.reason ?? null,
        now,
        input.grant?.executable ?? null,
        input.grant === undefined ? null : JSON.stringify(input.grant.arguments),
        input.grant?.workingDirectory ?? null,
        input.grant?.effectivePolicy ?? null,
        input.grant?.commandId ?? null,
      );
    appendEvent(
      app,
      {
        type: 'decision.recorded',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          runId: input.runId,
          decisionId,
          kind: input.kind,
          decision: input.decision,
          expectedRunVersion: input.expectedRunVersion,
          ...(input.targetPlanRevision === undefined
            ? {}
            : { targetPlanRevision: input.targetPlanRevision }),
        },
      },
      { now: deps.now },
    );
    return {
      id: decisionId,
      runId: input.runId,
      actor: deps.actor,
      kind: input.kind,
      decision: input.decision,
      targetPlanRevision: input.targetPlanRevision ?? null,
      targetDigest: input.targetDigest ?? null,
      expectedRunVersion: input.expectedRunVersion,
      reason: input.reason ?? null,
      createdAt: now,
      outcome: 'recorded' as const,
      executable: input.grant?.executable ?? null,
      arguments: input.grant === undefined ? null : [...input.grant.arguments],
      workingDirectory: input.grant?.workingDirectory ?? null,
      effectivePolicy: input.grant?.effectivePolicy ?? null,
      commandId: input.grant?.commandId ?? null,
    };
  });
}

/** All decisions of a run, in record order. */
export function listDecisions(app: AppDatabase, runId: number): DecisionRecord[] {
  const rows = app
    .statement<DecisionRow>(`${DECISION_SELECT} WHERE run_id = ? ORDER BY created_at, id`)
    .all(runId);
  return rows.map(rowToDecision);
}

/**
 * Supersede a decision (explicit outcome — spec: "Denial, expiry and
 * supersession are explicit outcomes"). Only `recorded` decisions can
 * be superseded; the update and its event share one transaction.
 */
export function supersedeDecision(
  app: AppDatabase,
  decisionId: string,
  deps: RunDeps,
): DecisionRecord {
  return withWriteTransaction(app, () => {
    const row = app.statement<DecisionRow>(`${DECISION_SELECT} WHERE id = ?`).get(decisionId);
    if (row === undefined) {
      throw invalidDecisionError(`decision ${decisionId} not found`);
    }
    if (row.outcome !== 'recorded') {
      throw invalidDecisionError(
        `decision ${decisionId} outcome is ${row.outcome}; only recorded decisions can be superseded`,
      );
    }
    app.statement("UPDATE run_decisions SET outcome = 'superseded' WHERE id = ?").run(decisionId);
    appendEvent(
      app,
      {
        type: 'decision.recorded',
        actor: deps.actor,
        runId: row.runId,
        payload: { runId: row.runId, decisionId, superseded: true },
      },
      { now: deps.now },
    );
    return { ...rowToDecision(row), outcome: 'superseded' as const };
  });
}

// ---------------------------------------------------------------------------
// Command approvals (F4.7a Gap 2 — the pending command display)
// ---------------------------------------------------------------------------

/**
 * The command-approval status vocabulary (mirrors the migration v12 CHECK
 * constraint). `pending` is the initial status; the others are explicit
 * resolutions (spec: "Denial, expiry and supersession are explicit
 * outcomes").
 */
export const COMMAND_APPROVAL_STATUSES = ['pending', 'granted', 'denied', 'superseded'] as const;
export type CommandApprovalStatus = (typeof COMMAND_APPROVAL_STATUSES)[number];
/** Every status except the initial `pending` (a resolution). */
export type CommandApprovalResolution = Exclude<CommandApprovalStatus, 'pending'>;

export interface CommandApprovalRecord {
  id: number;
  runId: number;
  /** The planned command awaiting approval. */
  commandId: string;
  status: CommandApprovalStatus;
  /**
   * The RESOLVED display snapshotted at request time (executable /
   * arguments / working directory / purpose / containment + the
   * containmentStatus probed then). The UI renders THIS — not a
   * re-resolution — so what the operator approves is what was resolved.
   */
  display: ResolvedCommandDisplay;
  requestedAt: string;
  /** Set when the approval leaves `pending`; NULL while pending. */
  resolvedAt: string | null;
  /**
   * The plan revision NUMBER (run_plan_revisions.revision) this approval
   * was requested for (migration v13, F4 review finding #4). The worker
   * loop scopes its "already resolved" set to the CURRENT frozen revision
   * so a revised plan that reuses a command id is never suppressed by an
   * older revision's decision. NULL only for rows recorded before v13.
   */
  targetPlanRevision: number | null;
  /**
   * The SPECIFIC grant decision (run_decisions.id, a UUID) that resolved
   * this approval to 'granted' (migration v14, Codex P2). The pending-
   * execution exclusion matches the single-use claim to THIS decision only,
   * so a stale claim on an earlier FAILED grant in the same revision can
   * never hide this (fresh) approval's Execute control. NULL for
   * pending/denied/superseded approvals and rows recorded before v14.
   */
  grantedDecisionId: string | null;
}

interface CommandApprovalRow {
  id: number;
  runId: number;
  commandId: string;
  status: string;
  displayJson: string;
  requestedAt: string;
  resolvedAt: string | null;
  targetPlanRevision: number | null;
  grantedDecisionId: string | null;
}

const COMMAND_APPROVAL_SELECT = `
  SELECT id, run_id AS runId, command_id AS commandId, status,
         display_json AS displayJson,
         requested_at AS requestedAt, resolved_at AS resolvedAt,
         target_plan_revision AS targetPlanRevision,
         granted_decision_id AS grantedDecisionId
  FROM command_approvals
`;

const ACTIVE_COMMAND_APPROVAL_SELECT = `${COMMAND_APPROVAL_SELECT} WHERE run_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`;

function rowToCommandApproval(row: CommandApprovalRow): CommandApprovalRecord {
  return {
    id: row.id,
    runId: row.runId,
    commandId: row.commandId,
    // The migration v12 CHECK constraint keeps the vocabulary closed.
    status: row.status as CommandApprovalStatus,
    display: JSON.parse(row.displayJson) as ResolvedCommandDisplay,
    requestedAt: row.requestedAt,
    resolvedAt: row.resolvedAt,
    targetPlanRevision: row.targetPlanRevision,
    grantedDecisionId: row.grantedDecisionId,
  };
}

export interface RecordCommandApprovalInput {
  runId: number;
  commandId: string;
  display: ResolvedCommandDisplay;
  /**
   * The plan revision NUMBER this approval is requested for (migration
   * v13). The worker loop passes the CURRENT frozen revision so the
   * approval is revision-scoped; a revised plan that reuses the command
   * id gets a FRESH approval instead of inheriting an older revision's
   * decision (F4 review finding #4). Optional for backwards compatibility
   * with pre-v13 callers; NULL means "not revision-scoped".
   */
  targetPlanRevision?: number;
  /** Originating worker-resume ledger key (migration v75), when
   *  this approval was created by a resume-step prompt. */
  resumeStepKey?: string;
}

/**
 * Record a PENDING command approval (F4.7a Gap 2): persist the resolved
 * display at request time so the run detail can show WHICH command is
 * awaiting approval and WHAT the operator must see to decide it. A run
 * waits for at most ONE command at a time (the lifecycle's
 * `awaiting_command_approval` is a single blocker state): an existing
 * pending approval is superseded in the SAME transaction — the same
 * store-enforced invariant pattern as the reservations' single held
 * reservation per project. No event is written (the command-approval
 * vocabulary is not part of the event stream; the row IS the record, and
 * the run transition already carries its event).
 */
export function recordCommandApproval(
  app: AppDatabase,
  input: RecordCommandApprovalInput,
  deps: RunDeps,
): CommandApprovalRecord {
  if (input.commandId.trim() === '') {
    throw invalidRunInputError('command approval requires a commandId');
  }
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const runExists = app
      .statement<{ id: number }>('SELECT id FROM runs WHERE id = ?')
      .get(input.runId);
    if (runExists === undefined) {
      throw runNotFoundError(input.runId);
    }
    // Single-pending invariant: supersede any existing pending approval.
    app
      .statement(
        "UPDATE command_approvals SET status = 'superseded', resolved_at = ? " +
          "WHERE run_id = ? AND status = 'pending'",
      )
      .run(now, input.runId);
    const result = app
      .statement(
        `INSERT INTO command_approvals
           (run_id, command_id, status, display_json, requested_at, resolved_at,
            target_plan_revision, resume_step_key)
         VALUES (?, ?, 'pending', ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.runId,
        input.commandId,
        JSON.stringify(input.display),
        now,
        input.targetPlanRevision ?? null,
        input.resumeStepKey ?? null,
      );
    const row = app
      .statement<CommandApprovalRow>(`${COMMAND_APPROVAL_SELECT} WHERE id = ?`)
      .get(Number(result.lastInsertRowid))!;
    return rowToCommandApproval(row);
  });
}

/**
 * The run's PENDING command approval (at most one — the single-pending
 * invariant), or undefined when none is pending. This is the read the run
 * detail exposes as `pendingCommand` while the run is in
 * `awaiting_command_approval`.
 */
export function getActiveCommandApproval(
  app: AppDatabase,
  runId: number,
): CommandApprovalRecord | undefined {
  const row = app.statement<CommandApprovalRow>(ACTIVE_COMMAND_APPROVAL_SELECT).get(runId);
  return row === undefined ? undefined : rowToCommandApproval(row);
}

/**
 * EVERY command approval recorded for a run, across all statuses, ordered
 * by insertion (`id` is the INTEGER PRIMARY KEY = rowid, so this is a
 * stable insertion order — never a UUID ordering). The worker loop uses
 * this to decide which planned commands are already RESOLVED
 * (granted/denied) and which still need a fresh approval.
 */
export function listCommandApprovals(app: AppDatabase, runId: number): CommandApprovalRecord[] {
  const rows = app
    .statement<CommandApprovalRow>(`${COMMAND_APPROVAL_SELECT} WHERE run_id = ? ORDER BY id`)
    .all(runId);
  return rows.map(rowToCommandApproval);
}

/**
 * Resolve the run's pending command approval to an explicit outcome
 * (granted / denied / superseded), stamping `resolved_at`. Returns the
 * resolved record, or undefined when no approval is pending (a command
 * decision recorded without a prior approval request resolves nothing —
 * best-effort, never an error). Called from the decision path
 * (planner.applyDecision) so the approval record tracks the decision.
 *
 * `grantedDecisionId` (migration v14, Codex P2) is the SPECIFIC grant
 * decision (run_decisions.id) that resolved the approval — the decision
 * path passes it so the pending-execution exclusion can match the single-
 * use claim to THIS grant. A stale claim on an earlier FAILED grant in the
 * same revision then cannot hide this (fresh) approval's Execute control.
 * Omit it (e.g. a denial, or a pre-v14 caller) and the column stays NULL.
 */
export function resolveCommandApproval(
  app: AppDatabase,
  runId: number,
  status: CommandApprovalResolution,
  deps: RunDeps,
  grantedDecisionId?: string,
): CommandApprovalRecord | undefined {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = app.statement<CommandApprovalRow>(ACTIVE_COMMAND_APPROVAL_SELECT).get(runId);
    if (row === undefined) {
      return undefined;
    }
    app
      .statement(
        'UPDATE command_approvals SET status = ?, resolved_at = ?, granted_decision_id = ? WHERE id = ?',
      )
      .run(status, now, grantedDecisionId ?? null, row.id);
    return rowToCommandApproval({
      ...row,
      status,
      resolvedAt: now,
      grantedDecisionId: grantedDecisionId ?? null,
    });
  });
}

/**
 * The run's GRANTED-but-NOT-YET-EXECUTED commands (F4 post-grant Execute
 * surface): command approvals resolved to `granted` whose grant has NOT
 * yet been single-use claimed. Execution claims the grant in the SAME
 * transaction as the operation intent (`command_grant_claims`, PRIMARY
 * KEY decision_id), so a claimed grant IS an executed command — the
 * NOT EXISTS below excludes exactly those.
 *
 * The exclusion matches the claim to the approval's OWN grant decision
 * (`command_approvals.granted_decision_id`, migration v14) — NOT merely
 * "any claimed grant for this command id + revision". That distinction is
 * the Codex P2 fix: after a launch failure or interruption the single-use
 * claim REMAINS, so if the command was approved AGAIN in the SAME revision,
 * a command-id+revision match would let that stale claim hide the fresh
 * approval's Execute control (and the proposal gate would then block the
 * run with no way to recover through execution). Matching the specific
 * granting decision means a stale claim on an earlier failed grant can
 * never suppress a fresh grant's Execute control. (Revision scoping is
 * preserved transitively: each approval's grant decision is bound to the
 * revision it was granted for, and a revised plan reusing a command id
 * gets a fresh approval + a fresh granting decision.)
 *
 * Returned in insertion order (`id` is the INTEGER PRIMARY KEY = rowid,
 * never a UUID ordering); for the on-demand worker loop that is plan
 * order, because approvals are requested walking the frozen plan in
 * order.
 *
 * This read is the UI's list of Execute-able commands; the GATE remains
 * authoritative at execute time (exact-payload grant binding, the current
 * frozen revision, later-denial invalidation, the single-use claim and
 * containment fail-closed). This list deliberately does NOT re-verify
 * any of those: a stale or later-denied grant still appears here and is
 * refused (typed 409) by the gate when the operator actually executes it.
 */
export function listPendingExecutionCommands(
  app: AppDatabase,
  runId: number,
): CommandApprovalRecord[] {
  const rows = app
    .statement<CommandApprovalRow>(
      `${COMMAND_APPROVAL_SELECT} WHERE run_id = ? AND status = 'granted'
         AND NOT EXISTS (
           SELECT 1
             FROM command_grant_claims c
            WHERE c.decision_id = command_approvals.granted_decision_id
         )
       ORDER BY id`,
    )
    .all(runId);
  return rows.map(rowToCommandApproval);
}

/**
 * The planned commands of a frozen revision that are NOT yet "complete"
 * for the proposal gate (F4 review finding #2, P1): a command is
 * complete ONLY when it is DENIED (an approval scoped to THIS revision
 * resolved to 'denied') or EXECUTED with an explicit, non-interrupted
 * recorded resolution (its grant was single-use claimed AND the authorized
 * operation ran to a natural exit — 'completed' + 'observed'). A GRANT
 * ALONE is insufficient — the worker may not assemble a proposal while any
 * planned command is still granted-but-unexecuted, pending, or unapproved.
 *
 * Returns the candidate command ids (in the GIVEN order) that fail the
 * condition. `revisionNumber` is the frozen revision's NUMBER
 * (run_plan_revisions.revision) — the same value command approvals and
 * grant decisions are bound to (command_approvals.target_plan_revision,
 * migration v13; run_decisions.target_plan_revision). Revision-scoping
 * means a revised plan that reuses a command id is never satisfied by an
 * older revision's denial or execution.
 *
 * "Executed" reads the durable audit trail, not a convention: the grant
 * claim (command_grant_claims, PRIMARY KEY decision_id) is created in the
 * SAME transaction as the operation intent, and the claim rechecks the
 * decision's command_id + target_plan_revision — so a claimed grant is
 * always bound to this revision and command. The operation must record an
 * EXPLICIT, NON-INTERRUPTED resolution (Codex P1): status='completed' AND
 * reconciliation_status='observed' — the command RAN and exited naturally,
 * so its outcome (exit code, output) is a definitive recorded result. This
 * deliberately EXCLUDES: a LAUNCH FAILURE (status='failed' — the gate's
 * launch error handler records it when the adapter/spawn throws; the command
 * NEVER RAN) and a TIMEOUT / KILL / OVERFLOW (reconciliation_status=
 * 'terminated' — the process was terminated, not a natural exit; an
 * interruption, not a resolution). Such commands stay INCOMPLETE — the
 * worker cannot advance past them until they are explicitly resolved (a
 * fresh approval + a clean execution, or a denial). 'intent'/'started'
 * (not finished) and 'reconciled' (stale-operation reconciliation) likewise
 * do not count.
 */
export function listIncompleteRevisionCommands(
  app: AppDatabase,
  runId: number,
  revisionNumber: number,
  candidateCommandIds: readonly string[],
): string[] {
  if (candidateCommandIds.length === 0) {
    return [];
  }
  const denied = new Set(
    app
      .statement<{ command_id: string }>(
        `SELECT command_id FROM command_approvals
          WHERE run_id = ? AND status = 'denied' AND target_plan_revision = ?`,
      )
      .all(runId, revisionNumber)
      .map((row) => row.command_id),
  );
  const executed = new Set(
    app
      .statement<{ command_id: string }>(
        `SELECT DISTINCT d.command_id
           FROM command_grant_claims c
           JOIN run_decisions d ON d.id = c.decision_id
           JOIN operations o ON o.id = c.operation_id
          WHERE c.run_id = ?
            AND d.kind = 'command'
            AND d.decision = 'grant'
            AND d.target_plan_revision = ?
            AND d.command_id IS NOT NULL
            AND o.status = 'completed'
            AND o.reconciliation_status = 'observed'`,
      )
      .all(runId, revisionNumber)
      .map((row) => row.command_id),
  );
  return candidateCommandIds.filter((id) => !denied.has(id) && !executed.has(id));
}

/**
 * The planned commands of a frozen revision that need a FRESH command
 * approval because their previous execution attempt FAILED or was
 * INTERRUPTED (F4 Codex review P2, round 3).
 *
 * The worker walk (requestNextCommandApproval) treats a command as already
 * handled once it has a granted/denied approval for the revision — but a
 * grant that was single-use claimed by a launch failure or an interruption
 * (a non-observed operation) is NOT a completed execution: the Execute
 * control is gone (the claim consumed it) and the proposal gate still
 * blocks. Without this read the command is stuck — no Execute control, the
 * walk skips it, and the gate refuses the proposal — so the worker must
 * re-request a fresh approval for it.
 *
 * A command is returned when ALL of these hold for the revision:
 *   - it has a granted approval whose grant (granted_decision_id) was
 *     single-use claimed by an operation that is DEFINITIVELY FINISHED but
 *     NOT a natural, observed completion — a launch failure ('failed'), an
 *     interruption ('completed' + reconciliation_status 'terminated'/NULL),
 *     or a reconciliation ('reconciled');
 *   - it has NO granted approval whose grant is unclaimed (awaiting
 *     execution) or cleanly executed (a fresh grant supersedes the failed
 *     attempt — nothing to re-request);
 *   - it has NO denied approval (a denial is a definitive resolution).
 *
 * This is the complement of the proposal gate's "complete" condition: the
 * gate refuses a proposal while a command is incomplete, and this read lets
 * the worker drive the recovery (fresh approval → clean execution) instead
 * of dead-locking. Revision-scoped, like the other command reads.
 *
 * Two Codex round-4 corrections to the "finished but not observed" test:
 *   - P1 (concurrency): a LIVE operation ('intent' / 'started' — the command
 *     is still running or about to) must NOT trigger reapproval. Treating it
 *     as finished would let a concurrent worker request a fresh grant while
 *     the original command is still running, allowing a SECOND execution
 *     before the first outcome is known. Only DEFINITIVELY FINISHED
 *     operations ('completed' / 'failed' / 'reconciled') are eligible.
 *   - P2 (SQL NULL): `NOT (status='completed' AND reconciliation_status=
 *     'observed')` evaluates to NULL — not TRUE — when status='completed'
 *     and reconciliation_status IS NULL, so the row was NOT selected for
 *     reapproval even though the gate (which requires ='observed') still
 *     calls it incomplete: a dead-lock. The test is now written NULL-safe
 *     (`status <> 'completed' OR reconciliation_status IS NOT 'observed'`),
 *     so a completed operation with no recorded reconciliation is selected
 *     for reapproval exactly like the gate treats it.
 */
export function listReapprovalRequiredCommandIds(
  app: AppDatabase,
  runId: number,
  revisionNumber: number,
): string[] {
  const rows = app
    .statement<{ command_id: string }>(
      `SELECT DISTINCT ca.command_id
         FROM command_approvals ca
        WHERE ca.run_id = ?
          AND ca.target_plan_revision = ?
          AND ca.status = 'granted'
          -- This approval's grant was claimed by an operation that is
          -- DEFINITIVELY FINISHED but NOT a natural, observed completion.
          -- Two guards, both required (Codex round 4):
          --   P1: the operation must NOT be live ('intent'/'started' — still
          --       running); a concurrent reapproval of a live command would
          --       allow a second execution before its outcome is known.
          --   P2: the "not observed" test is NULL-safe — a 'completed'
          --       operation with reconciliation_status NULL must be selected
          --       (the old NOT(... AND ...='observed') yielded NULL there,
          --       skipping the row while the gate still blocked on it).
          AND EXISTS (
                SELECT 1
                  FROM command_grant_claims c
                  JOIN operations o ON o.id = c.operation_id
                 WHERE c.decision_id = ca.granted_decision_id
                   AND o.status NOT IN ('intent', 'started')
                   AND (
                         o.status <> 'completed'
                         OR o.reconciliation_status IS NOT 'observed'
                       )
              )
          -- ... and the command has NO fresh granted approval that is
          -- unclaimed (awaiting execution) or cleanly executed.
          AND NOT EXISTS (
                SELECT 1
                  FROM command_approvals ca2
                 WHERE ca2.run_id = ca.run_id
                   AND ca2.target_plan_revision = ca.target_plan_revision
                   AND ca2.command_id = ca.command_id
                   AND ca2.status = 'granted'
                   AND (
                         ca2.granted_decision_id IS NULL
                         OR NOT EXISTS (
                              SELECT 1 FROM command_grant_claims c2
                               WHERE c2.decision_id = ca2.granted_decision_id
                            )
                         OR EXISTS (
                              SELECT 1
                                FROM command_grant_claims c3
                                JOIN operations o3 ON o3.id = c3.operation_id
                               WHERE c3.decision_id = ca2.granted_decision_id
                                 AND o3.status = 'completed'
                                 AND o3.reconciliation_status = 'observed'
                            )
                       )
              )
          -- ... and the command has not been definitively DENIED.
          AND NOT EXISTS (
                SELECT 1
                  FROM command_approvals ca3
                 WHERE ca3.run_id = ca.run_id
                   AND ca3.target_plan_revision = ca.target_plan_revision
                   AND ca3.command_id = ca.command_id
                   AND ca3.status = 'denied'
              )`,
    )
    .all(runId, revisionNumber);
  return rows.map((row) => row.command_id);
}
