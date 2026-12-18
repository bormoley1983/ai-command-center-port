/**
 * F5-6 slice 2 — the progress-log projection (ADR 0011).
 *
 * buildProgressLog reads the AUTHORITATIVE database state (the project
 * revision + its runs' events + the project's retention events) and produces
 * the allowlist log content. Sanitization is BY CONSTRUCTION: summaries are
 * built only from the event type, the run id, and run-state labels validated
 * against the CLOSED run-state vocabulary (isRunState) — the raw payload is
 * never projected, and a token-like or model-controlled identifier that is
 * not a run state can never reach the log through from/to.
 *
 * publishProgressLog validates the registered canonical root (refusing an
 * already-redirected root) and reuses the F4 target guard for the log entry
 * (refusing a redirected final entry), then writes the whole-file projection
 * as an atomic, identity-verified replacement (safe-write.ts), SERIALIZED per
 * project (an in-process per-project lock — the service is single-process).
 */
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { createPathGuard, resolveToolPath } from '../workspace/path-guard.js';
import { isRunState } from '../runs/lifecycle.js';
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
  type IdentityFacts,
  type SafeWriteOptions,
} from './safe-write.js';
import { requireMutationBackend } from './mutation-backend.js';

export { ProgressLogError };
export type { ProgressLogEntry };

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

/**
 * A transition label is projected ONLY when it is a member of the CLOSED
 * run-state vocabulary — a short arbitrary string (a token-like secret or a
 * model-controlled identifier) is NOT a run state and is never projected.
 */
function safeStateLabel(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return isRunState(value) ? value : null;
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
    // Project ONLY closed-vocabulary run-state labels (never raw payload).
    const from = safeStateLabel(payload['from']);
    const to = safeStateLabel(payload['to']);
    if (from !== null && to !== null) {
      return `${type}: ${from} -> ${to}`;
    }
    return type;
  }
  // task_event / retention_event: the event type IS the summary (no payload
  // content is ever projected).
  return type;
}

/** The retention events belonging to THIS project (validated projectId). */
function retentionEventsForProject(db: AppDatabase, projectId: number): EventRow[] {
  const rows = db
    .statement(
      "SELECT seq, type, occurred_at, payload, run_id FROM events WHERE run_id IS NULL AND type IN ('retention.deletion_started', 'retention.deletion_completed') ORDER BY seq",
    )
    .all() as EventRow[];
  // Scope to the project using the validated authoritative metadata (the
  // emitter-stored payload.projectId) — a project never sees another
  // project's retention activity.
  return rows.filter((row) => {
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const pid = (parsed as { projectId?: unknown }).projectId;
      return typeof pid === 'number' && pid === projectId;
    } catch {
      return false;
    }
  });
}

/**
 * Project-scoped TASK events with a NULL run id (card.created, card.updated,
 * attempt.*, etc.) — the authoritative project/card scope: events whose
 * payload.projectId is this project, or whose payload.cardId belongs to one of
 * this project's cards. Sanitization is identical to the run-scoped path (only
 * allowlisted summaries are projected; payloads are never copied).
 */
