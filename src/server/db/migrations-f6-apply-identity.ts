/**
 * F6-2 round-10 identity-boundary migration (version 36).
 *
 * Extends the F6-2 journal (migration 35) with the two columns the
 * review e432841b remediation needs (ADR 0014 §2;
 * docs/dev/f6-2-guarded-application-rollback.md):
 *
 *   - `applied_identity`: the OBSERVED post-mutation target identity
 *     (JSON: dev/ino/nlink/size/modeBits/modeExact/platform), journaled
 *     the moment the mutation is observed. Rollback re-verifies the live
 *     target against this record (dev/ino/nlink/mode) before trusting an
 *     applied digest, so a same-bytes replacement, permission change, or
 *     inode substitution between apply and rollback is refused instead of
 *     silently deleting or rewriting a file this operation did not create.
 *   - `preimage_mode`: the observed pre-mutation mode bits (INTEGER), so
 *     rollback recreates a restored file with the exact preimage mode the
 *     platform stores (fail-closed: a NULL recorded mode on a legacy row
 *     marks the restoration uncertain rather than guessing).
 *
 * Both columns are nullable: legacy rows stay valid, and the engine writes
 * them incrementally with the checkpoint.
 *
 * NEW version, never an edit — the migration runner enforces this by
 * checksum (see migrations.ts).
 */
import type { Migration } from './migrations.js';

export const f6ApplyIdentityMigration: Migration = {
  version: 36,
  name: 'f6-apply-identity',
  sql: [
    `ALTER TABLE operation_paths ADD COLUMN applied_identity TEXT`,
    `ALTER TABLE operation_paths ADD COLUMN preimage_mode INTEGER`,
    `UPDATE app_meta SET value = '36' WHERE key = 'schema_version'`,
  ],
};
