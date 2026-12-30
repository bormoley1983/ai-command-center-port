import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getCard } from '../board/cards.js';
import { conversationNotFoundError, invalidConversationError } from '../conversation/errors.js';
import { checkSubmissionCeilings, validateAttachment } from './validate.js';

export interface AttachmentRecord {
  id: number;
  user: string;
  projectId: number;
  cardId: number;
  displayName: string;
  mediaType: string;
  kind: 'text' | 'image' | 'unknown';
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  state: 'staged' | 'attached' | 'removed';
  createdAt: string;
  inlinePreview: boolean;
}
interface Row {
  id: number;
  user: string;
  project_id: number;
  card_id: number;
  display_name: string;
  media_type: string;
  kind: string;
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  state: string;
  created_at: string;
}
const toRecord = (r: Row): AttachmentRecord => ({
  id: r.id,
  user: r.user,
  projectId: r.project_id,
  cardId: r.card_id,
  displayName: r.display_name,
  mediaType: r.media_type,
  kind: r.kind as AttachmentRecord['kind'],
  size: r.size,
  width: r.width,
  height: r.height,
  sha256: r.sha256,
  state: r.state as AttachmentRecord['state'],
  createdAt: r.created_at,
  inlinePreview: r.kind === 'text' || r.kind === 'image',
});
const iso = (now?: () => Date): string => (now?.() ?? new Date()).toISOString();
function requireCard(app: AppDatabase, projectId: number, cardId: number): void {
  if (getCard(app, cardId)?.projectId !== projectId) {
    throw conversationNotFoundError();
  }
}
const SCOPE =
  'SELECT * FROM attachments WHERE id = ? AND user = ? AND project_id = ? AND card_id = ?';

export function uploadAttachment(
  app: AppDatabase,
  input: {
    user: string;
    projectId: number;
    cardId: number;
    displayName: string;
    declaredMediaType?: string;
    bytes: Uint8Array;
  },
  deps: { now?: () => Date } = {},
): AttachmentRecord {
  const v = validateAttachment(input.displayName, input.bytes, input.declaredMediaType);
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  return withWriteTransaction(app, () => {
    requireCard(app, input.projectId, input.cardId);
    const existing = app
      .statement<Row>(
        "SELECT * FROM attachments WHERE card_id = ? AND user = ? AND sha256 = ? AND state != 'removed'",
      )
      .get(input.cardId, input.user, sha256);
    if (existing !== undefined) {
      return toRecord(existing);
    } // idempotent re-upload
    const info = app
      .statement(
        `INSERT INTO attachments (user, project_id, card_id, display_name, media_type, kind, size, width, height, sha256, bytes, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)`,
      )
      .run(
        input.user,
        input.projectId,
        input.cardId,
        v.displayName,
        v.mediaType,
        v.kind,
        v.size,
        v.width ?? null,
        v.height ?? null,
        sha256,
        Buffer.from(input.bytes),
        iso(deps.now),
      );
    return toRecord(
      app
        .statement<Row>('SELECT * FROM attachments WHERE id = ?')
        .get(Number(info.lastInsertRowid))!,
    );
  });
}

export function listAttachments(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number },
): AttachmentRecord[] {
  requireCard(app, input.projectId, input.cardId);
  return app
    .statement<Row>(
      "SELECT * FROM attachments WHERE user = ? AND project_id = ? AND card_id = ? AND state IN ('staged','attached') ORDER BY id ASC",
    )
    .all(input.user, input.projectId, input.cardId)
    .map(toRecord);
}

export function getAttachment(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; attachmentId: number },
): { record: AttachmentRecord; bytes: Buffer } {
  requireCard(app, input.projectId, input.cardId);
  const row = app
    .statement<Row & { bytes: Uint8Array }>(`${SCOPE} AND state != 'removed'`)
    .get(input.attachmentId, input.user, input.projectId, input.cardId);
  if (row === undefined) {
    throw conversationNotFoundError();
  }
  return { record: toRecord(row), bytes: Buffer.from(row.bytes) };
}

