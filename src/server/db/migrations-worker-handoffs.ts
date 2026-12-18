/**
 * Worker handoffs migration (version 31) — F5 remediation slice 2
 * (full-scope review finding 1, P1): the durable worker correction
 * handoff record.
 *
 * Spec (technical specification): "On actionable findings, send the
 * full findings and relevant diff to the worker through the permitted
 * provider route, constrain fixes to the approved scope and review the
 * next proposal." Plan F5-2: "Create a new immutable proposal and a
 * new reviewer invocation for each revision."
 *
 * The handoff record binds the run, the CURRENT candidate proposal
 * (identity + digest — the approved-proposal binding), the approved
 * plan revision, the resolved worker route (alias/model/classification
 * + the operator-confirmation snapshot), the settings revision and the
 * probe evidence. On completion it carries the validated correction
 * response AND the fresh immutable proposal it submitted
 * (result_proposal_id/digest) — the proposal binding the review loop
 * continues from.
 *
 * Single active handoff per run: the PARTIAL UNIQUE index on run_id
 * WHERE status='dispatched' is the database-level enforcement —
 * 'dispatched' is the ONLY non-terminal status in the vocabulary
 * (dispatched | completed | failed | cancelled). The durable row is
 * also the restart evidence: a restart NEVER auto-re-dispatches (the
 * startup reconciliation only completes a dispatched row when a newer
 * proposal exists — the correction was applied through another path;
 * otherwise the barrier holds and the explicit cancellation is the
 * recovery).
 *
 * No FK constraints — the same convention as v15 (reviewer_invocations)
 * and v10/v11/v14: the application layer owns the links and enforces
 * referential integrity through the validated store functions.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const workerHandoffsMigration: Migration = {
  version: 31,
  name: 'worker-handoffs',
  sql: [
    `
    CREATE TABLE worker_handoffs (
      id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL,
      proposal_id TEXT NOT NULL,
      proposal_digest TEXT NOT NULL,
      plan_revision_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      route_alias TEXT NOT NULL,
      route_model TEXT NOT NULL,
      route_classification TEXT NOT NULL,
      operator_confirmed_local INTEGER NOT NULL,
      settings_revision INTEGER NOT NULL,
      probe_evidence TEXT,
      status TEXT NOT NULL
        CHECK (status IN ('dispatched', 'completed', 'failed', 'cancelled')),
      failure_code TEXT,
      failure_reason TEXT,
      result TEXT,
      result_proposal_id TEXT,
      result_proposal_digest TEXT,
      dispatched_at TEXT NOT NULL,
      terminal_at TEXT,
      service_instance TEXT NOT NULL
    )
    `,
    `
    CREATE UNIQUE INDEX uq_worker_handoff_active
      ON worker_handoffs (run_id) WHERE status = 'dispatched'
    `,
    `
    CREATE INDEX idx_worker_handoffs_run
      ON worker_handoffs (run_id, dispatched_at)
    `,
    `
    UPDATE app_meta SET value = '31' WHERE key = 'schema_version'
    `,
  ],
};
