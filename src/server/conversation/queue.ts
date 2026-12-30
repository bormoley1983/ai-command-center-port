import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getCard } from '../board/cards.js';
import {
  conversationNotFoundError,
  draftConflictError,
  invalidConversationError,
  queuedStateConflictError,
} from './errors.js';
import { MAX_BODY_LENGTH, type StoreDeps } from './store.js';
import { attachmentBrief, checkSubmissionCeilings } from '../attachments/validate.js';

export const QUEUED_STATUSES = [
  'queued',
  'claimed',
  'delivered',
  'withdrawn',
  'failed',
  'uncertain',
] as const;
export type QueuedStatus = (typeof QUEUED_STATUSES)[number];
export interface QueuedMessage {
  id: number;
  user: string;
  projectId: number;
  cardId: number;
  seq: number;
  body: string;
  deliveryKind: 'queued';
  status: QueuedStatus;
  clientIntent: string;
  draftPurpose: string | null;
  draftRevision: number | null;
  historyEntryId: number | null;
  createdAt: string;
  claimedAt: string | null;
  deliveredAt: string | null;
}
interface Row {
  id: number;
  user: string;
  card_id: number;
  project_id: number;
  seq: number;
  body: string;
  delivery_kind: string;
  status: string;
  client_intent: string;
  draft_purpose: string | null;
  draft_revision: number | null;
  history_entry_id: number | null;
  created_at: string;
  claimed_at: string | null;
  delivered_at: string | null;
}
function toRecord(r: Row): QueuedMessage {
  return {
    id: r.id,
    user: r.user,
    projectId: r.project_id,
    cardId: r.card_id,
    seq: r.seq,
    body: r.body,
    deliveryKind: r.delivery_kind as 'queued',
    status: r.status as QueuedStatus,
    clientIntent: r.client_intent,
    draftPurpose: r.draft_purpose,
    draftRevision: r.draft_revision,
    historyEntryId: r.history_entry_id,
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
    deliveredAt: r.delivered_at,
  };
}
const iso = (deps: StoreDeps): string => (deps.now?.() ?? new Date()).toISOString();
function requireCardInProject(app: AppDatabase, projectId: number, cardId: number): void {
  if (getCard(app, cardId)?.projectId !== projectId) {
    throw conversationNotFoundError();
  }
}
function loadScoped(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; messageId: number },
): Row {
  requireCardInProject(app, input.projectId, input.cardId);
  const row = app
    .statement<Row>(
      'SELECT * FROM conversation_queued_messages WHERE id = ? AND user = ? AND project_id = ? AND card_id = ?',
    )
    .get(input.messageId, input.user, input.projectId, input.cardId);
  if (row === undefined) {
    throw conversationNotFoundError();
  }
  return row;
}
function validPurpose(p: string): void {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(p)) {
    throw invalidConversationError(
      'Draft purpose must be a lowercase slug of at most 64 characters.',
    );
  }
}

