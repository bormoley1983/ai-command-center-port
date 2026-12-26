import type { Migration } from './migrations.js';

/** Normalize legacy ISO-8601 recovery timestamps to SQLite's
 *  datetime('now') storage format ('YYYY-MM-DD HH:MM:SS'), so the
 *  staleness comparison against datetime('now', '-60 seconds') is
 *  lexicographically sound for rows written before attempt-16. */
export const integrationMigration64: Migration = {
  version: 64,
  name: 'integration_recovery_timestamp_normalization',
  sql: [
    `UPDATE integration_recovery_state SET updated_at = strftime('%Y-%m-%d %H:%M:%f', updated_at) WHERE updated_at LIKE '%T%'`,
    `UPDATE integration_apply_operations SET created_at = strftime('%Y-%m-%d %H:%M:%f', created_at) WHERE created_at LIKE '%T%'`,
    `UPDATE integration_apply_operations SET finished_at = strftime('%Y-%m-%d %H:%M:%f', finished_at) WHERE finished_at LIKE '%T%'`,
    `UPDATE integration_ownership_leases SET heartbeat_at = strftime('%Y-%m-%d %H:%M:%f', heartbeat_at) WHERE heartbeat_at LIKE '%T%'`,
    `UPDATE integration_ownership_leases SET released_at = strftime('%Y-%m-%d %H:%M:%f', released_at) WHERE released_at LIKE '%T%'`,
    `UPDATE app_meta SET value = '64' WHERE key = 'schema_version'`,
  ],
};
