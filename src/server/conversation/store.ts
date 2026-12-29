import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getCard } from '../board/cards.js';
import {
  conversationNotFoundError,
  draftConflictError,
  invalidConversationError,
} from './errors.js';

export const CONVERSATION_KINDS = ['user', 'agent', 'tool', 'system'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;
export const MAX_BODY_LENGTH = 20000;

export interface ConversationEntry {
  id: number;
  cardId: number;
  projectId: number;
  seq: number;
  kind: ConversationKind;
  body: string;
  createdAt: string;
}
export interface DraftRecord {
  user: string;
  projectId: number;
  cardId: number;
  purpose: string;
  body: string;
  revision: number;
  updatedAt: string;
}
export interface StoreDeps {
  actor: string;
  now?: () => Date;
}
function iso(deps: StoreDeps): string {
  return (deps.now?.() ?? new Date()).toISOString();
}
function requireCardInProject(app: AppDatabase, projectId: number, cardId: number): void {
  const card = getCard(app, cardId);
  if (card?.projectId !== projectId) {
    throw conversationNotFoundError();
  }
}
function validPurpose(purpose: string): void {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(purpose)) {
    throw invalidConversationError(
      'Draft purpose must be a lowercase slug of at most 64 characters.',
    );
  }
}
function validBody(body: string, allowEmpty: boolean): void {
  if (!allowEmpty && body.trim().length === 0) {
    throw invalidConversationError('Body must not be empty.');
  }
  if (body.length > MAX_BODY_LENGTH) {
    throw invalidConversationError(`Body must be at most ${String(MAX_BODY_LENGTH)} characters.`);
  }
}
function isKind(v: string): v is ConversationKind {
  return (CONVERSATION_KINDS as readonly string[]).includes(v);
}