export function enqueueMessage(
  app: AppDatabase,
  input: {
    user: string;
    projectId: number;
    cardId: number;
    body: string;
    clientIntent: string;
    deliveryKind?: string;
    purpose?: string;
    expectedDraftRevision?: number;
    attachmentIds?: number[];
  },
  deps: StoreDeps,
): QueuedMessage {
  if ((input.deliveryKind ?? 'queued') !== 'queued') {
    throw invalidConversationError(
      'Only queued follow-ups may be queued; answers to questions use the question route.',
    );
  }
  // D3c: an attachment-only submission is allowed; its body becomes the
  // synthetic confirmation brief. Attachments are validated/attached only
  // after the message commits (see routes), so a rejected enqueue never
  // consumes a staged attachment.
  const attachmentOnly = input.body.trim().length === 0;
  if (attachmentOnly && (input.attachmentIds === undefined || input.attachmentIds.length === 0)) {
    throw invalidConversationError('Body must not be empty.');
  }
  const body = attachmentOnly
    ? attachmentBrief(input.attachmentIds?.map((id) => `#${String(id)}`) ?? [])
    : input.body;
  if (input.body.length > MAX_BODY_LENGTH) {
    throw invalidConversationError(`Body must be at most ${String(MAX_BODY_LENGTH)} characters.`);
  }
  if (!input.clientIntent || input.clientIntent.length > 128) {
    throw invalidConversationError(
      'Client intent must be a non-empty string of at most 128 characters.',
    );
  }
  if (input.purpose !== undefined) {
    validPurpose(input.purpose);
  }
  return withWriteTransaction(app, () => {
    requireCardInProject(app, input.projectId, input.cardId);
    const existing = app
      .statement<Row>(
        'SELECT * FROM conversation_queued_messages WHERE card_id = ? AND user = ? AND client_intent = ?',
      )
      .get(input.cardId, input.user, input.clientIntent);
    if (existing !== undefined) {
      return toRecord(existing);
    }
    if (input.attachmentIds !== undefined && input.attachmentIds.length > 0) {
      const unique = [...new Set(input.attachmentIds)];
      const rows = unique.map((id) =>
        app
          .statement<{ id: number; size: number; state: string }>(
            "SELECT id, size, state FROM attachments WHERE id = ? AND user = ? AND project_id = ? AND card_id = ? AND state = 'staged'",
          )
          .get(id, input.user, input.projectId, input.cardId),
      );
      if (rows.some((r) => r === undefined)) {
        const reused = unique.some(
          (id) =>
            app
              .statement<{ id: number }>(
                "SELECT id FROM attachments WHERE id = ? AND user = ? AND project_id = ? AND card_id = ? AND state = 'attached'",
              )
              .get(id, input.user, input.projectId, input.cardId) !== undefined,
        );
        throw invalidConversationError(
          reused
            ? 'Attachment is already attached to another message.'
            : 'Attachment not found for this task.',
        );
      }
      checkSubmissionCeilings(rows as { size: number }[]);
    }
    let draftRevision: number | null = null;
    if (input.purpose !== undefined && input.expectedDraftRevision !== undefined) {
      const draft = app
        .statement<{ body: string; revision: number }>(
          'SELECT body, revision FROM conversation_drafts WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ?',
        )
        .get(input.user, input.projectId, input.cardId, input.purpose);
      const actual = draft?.revision ?? 0;
      if (actual !== input.expectedDraftRevision) {
        throw draftConflictError(input.expectedDraftRevision, actual);
      }
      draftRevision = input.expectedDraftRevision;
      // Clear only the exact draft submitted; a newer/different draft is preserved.
      if (draft?.body === input.body) {
        app
          .statement(
            'DELETE FROM conversation_drafts WHERE user = ? AND project_id = ? AND card_id = ? AND purpose = ? AND revision = ? AND body = ?',
          )
          .run(
            input.user,
            input.projectId,
            input.cardId,
            input.purpose,
            input.expectedDraftRevision,
            input.body,
          );
      }
    }
    const seq =
      (app
        .statement<{ m: number | null }>(
          'SELECT MAX(seq) AS m FROM conversation_queued_messages WHERE card_id = ?',
        )
        .get(input.cardId)?.m ?? 0) + 1;
    const createdAt = iso(deps);
    const info = app
      .statement(
        `INSERT INTO conversation_queued_messages (user, card_id, project_id, seq, body, delivery_kind, status, client_intent, draft_purpose, draft_revision, created_at) VALUES (?, ?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`,
      )
      .run(
        input.user,
        input.cardId,
        input.projectId,
        seq,
        body,
        input.clientIntent,
        input.purpose ?? null,
        draftRevision,
        createdAt,
      );
    return toRecord(
      app
        .statement<Row>('SELECT * FROM conversation_queued_messages WHERE id = ?')
        .get(Number(info.lastInsertRowid))!,
    );
  });
}

export function listQueuedMessages(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number },
): QueuedMessage[] {
  requireCardInProject(app, input.projectId, input.cardId);
  return app
    .statement<Row>(
      "SELECT * FROM conversation_queued_messages WHERE user = ? AND project_id = ? AND card_id = ? AND status IN ('queued','claimed','uncertain') ORDER BY seq ASC",
    )
    .all(input.user, input.projectId, input.cardId)
    .map(toRecord);
}

