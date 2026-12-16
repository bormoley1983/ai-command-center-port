/**
 * F5-6 slice 3 — projection lifecycle + failure recovery (ADR 0011).
 *
 * Connects projection updates to project/task lifecycle events WITHOUT
 * treating the log as authority:
 *   - the DATABASE history stays authoritative — the sync only READS it and
 *     rebuilds the projection (whole-file replacement);
 *   - failures are SURFACED as typed records per project and are NEVER
 *     fatal (a bookkeeping failure never breaks the mutation or the server);
 *   - replacement is RECOVERABLE — a failed or stale projection is rebuilt
 *     from the database on the next sync (restart, path change, or a fixed
 *     root all converge);
 *   - updates are SERIALIZED per project (publishProgressLog's per-project
 *     lock), so concurrent syncs produce one coherent file.
 *
 * The Git-local exclusion is best-effort per project: a refused/failed
 * exclusion is recorded, never fatal to the projection.
 */
import type { AppDatabase } from '../db/database.js';
import { publishProgressLog } from './projection.js';
import { ensureGitExclude } from './exclude.js';
import { ProgressLogError, LOG_FILE_NAME } from './types.js';
import type { SafeWriteOptions } from './safe-write.js';
import { onEventsCommitted } from '../db/transaction.js';
import { logger } from '../logger.js';

/** A lifecycle event as returned by appendEvent (or a raw equivalent). */
export interface LifecycleEventInput {
  type: string;
  runId?: number | null;
  payload?: unknown;
}

export interface ProjectSyncResult {
  projectId: number;
  published: boolean;
  logPath?: string;
  entries?: number;
  /** Best-effort Git-local exclusion outcome (refusals/failures recorded). */
  exclusion?: { status: string; reason?: string; path?: string };
  /** Typed failure record (surfaced, never thrown). */
  error?: { code: string; message: string };
}

export interface SyncReport {
  results: ProjectSyncResult[];
  succeeded: number;
  failed: number;
}

/**
 * Map lifecycle events to the affected project ids. Three authoritative
 * sources: the event's run scope (runId -> the run's project); a payload
 * projectId (card.created, retention events, project-level events); a payload
 * cardId (card/attempt-scoped events -> the card's project). Non-number ids
 * are ignored (fail-safe: an unmappable event syncs nothing).
 */
export function mapEventsToProjects(db: AppDatabase, events: LifecycleEventInput[]): number[] {
  const projects = new Set<number>();
  for (const event of events) {
    if (event.runId !== undefined && event.runId !== null) {
      const row = db.statement('SELECT project_id FROM runs WHERE id = ?').get(event.runId) as
        { project_id: number } | undefined;
      if (row !== undefined) {
        projects.add(row.project_id);
      }
    }
    const payload = event.payload;
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      const fields = payload as { projectId?: unknown; cardId?: unknown };
      if (typeof fields.projectId === 'number') {
        projects.add(fields.projectId);
      }
      if (typeof fields.cardId === 'number') {
        const cardRow = db
          .statement('SELECT project_id FROM cards WHERE id = ?')
          .get(fields.cardId) as { project_id: number } | undefined;
        if (cardRow !== undefined) {
          projects.add(cardRow.project_id);
        }
      }
    }
  }
  return [...projects].sort((a, b) => a - b);
}

function toTypedError(err: unknown): { code: string; message: string } {
  if (err instanceof ProgressLogError) {
    return { code: err.code, message: err.message };
  }
  return { code: 'unexpected', message: String(err) };
}

async function syncOneProject(
  db: AppDatabase,
  projectId: number,
  options: SafeWriteOptions,
): Promise<ProjectSyncResult> {
  const result: ProjectSyncResult = { projectId, published: false };
  // Publish the projection (failures are surfaced as typed records, never
  // thrown — the database history remains authoritative).
  try {
    const published = await publishProgressLog(db, projectId, options);
    result.published = true;
    result.logPath = published.path;
    result.entries = published.entries;
  } catch (err) {
    result.error = toTypedError(err);
    return result; // nothing was published — skip the exclusion.
  }
  // Best-effort Git-local exclusion (recorded; never fatal to the projection).
  try {
    const exclusion = ensureGitExclude(db, projectId, LOG_FILE_NAME);
    result.exclusion = {
      status: exclusion.status,
      ...(exclusion.reason === undefined ? {} : { reason: exclusion.reason }),
      ...(exclusion.path === undefined ? {} : { path: exclusion.path }),
    };
  } catch (err) {
    const typed = toTypedError(err);
    result.exclusion = { status: 'error', reason: typed.code };
  }
  return result;
}

