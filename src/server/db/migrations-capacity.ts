import type { Migration } from './migrations.js';

/** M2 S5: durable runtime/capacity accounting. Additive only. */
export const capacityMigration: Migration = {
  version: 87,
  name: 'capacity_s5',
  sql: [
    `CREATE TABLE IF NOT EXISTS capacity_policies (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL CHECK (scope_type IN ('project','task','plan','parent')),
       scope_key TEXT NOT NULL, concurrency_limit INTEGER, runtime_limit_ms INTEGER,
       version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, UNIQUE(scope_type, scope_key))`,
    `CREATE TABLE IF NOT EXISTS capacity_intervals (
       id INTEGER PRIMARY KEY, invocation_id TEXT NOT NULL UNIQUE, scheduler_id TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('admit','retry')), idempotency_key TEXT NOT NULL UNIQUE,
       project_key TEXT, task_key TEXT, plan_key TEXT, parent_key TEXT,
       state TEXT NOT NULL CHECK (state IN ('active','paused','closed','uncertain')),
       started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, checkpoint_at_ms INTEGER NOT NULL,
       owner_pid INTEGER, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_waits (
       id INTEGER PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL,
       scheduler_id TEXT NOT NULL, invocation_id TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_extensions (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, kind TEXT NOT NULL,
       previous_value INTEGER NOT NULL, new_value INTEGER NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL, decided_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_pauses (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, reason TEXT NOT NULL,
       state TEXT NOT NULL CHECK (state IN ('active','cleared')), created_at TEXT NOT NULL, cleared_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS capacity_platform_evidence (
       id INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, capability TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('supported','unsupported','unproven')),
       evidence_ref TEXT NOT NULL, probed_at TEXT NOT NULL, UNIQUE(scope_key, capability))`,
    `UPDATE app_meta SET value = '86' WHERE key = 'schema_version'`,
  ],
};

/** M2 S5 remediation: durable active segments, bound capabilities, checkpoint state. Additive only. */
export const capacitySegmentsMigration: Migration = {
  version: 88,
  name: 'capacity_segments_s5',
  sql: [
    `CREATE TABLE IF NOT EXISTS capacity_segments (
       id INTEGER PRIMARY KEY, invocation_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER)`,
    `ALTER TABLE capacity_intervals ADD COLUMN required_capabilities TEXT`,
    `ALTER TABLE capacity_pauses ADD COLUMN required_capabilities TEXT`,
    `INSERT INTO capacity_segments (invocation_id, start_ms, end_ms)
       SELECT invocation_id, started_at_ms, ended_at_ms FROM capacity_intervals WHERE state IN ('paused','closed')`,
    `INSERT INTO capacity_segments (invocation_id, start_ms, end_ms)
       SELECT invocation_id, started_at_ms, NULL FROM capacity_intervals WHERE state = 'active'`,
    `UPDATE app_meta SET value = '87' WHERE key = 'schema_version'`,
  ],
};

/** M2 S5 elapsed clock: durable monotonic elapsed accounting anchored to segments. Additive only. */
export const capacityElapsedMigration: Migration = {
  version: 89,
  name: 'capacity_elapsed_s5',
  sql: [
    `ALTER TABLE capacity_intervals ADD COLUMN elapsed_total_ms INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE capacity_intervals ADD COLUMN elapsed_anchor_mono_ms INTEGER`,
    `UPDATE capacity_intervals SET elapsed_total_ms = MAX(0, COALESCE(ended_at_ms, checkpoint_at_ms, started_at_ms) - started_at_ms) WHERE state IN ('paused','closed')`,
    `UPDATE app_meta SET value = '88' WHERE key = 'schema_version'`,
  ],
};

/** M2 S5 unified elapsed timeline: segment coordinates and checkpoint elapsed markers. Additive only. */
export const capacityElapsedTimelineMigration: Migration = {
  version: 90,
  name: 'capacity_elapsed_timeline_s5',
  sql: [
    `ALTER TABLE capacity_segments ADD COLUMN start_elapsed_ms INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE capacity_segments ADD COLUMN end_elapsed_ms INTEGER`,
    `ALTER TABLE capacity_intervals ADD COLUMN elapsed_checkpoint_ms INTEGER`,
    `UPDATE capacity_segments SET end_elapsed_ms = MAX(0, end_ms - start_ms) WHERE end_ms IS NOT NULL`,
    `UPDATE capacity_intervals SET elapsed_checkpoint_ms = elapsed_total_ms WHERE state IN ('paused','closed')`,
    `UPDATE app_meta SET value = '90' WHERE key = 'schema_version'`,
  ],
};

