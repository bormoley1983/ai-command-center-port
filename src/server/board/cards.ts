/**
 * Card store (F2 durable board state).
 *
 * Technical specification: "The service owns all mutations" and "Mutations
 * carry an idempotency key and an expected revision." This module is the
 * only database surface for cards:
 *
 * - createCard / updateCard write the card row AND its event in ONE
 *   transaction ("Write state and events together"), from the injectable
 *   clock, with the actor recorded on the event.
 * - updateCard enforces the expected-revision contract: a stale revision
 *   is a typed 409 (staleRevisionError), and the UPDATE re-checks the
 *   revision under the write lock (BEGIN IMMEDIATE serializes concurrent
 *   mutators — the F1 account-creation pattern).
 * - The lifecycle transition table lives here (not in the schema):
 *   open -> in_progress -> done, with in_progress -> open ("back to
 *   open") allowed; done is terminal at first-deliverable scope.
 * - Idempotency is layered ON TOP by the route/service layer
 *   (runIdempotent) — the store itself is the plain mutation.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from './events.js';
import { ARCHIVE_VISIBILITY_FILTER, hasArchiveTable, isArchived } from './archive-guard.js';
import {
  BoardError,
  cardNotFoundError,
  invalidStatusError,
  invalidTitleError,
  invalidTransitionError,
  noChangesError,
  projectNotFoundError,
  staleRevisionError,
} from './errors.js';

/** The card lifecycle vocabulary (F2 scope; M1+ may extend via new versions). */
export const CARD_STATUSES = ['open', 'in_progress', 'done'] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

/** Allowed transitions; `done` is terminal at first-deliverable scope. */
export const CARD_TRANSITIONS: Readonly<Record<CardStatus, readonly CardStatus[]>> = Object.freeze({
  open: ['in_progress'],
  in_progress: ['done', 'open'],
  done: [],
});

/** The single default area (QA "one default area"); M1-3 adds more. */
export const DEFAULT_AREA = 'default';

export const MAX_TITLE_LENGTH = 200;
export const MAX_DETAILS_LENGTH = 4000;

export interface CardRecord {
  id: number;
  projectId: number;
  area: string;
  title: string;
  details: string;
  status: CardStatus;
  revision: number;
  inQueue: boolean;
  queueOrder: number | null;
  draftGoal: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

interface CardRow {
  id: number;
  projectId: number;
  area: string;
  title: string;
  details: string;
  status: string;
  revision: number;
  inQueue: number;
  queueOrder: number | null;
  draftGoal: string | null;
  createdAt: string;
  updatedAt: string;
}

const CARD_SELECT = `
  SELECT id, project_id AS projectId, area, title, details, status,
         revision, in_queue AS inQueue, queue_order AS queueOrder,
         (SELECT r.goal FROM runs r WHERE r.card_id = cards.id
            AND r.state = 'draft' ORDER BY r.id DESC LIMIT 1) AS draftGoal,
         created_at AS createdAt, updated_at AS updatedAt
  FROM cards
`;

export type CardTitlePolicyResult = { ok: true } | { ok: false; reason: string };

export function validateCardTitle(title: string): CardTitlePolicyResult {
  if (title.trim().length === 0) {
    return { ok: false, reason: 'Card title must not be empty.' };
  }
  if (title.length > MAX_TITLE_LENGTH) {
    return {
      ok: false,
      reason: `Card title must be at most ${String(MAX_TITLE_LENGTH)} characters long`,
    };
  }
  return { ok: true };
}

function isCardStatus(value: string): value is CardStatus {
  return (CARD_STATUSES as readonly string[]).includes(value);
}

export interface CreateCardInput {
  projectId: number;
  title: string;
  details?: string;
  area?: string;
}

export interface CardDeps {
  /** Who performs the mutation (recorded on the event). */
  actor: string;
  now?: () => Date;
}

/**
 * Create a card in an existing project. The card row and its
 * `card.created` event are written in one transaction. Throws BoardError
 * (400 invalid title / 404 unknown project).
 */
export function createCard(app: AppDatabase, input: CreateCardInput, deps: CardDeps): CardRecord {
  const titlePolicy = validateCardTitle(input.title);
  if (!titlePolicy.ok) {
    throw invalidTitleError(titlePolicy.reason);
  }
  const title = input.title.trim();
  const details = input.details ?? '';
  const area = input.area ?? DEFAULT_AREA;
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const project = app
      .statement<{ id: number }>('SELECT id FROM projects WHERE id = ?')
      .get(input.projectId);
    if (project === undefined) {
      throw projectNotFoundError(input.projectId);
    }
    const result = app
      .statement(
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', 1, ?, ?)`,
      )
      .run(input.projectId, area, title, details, now, now);
    const cardId = Number(result.lastInsertRowid);
    appendEvent(
      app,
      {
        type: 'card.created',
        actor: deps.actor,
        payload: { cardId, projectId: input.projectId, title, area, status: 'open' },
      },
      { now: deps.now },
    );
    return {
      id: cardId,
      projectId: input.projectId,
      area,
      title,
      details,
      status: 'open' as const,
      revision: 1,
      inQueue: false,
      queueOrder: null,
      draftGoal: null,
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
  });
}

