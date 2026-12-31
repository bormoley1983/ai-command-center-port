/**
 * R2 — information lifecycle for conversation surfaces: messages,
 * queued input, private drafts and attachments (incl. their derived
 * index rows in attachment_links). Extends the terminal-run retention
 * in preview.ts/deletion.ts to every eligible surface consistently:
 * preview (token-bound, read-only), hold, recoverable remove, recover,
 * and clean-up. Permanent deletion is a separate, explicit choice:
 * remove() tombstones rows for recovery; purgeRetentionTombstones()
 * with permanent:true destroys tombstones permanently.
 *
 * Rules:
 * - conversation_entries: all rows for the project are eligible.
 * - conversation_queued_messages: delivered/withdrawn/failed are
 *   eligible; queued/claimed/uncertain are held back (live work).
 * - attachments: staged/removed are eligible; attached rows survive
 *   while a link references them (their bytes stay). attachment_links
 *   for eligible attachments are removed first.
 * - conversation_drafts: private per-user composer state, distinct
 *   from archive/terminal history. Only removed when the preview and
 *   the removal both pass includePrivateDrafts:true.
 * - Holds: an active retention_holds row for a surface blocks its
 *   removal (409) and is surfaced in the preview.
 * - Indexes: SQLite indexes are maintained by the engine; the derived
 *   index rows that carry data are attachment_links, counted and
 *   removed with their attachments. No separate index rebuild needed.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withReadTransaction, withWriteTransaction } from '../db/transaction.js';
import { BoardError, projectNotFoundError } from '../board/errors.js';

export const SURFACES = [
  'conversation_entries',
  'conversation_queued_messages',
  'attachments',
  'conversation_drafts',
] as const;
export type Surface = (typeof SURFACES)[number];
export const SURFACE_PREVIEW_TTL_SECONDS = 900;

export interface SurfaceExclusion {
  category: string;
  count: number;
  reason: string;
}
export interface SurfacePreview {
  projectId: number;
  generatedAt: string;
  token: string;
  affected: Record<string, number>;
  excluded: SurfaceExclusion[];
  held: Surface[];
  drafts: { privateDrafts: number; included: boolean };
}
export interface SurfaceDeps {
  actor: string;
  now?: () => Date;
  includePrivateDrafts?: boolean;
}

function count(db: AppDatabase, sql: string, params: Array<number | string> = []): number {
  return (db.statement(sql).get(...params) as { count: number } | undefined)?.count ?? 0;
}
function serializeRow(row: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Uint8Array ? { __blob_b64: Buffer.from(v).toString('base64') } : v;
  }
  return JSON.stringify(out);
}
function reviveRow(payload: string): Record<string, unknown> {
  const parsed = JSON.parse(payload) as Record<string, unknown>;
  for (const [k, v] of Object.entries(parsed)) {
    if (
      v &&
      typeof v === 'object' &&
      '__blob_b64' in v &&
      typeof (v as { __blob_b64: unknown }).__blob_b64 === 'string'
    ) {
      parsed[k] = Buffer.from((v as { __blob_b64: string }).__blob_b64, 'base64');
    }
  }
  return parsed;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map(canonical));
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return JSON.stringify(value);
}
function tokenFor(projectId: number, scope: Record<string, unknown>, issuedAt: string): string {
  return `${issuedAt}:${createHash('sha256').update(canonical({ projectId, scope, issuedAt })).digest('hex')}`;
}
function assertProject(db: AppDatabase, projectId: number): void {
  if (!db.statement('SELECT id FROM projects WHERE id = ?').get(projectId)) {
    throw projectNotFoundError(projectId);
  }
}
function scopeOf(
  db: AppDatabase,
  projectId: number,
  includeDrafts: boolean,
): {
  affected: Record<string, number>;
  excluded: SurfaceExclusion[];
  held: Surface[];
  archiveBindings: Array<{
    cardId: number;
    archiveRevision: number;
    restoredAt: string | null;
    cardRevision: number;
  }>;
} {
  const affected: Record<string, number> = {
    conversation_entries: count(
      db,
      'SELECT COUNT(*) count FROM conversation_entries WHERE project_id = ?',
      [projectId],
    ),
    conversation_queued_messages: count(
      db,
      "SELECT COUNT(*) count FROM conversation_queued_messages WHERE project_id = ? AND status IN ('delivered','withdrawn','failed')",
      [projectId],
    ),
    attachments: count(
      db,
      "SELECT COUNT(*) count FROM attachments WHERE project_id = ? AND state IN ('staged','removed')",
      [projectId],
    ),
    attachment_links: count(
      db,
      "SELECT COUNT(*) count FROM attachment_links WHERE attachment_id IN (SELECT id FROM attachments WHERE project_id = ? AND state IN ('staged','removed')) OR message_id IN (SELECT id FROM conversation_queued_messages WHERE project_id = ? AND status IN ('delivered','withdrawn','failed'))",
      [projectId, projectId],
    ),
  };
  if (includeDrafts) {
    affected.conversation_drafts = count(
      db,
      'SELECT COUNT(*) count FROM conversation_drafts WHERE project_id = ?',
      [projectId],
    );
  }
  const excluded: SurfaceExclusion[] = [
    {
      category: 'live_queued_messages',
      count: count(
        db,
        "SELECT COUNT(*) count FROM conversation_queued_messages WHERE project_id = ? AND status IN ('queued','claimed','uncertain')",
        [projectId],
      ),
      reason: 'live queued input is not eligible for removal',
    },
    {
      category: 'attached_attachments',
      count: count(
        db,
        "SELECT COUNT(*) count FROM attachments WHERE project_id = ? AND state = 'attached' AND EXISTS (SELECT 1 FROM attachment_links l JOIN conversation_queued_messages m ON m.id = l.message_id WHERE l.attachment_id = attachments.id AND m.status IN ('queued','claimed','uncertain'))",
        [projectId],
      ),
      reason:
        'attached attachments survive while linked to a retained (live) message; links to eligible messages are detached with their message',
    },
  ];
  if (!includeDrafts) {
    excluded.push({
      category: 'private_drafts',
      count: count(db, 'SELECT COUNT(*) count FROM conversation_drafts WHERE project_id = ?', [
        projectId,
      ]),
      reason: 'private drafts are distinct from archive history; opt in with includePrivateDrafts',
    });
  }
  const held = (
    db
      .statement(
        'SELECT DISTINCT surface FROM retention_holds WHERE project_id = ? AND released_at IS NULL',
      )
      .all(projectId) as Array<{ surface: string }>
  ).map((r) => r.surface as Surface);
  const archiveBindings = db
    .statement(
      'SELECT a.card_id AS cardId, a.archive_revision AS archiveRevision, a.restored_at AS restoredAt, c.revision AS cardRevision FROM archived_cards a JOIN cards c ON c.id = a.card_id WHERE a.project_id = ? ORDER BY a.card_id',
    )
    .all(projectId) as Array<{
    cardId: number;
    archiveRevision: number;
    restoredAt: string | null;
    cardRevision: number;
  }>;
  return { affected, excluded, held, archiveBindings };
}
function checkToken(
  token: string,
  projectId: number,
  _includeDrafts: boolean,
  scope: ReturnType<typeof scopeOf>,
  now: Date,
): void {
  const sep = token.lastIndexOf(':');
  if (
    sep <= 0 ||
    !/^[0-9a-f]{64}$/.test(token.slice(sep + 1)) ||
    Number.isNaN(Date.parse(token.slice(0, sep)))
  ) {
    throw new BoardError(400, 'Malformed retention surface preview token');
  }
  const issuedAt = token.slice(0, sep);
  if (
    tokenFor(
      projectId,
      {
        affected: scope.affected,
        excluded: scope.excluded.map((e) => ({ category: e.category, count: e.count })),
        held: scope.held,
        archiveBindings: scope.archiveBindings,
      },
      issuedAt,
    ) !== token
  ) {
    throw new BoardError(
      409,
      'Retention surface confirmation is stale: the previewed scope changed — re-preview before confirming',
    );
  }
  const age = now.getTime() - Date.parse(issuedAt);
  if (age < 0) {
    throw new BoardError(409, 'Retention surface preview issuedAt is in the future');
  }
  if (age > SURFACE_PREVIEW_TTL_SECONDS * 1000) {
    throw new BoardError(
      409,
      `Retention surface preview has expired (>${SURFACE_PREVIEW_TTL_SECONDS}s)`,
    );
  }
}

export function previewRetentionSurfaces(
  db: AppDatabase,
  projectId: number,
  nowFn: () => Date = () => new Date(),
  opts: { includePrivateDrafts?: boolean } = {},
): SurfacePreview {
  return withReadTransaction(db, () => {
    assertProject(db, projectId);
    const includeDrafts = opts.includePrivateDrafts ?? false;
    const scope = scopeOf(db, projectId, includeDrafts);
    const generatedAt = nowFn().toISOString();
    return {
      projectId,
      generatedAt,
      token: tokenFor(
        projectId,
        {
          affected: scope.affected,
          excluded: scope.excluded.map((e) => ({ category: e.category, count: e.count })),
          held: scope.held,
          archiveBindings: scope.archiveBindings,
        },
        generatedAt,
      ),
      affected: scope.affected,
      excluded: scope.excluded,
      held: scope.held,
      drafts: {
        privateDrafts: count(
          db,
          'SELECT COUNT(*) count FROM conversation_drafts WHERE project_id = ?',
          [projectId],
        ),
        included: includeDrafts,
      },
    };
  });
}

export function placeRetentionHold(
  db: AppDatabase,
  projectId: number,
  surface: string,
  deps: SurfaceDeps,
): { id: number; projectId: number; surface: string } {
  if (!(SURFACES as readonly string[]).includes(surface)) {
    throw new BoardError(400, `Invalid retention surface: ${surface}`);
  }
  return withWriteTransaction(db, () => {
    assertProject(db, projectId);
    const now = (deps.now?.() ?? new Date()).toISOString();
    const r = db
      .statement(
        'INSERT INTO retention_holds (project_id, surface, actor, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(projectId, surface, deps.actor, now);
    return { id: Number(r.lastInsertRowid), projectId, surface };
  });
}
export function releaseRetentionHold(
  db: AppDatabase,
  projectId: number,
  holdId: number,
  deps: SurfaceDeps,
): { holdId: number; projectId: number; releasedAt: string } {
  return withWriteTransaction(db, () => {
    assertProject(db, projectId);
    const releasedAt = (deps.now?.() ?? new Date()).toISOString();
    const r = db
      .statement(
        'UPDATE retention_holds SET released_at = ? WHERE project_id = ? AND id = ? AND released_at IS NULL',
      )
      .run(releasedAt, projectId, holdId);
    if (r.changes === 0) {
      throw new BoardError(
        404,
        `Retention hold not found in project ${projectId} or already released: ${holdId}`,
      );
    }
    return { holdId, projectId, releasedAt };
  });
}

interface Row {
  id: number;
  [k: string]: unknown;
}
function tombstoneAndDelete(
  db: AppDatabase,
  batchId: string,
  projectId: number,
  surface: string,
  rows: Row[],
  nowIso: string,
  actor: string,
  deleteSql: string,
  params: Array<number | string>,
): number {
  for (const row of rows) {
    db.statement(
      'INSERT INTO retention_tombstones (batch_id, project_id, surface, row_id, payload, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(batchId, projectId, surface, row.id, serializeRow(row), actor, nowIso);
  }
  db.statement(deleteSql).run(...params);
  return rows.length;
}

export function removeRetentionSurfaces(
  db: AppDatabase,
  projectId: number,
  token: string,
  deps: SurfaceDeps,
): { projectId: number; batchId: string; removed: Record<string, number> } {
  return withWriteTransaction(db, () => {
    assertProject(db, projectId);
    const includeDrafts = deps.includePrivateDrafts ?? false;
    const now = deps.now?.() ?? new Date();
    const scope = scopeOf(db, projectId, includeDrafts);
    checkToken(token, projectId, includeDrafts, scope, now);
    for (const surface of scope.held) {
      throw new BoardError(409, `Retention surface is on hold: ${surface}`);
    }
    const batchId = randomUUID();
    const nowIso = now.toISOString();
    const removed: Record<string, number> = {};
    // Detach derived index rows first: links to eligible queued messages
    // (attachment_links.message_id has no ON DELETE CASCADE) and links
    // of staged/removed attachments. Attached bytes survive; only the
    // link to the removed message is dropped.
    removed.attachment_links =
      Number(
        db
          .statement(
            "DELETE FROM attachment_links WHERE message_id IN (SELECT id FROM conversation_queued_messages WHERE project_id = ? AND status IN ('delivered','withdrawn','failed'))",
          )
          .run(projectId).changes,
      ) +
      Number(
        db
          .statement(
            "DELETE FROM attachment_links WHERE attachment_id IN (SELECT id FROM attachments WHERE project_id = ? AND state IN ('staged','removed'))",
          )
          .run(projectId).changes,
      );
    const atts = db
      .statement("SELECT * FROM attachments WHERE project_id = ? AND state IN ('staged','removed')")
      .all(projectId) as Row[];
    removed.attachments = tombstoneAndDelete(
      db,
      batchId,
      projectId,
      'attachments',
      atts,
      nowIso,
      deps.actor,
      "DELETE FROM attachments WHERE project_id = ? AND state IN ('staged','removed')",
      [projectId],
    );
    const queued = db
      .statement(
        "SELECT * FROM conversation_queued_messages WHERE project_id = ? AND status IN ('delivered','withdrawn','failed')",
      )
      .all(projectId) as Row[];
    removed.conversation_queued_messages = tombstoneAndDelete(
      db,
      batchId,
      projectId,
      'conversation_queued_messages',
      queued,
      nowIso,
      deps.actor,
      "DELETE FROM conversation_queued_messages WHERE project_id = ? AND status IN ('delivered','withdrawn','failed')",
      [projectId],
    );
    const entries = db
      .statement('SELECT * FROM conversation_entries WHERE project_id = ?')
      .all(projectId) as Row[];
    removed.conversation_entries = tombstoneAndDelete(
      db,
      batchId,
      projectId,
      'conversation_entries',
      entries,
      nowIso,
      deps.actor,
      'DELETE FROM conversation_entries WHERE project_id = ?',
      [projectId],
    );
    if (includeDrafts) {
      const drafts = db
        .statement('SELECT * FROM conversation_drafts WHERE project_id = ?')
        .all(projectId) as Array<Row & { user: string; purpose: string }>;
      // Drafts have no integer id; tombstone keyed by row_id=0 with full payload, delete by composite key.
      for (const d of drafts) {
        db.statement(
          'INSERT INTO retention_tombstones (batch_id, project_id, surface, row_id, payload, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(batchId, projectId, 'conversation_drafts', 0, serializeRow(d), deps.actor, nowIso);
      }
      removed.conversation_drafts = Number(
        db.statement('DELETE FROM conversation_drafts WHERE project_id = ?').run(projectId).changes,
      );
    }
    return { projectId, batchId, removed };
  });
}

export function recoverRetentionSurfaces(
  db: AppDatabase,
  projectId: number,
  batchId: string,
  _deps: SurfaceDeps,
): { projectId: number; batchId: string; restored: Record<string, number> } {
  return withWriteTransaction(db, () => {
    assertProject(db, projectId);
    const rows = db
      .statement(
        'SELECT * FROM retention_tombstones WHERE project_id = ? AND batch_id = ? ORDER BY id',
      )
      .all(projectId, batchId) as Array<{ id: number; surface: string; payload: string }>;
    if (rows.length === 0) {
      throw new BoardError(
        404,
        `No recoverable retention batch: ${batchId} (already recovered or permanently purged)`,
      );
    }
    const restored: Record<string, number> = {};
    const insertRow = (table: string, row: Record<string, unknown>): void => {
      const cols = Object.keys(row);
      db.statement(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      ).run(...cols.map((c) => row[c] as never));
    };
    const recoveredIds: number[] = [];
    for (const surface of [
      'attachments',
      'conversation_queued_messages',
      'conversation_entries',
      'conversation_drafts',
    ] as const) {
      let n = 0;
      for (const r of rows.filter((x) => x.surface === surface)) {
        try {
          insertRow(surface, reviveRow(r.payload));
          recoveredIds.push(r.id);
          n += 1;
        } catch {
          /* duplicate/conflict: keep this tombstone for a later recovery attempt */
        }
      }
      if (n) {
        restored[surface] = n;
      }
    }
    if (recoveredIds.length > 0) {
      db.statement(
        `DELETE FROM retention_tombstones WHERE id IN (${recoveredIds.map(() => '?').join(', ')})`,
      ).run(...recoveredIds);
    }
    return { projectId, batchId, restored };
  });
}

/** Clean up: permanently purge tombstones. Without permanent:true this is
 *  a no-op guard (returns 0) so cleanup can never silently destroy the
 *  recovery path. */
export function purgeRetentionTombstones(
  db: AppDatabase,
  projectId: number,
  deps: SurfaceDeps & { permanent: boolean },
): { projectId: number; purged: number } {
  if (!deps.permanent) {
    return { projectId, purged: 0 };
  }
  return withWriteTransaction(db, () => {
    assertProject(db, projectId);
    const r = db.statement('DELETE FROM retention_tombstones WHERE project_id = ?').run(projectId);
    return { projectId, purged: Number(r.changes) };
  });
}
