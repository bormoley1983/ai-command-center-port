/**
 * F5-6 slice 2 — the progress-log projection (ADR 0011).
 *
 * buildProgressLog reads the AUTHORITATIVE database state (the project
 * revision + its runs' events + retention events) and produces the allowlist
 * log content. Sanitization is BY CONSTRUCTION: summaries are built only from
 * the event type, the run id, and (for transitions) short validated state
 * labels — the raw payload is never projected, so secrets / full transcripts
 * / model-controlled text cannot reach the log.
 *
 * publishProgressLog writes the whole-file projection to the project root as
 * an atomic, identity-verified replacement (safe-write.ts), SERIALIZED per
 * project (an in-process per-project lock — the service is single-process).
 */
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import {
  ProgressLogError,
  LOG_FILE_NAME,
  FORMAT_VERSION,
  PROJECTION_VERSION,
  type BuildProgressLogResult,
  type ProgressLogEntry,
  type ProgressLogEntryKind,
  type ProgressLogHeader,
  type PublishProgressLogResult,
} from './types.js';
import {
  pinDirectoryIdentity,
  safeWriteFileVerified,
  type SafeWriteOptions,
} from './safe-write.js';

/** Event types mapped to each log entry kind (allowlist). */
const RUN_TRANSITION_TYPES = new Set(['run.transitioned']);
const RETENTION_TYPES = new Set(['retention.deletion_started', 'retention.deletion_completed']);
const TASK_EVENT_TYPES = new Set([
  'card.created',
  'card.updated',
  'attempt.started',
  'attempt.finished',
  'run.created',
  'proposal.assembled',
  'check.recorded',
  'review.recorded',
]);

/** Cap a state label so a long transcript cannot ride a transition summary. */
const MAX_LABEL = 64;

function safeLabel(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL) {
    return null;
  }
  // Only short identifier-like labels are projected (no whitespace runs, no
  // control characters) — a transcript or model sentence is rejected.
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

interface EventRow {
  seq: number;
  type: string;
  occurred_at: string;
  payload: string;
  run_id: number | null;
}

function kindFor(type: string): ProgressLogEntryKind | null {
  if (RUN_TRANSITION_TYPES.has(type)) {
    return 'run_transition';
  }
  if (RETENTION_TYPES.has(type)) {
    return 'retention_event';
  }
  if (TASK_EVENT_TYPES.has(type)) {
    return 'task_event';
  }
  return null;
}

function summarize(type: string, kind: ProgressLogEntryKind, payloadText: string): string {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  if (kind === 'run_transition') {
    const from = safeLabel(payload['from']);
    const to = safeLabel(payload['to']);
    if (from !== null && to !== null) {
      return `${type}: ${from} -> ${to}`;
    }
    return type;
  }
  // task_event / retention_event: the event type IS the summary (no payload
  // content is ever projected).
  return type;
}

/**
 * Build the projection content (header + allowlist entries) from the
 * authoritative database state. Pure read — no filesystem access.
 */
export { ProgressLogError };
export type { ProgressLogEntry };

export function buildProgressLog(db: AppDatabase, projectId: number): BuildProgressLogResult {
  const projectRow = db.statement('SELECT revision FROM projects WHERE id = ?').get(projectId) as
    { revision: number } | undefined;
  if (projectRow === undefined) {
    throw new ProgressLogError('project-not-found', `project ${String(projectId)} not found`);
  }
  const revision = projectRow.revision;

  const runRows = db.statement('SELECT id FROM runs WHERE project_id = ?').all(projectId) as {
    id: number;
  }[];
  const runIds = runRows.map((r) => r.id);

  // The project's runs' events + the retention events (run_id NULL).
  const placeholders = runIds.map(() => '?').join(',');
  const eventRows: EventRow[] =
    runIds.length > 0
      ? (db
          .statement(
            `SELECT seq, type, occurred_at, payload, run_id FROM events WHERE run_id IN (${placeholders}) ORDER BY seq`,
          )
          .all(...runIds) as EventRow[])
      : [];
  const retentionRows = db
    .statement(
      "SELECT seq, type, occurred_at, payload, run_id FROM events WHERE run_id IS NULL AND type IN ('retention.deletion_started', 'retention.deletion_completed') ORDER BY seq",
    )
    .all() as EventRow[];

  const entries: ProgressLogEntry[] = [];
  let seq = 0;
  const allEvents = [...eventRows, ...retentionRows].sort((a, b) => a.seq - b.seq);
  for (const row of allEvents) {
    const kind = kindFor(row.type);
    if (kind === null) {
      continue; // unlisted event types are never projected
    }
    seq += 1;
    entries.push({
      seq,
      ts: row.occurred_at,
      kind,
      summary: summarize(row.type, kind, row.payload),
      run_id: row.run_id,
      projection_revision: revision,
    });
  }

  const header: ProgressLogHeader = {
    kind: 'header',
    disclosed: true,
    generator: 'ai-command-center service (bookkeeping — not a patch effect)',
    projection_version: PROJECTION_VERSION,
    generated_at: new Date().toISOString(),
    authority: 'the database is authoritative; this log is a projection',
    format_version: FORMAT_VERSION,
  };
  return { header, entries };
}

// --- Per-project serialization (the service is single-process). -------------
const projectLocks = new Map<number, Promise<unknown>>();

function withProjectLock<T>(projectId: number, fn: () => Promise<T> | T): Promise<T> {
  const prev = projectLocks.get(projectId) ?? Promise.resolve();
  const result = prev.then(
    () => fn(),
    () => fn(), // run even if the previous publish rejected
  );
  projectLocks.set(
    projectId,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}

/**
 * Publish the whole-file projection to `<project root>/.ai-progress.log` as
 * an atomic, identity-verified replacement, serialized per project. Surfaces
 * a typed ProgressLogError on any failure (never silent).
 */
export function publishProgressLog(
  db: AppDatabase,
  projectId: number,
  options: SafeWriteOptions = {},
): Promise<PublishProgressLogResult> {
  return withProjectLock(projectId, () => {
    const projectRow = db
      .statement('SELECT root_path, revision FROM projects WHERE id = ?')
      .get(projectId) as { root_path: string; revision: number } | undefined;
    if (projectRow === undefined) {
      throw new ProgressLogError('project-not-found', `project ${String(projectId)} not found`);
    }
    // Resolve + pin the root identity (fail closed if the root is missing).
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(projectRow.root_path);
    } catch (err) {
      throw new ProgressLogError('root-not-found', `project root is not accessible`, {
        cause: err,
      });
    }
    const facts = pinDirectoryIdentity(canonicalRoot);

    // Build the projection (header + entries + a replacement marker).
    const built = buildProgressLog(db, projectId);
    const replacement: ProgressLogEntry = {
      seq: built.entries.length + 1,
      ts: new Date().toISOString(),
      kind: 'projection_replacement',
      summary: 'projection replaced (whole-file)',
      run_id: null,
      projection_revision: projectRow.revision,
    };
    const lines = [
      JSON.stringify(built.header),
      ...built.entries.map((e) => JSON.stringify(e)),
      JSON.stringify(replacement),
    ];
    const content = `${lines.join('\n')}\n`;

    // Atomic, identity-verified whole-file replacement.
    safeWriteFileVerified(canonicalRoot, facts, LOG_FILE_NAME, content, options);

    return {
      path: join(canonicalRoot, LOG_FILE_NAME),
      entries: built.entries.length + 1,
      projection_revision: projectRow.revision,
      replaced: true,
    };
  });
}
