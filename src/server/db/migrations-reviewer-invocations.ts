/**
 * Reviewer-invocation migration (version 15) — F5-1 verified read-only
 * reviewer (ADR 0007; plan F5-1; F5-0 inventory section 6.1).
 *
 * The service-owned reviewer invocation record: every verified review
 * links to exactly one invocation that binds the run, the approved plan
 * revision, the immutable proposal identity + digest, the resolved model
 * route (alias/model/classification + the operator-confirmation
 * snapshot), the settings revision, and the probe-evidence snapshot.
 *
 * Single active invocation per run (G2): the PARTIAL UNIQUE index on
 * run_id WHERE status='dispatched' is the database-level enforcement —
 * 'dispatched' is the ONLY non-terminal status in the F5-1 vocabulary
 * (dispatched | completed | failed | cancelled). CONSTRAINT for future
 * milestones: if F5-3 introduces another non-terminal status (e.g. a
 * scheduled retry), that migration MUST extend/replace this index so it
 * still covers every non-terminal status — a status added without
 * updating the index would silently break single-active enforcement.
 *
 * reviews.verified_invocation_id (nullable): REPRESENTATION ONLY — a
 * non-null link never confers verification by itself (G8/Q5). Verification
 * is derived: the store requires the completed invocation plus the full
 * invariant set (review/result association, matching run, plan revision,
 * proposal identity and CURRENT digest, outcome, non-null result).
 * Legacy reviews (F4 worker endpoint) keep NULL and remain visibly
 * unverified; this migration NEVER backfills a verified marker.
 *
 * No FK constraints — the same convention as v10/v11/v14
 * (command_grant_claims.decision_id, run_decisions.command_id,
 * command_approvals.granted_decision_id): the application layer owns the
 * links and enforces referential integrity through the validated store
 * functions.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const reviewerInvocationsMigration: Migration = {
  version: 15,
  name: 'reviewer-invocations',
  sql: [
    `
    CREATE TABLE reviewer_invocations (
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
      status TEXT NOT NULL,
      failure_code TEXT,
      failure_reason TEXT,
      result TEXT,
      dispatched_at TEXT NOT NULL,
      terminal_at TEXT,
      service_instance TEXT NOT NULL
    )
    `,
    `
    CREATE UNIQUE INDEX uq_reviewer_invocation_active
      ON reviewer_invocations (run_id) WHERE status = 'dispatched'
    `,
    `
    CREATE INDEX idx_reviewer_invocations_run
      ON reviewer_invocations (run_id, dispatched_at)
    `,
    `
    ALTER TABLE reviews ADD COLUMN verified_invocation_id TEXT
    `,
    `
    UPDATE app_meta SET value = '15' WHERE key = 'schema_version'
    `,
  ],
};