export function appendEntry(
  app: AppDatabase,
  input: { projectId: number; cardId: number; kind: string; body: string; clientIntent: string },
  deps: StoreDeps,
): { entry: ConversationEntry; duplicate: boolean } {
  if (!isKind(input.kind)) {
    throw invalidConversationError(`Unknown entry kind: ${input.kind}`);
  }
  validBody(input.body, false);
  if (!input.clientIntent || input.clientIntent.length > 128) {
    throw invalidConversationError(
      'Client intent must be a non-empty string of at most 128 characters.',
    );
  }
  return withWriteTransaction(app, () => {
    requireCardInProject(app, input.projectId, input.cardId);
    const existing = app
      .statement<{ id: number; seq: number; created_at: string }>(
        'SELECT id, seq, created_at FROM conversation_entries WHERE card_id = ? AND client_intent = ?',
      )
      .get(input.cardId, input.clientIntent);
    if (existing !== undefined) {
      return {
        duplicate: true,
        entry: {
          id: existing.id,
          cardId: input.cardId,
          projectId: input.projectId,
          seq: existing.seq,
          kind: input.kind as ConversationKind,
          body: input.body,
          createdAt: existing.created_at,
        },
      };
    }
    const seqRow = app
      .statement<{ m: number | null }>(
        'SELECT MAX(seq) AS m FROM conversation_entries WHERE card_id = ?',
      )
      .get(input.cardId);
    const seq = (seqRow?.m ?? 0) + 1;
    const createdAt = iso(deps);
    const info = app
      .statement(
        `INSERT INTO conversation_entries (card_id, project_id, seq, kind, body, client_intent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.cardId,
        input.projectId,
        seq,
        input.kind,
        input.body,
        input.clientIntent,
        createdAt,
      );
    return {
      duplicate: false,
      entry: {
        id: Number(info.lastInsertRowid),
        cardId: input.cardId,
        projectId: input.projectId,
        seq,
        kind: input.kind as ConversationKind,
        body: input.body,
        createdAt,
      },
    };
  });
}

interface EntryRow {
  id: number;
  card_id: number;
  project_id: number;
  seq: number;
  kind: string;
  body: string;
  created_at: string;
}
function toEntry(r: EntryRow): ConversationEntry {
  return {
    id: r.id,
    cardId: r.card_id,
    projectId: r.project_id,
    seq: r.seq,
    kind: r.kind as ConversationKind,
    body: r.body,
    createdAt: r.created_at,
  };
}

export function listHistory(
  app: AppDatabase,
  input: { projectId: number; cardId: number; limit?: number; beforeSeq?: number },
): { entries: ConversationEntry[]; hasMore: boolean; nextBeforeSeq: number | null } {
  requireCardInProject(app, input.projectId, input.cardId);
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_HISTORY_LIMIT, 1), MAX_HISTORY_LIMIT);
  const rows = app
    .statement<EntryRow>(
      `SELECT * FROM conversation_entries WHERE card_id = ? AND project_id = ?
       ${input.beforeSeq !== undefined ? 'AND seq < ?' : ''} ORDER BY seq DESC LIMIT ?`,
    )
    .all(
      ...(input.beforeSeq !== undefined
        ? [input.cardId, input.projectId, input.beforeSeq, limit + 1]
        : [input.cardId, input.projectId, limit + 1]),
    );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    entries: page.map(toEntry).reverse(),
    hasMore,
    nextBeforeSeq: hasMore ? (page[page.length - 1]?.seq ?? null) : null,
  };
}

interface DraftRow {
  user: string;
  project_id: number;
  card_id: number;
  purpose: string;
  body: string;
  revision: number;
  updated_at: string;
}
function toDraft(r: DraftRow): DraftRecord {
  return {
    user: r.user,
    projectId: r.project_id,
    cardId: r.card_id,
    purpose: r.purpose,
    body: r.body,
    revision: r.revision,
    updatedAt: r.updated_at,
  };
}

export function getDraft(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; purpose: string },
): DraftRecord | null {
  validPurpose(input.purpose);
  requireCardInProject(app, input.projectId, input.cardId);
  const row = app
    .statement<DraftRow>(
      'SELECT * FROM conversation_drafts WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ?',
    )
    .get(input.user, input.projectId, input.cardId, input.purpose);
  return row === undefined ? null : toDraft(row);
}

export function saveDraft(
  app: AppDatabase,
  input: {
    user: string;
    projectId: number;
    cardId: number;
    purpose: string;
    body: string;
    expectedRevision: number;
  },
  deps: StoreDeps,
): DraftRecord {
  validPurpose(input.purpose);
  validBody(input.body, true);
  return withWriteTransaction(app, () => {
    requireCardInProject(app, input.projectId, input.cardId);
    const existing = app
      .statement<DraftRow>(
        'SELECT * FROM conversation_drafts WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ?',
      )
      .get(input.user, input.projectId, input.cardId, input.purpose);
    const actual = existing?.revision ?? 0;
    if (input.expectedRevision !== actual) {
      throw draftConflictError(input.expectedRevision, actual);
    }
    const revision = actual + 1;
    const updatedAt = iso(deps);
    if (existing === undefined) {
      app
        .statement(
          `INSERT INTO conversation_drafts (user, project_id, card_id, purpose, body, revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.user,
          input.projectId,
          input.cardId,
          input.purpose,
          input.body,
          revision,
          updatedAt,
        );
    } else {
      app
        .statement(
          'UPDATE conversation_drafts SET body = ?, revision = ?, updated_at = ? WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ?',
        )
        .run(
          input.body,
          revision,
          updatedAt,
          input.user,
          input.projectId,
          input.cardId,
          input.purpose,
        );
    }
    return {
      user: input.user,
      projectId: input.projectId,
      cardId: input.cardId,
      purpose: input.purpose,
      body: input.body,
      revision,
      updatedAt,
    };
  });
}

export function discardDraft(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; purpose: string },
): boolean {
  validPurpose(input.purpose);
  requireCardInProject(app, input.projectId, input.cardId);
  const info = app
    .statement(
      'DELETE FROM conversation_drafts WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ?',
    )
    .run(input.user, input.projectId, input.cardId, input.purpose);
  return Number(info.changes) > 0;
}
