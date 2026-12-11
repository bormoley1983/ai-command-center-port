/**
 * Command-approval revision migration (version 13) — F4 review
 * remediation (finding #4): stale approvals must not suppress commands
 * in a REVISED plan.
 *
 * Problem (user review, finding #4): `requestNextCommandApproval`
 * collects ALL granted/denied command IDs for the run without filtering
 * by plan revision. If a revised plan reuses a command ID (unlikely but
 * reachable via pause → resume → plan revision → ID reuse), the command
 * is skipped even when its payload differs. The execution gate still
 * refuses stale grants at execute time, so the worst case is the worker
 * stalling on a reused ID — never a wrong execution.
 *
 * Fix: add `target_plan_revision` to `command_approvals` (the plan
 * revision NUMBER the approval was requested for). The orchestration's
 * "is this command already resolved?" check then scopes to the CURRENT
 * frozen revision, so a revised plan's commands are never suppressed by
 * an older revision's decisions.
 *
 * Schema contract:
 *
 * - `command_approvals.target_plan_revision` (INTEGER, nullable): the
 *   plan revision NUMBER (run_plan_revisions.revision) the approval was
 *   requested for. Nullable because:
 *     - Legacy rows (pre-v13) have no revision binding.
 *     - The column is informational for the revision-scoping check; the
 *       gate's execute-time validation still binds to the grant's
 *       digest + revision independently.
 *   The orchestration's `requestNextCommandApproval` filters the
 *   "already resolved" set to approvals whose `target_plan_revision`
 *   matches the current frozen revision, so a revised plan's commands
 *   are never suppressed by an older revision's decisions.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const commandApprovalRevisionMigration: Migration = {
  version: 13,
  name: 'command-approval-revision',
  sql: [
    `
    ALTER TABLE command_approvals
      ADD COLUMN target_plan_revision INTEGER
    `,
    `
    UPDATE app_meta SET value = '13' WHERE key = 'schema_version'
    `,
  ],
};