function projectScopedTaskEventsForProject(db: AppDatabase, projectId: number): EventRow[] {
  const cardRows = db.statement('SELECT id FROM cards WHERE project_id = ?').all(projectId) as {
    id: number;
  }[];
  const cardIds = new Set(cardRows.map((c) => c.id));
  const taskTypes = [...TASK_EVENT_TYPES];
  const placeholders = taskTypes.map(() => '?').join(',');
  const rows = db
    .statement(
      `SELECT seq, type, occurred_at, payload, run_id FROM events WHERE run_id IS NULL AND type IN (${placeholders}) ORDER BY seq`,
    )
    .all(...taskTypes) as EventRow[];
  return rows.filter((row) => {
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const fields = parsed as { projectId?: unknown; cardId?: unknown };
      if (typeof fields.projectId === 'number' && fields.projectId === projectId) {
        return true;
      }
      if (typeof fields.cardId === 'number' && cardIds.has(fields.cardId)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  });
}

/**
 * Build the projection content (header + allowlist entries) from the
 * authoritative database state. Pure read — no filesystem access.
 */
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

  // The project's runs' events (run-scoped) + the project's retention events.
  const placeholders = runIds.map(() => '?').join(',');
  const eventRows: EventRow[] =
    runIds.length > 0
      ? (db
          .statement(
            `SELECT seq, type, occurred_at, payload, run_id FROM events WHERE run_id IN (${placeholders}) ORDER BY seq`,
          )
          .all(...runIds) as EventRow[])
      : [];
  const retentionRows = retentionEventsForProject(db, projectId);
  // Project-scoped TASK events with a NULL run id (card.created, attempt.*,
  // etc.) — the authoritative project/card scope (round-2 P1).
  const taskRows = projectScopedTaskEventsForProject(db, projectId);

  const entries: ProgressLogEntry[] = [];
  let seq = 0;
  const allEvents = [...eventRows, ...taskRows, ...retentionRows].sort((a, b) => a.seq - b.seq);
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
 * an atomic, identity-verified replacement, serialized per project.
 *
 * Validation (ADR 0011 §6): the REGISTERED canonical root is validated
 * BEFORE pinning — an already-redirected (symlink) registered root is
 * REFUSED, and the F4 target guard refuses a redirected final log entry
 * (rather than replacing it). Surfaces a typed ProgressLogError on any
 * failure (never silent).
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
    const rootPath = projectRow.root_path;

    // Validate the REGISTERED root before pinning: it must be a real
    // directory and its own canonical form (not an already-redirected entry).
    let rootStat;
    try {
      rootStat = lstatSync(rootPath);
    } catch (err) {
      throw new ProgressLogError('root-not-found', 'project root is not accessible', {
        cause: err,
      });
    }
    // root_path is stored as its realpath identity (registration canonicalizes),
    // so the registered root must BE its own canonical form: a symlink/junction
    // redirect resolves elsewhere and is REFUSED (never accepted-and-repinned).
    // realpath catches BOTH POSIX symlinks and Windows junctions cross-platform
    // (a junction does not flag under lstat.isSymbolicLink), so this single
    // check precedes the isDirectory check.
    const realRoot = realpathSync(rootPath);
    if (realRoot !== rootPath) {
      throw new ProgressLogError(
        'redirected-root',
        'the registered project root resolves to a different path — refusing',
      );
    }
    if (!rootStat.isDirectory()) {
      throw new ProgressLogError(
        'root-not-found',
        'the registered project root is not a directory',
      );
    }
    const canonicalRoot = realRoot;
    // Carry the identity VERIFIED AT VALIDATION TIME (round-2 P1): the
    // backend receives the identity established by the validation — a
    // replacement before or during guard setup is rejected by the post-setup
    // re-verification below.
    const initialFacts: IdentityFacts = { dev: rootStat.dev, ino: rootStat.ino };

    // Reuse the F4 guard for the TARGET check: a redirected (symlink) final
    // log entry is REFUSED, not replaced.
    const guard = createPathGuard(rootPath);
    const resolved = resolveToolPath(guard, LOG_FILE_NAME, { mustExist: false });
    if (!resolved.ok) {
      throw new ProgressLogError('target-refused', `log target refused: ${resolved.detail}`);
    }
    // A redirected (symlink) final log entry is REFUSED, not replaced.
    if (resolved.exists) {
      const targetStat = lstatSync(resolved.absPath);
      if (targetStat.isSymbolicLink()) {
        throw new ProgressLogError(
          'redirected-target',
          'the log entry is a symlink redirect — refusing to replace it',
        );
      }
    }

    // Test seam: deterministic replacement between validation and pinning
    // (round-2 P1 regression coverage).
    if (options.hooks?.afterGuardSetup) {
      options.hooks.afterGuardSetup();
    }
    // Re-verify the identity is unchanged through guard setup: a replacement
    // during setup is rejected (the backend receives the START identity).
    const setupFacts = pinDirectoryIdentity(canonicalRoot);
    if (initialFacts.dev !== setupFacts.dev || initialFacts.ino !== setupFacts.ino) {
      throw new ProgressLogError(
        'redirected-root',
        'the project root identity changed during guard setup — refusing',
      );
    }
    // CAPABILITY GATE (ADR 0011 §6): fail BEFORE ANY filesystem mutation when
    // the verified identity-preserving mutation backend is unavailable (the
    // current runtime). Nothing is touched.
    requireMutationBackend();
    const facts = initialFacts;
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
