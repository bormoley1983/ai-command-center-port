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

/**
 * Board state migration (version 4) — F2 durable card/attempt state, the
 * event stream and the idempotency ledger (the migration moved from F1 to
 * F2 per the F1 review: the idempotency contract becomes load-bearing
 * with F2's first replayable mutations).
 *
 * Schema contract (per the first-deliverable technical specification):
 *
 * - `cards`: board cards inside a project. `area` carries the default
 *   area ('default') — QA "one default area"; M1-3's multi-area board
 *   builds on this column. `status` is the lifecycle state (the store
 *   enforces the transition table, not the schema). `revision` implements
 *   the expected-revision mutation contract ("Mutations carry an
 *   idempotency key and an expected revision"); every update bumps it.
 *   Timestamps are service-written from the injectable clock (no DB
 *   defaults — the F1 session-timestamp rationale).
 *
 * - `attempts`: durable work attempts on a card (QA "latest results" +
 *   "history"). `status` is 'running' | 'succeeded' | 'failed';
 *   `result_summary` feeds the board's latest-result display. F3/F4 wire
 *   real runs to attempts (a run_id column arrives with a later
 *   migration — never an edit here).
 *
 * - `events`: the board event stream. `seq` (AUTOINCREMENT primary key)
 *   is the polling cursor; `event_id` is a stable unique id; `type` +
 *   `version` identify the event kind (the store validates against the
 *   event-type registry — fail-closed); `actor` records who caused it;
 *   `causation_id` links to the causing event; `payload` is validated
 *   JSON. The specification's "per-run sequence" for `GET
 *   /runs/{id}/events` arrives with F3 runs (run_id column via a later
 *   migration); the global seq remains the cursor basis. State and
 *   events are written TOGETHER (one transaction) — "Write state and
 *   events together. Replay can reconstruct projections".
 *
 * - `idempotency_keys`: the durable idempotency ledger (K4 pattern from
 *   the F0 spike, productionized). `key` is the client-supplied
 *   idempotency key (bounded); `intent_hash` binds the key to ONE
 *   canonicalized intent — a duplicate key with identical intent returns
 *   the ORIGINAL result (`result`, serialized), conflicting reuse is a
 *   typed 409. The ledger row is written in the SAME transaction as the
 *   mutation it records, so a crash can never leave state without its
 *   ledger entry (or vice versa).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
export const boardStateMigration: Migration = {
  version: 4,
  name: 'board-state',
  sql: [
    `
    CREATE TABLE cards (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      area TEXT NOT NULL DEFAULT 'default',
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_cards_project ON cards (project_id)
    `,
    `
    CREATE TABLE attempts (
      id INTEGER PRIMARY KEY,
      card_id INTEGER NOT NULL REFERENCES cards(id),
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      result_summary TEXT
    )
    `,
    `
    CREATE INDEX idx_attempts_card ON attempts (card_id)
    `,
    `
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      version INTEGER NOT NULL,
      occurred_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      causation_id TEXT,
      payload TEXT NOT NULL
    )
    `,
    `
    CREATE TABLE idempotency_keys (
      key TEXT PRIMARY KEY,
      intent_hash TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '4' WHERE key = 'schema_version'
    `,
  ],
};
