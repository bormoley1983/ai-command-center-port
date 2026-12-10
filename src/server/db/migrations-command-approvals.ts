/**
 * Command-approvals migration (version 12) — F4.7a (Gap 2), the pending
 * command display the governed command surface must show.
 *
 * Schema contract (per docs/dev/f4-worker-command-flow.md, "Gap 2
 * implementation detail"):
 *
 * - `command_approvals`: the run record of WHICH command is awaiting
 *   approval and WHAT the operator must see to decide it. `display_json`
 *   snapshots the resolved command display (executable, arguments,
 *   working directory, purpose, containment mode and the CONTAINMENT
 *   STATUS at request time) so the UI renders what was actually resolved
 *   and probed when approval was requested — not a re-resolution at view
 *   time, which could disagree (the gate re-resolves at execute time and
 *   binds the grant to the exact planned command, but the DISPLAY the
 *   operator approved must stay stable while the decision is pending).
 *
 *   `status` vocabulary: pending | granted | denied | superseded. A run
 *   waits for at most ONE command at a time (the lifecycle's
 *   `awaiting_command_approval` is a single blocker state); when a new
 *   approval is requested while one is pending, the store supersedes the
 *   old row in the same transaction — the same store-enforced invariant
 *   pattern as the reservations' single held reservation per project.
 *   The CHECK constraint keeps the vocabulary closed at the database
 *   level (fail closed: an invalid status can never be persisted, even
 *   by a raw insert).
 *
 *   `resolved_at` is set when the approval leaves `pending` (granted,
 *   denied or superseded); it stays NULL while pending.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const commandApprovalsMigration: Migration = {
  version: 12,
  name: 'command-approvals',
  sql: [
    `
    CREATE TABLE command_approvals (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      command_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'granted', 'denied', 'superseded')),
      display_json TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      resolved_at TEXT
    )
    `,
    `
    CREATE INDEX idx_command_approvals_run ON command_approvals (run_id, status)
    `,
    `
    UPDATE app_meta SET value = '12' WHERE key = 'schema_version'
    `,
  ],
};
