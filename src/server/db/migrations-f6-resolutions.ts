/**
 * F6-3 conflict-resolution history migration (version 37).
 *
 * Plan F6-3: "Preserve the originals and the resolution history." The
 * `f6_resolutions` table is the INSERT-ONLY history of resolution flows:
 * one row per `createResolutionProposal` call, linking the source
 * (conflicted) proposal to the NEW immutable resolution proposal. No code
 * path updates or deletes rows — history is append-only, like the event
 * ledger.
 *
 * `kind` records the resolution shape (auto-merge / explicit-replace /
 * mixed when a flow resolves different paths differently).
 * `details_json` carries the per-path detail (resolved digest/size,
 * source operation id, recorded base digest, re-captured live digest,
 * merge outcome, supersession state) — the audit payload that proves a
 * resolution never mutated originals and that the prior acceptance was
 * invalidated by digest binding.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const f6ResolutionsMigration: Migration = {
  version: 37,
  name: 'f6-resolutions',
  sql: [
    `CREATE TABLE f6_resolutions (
       id TEXT PRIMARY KEY,
       run_id INTEGER NOT NULL REFERENCES runs(id),
       source_proposal_id TEXT NOT NULL REFERENCES proposals(id),
       resolution_proposal_id TEXT NOT NULL REFERENCES proposals(id),
       kind TEXT NOT NULL CHECK (kind IN ('auto-merge', 'explicit-replace', 'mixed')),
       actor TEXT NOT NULL,
       details_json TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE INDEX idx_f6_resolutions_run ON f6_resolutions(run_id, created_at)`,
    `CREATE UNIQUE INDEX idx_f6_resolutions_proposal ON f6_resolutions(resolution_proposal_id)`,
    `UPDATE app_meta SET value = '37' WHERE key = 'schema_version'`,
  ],
};
