/**
 * F5-5 slice 2 — project retention settings store (ADR 0010 §7; queue
 * slice 2: "Persist and expose authenticated project retention
 * settings").
 *
 * The setting lives on the project row (`projects.retention_mode`,
 * migration v28) and reuses the project's `revision` for change
 * tracking — no separate settings table (the approved design needs
 * exactly one setting per project).
 *
 * Domain: 'retain' is the ONLY mode this milestone implements —
 * histories are kept INDEFINITELY (spec §9: "Default retention is
 * indefinite"); deletion is an explicit previewed action (slices 3–4),
 * never an automatic policy. Future modes extend RETENTION_MODES via
 * their own migration + ADR 0010 update + the inventory pin.
 *
 * Validation lives HERE (the store layer), not in a DB CHECK — SQLite
 * cannot alter a CHECK without a table rebuild; the typed 400 matches
 * the board's title/status validation layering.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { BoardError, projectNotFoundError } from '../board/errors.js';

/** The retention modes this milestone implements (ADR 0010 §7). */
export const RETENTION_MODES = ['retain'] as const;

export type RetentionMode = (typeof RETENTION_MODES)[number];

/** The persisted retention setting of one project. */
export interface ProjectRetention {
  projectId: number;
  retentionMode: RetentionMode;
  /** The project revision after the last change (change tracking). */
  revision: number;
}

/** The requested retention mode is not in the implemented domain. */
export function invalidRetentionModeError(mode: string): BoardError {
  return new BoardError(
    400,
    `Invalid retention mode: ${mode} (implemented modes: ${RETENTION_MODES.join(', ')})`,
  );
}

interface RetentionRow {
  retention_mode: string;
  revision: number;
}

/**
 * Read one project's retention setting; a missing project is the typed
 * 404 (the same error the board's project lookups raise).
 */
export function getProjectRetention(app: AppDatabase, projectId: number): ProjectRetention {
  const row = app
    .statement('SELECT retention_mode, revision FROM projects WHERE id = ?')
    .get(projectId) as RetentionRow | undefined;
  if (row === undefined) {
    throw projectNotFoundError(projectId);
  }
  return { projectId, retentionMode: row.retention_mode as RetentionMode, revision: row.revision };
}

/**
 * Set one project's retention mode. Validates the mode against the
 * implemented domain (typed 400), then updates the column and bumps the
 * project revision atomically (one write transaction — a settings change
 * is one logical mutation). Returns the updated setting.
 */
export function updateProjectRetention(
  app: AppDatabase,
  projectId: number,
  mode: string,
): ProjectRetention {
  if (!(RETENTION_MODES as readonly string[]).includes(mode)) {
    throw invalidRetentionModeError(mode);
  }
  return withWriteTransaction(app, () => {
    const updated = app
      .statement(`UPDATE projects SET retention_mode = ?, revision = revision + 1 WHERE id = ?`)
      .run(mode, projectId);
    if (updated.changes === 0) {
      throw projectNotFoundError(projectId);
    }
    return getProjectRetention(app, projectId);
  });
}
