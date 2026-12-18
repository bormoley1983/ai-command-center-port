/**
 * Project retention settings (version 28) — F5-5 slice 2 (queue:
 * "Persist and expose authenticated project retention settings"; contract:
 * ADR 0010 §7 — "Default retention is indefinite, including existing
 * projects"; specification §9 + technical specification "Metrics and
 * retention": histories are retained until user deletion).
 *
 * Adds `projects.retention_mode` — the per-project retention setting of
 * the approved contract:
 * - The DEFAULT 'retain' means histories are kept INDEFINITELY. The
 *   ALTER's DEFAULT applies to every EXISTING project row, so existing
 *   projects keep histories indefinitely with NO backfill (queue scope:
 *   "Keep histories indefinitely by default, including existing
 *   projects").
 * - 'retain' is the ONLY mode this milestone implements: deletion is an
 *   explicit, previewed, protected action (slices 3–4), never an
 *   automatic time-based policy. Future modes extend the domain via
 *   their own migration + an ADR 0010 update + the inventory pin
 *   (tests/unit/retention-inventory.test.ts) — never a silent edit.
 * - No CHECK constraint: SQLite cannot alter a CHECK without a table
 *   rebuild; the mode domain is validated at the store layer
 *   (src/server/retention/settings.ts, typed 400) — the same layering
 *   the board uses for titles/statuses.
 * - No event is emitted for a settings change in this slice: the
 *   retention event vocabulary (retention.deletion_started /
 *   retention.deletion_completed) is RESERVED for slice 4 (ADR 0010
 *   §5/§8.6); a settings write is configuration, and adding a new event
 *   type here would preempt that reserved vocabulary.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const projectRetentionMigration: Migration = {
  version: 28,
  name: 'project-retention-settings',
  sql: [
    `
    ALTER TABLE projects ADD COLUMN retention_mode TEXT NOT NULL DEFAULT 'retain'
    `,
    `
    UPDATE app_meta SET value = '28' WHERE key = 'schema_version'
    `,
  ],
};
