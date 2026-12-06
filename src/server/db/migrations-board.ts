/**
 * Board migration (version 3) — F2 workspace registration: the `projects`
 * table.
 *
 * Schema contract (per the first-deliverable technical specification,
 * "accounts and board"):
 *
 * - `alias` is the user-given display name. UNIQUE is defense-in-depth:
 *   the real duplicate check (case rules, overlap) lives in the
 *   registration service's write transaction, serialized by the SQLite
 *   writer lock — the same in-transaction re-check pattern the F0
 *   migration runner and the F1 account creation use.
 *
 * - `root_path` stores the CANONICAL filesystem identity at registration
 *   time (absolute, symlink/junction-resolved — see
 *   workspace/identity.ts). UNIQUE again mirrors the service's
 *   duplicate/overlap checks rather than replacing them: canonical
 *   strings can differ in spelling (case, drive-letter form) for the same
 *   directory on case-insensitive filesystems, so the service compares
 *   component-wise under platform rules; the index catches exact repeats.
 *
 * - `git_detected` records the registration-time Git recognition fact
 *   (a `.git` entry exists in the root: directory for a repository, file
 *   for a linked worktree/submodule). Live re-probing for the detail
 *   view happens at the route layer (capability probes), not here.
 *
 * - `registered_at` is written by the registration service from its
 *   injectable clock — NO database default, the same rationale as the F1
 *   session timestamps: a DB-side default would bypass the clock the
 *   tests control.
 *
 * - `revision` implements the expected-revision mutation contract
 *   (technical specification: "Mutations carry an idempotency key and an
 *   expected revision"). F2.1 introduces no project mutations, but the
 *   column lands with the table so later F2/M1 mutations (areas, project
 *   edits) never need a schema change; cards/attempts/events arrive as
 *   version 4.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const boardProjectsMigration: Migration = {
  version: 3,
  name: 'board-projects',
  sql: [
    `
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      alias TEXT NOT NULL UNIQUE,
      root_path TEXT NOT NULL UNIQUE,
      git_detected INTEGER NOT NULL,
      registered_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1
    )
    `,
    `
    UPDATE app_meta SET value = '3' WHERE key = 'schema_version'
    `,
  ],
};
