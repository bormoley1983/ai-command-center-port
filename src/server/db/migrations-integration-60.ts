import type { Migration } from './migrations.js';

/** Attempt-13: epoch-pinned evidence ledgers and the recovery
 *  state machine. Evidence is bound to the epoch at record time and
 *  every row is listed in the intent ledger; recovery claims are
 *  fenced by (key, generation, attempt_no, owner_token). */
export const integrationMigration60: Migration = {
  version: 60,
  name: 'integration_epoch_pinned_evidence',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_evidence_epoch (
      aggregate_id TEXT NOT NULL, epoch INTEGER NOT NULL, created_at TEXT NOT NULL,
      UNIQUE (aggregate_id, epoch))`,
    `CREATE TABLE IF NOT EXISTS integration_evidence_intent_epoch (
      aggregate_id TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL,
      digest TEXT NOT NULL, epoch INTEGER NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE (aggregate_id, namespace, key))`,
    `CREATE TABLE IF NOT EXISTS integration_verification_epochs (
      verification_id TEXT NOT NULL, aggregate_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL, UNIQUE (verification_id, aggregate_id, epoch))`,
    `CREATE TABLE IF NOT EXISTS integration_review_epochs (
      review_id TEXT NOT NULL, aggregate_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL, UNIQUE (review_id, aggregate_id, epoch))`,
    `CREATE TABLE IF NOT EXISTS integration_recovery_state (
      key TEXT PRIMARY KEY, state TEXT NOT NULL, generation INTEGER NOT NULL,
      owner_token TEXT, attempt_no INTEGER NOT NULL, updated_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '60' WHERE key = 'schema_version'`,
  ],
};
