/**
 * Retry-schedule migration (version 19) — F5-3 (reviewer outages,
 * retries and fallback; ADR 0008 reviewer-outage section + plan F5-3).
 *
 * Adds `reviewer_retry_schedule`: the durable record of a pending
 * retry/fallback attempt after a RETRYABLE reviewer-infrastructure
 * outage. ADR 0008: "retries are persisted (attempt identity,
 * next-attempt time) so they survive restart and are testable with a
 * fake clock". The scheduler core (`processDueRetries`) selects the DUE
 * rows, rechecks policy + proposal identity at dispatch, claims a NEW
 * F5-1 reviewer invocation for the scheduled route, and settles the row
 * atomically with the outcome.
 *
 * SINGLE-ACTIVE INVARIANT (v15 CONSTRAINT note): this migration does NOT
 * add a non-terminal status to `reviewer_invocations` — a retry claims a
 * NEW invocation (status `dispatched`) while the failed attempt stays
 * terminal `failed`, so F5-1's partial unique index
 * (`reviewer_invocations(run_id) WHERE status='dispatched'`) still
 * enforces one active invocation per role unchanged. The schedule's own
 * pending states are covered by the partial unique index below (at most
 * ONE pending schedule per (run, role)).
 *
 * `failed_invocation_id` carries NO FK constraint — the same convention
 * as v15 (reviewer_invocations) and v10/v11/v14: the application layer
 * owns the link and enforces it through the validated store functions.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const retryScheduleMigration: Migration = {
  version: 19,
  name: 'retry-schedule',
  sql: [
    `
    CREATE TABLE reviewer_retry_schedule (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      proposal_id TEXT NOT NULL,
      proposal_digest TEXT NOT NULL,
      plan_revision_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      failed_invocation_id TEXT,
      attempt_number INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('retry', 'fallback')),
      route_alias TEXT NOT NULL,
      route_model TEXT NOT NULL,
      route_classification TEXT NOT NULL,
      operator_confirmed_local INTEGER NOT NULL,
      settings_revision INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('scheduled', 'dispatched', 'settled', 'cancelled', 'expired')
      ),
      failure_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT
    )
    `,
    `
    CREATE UNIQUE INDEX uq_retry_schedule_pending
      ON reviewer_retry_schedule (run_id, role)
      WHERE status IN ('scheduled', 'dispatched')
    `,
    `
    CREATE INDEX idx_retry_schedule_due
      ON reviewer_retry_schedule (status, next_attempt_at)
    `,
    `
    UPDATE app_meta SET value = '19' WHERE key = 'schema_version'
    `,
  ],
};
