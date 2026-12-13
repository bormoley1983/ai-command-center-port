/**
 * Review dispatch recovery (version 22) — F5-3 slice-3 review round 2
 * (findings G1 + G2): the two durable per-key / per-invocation records
 * that make the outage chain and the review dispatch replay-safe.
 *
 * G2 — `reviewer_dispatch_bridge`: the review route's dispatch carries its
 * idempotency key; the key -> invocation association is recorded ATOMICALLY
 * with the invocation claim. If the ledger's result update fails (or the
 * server stops between the invocation commit and the ledger finalization),
 * the key keeps its pending sentinel; when the claim ages out and the
 * ledger reaps it, the re-apply recovers the EXACT association from this
 * bridge and finishes the ledger + the outage chain from the recorded
 * outcome — WITHOUT a second proposal-bearing send.
 *
 * G1 — `reviewer_outage_chain_records`: stage-2 (the initial dispatch's
 * outage chaining) completion is tracked durably by the INITIAL failed
 * invocation: 'scheduled' (the first schedule was created), 'paused' (the
 * chain applied the actionable pause) or 'superseded' (the outcome was
 * deliberately not chained — another chain owned the run, the run left the
 * review, or the bound candidate changed). A same-key replay of an already
 * handled outcome can never start the outage again, and a previously
 * suppressed outcome can never revive after the owning chain ends.
 *
 * Both tables are written inside the owning transaction (the claim's; the
 * chain's settle/pause transaction), so a record can never outlive or
 * under-report its outcome.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const reviewDispatchRecoveryMigration: Migration = {
  version: 22,
  name: 'review-dispatch-recovery',
  sql: [
    `
    CREATE TABLE reviewer_dispatch_bridge (
      idempotency_key TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL,
      invocation_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
    `,
    `
    CREATE TABLE reviewer_outage_chain_records (
      invocation_id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL,
      disposition TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '22' WHERE key = 'schema_version'
    `,
  ],
};