/** M2 S5 shared elapsed clock + repair of v88 segment coordinates. Additive only. */
export const capacityElapsedCoordinateRepairMigration: Migration = {
  version: 91,
  name: 'capacity_elapsed_coordinate_repair_s5',
  sql: [
    `CREATE TABLE IF NOT EXISTS capacity_elapsed_clock (id INTEGER PRIMARY KEY CHECK (id = 1), elapsed_ms INTEGER NOT NULL DEFAULT 0)`,
    `INSERT OR IGNORE INTO capacity_elapsed_clock (id, elapsed_ms) VALUES (1, 0)`,
    `UPDATE capacity_segments SET start_elapsed_ms = start_ms WHERE start_elapsed_ms = 0 AND start_ms > 0`,
    `UPDATE capacity_segments SET end_elapsed_ms = end_ms WHERE end_ms IS NOT NULL`,
    `UPDATE capacity_intervals SET elapsed_checkpoint_ms = checkpoint_at_ms WHERE state IN ('paused','closed')`,
    `UPDATE app_meta SET value = '91' WHERE key = 'schema_version'`,
  ],
};

/** M2 S5 shared clock wall stamp + preserve active/uncertain checkpoints. Additive only. */
export const capacityElapsedClockStampMigration: Migration = {
  version: 92,
  name: 'capacity_elapsed_clock_stamp_s5',
  sql: [
    `ALTER TABLE capacity_elapsed_clock ADD COLUMN wall_ms INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE capacity_elapsed_clock ADD COLUMN perf_ms INTEGER NOT NULL DEFAULT 0`,
    `UPDATE capacity_intervals SET elapsed_checkpoint_ms = checkpoint_at_ms WHERE elapsed_checkpoint_ms IS NULL AND state IN ('active','uncertain')`,
    `UPDATE app_meta SET value = '92' WHERE key = 'schema_version'`,
  ],
};

/** Forward correction of the v89 end repair: only duration-backfill rows get wall ends. */
export const capacityElapsedEndRepairCorrectionMigration: Migration = {
  version: 93,
  name: 'capacity_elapsed_end_repair_correction_s5',
  sql: [
    `UPDATE capacity_segments SET end_elapsed_ms = end_ms WHERE end_ms IS NOT NULL AND end_elapsed_ms = MAX(0, end_ms - start_ms)`,
    `UPDATE app_meta SET value = '93' WHERE key = 'schema_version'`,
  ],
};

/** Rebase all closed segments onto one common wall-derived timeline (global minimum start_ms) so v89 zero-start overwrites cannot mix coordinate systems. */
export const capacityElapsedSegmentNormalizeMigration: Migration = {
  version: 94,
  name: 'capacity_elapsed_segment_normalize_s5',
  sql: [
    `UPDATE capacity_segments SET end_elapsed_ms = start_elapsed_ms + (end_ms - start_ms) WHERE end_ms IS NOT NULL AND end_elapsed_ms = end_ms AND start_elapsed_ms <> start_ms AND end_elapsed_ms <> start_elapsed_ms + (end_ms - start_ms)`,
    `UPDATE capacity_segments SET start_elapsed_ms = start_ms - (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms = start_ms), end_elapsed_ms = end_ms - (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms = start_ms) WHERE end_ms IS NOT NULL AND start_elapsed_ms = start_ms`,
    `UPDATE capacity_elapsed_clock SET elapsed_ms = MAX(elapsed_ms, (SELECT COALESCE(MAX(end_elapsed_ms), 0) FROM capacity_segments WHERE end_ms IS NOT NULL)) WHERE (SELECT COUNT(*) FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms = start_ms) > 0`,
    `UPDATE app_meta SET value = '94' WHERE key = 'schema_version'`,
  ],
};

