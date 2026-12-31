/**
 * Attempt store (F2 durable work state).
 *
 * An attempt is one unit of work on a card (QA: "latest results" +
 * "history"; the board shows each card's latest attempt result and its
 * attempt history). F2 persists the attempt lifecycle; F3/F4 wire real
 * runs to attempts (a run_id column arrives with a later migration).
 *
 * Contract: startAttempt / finishAttempt write the attempt row AND their
 * event in ONE transaction (state and events together), from the
 * injectable clock, with the actor recorded. finishAttempt re-checks the
 * 'running' state under the write lock (a double-finish is a typed 409).
 * The card lifecycle is NOT implicitly changed by attempts — moving a
 * card is an explicit card mutation (separation documented in the F2
 * plan: attempts record work; cards record board state).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from './events.js';
import { isArchived } from './archive-guard.js';
import {
  BoardError,
  attemptNotRunningError,
  attemptNotFoundError,
  cardNotFoundError,
  invalidAttemptStatusError,
  invalidResultSummaryError,
} from './errors.js';

/** Valid finish statuses for a running attempt. */
export const ATTEMPT_FINISH_STATUSES = ['succeeded', 'failed'] as const;
export type AttemptFinishStatus = (typeof ATTEMPT_FINISH_STATUSES)[number];

export const MAX_RESULT_SUMMARY_LENGTH = 4000;

export interface AttemptRecord {
  id: number;
  cardId: number;
  status: string;
  startedAt: string;
  finishedAt?: string;
  resultSummary?: string;
}

interface AttemptRow {
  id: number;
  cardId: number;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  resultSummary: string | null;
}

const ATTEMPT_SELECT = `
  SELECT id, card_id AS cardId, status,
         started_at AS startedAt, finished_at AS finishedAt,
         result_summary AS resultSummary
  FROM attempts
`;

function toRecord(row: AttemptRow): AttemptRecord {
  return {
    id: row.id,
    cardId: row.cardId,
    status: row.status,
    startedAt: row.startedAt,
    ...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt }),
    ...(row.resultSummary === null ? {} : { resultSummary: row.resultSummary }),
  };
}

export interface AttemptDeps {
  /** Who performs the mutation (recorded on the event). */
  actor: string;
  now?: () => Date;
}

/**
 * Start an attempt on an existing card. The attempt row and its
 * `attempt.started` event are written in one transaction. Throws BoardError
 * (404 unknown card).
 */
export function startAttempt(app: AppDatabase, cardId: number, deps: AttemptDeps): AttemptRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const card = app.statement<{ id: number }>('SELECT id FROM cards WHERE id = ?').get(cardId);
    if (card === undefined) {
      throw cardNotFoundError(cardId);
    }
    if (isArchived(app, cardId)) {
      throw new BoardError(
        409,
        `Card ${cardId} is archived; restore it before starting an attempt.`,
      );
    }
    const result = app
      .statement(`INSERT INTO attempts (card_id, status, started_at) VALUES (?, 'running', ?)`)
      .run(cardId, now);
    const attemptId = Number(result.lastInsertRowid);
    appendEvent(
      app,
      {
        type: 'attempt.started',
        actor: deps.actor,
        payload: { attemptId, cardId, status: 'running' },
      },
      { now: deps.now },
    );
    return { id: attemptId, cardId, status: 'running', startedAt: now };
  });
}

export interface FinishAttemptInput {
  status: AttemptFinishStatus;
  resultSummary?: string;
}

/**
 * Finish a running attempt with its outcome. Re-checks the 'running'
 * state under the write lock (double-finish: typed 409). The attempt row
 * and its `attempt.finished` event are written in one transaction.
 */
export function finishAttempt(
  app: AppDatabase,
  attemptId: number,
  input: FinishAttemptInput,
  deps: AttemptDeps,
): AttemptRecord {
  if (!ATTEMPT_FINISH_STATUSES.includes(input.status)) {
    throw invalidAttemptStatusError(input.status);
  }
  if (input.resultSummary !== undefined && input.resultSummary.length > MAX_RESULT_SUMMARY_LENGTH) {
    throw invalidResultSummaryError();
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const row = app.statement<AttemptRow>(`${ATTEMPT_SELECT} WHERE id = ?`).get(attemptId);
    if (row === undefined) {
      throw attemptNotFoundError(attemptId);
    }
    if (row.status !== 'running') {
      throw attemptNotRunningError(attemptId);
    }
    app
      .statement('UPDATE attempts SET status = ?, finished_at = ?, result_summary = ? WHERE id = ?')
      .run(input.status, now, input.resultSummary ?? null, attemptId);
    appendEvent(
      app,
      {
        type: 'attempt.finished',
        actor: deps.actor,
        payload: {
          attemptId,
          cardId: row.cardId,
          status: input.status,
          ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
        },
      },
      { now: deps.now },
    );
    return {
      id: attemptId,
      cardId: row.cardId,
      status: input.status,
      startedAt: row.startedAt,
      finishedAt: now,
      ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
    };
  });
}

/** Attempt history for a card, oldest first. */
export function listAttempts(app: AppDatabase, cardId: number): AttemptRecord[] {
  return app
    .statement<AttemptRow>(`${ATTEMPT_SELECT} WHERE card_id = ? ORDER BY id`)
    .all(cardId)
    .map(toRecord);
}
