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

const RETENTION_TYPES = new Set(['retention.deletion_started', 'retention.deletion_completed']);

/**
 * Map lifecycle events to the affected project ids: run-scoped events via
 * the run's project; retention events via their validated payload.projectId.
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
    if (RETENTION_TYPES.has(event.type)) {
      const payload = event.payload;
      if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
        const pid = (payload as { projectId?: unknown }).projectId;
        if (typeof pid === 'number') {
          projects.add(pid);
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
export function syncProjectionAfterEvents(
  db: AppDatabase,
  events: LifecycleEventInput[],
  options: SafeWriteOptions = {},
): Promise<SyncReport> {
  return syncProjects(db, mapEventsToProjects(db, events), options);
}

/**
 * Sweep every project's projection (restart / recovery). The projection is
 * rebuilt from the database each time (whole-file replacement) — a failed or
 * stale projection converges on the next sweep. Failures are surfaced per
 * project (typed) and never thrown.
 */
export function syncAllProjections(
  db: AppDatabase,
  options: SafeWriteOptions = {},
): Promise<SyncReport> {
  const rows = db.statement('SELECT id FROM projects ORDER BY id').all() as { id: number }[];
  return syncProjects(
    db,
    rows.map((r) => r.id),
    options,
  );
}
