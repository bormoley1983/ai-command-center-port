/**
 * Grant-binding migration (version 11) — F4 review #2 (P1).
 *
 * The grant must be bound to the EXACT planned command it authorizes,
 * not just the resolved payload fields. Before this migration the gate
 * matched grants by executable/arguments/workingDirectory/effectivePolicy
 * alone, so a grant recorded for one command could authorize a different
 * command with the same payload fields.
 *
 * The `command_id` column binds each grant decision to the planned
 * command it authorizes. The gate now checks `decision.commandId ===
 * input.commandId` in addition to the payload match, closing the
 * payload-only matching gap.
 *
 * The final statement keeps the F0 `app_meta.schema_version` marker
 * truthful (bumped to this migration's version).
 */
import type { Migration } from './migrations.js';

export const grantBindingMigration: Migration = {
  version: 11,
  name: 'grant-binding',
  sql: [
    `
    ALTER TABLE run_decisions ADD COLUMN command_id TEXT
    `,
    `
    UPDATE app_meta SET value = '11' WHERE key = 'schema_version'
    `,
  ],
};
