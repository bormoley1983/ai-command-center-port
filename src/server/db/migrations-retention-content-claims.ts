/**
 * Content protection claims (version 30) — F5-5 slice 5 round-2 review
 * remediation (ADR 0010 §7e; the round-2 P1: the REUSE race).
 *
 * A publisher (storeProposedContent) persists a protection claim for the
 * digest BEFORE the object becomes visible to cleanup — for BOTH the
 * write path and the REUSE path (content-addressed dedup never rewrites
 * an existing object, so a reused object's mtime never changes and the
 * grace window alone could not protect it). The claim protects the
 * object until:
 * - registration: recordOperationPaths commits the operation-path
 *   reference and RELEASES the claim (the reference protects from then
 *   on — cleanup's reference check takes over), or
 * - staleness: the claim ages out of the publication grace window with
 *   no registration (the publisher is presumed dead; the reference
 *   check still protects — fails open to the reference contract, never
 *   to a blind unlink of a referenced object).
 *
 * Cleanup defers (pending, no attempt burn) any digest with an active
 * claim — so a writer that reuses an aged object and pauses before
 * committing its reference can never have the object unlinked under it.
 *
 * Immutable once applied, like every migration.
 */
import type { Migration } from './migrations.js';

export const retentionContentClaimsMigration: Migration = {
  version: 30,
  name: 'retention-content-claims',
  sql: [
    `
    CREATE TABLE retention_content_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digest TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'claimed'
        CHECK (status IN ('claimed', 'registered')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '30' WHERE key = 'schema_version'
    `,
  ],
};
