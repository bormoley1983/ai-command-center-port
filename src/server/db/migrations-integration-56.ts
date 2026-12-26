/** Attempt-8 remediation (review 793c43ef): recovery ownership and
 *  attempt identity on apply operations/journal rows, evidence actor
 *  binding, override epoch, and the per-session checkpoint head. */
export const integrationMigration56 = {
  version: 56,
  name: 'integration_recovery_ownership_attempts',
  sql: [
    `ALTER TABLE integration_apply_operations ADD COLUMN workspace_root TEXT`,
    `ALTER TABLE integration_apply_operations ADD COLUMN attempt_no INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE integration_apply_journal ADD COLUMN op_key TEXT`,
    `ALTER TABLE integration_apply_journal ADD COLUMN attempt_no INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE integration_checks ADD COLUMN verified_by TEXT`,
    `ALTER TABLE integration_overrides ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE integration_session_heads (
       session_id TEXT PRIMARY KEY,
       revision TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `UPDATE app_meta SET value = '56' WHERE key = 'schema_version'`,
  ],
};
