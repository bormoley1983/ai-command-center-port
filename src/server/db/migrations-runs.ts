/**
 * Run migration (version 6) — F3 provider/planner durable state: runs,
 * plan revisions, blocked questions and decisions.
 *
 * Schema contract (per the first-deliverable technical specification,
 * "Run and provider contracts"):
 *
 * - `runs`: one execution attempt chain per card. "Keep card and run
 *   identities separate so retries preserve prior outcomes" — a run
 *   REFERENCES its card (and project) but is its own entity with its
 *   own lifecycle state and version. `state` is the lifecycle state
 *   (the store enforces the transition table, not the schema).
 *   `state_version` implements the expected-version contract for run
 *   mutations and decisions ("Decision ... expected run version";
 *   "Mutations carry an idempotency key and expected revision"); every
 *   transition bumps it. `resume_state`/`resume_reason` record "the
 *   resume state and reason for each blocker" (spec: branches paused,
 *   awaiting_answer, awaiting_command_approval, conflicted,
 *   recovery_required). Timestamps are service-written from the
 *   injectable clock (no DB defaults — the F1 rationale).
 *
 * - `plan_revisions`: the Plan revision record (spec: "Schema version,
 *   task/run IDs, revision, normalized goal, ordered steps, role/model
 *   assignments, read scope, operations with relative paths, optional
 *   move destination, dependency IDs, shared verification resources,
 *   commands and planned checks. Freeze an approved revision."). The
 *   steps/commands are stored as validated JSON documents (they are
 *   read and written as a whole); `frozen` marks an approved revision,
 *   which is then immutable (the store refuses edits after freezing).
 *
 * - `run_questions`: blocked questions ("Persist plan revisions,
 *   blocked questions and grants" — development plan F3). `state` is
 *   'open' | 'answered' | 'superseded'; answering is once-only
 *   (the store enforces it).
 *
 * - `run_decisions`: the Decision record (spec: "Decision ID, actor,
 *   target revision or digest, expected run version, decision and
 *   timestamp, optional reason. Command grants additionally bind
 *   executable, arguments, working directory identity and effective
 *   policy. Denial, expiry and supersession are explicit outcomes.").
 *   `id` is a UUID (the decision ID); `kind` partitions plan/command/
 *   question/acceptance decisions; `outcome` makes denial/expiry/
 *   supersession explicit; the grant-binding columns are populated
 *   only for command grants.
 *
 * - `events.run_id` / `attempts.run_id`: additive columns the F2
 *   migrations explicitly deferred to a later version ("the run_id
 *   column arrives with a later migration — never an edit here").
 *   `events.run_id` scopes the per-run event sequence for
 *   `GET /runs/{id}/events` while the global seq remains the cursor
 *   basis; `attempts.run_id` links F2 attempts to F3 runs.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const runsMigration: Migration = {
  version: 6,
  name: 'runs',
  sql: [
    `
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY,
      card_id INTEGER NOT NULL REFERENCES cards(id),
      project_id INTEGER NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'draft',
      state_version INTEGER NOT NULL DEFAULT 1,
      resume_state TEXT,
      resume_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_runs_card ON runs (card_id)
    `,
    `
    CREATE TABLE plan_revisions (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      revision INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      goal TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      role_assignments_json TEXT NOT NULL,
      read_scope_json TEXT NOT NULL,
      commands_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      frozen INTEGER NOT NULL DEFAULT 0,
      frozen_at TEXT,
      UNIQUE (run_id, revision)
    )
    `,
    `
    CREATE INDEX idx_plan_revisions_run ON plan_revisions (run_id)
    `,
    `
    CREATE TABLE run_questions (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      plan_revision_id INTEGER NOT NULL REFERENCES plan_revisions(id),
      question TEXT NOT NULL,
      asked_at TEXT NOT NULL,
      answered_at TEXT,
      answer TEXT,
      state TEXT NOT NULL DEFAULT 'open'
    )
    `,
    `
    CREATE INDEX idx_run_questions_run ON run_questions (run_id)
    `,
    `
    CREATE TABLE run_decisions (
      id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      target_plan_revision INTEGER,
      target_digest TEXT,
      expected_run_version INTEGER NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'recorded',
      executable TEXT,
      arguments_json TEXT,
      working_directory TEXT,
      effective_policy TEXT
    )
    `,
    `
    CREATE INDEX idx_run_decisions_run ON run_decisions (run_id)
    `,
    `
    ALTER TABLE events ADD COLUMN run_id INTEGER REFERENCES runs(id)
    `,
    `
    ALTER TABLE attempts ADD COLUMN run_id INTEGER REFERENCES runs(id)
    `,
    `
    UPDATE app_meta SET value = '6' WHERE key = 'schema_version'
    `,
  ],
};