export interface UpdateCardInput {
  title?: string;
  details?: string;
  status?: CardStatus;
  /** The revision the caller read; a mismatch is a typed 409. */
  expectedRevision: number;
}

/**
 * Update a card: enforces the expected revision (typed 409 on stale),
 * validates the lifecycle transition, bumps the revision, and writes the
 * `card.updated` event in the same transaction.
 */
export function updateCard(
  app: AppDatabase,
  cardId: number,
  input: UpdateCardInput,
  deps: CardDeps,
): CardRecord {
  const hasChanges =
    input.title !== undefined || input.details !== undefined || input.status !== undefined;
  if (!hasChanges) {
    throw noChangesError();
  }
  if (input.status !== undefined && !isCardStatus(input.status)) {
    throw invalidStatusError(input.status);
  }
  let title: string | undefined;
  if (input.title !== undefined) {
    const titlePolicy = validateCardTitle(input.title);
    if (!titlePolicy.ok) {
      throw invalidTitleError(titlePolicy.reason);
    }
    title = input.title.trim();
  }
  if (input.details !== undefined && input.details.length > MAX_DETAILS_LENGTH) {
    throw invalidTitleError(
      `Card details must be at most ${String(MAX_DETAILS_LENGTH)} characters long`,
    );
  }

  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const row = app.statement<CardRow>(`${CARD_SELECT} WHERE id = ?`).get(cardId);
    if (row === undefined) {
      throw cardNotFoundError(cardId);
    }
    if (input.expectedRevision !== row.revision) {
      throw staleRevisionError(input.expectedRevision, row.revision);
    }
    if (isArchived(app, cardId)) {
      throw new BoardError(409, `Card ${cardId} is archived; restore it before editing.`);
    }
    if (input.status !== undefined) {
      const allowed = CARD_TRANSITIONS[row.status as CardStatus] ?? [];
      if (!allowed.includes(input.status)) {
        throw invalidTransitionError(row.status, input.status);
      }
    }

    const nextTitle = title ?? row.title;
    const nextDetails = input.details ?? row.details;
    const nextStatus = input.status ?? (row.status as CardStatus);
    const nextRevision = row.revision + 1;

    // Re-check the revision under the write lock (defense in depth: the
    // SELECT above ran inside the transaction, so this cannot mismatch —
    // a 0-change update here would mean a logic bug, fail loudly).
    const updated = app
      .statement(
        `UPDATE cards
         SET title = ?, details = ?, status = ?, revision = ?, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .run(nextTitle, nextDetails, nextStatus, nextRevision, now, cardId, row.revision);
    if (Number(updated.changes) !== 1) {
      throw staleRevisionError(input.expectedRevision, row.revision);
    }

    const changes: Record<string, unknown> = { cardId, revision: nextRevision };
    if (title !== undefined) {
      changes.title = nextTitle;
    }
    if (input.details !== undefined) {
      changes.details = nextDetails;
    }
    if (input.status !== undefined) {
      changes.previousStatus = row.status;
      changes.status = nextStatus;
    }
    appendEvent(
      app,
      { type: 'card.updated', actor: deps.actor, payload: changes },
      { now: deps.now },
    );

    return {
      id: cardId,
      projectId: row.projectId,
      area: row.area,
      title: nextTitle,
      details: nextDetails,
      status: nextStatus,
      revision: nextRevision,
      inQueue: row.inQueue === 1,
      queueOrder: row.queueOrder,
      draftGoal: row.draftGoal,
      createdAt: row.createdAt,
      updatedAt: now,
      archived: false,
    };
  });
}

/** All cards (optionally one project), in creation order. */
export function listCards(app: AppDatabase, projectId?: number): CardRecord[] {
  const rows =
    projectId === undefined
      ? app
          .statement<CardRow>(
            `${CARD_SELECT}${hasArchiveTable(app) ? ' WHERE ' + ARCHIVE_VISIBILITY_FILTER : ''} ORDER BY id`,
          )
          .all()
      : app
          .statement<CardRow>(
            `${CARD_SELECT} WHERE project_id = ?${hasArchiveTable(app) ? ' AND ' + ARCHIVE_VISIBILITY_FILTER : ''} ORDER BY id`,
          )
          .all(projectId);
  return rows.map((row) => ({
    ...row,
    inQueue: row.inQueue === 1,
    status: row.status as CardStatus,
    archived: false,
  }));
}

/** One card by id, or undefined. */
export function getCard(app: AppDatabase, cardId: number): CardRecord | undefined {
  const row = app.statement<CardRow>(`${CARD_SELECT} WHERE id = ?`).get(cardId);
  return row === undefined
    ? undefined
    : {
        ...row,
        inQueue: row.inQueue === 1,
        status: row.status as CardStatus,
        archived: hasArchiveTable(app) && isArchived(app, cardId),
      };
}
