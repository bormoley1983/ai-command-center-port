/**
 * F6-1 durable apply-intent migration (version 34).
 *
 * Implements the F6-0 baseline §4.1 decision (ADR 0013): the F6 intent
 * extension is a MIGRATION-34 EXTENSION of the existing `operations`
 * table — not an events-based journal. Rationale (ADR 0013):
 *
 * - The operation/intent row is the unit that the unique key, the
 *   blocking predicate (§4.4) and F6-4 startup reconciliation must all
 *   consult; a journal-only intent would leave three sources of truth.
 * - The UNIQUE (run_id, proposal_digest) index makes "one operation per
 *   accepted digest per run" a STORAGE invariant, so a duplicate apply
 *   can never start a second operation even under a race between two
 *   writers (the index serializes them).
 * - `decision_id` binds the intent to the acceptance decision recorded
 *   in the SAME transaction (baseline §4.1: a decision without its
 *   intent, or an intent without a verified decision, is a crash-recovery
 *   case F6-4 must classify — never a state F6-1 may create). The
 *   REFERENCES constraint keeps the binding honest.
 * - `preflight_result` stores the full three-way preflight document
 *   (baseline digest vs proposal base vs live identity, per path) as
 *   durable evidence of the intake check.
 *
 * The `operation_paths.state` vocabulary is extended from
 * `pending|applied|restored|unchanged|uncertain` to the baseline §4.2
 * model by rebuilding the table with an explicit CHECK:
 * `restoring` (rollback in progress — RETAINS its blocking claim,
 * round-5 finding 1), `recovery_required` (unresolvable without an
 * operator), `completed` (expected postimage verified — the only
 * verified release that counts toward operation completion) and
 * `skipped` (policy-skipped path; recorded WITH a reason that BLOCKS
 * completion until resolved — a skipped path is never `unchanged`,
 * round-2/3 findings). The original table carried no CHECK, so the
 * rebuild is value-compatible: every existing state is in the new set
 * and the copy is a pure projection.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const f6IntentMigration: Migration = {
  version: 34,
  name: 'f6-intent',
  sql: [
    `
    ALTER TABLE operations ADD COLUMN proposal_digest TEXT
    `,
    `
    ALTER TABLE operations ADD COLUMN decision_id TEXT REFERENCES run_decisions(id)
    `,
    `
    ALTER TABLE operations ADD COLUMN preflight_result TEXT
    `,
    `
    CREATE UNIQUE INDEX idx_operations_run_proposal_digest
      ON operations (run_id, proposal_digest)
    `,
    `
    CREATE TABLE operation_paths_f6 (
      id INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL REFERENCES operations(id),
      rel_path TEXT NOT NULL,
      before_identity TEXT,
      after_identity TEXT,
      state TEXT NOT NULL DEFAULT 'pending'
        CHECK (state IN (
          'pending', 'applied', 'completed', 'restoring', 'restored',
          'unchanged', 'uncertain', 'recovery_required', 'skipped'
        )),
      UNIQUE (operation_id, rel_path)
    )
    `,
    `
    INSERT INTO operation_paths_f6 (id, operation_id, rel_path, before_identity, after_identity, state)
      SELECT id, operation_id, rel_path, before_identity, after_identity, state
      FROM operation_paths
    `,
    `
    DROP TABLE operation_paths
    `,
    `
    ALTER TABLE operation_paths_f6 RENAME TO operation_paths
    `,
    `
    UPDATE app_meta SET value = '34' WHERE key = 'schema_version'
    `,
  ],
};
