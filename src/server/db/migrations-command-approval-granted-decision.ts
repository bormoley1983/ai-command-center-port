/**
 * Command-approval grant-link migration (version 14) — F4 Codex review
 * remediation (P2): a failed or interrupted execution must not hide a
 * FRESH grant's Execute control in the SAME revision.
 *
 * Problem: `listPendingExecutionCommands` excluded a granted approval if
 * ANY claimed grant matched its command id + plan revision. After a
 * launch failure or interruption the single-use claim remains, so if the
 * command was approved AGAIN in the same revision, that stale claim also
 * hid the fresh approval's Execute control — and the proposal gate then
 * kept blocking the run with no way to recover through execution.
 *
 * Fix: record the SPECIFIC grant decision that resolved each approval to
 * 'granted' (`command_approvals.granted_decision_id` → run_decisions.id,
 * a UUID TEXT like run_decisions.id / command_grant_claims.decision_id).
 * The pending-execution exclusion then matches the claim to THAT decision
 * only, so a stale claim on an earlier failed grant can never suppress a
 * fresh grant's Execute control in the same revision.
 *
 * Nullable: pending/denied/superseded approvals have no granting decision,
 * and rows recorded before v13/v14 have none. No FK constraint — the same
 * convention as command_grant_claims.decision_id (the application layer
 * owns the link; the claim is single-use and immutable).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const commandApprovalGrantedDecisionMigration: Migration = {
  version: 14,
  name: 'command-approval-granted-decision',
  sql: [
    `
    ALTER TABLE command_approvals
      ADD COLUMN granted_decision_id TEXT
    `,
    `
    UPDATE app_meta SET value = '14' WHERE key = 'schema_version'
    `,
  ],
};
