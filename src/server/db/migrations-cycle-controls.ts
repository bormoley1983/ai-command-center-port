/**
 * Cycle-controls migration (version 18) — F5-2 (corrections, cycle
 * limits and user decisions; ADR 0008 + F5-0 inventory G5).
 *
 * Adds:
 * - `flow_issues`: the durable record of flow exceptions. F5-2 opens an
 *   `extended_review_cycle` issue when the first EXTENDED review cycle
 *   starts (ADR 0008: corrections beyond the two ordinary ones "are
 *   extended and require an open flow issue ... an extended cycle
 *   without an open flow issue does not start"). F5-3 adds outage types
 *   and F5-4 consumes the issues in the flow-issues report, so `type`
 *   deliberately carries NO SQL CHECK (application-level closed
 *   vocabulary — adding a type later needs no table rebuild); `status`
 *   keeps its closed CHECK ('open' | 'resolved').
 * - The partial unique index enforces at most ONE open issue per
 *   (run, type) — the store-level invariant behind `ensureOpenFlowIssue`.
 * - `runs.cycle_extension`: the durable COUNTED continuation budget
 *   (ADR 0008: "approval of a new bounded continuation — an explicit,
 *   counted extension of the budget (never an unbounded raise)"). Each
 *   explicit `continue` cycle decision adds exactly one unit; the
 *   effective review-cycle budget is REVIEW_CYCLE_LIMIT + this column.
 *
 * Applied versions are immutable (runner checksums) — extensions are
 * new versions.
 */
import type { Migration } from './migrations.js';

export const cycleControlsMigration: Migration = {
  version: 18,
  name: 'cycle-controls',
  sql: [
    `
    CREATE TABLE flow_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      proposal_id TEXT REFERENCES proposals(id),
      reason TEXT,
      opened_at TEXT NOT NULL,
      opened_by TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT,
      resolution TEXT
    )
    `,
    `
    CREATE UNIQUE INDEX uq_flow_issue_open
      ON flow_issues (run_id, type) WHERE status = 'open'
    `,
    `
    CREATE INDEX idx_flow_issues_run ON flow_issues (run_id)
    `,
    `
    ALTER TABLE runs ADD COLUMN cycle_extension INTEGER NOT NULL DEFAULT 0
    `,
    `
    UPDATE app_meta SET value = '18' WHERE key = 'schema_version'
    `,
  ],
};
