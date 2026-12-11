/**
 * Workspace migration (version 7) — F4 durable workspace foundation:
 * project reservations, named verification resources and durable
 * operations.
 *
 * Schema contract (per the first-deliverable technical specification,
 * "Workspace and command policy" + "Integration and restart"):
 *
 * - `reservations`: "Reserve the project for each executing or
 *   unresolved write attempt ... Persist ownership, release on terminal
 *   state and reconcile stale owners at startup. Disallow overlapping
 *   roots as a second path to the same original." ONE held reservation
 *   per project (writes are serialized per project — decision 0002);
 *   the store enforces the invariant transactionally (the same pattern
 *   as the run store's once-only questions). `root_path` records the
 *   canonical project root at acquire time (ownership evidence — the
 *   F2 canonical identity). `state`: held | released | stale; startup
 *   reconciliation marks held owners stale (a restart leaves every
 *   prior owner dead — "reconcile stale owners at startup"; the
 *   associated RUN recovery is F6's, not this migration's).
 *
 * - `verification_resources`: "hold named verification resources while
 *   needed" — named shared resources from the plan's checkResources
 *   declarations, NESTED under a project reservation (the M1 team
 *   contract: "The team holds the M0 project-wide write reservation.
 *   Child file and shared-resource reservations are nested under it.").
 *   Same state vocabulary; released with (or cascaded from) the
 *   reservation.
 *
 * - `operations`: the Durable operation record (spec: "Operation ID
 *   and kind, authorized input identity, intent/start/completion
 *   markers, owner evidence, and output or reconciliation status.").
 *   `id` is a UUID (the operation ID); `status` walks
 *   intent -> started -> completed|failed (the intent marker is
 *   persisted BEFORE any mutation — "Persist application intent ...
 *   before mutating"); `authorized_input_identity` binds the operation
 *   to the approved input it acts under (e.g. the approved plan
 *   revision digest or a command-grant digest); `owner_evidence`
 *   records the process/service identity evidence for ownership
 *   (termination requires verified ownership — F4.4); `reconciliation_
 *   status` carries the outcome reconciliation (F6 completes it).
 *   Operation-level startup reconciliation is F6 ("Reconcile
 *   interrupted operations and locks on startup"); this migration only
 *   provides the durable record.
 *
 * - `operation_paths`: "Application also records per-path before/after
 *   identities." Each row binds a project-root-RELATIVE path to its
 *   before/after identity documents (JSON — the F4.2 snapshot identity
 *   format) and a per-path state (pending | applied | restored |
 *   unchanged | uncertain — the spec's "verified applied, restored,
 *   unchanged and uncertain paths").
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const workspaceMigration: Migration = {
  version: 7,
  name: 'workspace',
  sql: [
    `
    CREATE TABLE reservations (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      run_id INTEGER NOT NULL REFERENCES runs(id),
      root_path TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT,
      release_reason TEXT
    )
    `,
    `
    CREATE INDEX idx_reservations_project ON reservations (project_id, state)
    `,
    `
    CREATE TABLE verification_resources (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      reservation_id INTEGER NOT NULL REFERENCES reservations(id),
      run_id INTEGER NOT NULL REFERENCES runs(id),
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT,
      UNIQUE (reservation_id, name)
    )
    `,
    `
    CREATE INDEX idx_verification_resources_project ON verification_resources (project_id, state)
    `,
    `
    CREATE TABLE operations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      project_id INTEGER NOT NULL REFERENCES projects(id),
      reservation_id INTEGER REFERENCES reservations(id),
      plan_revision_id INTEGER REFERENCES plan_revisions(id),
      status TEXT NOT NULL DEFAULT 'intent',
      authorized_input_identity TEXT,
      intent_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      owner_evidence TEXT,
      output_json TEXT,
      reconciliation_status TEXT
    )
    `,
    `
    CREATE INDEX idx_operations_run ON operations (run_id, status)
    `,
    `
    CREATE TABLE operation_paths (
      id INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL REFERENCES operations(id),
      rel_path TEXT NOT NULL,
      before_identity TEXT,
      after_identity TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      UNIQUE (operation_id, rel_path)
    )
    `,
    `
    UPDATE app_meta SET value = '7' WHERE key = 'schema_version'
    `,
  ],
};
