/**
 * Command grant claims migration (version 10) — F4 review #2 (P1).
 *
 * A command grant must authorize EXACTLY ONE launch. Before this
 * migration the gate selected a recorded grant by payload fields
 * WITHOUT consuming it, so one grant authorized unlimited launches.
 *
 * The claim table makes single-use atomic at the database level:
 * `decision_id` is the PRIMARY KEY, so claiming a grant twice raises a
 * UNIQUE violation — the second launch is refused even under
 * concurrency. Each claim binds the grant to the durable operation it
 * authorized AND to the current run, the approved (frozen) plan
 * revision the command came from, and the RESOLVED payload digest
 * (executable resolved to an absolute path BEFORE approval — the gate
 * compares the resolved executable, never the string spawn would
 * resolve later).
 *
 * The spec (technical specification, "Review and approval" /
 * "Workspace and command policy"): every command requires "fresh,
 * explicit approval" and the gate must "verify exact payload identity"
 * — a grant is a one-shot authorization bound to one resolved payload.
 *
 * The final statement keeps the F0 `app_meta.schema_version` marker
 * truthful (bumped to this migration's version), as every migration in
 * the registry does.
 */
import type { Migration } from './migrations.js';

export const grantClaimsMigration: Migration = {
  version: 10,
  name: 'grant-claims',
  sql: [
    `
    CREATE TABLE IF NOT EXISTS command_grant_claims (
      decision_id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      plan_revision_id INTEGER NOT NULL,
      payload_digest TEXT NOT NULL,
      claimed_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '10' WHERE key = 'schema_version'
    `,
  ],
};
