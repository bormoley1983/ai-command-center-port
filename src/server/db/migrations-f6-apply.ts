/**
 * F6-2 guarded-apply journal migration (version 35).
 *
 * Extends `operation_paths` (rebuilt by migration 34) with the durable
 * per-target plan and checkpoint columns the guarded-apply / rollback
 * engine needs (ADR 0014 §2; docs/dev/f6-2-guarded-application-rollback.md):
 *
 *   - apply plan: `operation_type` ('create' | 'edit' | 'delete' | 'move'),
 *     `order_index` (application order), `expected_postimage_digest`
 *     (SHA-256 hex of the expected post-image bytes; NULL for delete),
 *     `expected_mode` (file mode bits, e.g. 0o100644), `source_rel_path`
 *     (moves only; NULL otherwise).
 *   - checkpoint: `preimage_digest` (digest of the captured pre-image,
 *     NULL when the target was absent), `preimage_content_ref` (durable
 *     reference to the staged pre-image content — the C10 owner record;
 *     cleanup only per the baseline §4 release rule), `applied_digest`,
 *     `applied_mode`, `applied_at` (actual post-mutation state recorded
 *     the moment it is observed).
 *
 * All columns are nullable: legacy intent rows (migration-34 schema) stay
 * valid, and the engine writes the plan/checkpoint incrementally.
 *
 * NEW version, never an edit — the migration runner enforces this by
 * checksum (see migrations.ts).
 */
import type { Migration } from './migrations.js';

export const f6ApplyMigration: Migration = {
  version: 35,
  name: 'f6-apply',
  sql: [
    `ALTER TABLE operation_paths ADD COLUMN operation_type TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN order_index INTEGER`,
    `ALTER TABLE operation_paths ADD COLUMN expected_postimage_digest TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN expected_mode INTEGER`,
    `ALTER TABLE operation_paths ADD COLUMN source_rel_path TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN preimage_digest TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN preimage_content_ref TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN applied_digest TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN applied_mode INTEGER`,
    `ALTER TABLE operation_paths ADD COLUMN applied_at TEXT`,
    `UPDATE app_meta SET value = '35' WHERE key = 'schema_version'`,
  ],
};