/** Convert every still wall-marked segment and checkpoint together by the offset already applied to converted closed history, then anchor the shared clock at the rebased history end. Additive only. */
export const capacityElapsedOpenRebaseMigration: Migration = {
  version: 95,
  name: 'capacity_elapsed_open_rebase_s5',
  sql: [
    `UPDATE capacity_segments SET start_elapsed_ms = start_elapsed_ms - (SELECT COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL), 0)) WHERE end_ms IS NULL AND start_elapsed_ms = start_ms AND start_ms > 0 AND COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL), 0) > 0`,
    `UPDATE capacity_segments SET start_elapsed_ms = start_elapsed_ms - (SELECT COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL), 0)), end_elapsed_ms = end_elapsed_ms - (SELECT COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL), 0)) WHERE end_ms IS NOT NULL AND start_elapsed_ms = start_ms AND start_ms > 0 AND end_elapsed_ms = end_ms AND COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(start_ms) FROM capacity_segments WHERE end_ms IS NOT NULL), 0) > 0`,
    `UPDATE capacity_intervals AS ci SET elapsed_checkpoint_ms = (SELECT cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms) FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id ORDER BY cs.id DESC LIMIT 1) WHERE ci.elapsed_checkpoint_ms = ci.checkpoint_at_ms AND EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id)`,
    `UPDATE capacity_elapsed_clock SET elapsed_ms = (SELECT COALESCE(MAX(end_elapsed_ms), 0) FROM capacity_segments WHERE end_ms IS NOT NULL), perf_ms = 0, wall_ms = 0 WHERE (SELECT COALESCE(MAX(end_elapsed_ms), 0) FROM capacity_segments WHERE end_ms IS NOT NULL) > elapsed_ms`,
    `UPDATE app_meta SET value = '95' WHERE key = 'schema_version'`,
  ],
};

