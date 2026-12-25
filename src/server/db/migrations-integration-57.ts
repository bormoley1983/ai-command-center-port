/** Attempt-9 remediation (review a3b33b4d): recovery ownership fencing
 *  token and the authoritative required set / plan generation on the
 *  per-session checkpoint head. */
export const integrationMigration57 = {
  version: 57,
  name: 'integration_head_required_set_owner_token',
  sql: [
    `ALTER TABLE integration_apply_operations ADD COLUMN owner_token TEXT`,
    `ALTER TABLE integration_session_heads ADD COLUMN required_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE integration_session_heads ADD COLUMN plan_revision INTEGER`,
    `UPDATE app_meta SET value = '57' WHERE key = 'schema_version'`,
  ],
};