async function syncProjects(
  db: AppDatabase,
  projectIds: number[],
  options: SafeWriteOptions,
): Promise<SyncReport> {
  const results: ProjectSyncResult[] = [];
  for (const projectId of projectIds) {
    results.push(await syncOneProject(db, projectId, options));
  }
  const succeeded = results.filter((r) => r.published).length;
  return { results, succeeded, failed: results.length - succeeded };
}

/**
 * Sync the projections of the projects affected by the given lifecycle
 * events. Failures are surfaced per project (typed) and never thrown.
 */
export async function syncProjectionAfterEvents(
  db: AppDatabase,
  events: LifecycleEventInput[],
  options: SafeWriteOptions = {},
): Promise<SyncReport> {
  // `async`: the project mapping's SYNCHRONOUS database lookups run inside
  // this async error boundary — a lookup throw becomes a rejected promise the
  // caller's .catch observes (it never escapes to the transaction dispatcher's
  // swallow), so the failure is always reported.
  return syncProjects(db, mapEventsToProjects(db, events), options);
}

/**
 * Sweep every project's projection (restart / recovery). The projection is
 * rebuilt from the database each time (whole-file replacement) — a failed or
 * stale projection converges on the next sweep. Failures are surfaced per
 * project (typed) and never thrown.
 */
export async function syncAllProjections(
  db: AppDatabase,
  options: SafeWriteOptions = {},
): Promise<SyncReport> {
  // `async`: the project query's synchronous throw becomes a rejected promise
  // (the same error boundary as the mapping), never an escaping synchronous throw.
  const rows = db.statement('SELECT id FROM projects ORDER BY id').all() as { id: number }[];
  return syncProjects(
    db,
    rows.map((r) => r.id),
    options,
  );
}

/**
 * F5-6 slice 3 round-1 P2: the production-boundary startup-sweep log payload.
 * Surfaces the project IDs and the STABLE publication/exclusion status codes
 * (no payloads, no host paths — `logPath` is deliberately excluded). Warns
 * when a publication failed OR an exclusion was refused/errored — even when
 * publication succeeded (the counts alone would hide an exclusion refusal).
 * Bookkeeping failures stay nonfatal.
 */
export interface StartupSyncLogEntry {
  projectId: number;
  published: boolean;
  publishError?: string;
  exclusionStatus?: string;
  exclusionReason?: string;
}

export interface StartupSyncLog {
  succeeded: number;
  failed: number;
  projects: StartupSyncLogEntry[];
  shouldWarn: boolean;
}

export function buildStartupSyncLog(report: SyncReport): StartupSyncLog {
  const projects: StartupSyncLogEntry[] = report.results.map((r) => ({
    projectId: r.projectId,
    published: r.published,
    ...(r.error === undefined ? {} : { publishError: r.error.code }),
    ...(r.exclusion === undefined
      ? {}
      : {
          exclusionStatus: r.exclusion.status,
          ...(r.exclusion.reason === undefined ? {} : { exclusionReason: r.exclusion.reason }),
        }),
  }));
  const exclusionRefused = report.results.some(
    (r) =>
      r.exclusion !== undefined &&
      (r.exclusion.status === 'refused' || r.exclusion.status === 'error'),
  );
  return {
    succeeded: report.succeeded,
    failed: report.failed,
    projects,
    shouldWarn: report.failed > 0 || exclusionRefused,
  };
}

// F5-6 slice 3: wire the EVENT-DRIVEN projection sync. Every lifecycle event
// appended via appendEvent inside a write transaction is queued and dispatched
// AFTER the enclosing transaction commits (never after a rollback —
// rolled-back state is never published). The sync is fire-and-forget with the
// failure isolated: a sync failure never breaks the mutation, and it is
// recoverable (the next event or the startup sweep rebuilds from the database;
// the log is a projection, never authority).
onEventsCommitted((app, events) => {
  void syncProjectionAfterEvents(app, events)
    .then((report) => {
      // Report the event-driven outcome at the production boundary using the
      // SAME stable project IDs + status codes as the startup sweep (no
      // payloads, no host paths). Nonfatal — bookkeeping never breaks the
      // committed mutation; the database remains authoritative.
      const log = buildStartupSyncLog(report);
      if (log.shouldWarn) {
        logger.warn(log, 'Progress-log event-driven sync reported failures or exclusion refusals');
      }
    })
    .catch(() => {
      // Surface unexpected sync failures with a stable code (no paths/payloads).
      logger.warn(
        { code: 'event-sync-unexpected' },
        'Progress-log event-driven sync failed unexpectedly',
      );
    });
});