/** Open-only upgrades: rebase wall-marked open segments by the earliest open start when no closed history sets the offset, normalize active anchors/checkpoints to the rebased timeline, backfill segment-less intervals (uncertain rows never got a v86 segment), and anchor the clock at confirmed open checkpoints too. Additive only. */
export const capacityElapsedOpenOnlyRebaseMigration: Migration = {
  version: 96,
  name: 'capacity_elapsed_open_only_rebase_s5',
  sql: [
    `UPDATE capacity_segments SET start_elapsed_ms = COALESCE(start_elapsed_ms, start_ms) - (SELECT COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(x) FROM (SELECT start_ms AS x FROM capacity_segments WHERE end_ms IS NULL AND (start_elapsed_ms = start_ms OR start_elapsed_ms IS NULL) UNION ALL SELECT started_at_ms FROM capacity_intervals WHERE checkpoint_at_ms >= started_at_ms AND NOT EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = capacity_intervals.invocation_id))), 0)) WHERE end_ms IS NULL AND (start_elapsed_ms = start_ms OR start_elapsed_ms IS NULL) AND start_ms > 0 AND COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(x) FROM (SELECT start_ms AS x FROM capacity_segments WHERE end_ms IS NULL AND (start_elapsed_ms = start_ms OR start_elapsed_ms IS NULL) UNION ALL SELECT started_at_ms FROM capacity_intervals WHERE checkpoint_at_ms >= started_at_ms AND NOT EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = capacity_intervals.invocation_id))), 0) > 0`,
    `UPDATE capacity_intervals AS ci SET elapsed_checkpoint_ms = (SELECT cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms) FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id ORDER BY cs.id DESC LIMIT 1) WHERE ci.elapsed_checkpoint_ms = ci.checkpoint_at_ms AND EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id)`,
    `INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms) SELECT invocation_id, started_at_ms, NULL, started_at_ms - (SELECT COALESCE((SELECT start_ms - start_elapsed_ms FROM capacity_segments WHERE end_ms IS NOT NULL AND start_elapsed_ms <> start_ms ORDER BY id LIMIT 1), (SELECT MIN(x) FROM (SELECT start_ms AS x FROM capacity_segments WHERE end_ms IS NULL UNION ALL SELECT started_at_ms FROM capacity_intervals WHERE checkpoint_at_ms >= started_at_ms AND NOT EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = capacity_intervals.invocation_id))), 0)) FROM capacity_intervals WHERE checkpoint_at_ms >= started_at_ms AND NOT EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = capacity_intervals.invocation_id)`,
    `UPDATE capacity_intervals AS ci SET elapsed_total_ms = (SELECT COALESCE(SUM(end_ms - start_ms), 0) FROM capacity_segments WHERE invocation_id = ci.invocation_id AND end_ms IS NOT NULL) + (ci.checkpoint_at_ms - ci.started_at_ms), elapsed_checkpoint_ms = (SELECT cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms) FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id ORDER BY cs.id DESC LIMIT 1), elapsed_anchor_mono_ms = (SELECT COALESCE(MAX(confirmed_end), 0) FROM (SELECT (cs.start_elapsed_ms + (ci2.checkpoint_at_ms - cs.start_ms)) AS confirmed_end FROM capacity_segments cs JOIN capacity_intervals ci2 ON ci2.invocation_id = cs.invocation_id WHERE cs.end_ms IS NOT NULL UNION ALL SELECT (cs.start_elapsed_ms + (ci2.checkpoint_at_ms - cs.start_ms)) FROM capacity_segments cs JOIN capacity_intervals ci2 ON ci2.invocation_id = cs.invocation_id WHERE cs.end_ms IS NULL AND ci2.checkpoint_at_ms >= cs.start_ms)) WHERE ci.state = 'active' AND ci.checkpoint_at_ms >= ci.started_at_ms AND EXISTS (SELECT 1 FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id)`,
    `UPDATE capacity_intervals AS ci SET elapsed_checkpoint_ms = (SELECT cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms) FROM capacity_segments cs WHERE cs.invocation_id = ci.invocation_id ORDER BY cs.id DESC LIMIT 1), elapsed_anchor_mono_ms = NULL WHERE ci.state = 'uncertain' AND (ci.elapsed_checkpoint_ms IS NULL OR ci.elapsed_checkpoint_ms = ci.checkpoint_at_ms) AND ci.checkpoint_at_ms >= ci.started_at_ms`,
    `UPDATE capacity_elapsed_clock SET elapsed_ms = (SELECT COALESCE(MAX(confirmed_end), 0) FROM (SELECT end_elapsed_ms AS confirmed_end FROM capacity_segments WHERE end_ms IS NOT NULL UNION ALL SELECT (cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms)) FROM capacity_segments cs JOIN capacity_intervals ci ON ci.invocation_id = cs.invocation_id WHERE cs.end_ms IS NULL AND ci.checkpoint_at_ms >= cs.start_ms)), perf_ms = 0, wall_ms = 0 WHERE (SELECT COALESCE(MAX(confirmed_end), 0) FROM (SELECT end_elapsed_ms AS confirmed_end FROM capacity_segments WHERE end_ms IS NOT NULL UNION ALL SELECT (cs.start_elapsed_ms + (ci.checkpoint_at_ms - cs.start_ms)) FROM capacity_segments cs JOIN capacity_intervals ci ON ci.invocation_id = cs.invocation_id WHERE cs.end_ms IS NULL AND ci.checkpoint_at_ms >= cs.start_ms)) > elapsed_ms`,
    `UPDATE app_meta SET value = '96' WHERE key = 'schema_version'`,
  ],
};

/** Per-segment base for shared-coordinate endpoints: segment duration is lifetime elapsed minus the base recorded when the segment opened. Additive only. */
export const capacitySegmentBaseMigration: Migration = {
  version: 97,
  name: 'capacity_segment_base_s5',
  sql: [
    `ALTER TABLE capacity_segments ADD COLUMN base_elapsed_total_ms INTEGER NOT NULL DEFAULT 0`,
    `UPDATE capacity_segments SET base_elapsed_total_ms = (SELECT COALESCE(SUM(end_elapsed_ms - start_elapsed_ms), 0) FROM capacity_segments closed WHERE closed.invocation_id = capacity_segments.invocation_id AND closed.end_ms IS NOT NULL) WHERE end_ms IS NULL AND base_elapsed_total_ms = 0 AND EXISTS (SELECT 1 FROM capacity_segments closed WHERE closed.invocation_id = capacity_segments.invocation_id AND closed.end_ms IS NOT NULL)`,
    `UPDATE app_meta SET value = '97' WHERE key = 'schema_version'`,
  ],
};

