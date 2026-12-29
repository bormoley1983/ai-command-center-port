import type { Migration } from './migrations.js';

/** P09 (D6c/S5): durable shared scheduler-budget accounting.
 *  Additive only. A budget account carries a shared limit; every
 *  reserve/waiting/retry/uncertain/release/settle decision is an
 *  append-only ledger row keyed by caller idempotency key, so two
 *  independent schedulers (separate processes sharing this file) and
 *  restarts reconcile from durable state, never from memory. */
export const operationsAccountingMigration: Migration = {
  version: 77,
  name: 'operations_accounting',
  sql: [
    `CREATE TABLE IF NOT EXISTS scheduler_budget_accounts (
       id INTEGER PRIMARY KEY,
       scope TEXT NOT NULL UNIQUE,
       limit_amount INTEGER NOT NULL CHECK (limit_amount > 0),
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS scheduler_budget_ledger (
       id INTEGER PRIMARY KEY,
       account_id INTEGER NOT NULL REFERENCES scheduler_budget_accounts(id),
       scheduler_id TEXT NOT NULL,
       run_id INTEGER,
       kind TEXT NOT NULL CHECK (kind IN ('reserve','waiting','retry','uncertain','release','settle')),
       amount INTEGER NOT NULL CHECK (amount > 0),
       state TEXT NOT NULL CHECK (state IN ('active','waiting','uncertain','released','settled')),
       idempotency_key TEXT NOT NULL UNIQUE,
       owner_pid INTEGER,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_scheduler_budget_ledger_account ON scheduler_budget_ledger (account_id, state)`,
    `CREATE INDEX IF NOT EXISTS idx_scheduler_budget_ledger_run ON scheduler_budget_ledger (run_id, state)`,
    `UPDATE app_meta SET value = '77' WHERE key = 'schema_version'`,
  ],
};
