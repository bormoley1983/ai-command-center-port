/**
 * Invocation usage persistence (version 27) — F5-4 slice 7 review round 1
 * (P2: the metrics API discarded all token/price evidence by construction;
 * the role call's VALIDATED usage was never durably retained, so M0-10's
 * per-currency cost and token metrics could never contribute through the
 * API).
 *
 * One row per invocation that SETTLED with a usage verdict. The validated
 * values (provider/usage.ts validated BEFORE recording — invalid usage is
 * reported, never recorded as data) are stored here exactly as validated:
 * - status 'recorded': the provider reported recordable usage; the token
 *   and price fields carry the validated values (each individually null
 *   when the provider did not report that field);
 * - status 'missing': no usage was reported (fields stay null);
 * - status 'invalid': the usage block failed validation (fields stay
 *   null — invalid evidence is never stored as data).
 *
 * Legacy invocations (settled before this version) have NO row — the
 * metrics adapter reads the absence as `missing` (unknown, never
 * zero-as-fact). Immutable once applied, like every migration: a change
 * here means a NEW version, never an edit (the runner enforces this by
 * checksum).
 */
import type { Migration } from './migrations.js';

export const invocationUsageMigration: Migration = {
  version: 27,
  name: 'invocation-usage',
  sql: [
    `
    CREATE TABLE invocation_usage (
      invocation_id TEXT PRIMARY KEY REFERENCES reviewer_invocations(id),
      status TEXT NOT NULL CHECK (status IN ('recorded', 'missing', 'invalid')),
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cost REAL,
      currency TEXT,
      recorded_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '27' WHERE key = 'schema_version'
    `,
  ],
};
