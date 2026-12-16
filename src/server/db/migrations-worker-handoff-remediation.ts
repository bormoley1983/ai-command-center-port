/**
 * Worker handoff remediation migration (version 32) — F5 remediation
 * slice 2, review round 1 (request 9fceff8d).
 *
 * Two additions, both to the slice-2 worker correction handoff:
 *
 * 1. P1-2 (plan/execution-epoch binding): the claim now pins the
 *    execution version (the run's stateVersion at claim) and the
 *    current APPROVED (frozen) plan revision. The pre-transmission and
 *    transactional finalize rechecks compare against these pins — a
 *    replan/reapproval while a probe or provider response is outstanding
 *    can no longer transmit old-scope context or accept its result
 *    under a different plan. ADDITIVE columns (the v31 table is not
 *    altered otherwise; existing rows read NULL = un-pinned, which the
 *    flow treats as "no pin recorded" — only NEW claims carry pins).
 *
 * 2. Usage follow-up (technical specification: provider supplies usage
 *    per invocation): the worker handoff usage record — the
 *    invocation_usage pattern (v27) for handoff invocations. The
 *    reviewer-specific FK on invocation_usage explains why worker usage
 *    was not recordable there; it is not approval to omit worker usage
 *    from F5 metrics. Statuses mirror v27 ('recorded' | 'missing' |
 *    'invalid'); the absence of a row is the legacy `missing` verdict
 *    (unknown, never zero-as-fact).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const workerHandoffRemediationMigration: Migration = {
  version: 32,
  name: 'worker-handoff-remediation',
  sql: [
    `
    ALTER TABLE worker_handoffs
      ADD COLUMN expected_state_version INTEGER
    `,
    `
    ALTER TABLE worker_handoffs
      ADD COLUMN expected_plan_revision_id INTEGER
    `,
    `
    CREATE TABLE worker_handoff_usage (
      handoff_id TEXT PRIMARY KEY REFERENCES worker_handoffs(id),
      status TEXT NOT NULL
        CHECK (status IN ('recorded', 'missing', 'invalid')),
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cost REAL,
      currency TEXT,
      recorded_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '32' WHERE key = 'schema_version'
    `,
  ],
};