export function removeAttachment(
  app: AppDatabase,
  input: { user: string; projectId: number; cardId: number; attachmentId: number },
): AttachmentRecord {
  return withWriteTransaction(app, () => {
    requireCard(app, input.projectId, input.cardId);
    const row = app
      .statement<Row>(`${SCOPE} AND state = 'staged'`)
      .get(input.attachmentId, input.user, input.projectId, input.cardId);
    if (row === undefined) {
      throw conversationNotFoundError();
    }
    app.statement("UPDATE attachments SET state = 'removed' WHERE id = ?").run(row.id);
    return toRecord({ ...row, state: 'removed' });
  });
}

/** Attach staged attachments to a queued message exactly once, rechecking
 *  submission ceilings. Re-attaching the same set is a no-op. */
export function attachToMessage(
  app: AppDatabase,
  input: {
    user: string;
    projectId: number;
    cardId: number;
    messageId: number;
    attachmentIds: number[];
  },
): AttachmentRecord[] {
  return withWriteTransaction(app, () => {
    requireCard(app, input.projectId, input.cardId);
    const msg = app
      .statement<{ id: number; user: string; project_id: number; card_id: number }>(
        'SELECT * FROM conversation_queued_messages WHERE id = ? AND user = ? AND project_id = ? AND card_id = ?',
      )
      .get(input.messageId, input.user, input.projectId, input.cardId);
    if (msg === undefined) {
      throw conversationNotFoundError();
    }
    const unique = [...new Set(input.attachmentIds)];
    if (unique.length === 0) {
      throw invalidConversationError('At least one attachment is required.');
    }
    const records: AttachmentRecord[] = [];
    for (const id of unique) {
      const alreadyLinked = app
        .statement<{ attachment_id: number }>(
          'SELECT attachment_id FROM attachment_links WHERE attachment_id = ? AND message_id = ?',
        )
        .get(id, input.messageId);
      if (alreadyLinked !== undefined) {
        records.push({
          ...toRecord(
            app.statement<Row>(`${SCOPE}`).get(id, input.user, input.projectId, input.cardId)!,
          ),
          state: 'attached',
        });
        continue;
      }
      const row = app
        .statement<Row>(`${SCOPE} AND state = 'staged'`)
        .get(id, input.user, input.projectId, input.cardId);
      if (row === undefined) {
        throw conversationNotFoundError();
      }
      records.push(toRecord(row));
    }
    checkSubmissionCeilings(records);
    const at = iso();
    for (const r of records) {
      const linked = app
        .statement<{ attachment_id: number }>(
          'SELECT attachment_id FROM attachment_links WHERE attachment_id = ? AND message_id = ?',
        )
        .get(r.id, input.messageId);
      if (linked === undefined) {
        const other = app
          .statement<{ message_id: number }>(
            'SELECT message_id FROM attachment_links WHERE attachment_id = ?',
          )
          .get(r.id);
        if (other !== undefined) {
          throw invalidConversationError(
            `Attachment ${String(r.id)} is already attached to another message.`,
          );
        }
        app
          .statement(
            'INSERT INTO attachment_links (attachment_id, message_id, attached_at) VALUES (?, ?, ?)',
          )
          .run(r.id, input.messageId, at);
        app
          .statement("UPDATE attachments SET state = 'attached' WHERE id = ? AND state = 'staged'")
          .run(r.id);
      }
    }
    return records.map((r) => ({ ...r, state: 'attached' as const }));
  });
}

/** Expire unattached staged uploads older than `ttlMs` (default 24h),
 *  deleting the row so the stored BLOB bytes are reclaimed. Attached rows
 *  are never touched. */
export function cleanupStagedAttachments(
  app: AppDatabase,
  ttlMs = 24 * 60 * 60 * 1000,
  now: Date = new Date(),
): number {
  const cutoff = new Date(now.getTime() - ttlMs).toISOString();
  return withWriteTransaction(app, () => {
    const info = app
      .statement("DELETE FROM attachments WHERE state = 'staged' AND created_at < ?")
      .run(cutoff);
    return Number(info.changes);
  });
}