export function claimNextQueuedMessage(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number },
  deps: StoreDeps,
): QueuedMessage | null {
  return withWriteTransaction(app, () => {
    requireCardInProject(app, input.projectId, input.cardId);
    const row = app
      .statement<Row>(
        "SELECT * FROM conversation_queued_messages WHERE user = ? AND project_id = ? AND card_id = ? AND status = 'queued' ORDER BY seq ASC LIMIT 1",
      )
      .get(input.user, input.projectId, input.cardId);
    if (row === undefined) {
      return null;
    }
    const at = iso(deps);
    app
      .statement(
        "UPDATE conversation_queued_messages SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'queued'",
      )
      .run(at, row.id);
    return toRecord({ ...row, status: 'claimed', claimed_at: at });
  });
}

export function deliverClaimedMessage(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; messageId: number },
  deps: StoreDeps,
): QueuedMessage {
  return withWriteTransaction(app, () => {
    const row = loadScoped(app, input);
    if (row.status === 'delivered') {
      return toRecord(row);
    }
    if (row.status !== 'claimed') {
      throw queuedStateConflictError(row.status);
    }
    // Guarded by history_entry_id: re-delivery of an uncertain-but-appended
    // message never creates a second history record.
    let entryId = row.history_entry_id;
    if (entryId === null) {
      const existing = app
        .statement<{ id: number }>(
          'SELECT id FROM conversation_entries WHERE card_id = ? AND client_intent = ?',
        )
        .get(row.card_id, `queued:${String(row.id)}`);
      if (existing !== undefined) {
        entryId = existing.id;
      } else {
        const seq =
          (app
            .statement<{ m: number | null }>(
              'SELECT MAX(seq) AS m FROM conversation_entries WHERE card_id = ?',
            )
            .get(row.card_id)?.m ?? 0) + 1;
        const info = app
          .statement(
            `INSERT INTO conversation_entries (card_id, project_id, seq, kind, body, client_intent, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`,
          )
          .run(row.card_id, row.project_id, seq, row.body, `queued:${String(row.id)}`, iso(deps));
        entryId = Number(info.lastInsertRowid);
      }
    }
    const at = iso(deps);
    app
      .statement(
        "UPDATE conversation_queued_messages SET status = 'delivered', history_entry_id = ?, delivered_at = ? WHERE id = ? AND status = 'claimed'",
      )
      .run(entryId, at, row.id);
    return toRecord({ ...row, status: 'delivered', history_entry_id: entryId, delivered_at: at });
  });
}

export function withdrawQueuedMessage(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; messageId: number },
): QueuedMessage {
  return withWriteTransaction(app, () => {
    const row = loadScoped(app, input);
    if (row.status !== 'queued') {
      throw queuedStateConflictError(row.status);
    }
    app
      .statement(
        "UPDATE conversation_queued_messages SET status = 'withdrawn' WHERE id = ? AND status = 'queued'",
      )
      .run(row.id);
    return toRecord({ ...row, status: 'withdrawn' });
  });
}
export function markQueuedMessageUncertain(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; messageId: number },
): QueuedMessage {
  return withWriteTransaction(app, () => {
    const row = loadScoped(app, input);
    if (row.status !== 'claimed') {
      throw queuedStateConflictError(row.status);
    }
    app
      .statement(
        "UPDATE conversation_queued_messages SET status = 'uncertain' WHERE id = ? AND status = 'claimed'",
      )
      .run(row.id);
    return toRecord({ ...row, status: 'uncertain' });
  });
}
export function reclaimUncertainMessage(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; messageId: number },
  deps: StoreDeps,
): QueuedMessage {
  return withWriteTransaction(app, () => {
    const row = loadScoped(app, input);
    if (row.status !== 'uncertain') {
      throw queuedStateConflictError(row.status);
    }
    const at = iso(deps);
    app
      .statement(
        "UPDATE conversation_queued_messages SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'uncertain'",
      )
      .run(at, row.id);
    return toRecord({ ...row, status: 'claimed', claimed_at: at });
  });
}
