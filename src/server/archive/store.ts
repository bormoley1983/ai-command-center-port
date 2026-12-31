/**
 * D6a archive: manual/auto-preview archive, paged search over archived
 * history, and restore. Archiving records metadata only — card,
 * conversation, attempts and events are never copied or deleted.
 * Permanent deletion stays with the R2 retention preview/delete path.
 * Eligibility: done, not queued, no active retention hold for the
 * project, and not within a restore re-archive suppression window.
 * Search is literal, Unicode-aware (JS case-fold via toLowerCase on
 * stored text), bounded terms, archived-only, user/agent conversation
 * only (tool/system, drafts and protected fields excluded).
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction, withReadTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import {
  BoardError,
  cardNotFoundError,
  projectNotFoundError,
  staleRevisionError,
} from '../board/errors.js';
import { listAttempts } from '../board/attempts.js';

export const MAX_ARCHIVE_SEARCH_TERMS = 5;
export const MAX_ARCHIVE_TERM_LENGTH = 200;
export const MAX_ARCHIVE_PAGE_LIMIT = 50;
export const DEFAULT_REARCHIVE_SUPPRESSION_DAYS = 30;

export interface ArchiveDeps {
  actor: string;
  now?: () => Date;
}
export interface ArchivedRecord {
  cardId: number;
  projectId: number;
  title: string;
  details: string;
  area: string;
  status: string;
  revision: number;
  archivedAt: string;
  archiveRevision: number;
  attemptCount: number;
  lastActor: string | null;
}
export interface ArchiveSettings {
  projectId: number;
  autoArchiveEnabled: boolean;
  autoAfterDays: number | null;
  revision: number;
}
export interface ArchivePreviewItem {
  cardId: number;
  title: string;
  updatedAt: string;
  reason: string;
}
export interface ArchiveSearchHit extends ArchivedRecord {
  matchedIn: 'title' | 'details' | 'conversation';
  snippet: string;
  turnSeq: number | null;
}
export interface ArchiveSearchResult {
  hits: ArchiveSearchHit[];
  nextCursor: string | null;
  total: number;
}

function bad(msg: string): BoardError {
  return new BoardError(400, msg);
}
function conflict(msg: string): BoardError {
  return new BoardError(409, msg);
}
function nowIso(deps: ArchiveDeps): string {
  return (deps.now?.() ?? new Date()).toISOString();
}
function addDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 86400000).toISOString();
}
function hasActiveHold(app: AppDatabase, projectId: number): boolean {
  return (
    (app
      .statement<{ c: number }>(
        'SELECT COUNT(*) AS c FROM retention_holds WHERE project_id=? AND released_at IS NULL',
      )
      .get(projectId)?.c ?? 0) > 0
  );
}
export function isArchived(app: AppDatabase, cardId: number): boolean {
  return (
    app
      .statement<{ c: number }>(
        'SELECT COUNT(*) AS c FROM archived_cards WHERE card_id=? AND restored_at IS NULL',
      )
      .get(cardId)?.c === 1
  );
}
function lastActor(app: AppDatabase, cardId: number): string | null {
  return (
    app
      .statement<{ actor: string }>(
        'SELECT actor FROM events WHERE payload LIKE ? ORDER BY seq DESC LIMIT 1',
      )
      .get(`%"cardId":${String(cardId)}%`)?.actor ?? null
  );
}
interface CardRow {
  id: number;
  project_id: number;
  area: string;
  title: string;
  details: string;
  status: string;
  revision: number;
  in_queue: number;
  updated_at: string;
}
function getCardRow(app: AppDatabase, cardId: number): CardRow | undefined {
  return app.statement<CardRow>('SELECT * FROM cards WHERE id=?').get(cardId);
}
export function assertArchiveEligible(app: AppDatabase, card: CardRow, now: string): void {
  if (card.status !== 'done') {
    throw conflict(
      `Card ${card.id} is not done (status: ${card.status}); only done work can be archived.`,
    );
  }
  if (card.in_queue === 1) {
    throw conflict(`Card ${card.id} is queued; queued work cannot be archived.`);
  }
  if (hasActiveHold(app, card.project_id)) {
    throw conflict(`Project ${card.project_id} has an active retention hold; archive is blocked.`);
  }
  if (isArchived(app, card.id)) {
    throw conflict(`Card ${card.id} is already archived.`);
  }
  if (
    app
      .statement<{ c: number }>(
        "SELECT COUNT(*) AS c FROM attempts WHERE card_id=? AND status='running'",
      )
      .get(card.id)?.c
  ) {
    throw conflict(`Card ${card.id} has a running attempt; archive is blocked.`);
  }
  if (
    app
      .statement<{ c: number }>(
        "SELECT COUNT(*) AS c FROM conversation_queued_messages WHERE card_id=? AND status IN ('queued','claimed','uncertain')",
      )
      .get(card.id)?.c
  ) {
    throw conflict(`Card ${card.id} has pending or uncertain queued input; archive is blocked.`);
  }
  const sup = app
    .statement<{ until: string; restored_at: string | null }>(
      'SELECT rearchive_suppressed_until AS until, restored_at FROM archived_cards WHERE card_id=? ORDER BY archived_at DESC LIMIT 1',
    )
    .get(card.id);
  if (sup && sup.restored_at !== null && sup.until > now) {
    throw conflict(
      `Card ${card.id} is within its re-archive suppression window until ${sup.until}.`,
    );
  }
}
function isEligible(app: AppDatabase, card: CardRow, now: string): boolean {
  try {
    assertArchiveEligible(app, card, now);
    return true;
  } catch {
    return false;
  }
}
export function getArchiveSettings(app: AppDatabase, projectId: number): ArchiveSettings {
  const p = app.statement<{ id: number }>('SELECT id FROM projects WHERE id=?').get(projectId);
  if (!p) {
    throw projectNotFoundError(projectId);
  }
  const row = app
    .statement<{ auto_archive_enabled: number; auto_after_days: number | null; revision: number }>(
      'SELECT * FROM archive_settings WHERE project_id=?',
    )
    .get(projectId);
  return row
    ? {
        projectId,
        autoArchiveEnabled: row.auto_archive_enabled === 1,
        autoAfterDays: row.auto_after_days,
        revision: row.revision,
      }
    : { projectId, autoArchiveEnabled: false, autoAfterDays: null, revision: 1 };
}
export function updateArchiveSettings(
  app: AppDatabase,
  projectId: number,
  input: { autoArchiveEnabled?: boolean; autoAfterDays?: number | null; expectedRevision: number },
  _deps: ArchiveDeps,
): ArchiveSettings {
  if (
    input.autoAfterDays !== undefined &&
    input.autoAfterDays !== null &&
    (!Number.isSafeInteger(input.autoAfterDays) ||
      input.autoAfterDays < 1 ||
      input.autoAfterDays > 3650)
  ) {
    throw bad('autoAfterDays must be a positive integer up to 3650.');
  }
  if (
    input.autoArchiveEnabled === true &&
    (input.autoAfterDays === undefined || input.autoAfterDays === null)
  ) {
    const cur = getArchiveSettings(app, projectId);
    if (cur.autoAfterDays === null) {
      throw bad('Enabling automatic archive requires a positive autoAfterDays.');
    }
  }
  return withWriteTransaction(app, () => {
    const cur = getArchiveSettings(app, projectId);
    if (input.expectedRevision !== cur.revision) {
      throw staleRevisionError(input.expectedRevision, cur.revision);
    }
    const enabled = input.autoArchiveEnabled ?? cur.autoArchiveEnabled;
    const days = input.autoAfterDays !== undefined ? input.autoAfterDays : cur.autoAfterDays;
    if (enabled && days === null) {
      throw bad('Enabling automatic archive requires a positive autoAfterDays.');
    }
    app
      .statement(
        'INSERT INTO archive_settings(project_id,auto_archive_enabled,auto_after_days,revision) VALUES(?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET auto_archive_enabled=excluded.auto_archive_enabled, auto_after_days=excluded.auto_after_days, revision=revision+1',
      )
      .run(projectId, enabled ? 1 : 0, days, input.expectedRevision + 1);
    return getArchiveSettings(app, projectId);
  });
}
export function previewAutoArchive(
  app: AppDatabase,
  projectId: number,
  days?: number,
  deps?: ArchiveDeps,
): { projectId: number; days: number; items: ArchivePreviewItem[] } {
  const settings = getArchiveSettings(app, projectId);
  const effective = days ?? settings.autoAfterDays;
  if (effective === null || !Number.isSafeInteger(effective) || effective < 1) {
    throw bad(
      'Auto-archive preview requires a positive days value (configure autoAfterDays first).',
    );
  }
  const now = nowIso(deps ?? { actor: '' });
  const cutoff = addDays(now, -effective);
  const rows = app
    .statement<CardRow>(
      "SELECT * FROM cards WHERE project_id=? AND status='done' AND in_queue=0 AND updated_at<=? ORDER BY updated_at, id",
    )
    .all(projectId, cutoff);
  const items = rows
    .filter((c) => isEligible(app, c, now))
    .map((c) => ({
      cardId: c.id,
      title: c.title,
      updatedAt: c.updated_at,
      reason: `done and last edited at least ${effective} days ago`,
    }));
  return { projectId, days: effective, items };
}
export const MAX_AUTO_ARCHIVE_BATCH = 50;
export function runAutoArchive(
  app: AppDatabase,
  projectId: number,
  deps: ArchiveDeps,
): { projectId: number; archived: number; skipped: number; eligible: number } {
  const settings = getArchiveSettings(app, projectId);
  if (!settings.autoArchiveEnabled || settings.autoAfterDays === null) {
    throw bad('Automatic archive is not enabled for this project.');
  }
  const preview = previewAutoArchive(app, projectId, settings.autoAfterDays, deps);
  let archived = 0;
  let skipped = 0;
  for (const item of preview.items.slice(0, MAX_AUTO_ARCHIVE_BATCH)) {
    try {
      const card = getCardRow(app, item.cardId);
      if (!card) {
        skipped += 1;
        continue;
      }
      archiveCard(app, item.cardId, card.revision, deps);
      archived += 1;
    } catch {
      skipped += 1;
    }
  }
  return { projectId, archived, skipped, eligible: preview.items.length };
}
export function archiveCard(
  app: AppDatabase,
  cardId: number,
  expectedRevision: number,
  deps: ArchiveDeps,
): ArchivedRecord {
  const now = nowIso(deps);
  return withWriteTransaction(app, () => {
    const card = getCardRow(app, cardId);
    if (!card) {
      throw cardNotFoundError(cardId);
    }
    if (expectedRevision !== card.revision) {
      throw staleRevisionError(expectedRevision, card.revision);
    }
    assertArchiveEligible(app, card, now);
    const supDays =
      getArchiveSettings(app, card.project_id).autoAfterDays ?? DEFAULT_REARCHIVE_SUPPRESSION_DAYS;
    const newRevision = card.revision + 1;
    const bumped = app
      .statement('UPDATE cards SET revision=?, updated_at=? WHERE id=? AND revision=?')
      .run(newRevision, now, cardId, card.revision);
    if (Number(bumped.changes) !== 1) {
      throw staleRevisionError(expectedRevision, card.revision);
    }
    app
      .statement(
        'INSERT INTO archived_cards(card_id,project_id,archived_at,archive_revision,restored_at,rearchive_suppressed_until) VALUES(?,?,?,?,NULL,?) ON CONFLICT(card_id) DO UPDATE SET project_id=excluded.project_id, archived_at=excluded.archived_at, archive_revision=excluded.archive_revision, restored_at=NULL, rearchive_suppressed_until=excluded.rearchive_suppressed_until',
      )
      .run(cardId, card.project_id, now, newRevision, addDays(now, supDays));
    appendEvent(
      app,
      {
        type: 'card.archived',
        actor: deps.actor,
        payload: { cardId, projectId: card.project_id, archiveRevision: newRevision },
      },
      { now: deps.now },
    );
    return {
      cardId,
      projectId: card.project_id,
      title: card.title,
      details: card.details,
      area: card.area,
      status: card.status,
      revision: newRevision,
      archivedAt: now,
      archiveRevision: newRevision,
      attemptCount: listAttempts(app, cardId).length,
      lastActor: lastActor(app, cardId),
    };
  });
}
function snippet(text: string, term: string): string {
  const idx = text.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) {
    return text.slice(0, 160);
  }
  const start = Math.max(0, idx - 40);
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, Math.min(text.length, idx + term.length + 80)) +
    (idx + term.length + 80 < text.length ? '…' : '')
  );
}
export function searchArchive(
  app: AppDatabase,
  input: { projectId?: number; query: string; limit?: number; cursor?: string },
  _deps?: ArchiveDeps,
): ArchiveSearchResult {
  const terms = input.query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    throw bad('Archive search requires a non-empty query.');
  }
  if (terms.length > MAX_ARCHIVE_SEARCH_TERMS) {
    throw bad(`Archive search allows at most ${MAX_ARCHIVE_SEARCH_TERMS} terms.`);
  }
  if (terms.some((t) => t.length > MAX_ARCHIVE_TERM_LENGTH)) {
    throw bad(`Archive search terms must be at most ${MAX_ARCHIVE_TERM_LENGTH} characters.`);
  }
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ARCHIVE_PAGE_LIMIT) {
    throw bad(`limit must be between 1 and ${MAX_ARCHIVE_PAGE_LIMIT}.`);
  }
  if (
    input.projectId !== undefined &&
    !app.statement<{ id: number }>('SELECT id FROM projects WHERE id=?').get(input.projectId)
  ) {
    throw projectNotFoundError(input.projectId);
  }
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({ p: input.projectId ?? null, q: terms.map((t) => t.toLowerCase()).sort() }),
    )
    .digest('hex');
  let after: { archivedAt: string; cardId: number } | null = null;
  if (input.cursor) {
    try {
      const dec = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as {
        fp: string;
        archivedAt: string;
        cardId: number;
      };
      if (dec.fp !== fingerprint) {
        throw new Error('stale');
      }
      after = dec;
    } catch {
      throw conflict(
        'Archive search cursor is stale or bound to different filters; restart the search.',
      );
    }
  }
  const escapeLike = (s: string): string =>
    s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  const termClauses: string[] = [];
  const params: (string | number)[] = [];
  for (const term of terms) {
    const pat = `%${escapeLike(term.toLowerCase())}%`;
    termClauses.push(
      "(LOWER(c.title) LIKE ? ESCAPE '\\' OR LOWER(c.details) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM conversation_entries e WHERE e.card_id = a.card_id AND e.kind IN ('user','agent') AND LOWER(e.body) LIKE ? ESCAPE '\\'))",
    );
    params.push(pat, pat, pat);
  }
  const where = [`a.restored_at IS NULL`, `(${termClauses.join(' OR ')})`];
  const baseParams: (string | number)[] = [...params];
  if (input.projectId !== undefined) {
    where.push('a.project_id = ?');
    baseParams.push(input.projectId);
  }
  if (after) {
    where.push('(a.archived_at, a.card_id) > (?, ?)');
    baseParams.push(after.archivedAt, after.cardId);
  }
  const whereSql = where.join(' AND ');
  return withReadTransaction(app, () => {
    const totalRow = app
      .statement<{ c: number }>(
        `SELECT COUNT(*) AS c FROM archived_cards a JOIN cards c ON c.id = a.card_id WHERE ${whereSql}`,
      )
      .get(...baseParams) as { c: number } | undefined;
    const candidates = app
      .statement<{
        card_id: number;
        project_id: number;
        archived_at: string;
        archive_revision: number;
        title: string;
        details: string;
        area: string;
        status: string;
        revision: number;
      }>(
        `SELECT a.card_id, a.project_id, a.archived_at, a.archive_revision, c.title, c.details, c.area, c.status, c.revision FROM archived_cards a JOIN cards c ON c.id = a.card_id WHERE ${whereSql} ORDER BY a.archived_at, a.card_id LIMIT ?`,
      )
      .all(...baseParams, limit + 1);
    const hits: ArchiveSearchHit[] = [];
    for (const row of candidates.slice(0, limit)) {
      let matched: ArchiveSearchHit | null = null;
      for (const term of terms) {
        const base = {
          cardId: row.card_id,
          projectId: row.project_id,
          title: row.title,
          details: row.details,
          area: row.area,
          status: row.status,
          revision: row.revision,
          archivedAt: row.archived_at,
          archiveRevision: row.archive_revision,
          attemptCount: listAttempts(app, row.card_id).length,
          lastActor: lastActor(app, row.card_id),
        };
        if (row.title.toLowerCase().includes(term.toLowerCase())) {
          matched = {
            ...base,
            matchedIn: 'title',
            snippet: snippet(row.title, term),
            turnSeq: null,
          };
          break;
        }
        if (row.details.toLowerCase().includes(term.toLowerCase())) {
          matched = {
            ...base,
            matchedIn: 'details',
            snippet: snippet(row.details, term),
            turnSeq: null,
          };
          break;
        }
        const entry = app
          .statement<{ seq: number; body: string }>(
            "SELECT seq, body FROM conversation_entries WHERE card_id=? AND kind IN ('user','agent') AND LOWER(body) LIKE ? ESCAPE '\\' ORDER BY seq LIMIT 1",
          )
          .get(row.card_id, `%${escapeLike(term.toLowerCase())}%`);
        if (entry) {
          matched = {
            ...base,
            matchedIn: 'conversation',
            snippet: snippet(entry.body, term),
            turnSeq: entry.seq,
          };
          break;
        }
      }
      if (matched) {
        hits.push(matched);
      }
    }
    const last = hits[hits.length - 1];
    const nextCursor =
      candidates.length > limit && last
        ? Buffer.from(
            JSON.stringify({ fp: fingerprint, archivedAt: last.archivedAt, cardId: last.cardId }),
            'utf8',
          ).toString('base64url')
        : null;
    return { hits, nextCursor, total: totalRow?.c ?? 0 };
  });
}
export function restoreCard(
  app: AppDatabase,
  cardId: number,
  input: { expectedRevision: number; archiveRevision: number; proposedArea?: string },
  deps: ArchiveDeps,
): ArchivedRecord & { restored: boolean } {
  const now = nowIso(deps);
  return withWriteTransaction(app, () => {
    const card = getCardRow(app, cardId);
    if (!card) {
      throw cardNotFoundError(cardId);
    }
    const arch = app
      .statement<{ archived_at: string; archive_revision: number }>(
        'SELECT * FROM archived_cards WHERE card_id=? AND restored_at IS NULL',
      )
      .get(cardId);
    if (!arch) {
      throw conflict(
        `Card ${cardId} is not currently archived; restore is only valid once, from an archived state.`,
      );
    }
    if (input.archiveRevision !== arch.archive_revision) {
      throw conflict(
        `Archive revision mismatch (expected ${arch.archive_revision}, got ${input.archiveRevision}); reload the archive entry.`,
      );
    }
    if (input.expectedRevision !== card.revision) {
      throw staleRevisionError(input.expectedRevision, card.revision);
    }
    if (hasActiveHold(app, card.project_id)) {
      throw conflict(
        `Project ${card.project_id} has an active retention hold; restore is blocked.`,
      );
    }
    const area = input.proposedArea ?? card.area;
    app
      .statement(
        'UPDATE cards SET status=?, area=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?',
      )
      .run('open', area, now, cardId, card.revision);
    const supDays =
      getArchiveSettings(app, card.project_id).autoAfterDays ?? DEFAULT_REARCHIVE_SUPPRESSION_DAYS;
    app
      .statement(
        'UPDATE archived_cards SET restored_at=?, rearchive_suppressed_until=? WHERE card_id=? AND restored_at IS NULL',
      )
      .run(now, addDays(now, supDays), cardId);
    appendEvent(
      app,
      {
        type: 'card.restored',
        actor: deps.actor,
        payload: {
          cardId,
          projectId: card.project_id,
          archiveRevision: arch.archive_revision,
          proposedArea: area,
        },
      },
      { now: deps.now },
    );
    const updated = getCardRow(app, cardId)!;
    return {
      cardId,
      projectId: updated.project_id,
      title: updated.title,
      details: updated.details,
      area: updated.area,
      status: updated.status,
      revision: updated.revision,
      archivedAt: arch.archived_at,
      archiveRevision: arch.archive_revision,
      attemptCount: listAttempts(app, cardId).length,
      lastActor: lastActor(app, cardId),
      restored: true,
    };
  });
}
export function archiveStats(app: AppDatabase): {
  totalArchived: number;
  byProject: { projectId: number; count: number }[];
} {
  const rows = app
    .statement<{ project_id: number; c: number }>(
      'SELECT project_id, COUNT(*) AS c FROM archived_cards WHERE restored_at IS NULL GROUP BY project_id ORDER BY project_id',
    )
    .all();
  return {
    totalArchived: rows.reduce((s, r) => s + r.c, 0),
    byProject: rows.map((r) => ({ projectId: r.project_id, count: r.c })),
  };
}
