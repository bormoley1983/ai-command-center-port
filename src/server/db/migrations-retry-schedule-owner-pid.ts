/**
 * Retry-schedule owner process (version 26) — F5-3 round-1 review
 * remediation (finding K3, request 83fdd5e4).
 *
 * K3: the recovery checkpoint treated EVERY stranded `dispatched` schedule
 * row as orphaned and reconciled it — correct for a single-process restart,
 * but a SECOND service instance running against the same database would
 * expire the FIRST instance's LIVE retry (a row mid-dispatch on a still-
 * running owner).
 *
 * This migration adds `owner_pid`: the process identity that claimed the
 * row (`claimRetrySchedule` records `deps.pid ?? process.pid`). Startup /
 * interval recovery reconciles a stranded row ONLY when its owner process is
 * PROVABLY dead — mirroring the F4.1 workspace-reservation ownership model
 * (migration v9 `owner_pid`, F4 review #9): a live owner keeps its row, and
 * an UNKNOWN (NULL — e.g. a pre-v26 legacy row) owner is left alone
 * (conservative: never invalidate what cannot be proven orphaned).
 *
 * The database is a local file, so every owner is on this machine and PID
 * liveness (`process.kill(pid, 0)`) is meaningful. Nullable, with NO FK (the
 * application-layer convention of `failed_invocation_id` / v15 / v10 / v11 /
 * v14 / v25).
 *
 * Immutable once applied, like every migration: a change here means a NEW
 * version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const retryScheduleOwnerPidMigration: Migration = {
  version: 26,
  name: 'retry-schedule-owner-pid',
  sql: [
    `
    ALTER TABLE reviewer_retry_schedule ADD COLUMN owner_pid INTEGER
    `,
    `
    UPDATE app_meta SET value = '26' WHERE key = 'schema_version'
    `,
  ],
};