/** Durable hold for ambiguous fresh-handle comparable deltas: reads never advance past the stored elapsed value until an owner write reconciles the held gap. Additive only. */
export const capacityClockUnverifiedGapMigration: Migration = {
  version: 98,
  name: 'capacity_clock_unverified_gap_s5',
  sql: [
    `ALTER TABLE capacity_elapsed_clock ADD COLUMN unverified_gap_ms INTEGER NOT NULL DEFAULT 0`,
    `UPDATE app_meta SET value = '98' WHERE key = 'schema_version'`,
  ],
};

/** Per-claim attribution of ambiguous fresh-handle deltas: only claims open across the boundary may ever be charged, and only after monotonic evidence. Additive only. */
export const capacityUnverifiedGapClaimsMigration: Migration = {
  version: 99,
  name: 'capacity_unverified_gap_claims_s5',
  sql: [
    `CREATE TABLE IF NOT EXISTS capacity_unverified_gap_claims (invocation_id TEXT PRIMARY KEY, gap_ms INTEGER NOT NULL, detected_wall_ms INTEGER NOT NULL, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, resolved_at_ms INTEGER)`,
    `UPDATE app_meta SET value = '99' WHERE key = 'schema_version'`,
  ],
};

/** Episode-scoped, multi-scope gap claims: one row per affected budget per gap episode. */
/** Immutable pending-close boundary for uncertain intervals: the segment stays open until evidence/termination settles it at exactly these frozen values. */
export const capacityPendingBoundaryMigration: Migration = {
  version: 101,
  name: 'capacity_pending_boundary_s5',
  sql: [
    `ALTER TABLE capacity_intervals ADD COLUMN pending_boundary_ms INTEGER`,
    `ALTER TABLE capacity_intervals ADD COLUMN pending_boundary_elapsed_ms INTEGER`,
    `UPDATE app_meta SET value = '101' WHERE key = 'schema_version'`,
  ],
};

/** Separate shared endpoint, uncertainty kind and anchor from the frozen lifetime so settlement can charge confirmed pre-gap progress without reusing retry time. */
export const capacityPendingKindMigration: Migration = {
  version: 102,
  name: 'capacity_pending_kind_s5',
  sql: [
    `ALTER TABLE capacity_intervals ADD COLUMN pending_boundary_shared_ms INTEGER`,
    `ALTER TABLE capacity_intervals ADD COLUMN pending_kind TEXT`,
    `ALTER TABLE capacity_intervals ADD COLUMN pending_anchor_mono_ms INTEGER`,
    `UPDATE capacity_intervals SET pending_boundary_shared_ms = COALESCE(elapsed_checkpoint_ms, pending_boundary_elapsed_ms) WHERE pending_boundary_ms IS NOT NULL AND pending_boundary_shared_ms IS NULL`,
    `UPDATE capacity_intervals SET pending_kind = 'restart' WHERE pending_boundary_ms IS NOT NULL AND pending_kind IS NULL AND NOT EXISTS (SELECT 1 FROM capacity_unverified_gap_claims c WHERE c.invocation_id = capacity_intervals.invocation_id AND c.resolved_at_ms IS NULL)`,
    `UPDATE capacity_intervals SET pending_kind = 'gap' WHERE pending_boundary_ms IS NOT NULL AND pending_kind IS NULL`,
    `UPDATE app_meta SET value = '102' WHERE key = 'schema_version'`,
  ],
};

export const capacityUnverifiedGapEpisodesMigration: Migration = {
  version: 100,
  name: 'capacity_unverified_gap_episodes_s5',
  sql: [
    `CREATE TABLE capacity_unverified_gap_claims_v2 (invocation_id TEXT NOT NULL, episode INTEGER NOT NULL, gap_ms INTEGER NOT NULL, detected_wall_ms INTEGER NOT NULL, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, resolved_at_ms INTEGER, PRIMARY KEY (invocation_id, episode, scope_type, scope_key))`,
    `INSERT OR IGNORE INTO capacity_unverified_gap_claims_v2 SELECT invocation_id, detected_wall_ms, gap_ms, detected_wall_ms, scope_type, scope_key, resolved_at_ms FROM capacity_unverified_gap_claims`,
    `DROP TABLE capacity_unverified_gap_claims`,
    `ALTER TABLE capacity_unverified_gap_claims_v2 RENAME TO capacity_unverified_gap_claims`,
    `UPDATE app_meta SET value = '100' WHERE key = 'schema_version'`,
  ],
};
