/**
 * M2 S5 — durable runtime / capacity accounting.
 *
 * Builds on P09 scheduler-budget accounting (slots) with the S5 rules:
 * local default is unlimited (no policy row => no limit); the tightest
 * applicable project/task/plan/parent ceiling wins; waiting consumes
 * no slot; runtime is the UNION of active intervals per scope (overlap
 * charged once) while aggregate agent time is the sum; extensions are
 * versioned increases only; missing/unproven platform evidence creates
 * a visible, enforceable pause; restart with dead/unknown owners marks
 * intervals `uncertain`, holds the budget via a pause, and never
 * auto-releases. All mutations run in BEGIN IMMEDIATE transactions so
 * two independent schedulers sharing one SQLite file serialize.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { isProcessAlive } from '../workspace/reservations.js';

export type ScopeType = 'project' | 'task' | 'plan' | 'parent';
export type EvidenceStatus = 'supported' | 'unsupported' | 'unproven';

export class CapacityError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CapacityError';
  }
}

export interface ScopeKeys {
  projectKey?: string;
  taskKey?: string;
  planKey?: string;
  parentKey?: string;
}
export interface CapacityDeps {
  now?: () => Date;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
  elapsedMs?: () => number;
  /** Explicit durable accounting decision: settle an uncertain interval at
   * its frozen boundary despite unresolved unverified-gap claims. Without
   * this, dead-owner evidence alone never settles a gap episode. */
  acceptUnverifiedGap?: boolean;
}
export interface PauseRow {
  id: number;
  scopeType: ScopeType;
  scopeKey: string;
  reason: string;
  state: 'active' | 'cleared';
  createdAt: string;
  clearedAt: string | null;
}
export interface EffectiveLimits {
  concurrency: number | null;
  concurrencySource: ScopeType | null;
  runtimeMs: number | null;
  runtimeSource: ScopeType | null;
}

const SCOPE_TYPES: ScopeType[] = ['project', 'task', 'plan', 'parent'];
const KEY_COLUMN: Record<ScopeType, string> = {
  project: 'project_key',
  task: 'task_key',
  plan: 'plan_key',
  parent: 'parent_key',
};
const KEY_FIELD: Record<ScopeType, keyof ScopeKeys> = {
  project: 'projectKey',
  task: 'taskKey',
  plan: 'planKey',
  parent: 'parentKey',
};

function nowMs(deps: CapacityDeps): number {
  return (deps.now?.() ?? new Date()).getTime();
}
const monoEpoch = Date.now();
const monoStart = performance.now();
/** Shared production monotonic elapsed source on the wall timeline, immune to clock jumps. */
export function productionElapsedMs(): number {
  return monoEpoch + (performance.now() - monoStart);
}
type SharedClockState = {
  perf: number;
  elapsed: number;
  comparable: number;
  holdSincePerf: number | null;
  /** Row stamp this sample was derived from; a regression means rollback. */
  persistedPerf: number;
  gap: number;
};
const sharedClockState = new WeakMap<object, SharedClockState>();
const clockVerified = new WeakMap<object, Set<string>>();

/** Record an ambiguous delta against the claims actually open across it. */
function snapshotGapClaims(app: AppDatabase, gapMs: number, comparable: number): void {
  const rows = app
    .statement<{
      invocation_id: string;
      project_key: string | null;
      task_key: string | null;
      plan_key: string | null;
      parent_key: string | null;
    }>(
      "SELECT invocation_id, project_key, task_key, plan_key, parent_key FROM capacity_intervals WHERE state = 'active'",
    )
    .all();
  for (const r of rows) {
    for (const [scope_type, scope_key] of [
      ['project', r.project_key],
      ['task', r.task_key],
      ['plan', r.plan_key],
      ['parent', r.parent_key],
    ] as const) {
      if (scope_key) {
        app
          .statement(
            'INSERT OR IGNORE INTO capacity_unverified_gap_claims (invocation_id, episode, gap_ms, detected_wall_ms, scope_type, scope_key) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(r.invocation_id, comparable, gapMs, comparable, scope_type, scope_key);
      }
    }
  }
}

/** Advance the DB-backed shared elapsed clock by this process's monotonic delta. Comparable across schedulers on the host.
 * Wall-epoch deltas from a fresh handle are never adopted as elapsed work: small jitter (<=1s) is adopted, larger deltas
 * are held durably and attributed only to claims open across the boundary (see snapshotGapClaims). */
export function advanceSharedElapsedClock(app: AppDatabase, deps: CapacityDeps): number {
  if (deps.elapsedMs) {
    return deps.elapsedMs();
  }
  const perf = performance.now();
  const comparable = productionElapsedMs();
  let advanced = 0;
  let nextState: SharedClockState = {
    perf,
    elapsed: 0,
    comparable,
    holdSincePerf: null,
    persistedPerf: 0,
    gap: 0,
  };
  withWriteTransaction(app, () => {
    const row = app
      .statement<{
        elapsed_ms: number;
        wall_ms: number;
        perf_ms: number;
        unverified_gap_ms: number;
      }>(
        'SELECT elapsed_ms, wall_ms, perf_ms, unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
      )
      .get();
    const stored = row?.elapsed_ms ?? 0;
    let prev = sharedClockState.get(app);
    // Rollback guard: if the persisted row no longer matches the cached sample
    // (outer transaction rolled back), discard the cache and re-derive.
    if (prev && row && (row.elapsed_ms < prev.elapsed || row.perf_ms < prev.persistedPerf)) {
      prev = undefined;
    }
    const existingGap = row?.unverified_gap_ms ?? 0;
    if (existingGap > 0) {
      // A hold with no affected claims is historical: nothing can be
      // charged against it, so re-derive from the persisted stamp.
      const hasSnapshots =
        app
          .statement<{ n: number }>(
            'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE resolved_at_ms IS NULL',
          )
          .get()?.n ?? 0;
      if (hasSnapshots === 0 && row) {
        advanced = stored + Math.max(0, comparable - row.perf_ms);
        nextState = {
          perf,
          elapsed: advanced,
          comparable,
          holdSincePerf: null,
          persistedPerf: comparable,
          gap: 0,
        };
        app
          .statement(
            'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
          )
          .run(advanced, perf, comparable, 0);
      } else if (prev && row && prev.comparable < row.perf_ms) {
        // Sample predates the hold: monotonic continuity across the boundary.
        advanced = prev.elapsed + Math.max(0, perf - prev.perf);
        nextState = {
          perf,
          elapsed: advanced,
          comparable,
          holdSincePerf: null,
          persistedPerf: comparable,
          gap: 0,
        };
        app
          .statement(
            'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
          )
          .run(advanced, perf, comparable, 0);
      } else if (prev && row) {
        // Taint the sample: reads taken during a hold are not pre-hold
        // evidence, even if this process's epoch is behind the detector's.
        advanced = prev.elapsed;
        nextState = { ...prev, comparable: row.perf_ms, persistedPerf: row.perf_ms };
      } else {
        // First observation during a hold: tainted at creation so it can
        // never be mistaken for pre-episode evidence.
        advanced = stored;
        nextState = {
          perf,
          elapsed: stored,
          comparable: row?.perf_ms ?? comparable,
          holdSincePerf: perf,
          persistedPerf: row?.perf_ms ?? comparable,
          gap: existingGap,
        };
      }
    } else if (prev) {
      advanced = Math.max(stored, prev.elapsed + (perf - prev.perf));
      nextState = {
        perf,
        elapsed: advanced,
        comparable,
        holdSincePerf: null,
        persistedPerf: comparable,
        gap: 0,
      };
      app
        .statement(
          'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
        )
        .run(advanced, perf, comparable, 0);
    } else if (row && row.perf_ms >= 1e11) {
      const delta = Math.max(0, comparable - row.perf_ms);
      if (delta <= 1_000) {
        advanced = stored + delta;
        nextState = {
          perf,
          elapsed: advanced,
          comparable,
          holdSincePerf: null,
          persistedPerf: comparable,
          gap: 0,
        };
        app
          .statement(
            'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
          )
          .run(advanced, perf, comparable, 0);
      } else {
        // Ambiguous fresh-handle delta: hold it durably instead of adopting.
        advanced = stored;
        nextState = {
          perf,
          elapsed: stored,
          comparable,
          holdSincePerf: perf,
          persistedPerf: comparable,
          gap: delta,
        };
        app
          .statement(
            'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
          )
          .run(advanced, perf, comparable, delta);
        snapshotGapClaims(app, delta, comparable);
      }
    } else {
      advanced = stored;
      nextState = {
        perf,
        elapsed: stored,
        comparable,
        holdSincePerf: null,
        persistedPerf: comparable,
        gap: 0,
      };
      app
        .statement(
          'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, wall_ms = ?, perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
        )
        .run(advanced, perf, comparable, 0);
    }
  });
  sharedClockState.set(app, nextState);
  return advanced;
}

/** Owner writes only: if this claim has a snapshotted gap and this process's
 * monotonic sample predates the hold, adopt monotonic elapsed (never the wall
 * delta) and clear the hold for this claim. Without monotonic evidence the
 * hold persists and no elapsed is charged. Called inside the owner's
 * transition transaction, after the interval has been loaded and its state
 * validated, and after resolveMono has primed this process's sample. */
function reconcileUnverifiedGapInner(app: AppDatabase, invocationId?: string): number {
  return reconcileUnverifiedGapInnerFull(app, invocationId).reconciled;
}
function reconcileUnverifiedGapInnerFull(
  app: AppDatabase,
  invocationId?: string,
): { reconciled: number; adopted: boolean } {
  const perf = performance.now();
  let reconciled = 0;
  let adopted = false;
  {
    const row = app
      .statement<{ elapsed_ms: number; perf_ms: number; unverified_gap_ms: number }>(
        'SELECT elapsed_ms, perf_ms, unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
      )
      .get();
    const prev = sharedClockState.get(app);
    const gap = row?.unverified_gap_ms ?? 0;
    const base = row?.elapsed_ms ?? 0;
    reconciled = base;
    if (gap > 0 && prev && row && prev.comparable < row.perf_ms) {
      adopted = true;
      reconciled = prev.elapsed + Math.max(0, perf - prev.perf);
      app
        .statement(
          'UPDATE capacity_elapsed_clock SET elapsed_ms = ?, unverified_gap_ms = 0 WHERE id = 1',
        )
        .run(reconciled);
      sharedClockState.set(app, {
        perf,
        elapsed: reconciled,
        comparable: productionElapsedMs(),
        holdSincePerf: null,
        persistedPerf: productionElapsedMs(),
        gap: 0,
      });
    }
    if ((gap === 0 || (gap > 0 && prev && row && prev.comparable < row.perf_ms)) && invocationId) {
      // The hold was already adopted by the monotonic-evidence advance;
      // mark this claim's snapshot resolved.
      app
        .statement(
          'UPDATE capacity_unverified_gap_claims SET resolved_at_ms = ? WHERE invocation_id = ? AND resolved_at_ms IS NULL',
        )
        .run(perf, invocationId);
    }
  }
  return { reconciled, adopted };
}
/** Standalone reconcile for tests/tools; production owner writes use the inner form inside their transition transaction. */
export function reconcileUnverifiedGap(app: AppDatabase, invocationId?: string): number {
  return withWriteTransaction(app, () => reconcileUnverifiedGapInner(app, invocationId));
}
/** Any unresolved unverified-gap snapshot blocks admission/resume globally:
 * the shared clock is frozen, so no scope may be admitted against it. */
function hasUnresolvedGap(app: AppDatabase): boolean {
  try {
    return (
      app
        .statement<{ n: number }>(
          'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE resolved_at_ms IS NULL',
        )
        .get()!.n > 0
    );
  } catch {
    return false;
  }
}

function hasOpenClaims(
  app: AppDatabase,
  runtimePolicies: { type: ScopeType; key: string }[],
  excludeInvocationId?: string,
): boolean {
  const conditions: string[] = [];
  const params: string[] = [];
  for (const pol of runtimePolicies) {
    conditions.push(`${pol.type}_key = ?`);
    params.push(pol.key);
  }
  if (conditions.length === 0) {
    return false;
  }
  const exclude = excludeInvocationId ? ' AND invocation_id <> ?' : '';
  if (excludeInvocationId) {
    params.push(excludeInvocationId);
  }
  return (
    app
      .statement<{ n: number }>(
        `SELECT COUNT(*) AS n FROM capacity_intervals WHERE state IN ('active','uncertain') AND (${conditions.join(' OR ')})${exclude}`,
      )
      .get(...params)!.n > 0
  );
}
function resolveMono(app: AppDatabase, deps: CapacityDeps): number {
  return deps.elapsedMs ? deps.elapsedMs() : advanceSharedElapsedClock(app, deps);
}
function elapsedResolver(app: AppDatabase, deps: CapacityDeps): () => number {
  if (deps.elapsedMs) {
    return (): number => deps.elapsedMs!();
  }
  const fn = (): number => advanceSharedElapsedClock(app, deps);
  (fn as { sharedClock?: boolean }).sharedClock = true;
  return fn;
}
function floorMs(ms: number, checkpoint: number): number {
  return Math.max(ms, checkpoint);
}
type ElapsedRow = { elapsed_total_ms: number; elapsed_anchor_mono_ms: number | null };
/** Shared-coordinate end of the open segment: segment start plus this segment's own duration (lifetime elapsed minus the base recorded when it opened). */
function openSegmentEndElapsed(
  app: AppDatabase,
  invocationId: string,
  mono: number,
): number | null {
  const seg = app
    .statement<{
      start_elapsed_ms: number;
      base_elapsed_total_ms: number | null;
    }>(
      'SELECT start_elapsed_ms, base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = ? AND end_ms IS NULL ORDER BY id DESC LIMIT 1',
    )
    .get(invocationId);
  const row = app
    .statement<ElapsedRow>(
      'SELECT elapsed_total_ms, elapsed_anchor_mono_ms FROM capacity_intervals WHERE invocation_id = ?',
    )
    .get(invocationId);
  const anchor = row?.elapsed_anchor_mono_ms;
  if (!seg || anchor === undefined || anchor === null) {
    return null;
  }
  const base = seg.base_elapsed_total_ms ?? 0;
  const confirmedEnd = seg.start_elapsed_ms + Math.max(0, row!.elapsed_total_ms - base);
  if (anchor > confirmedEnd) {
    return anchor + Math.max(0, mono - anchor);
  }
  const lifetime = row!.elapsed_total_ms + Math.max(0, mono - anchor);
  return seg.start_elapsed_ms + Math.max(0, lifetime - base);
}
/** Migrated open segment: close the confirmed span at confirmedEnd and open a
 * continuing segment at the upgrade boundary so the idle gap is never charged.
 * Returns true when a split was performed. */
function splitOpenSegmentAtBoundary(
  app: AppDatabase,
  invocationId: string,
  mono: number,
  endMs: number,
  keepOpen = false,
): number | false {
  const seg = app
    .statement<{
      start_elapsed_ms: number;
      base_elapsed_total_ms: number | null;
    }>(
      'SELECT start_elapsed_ms, base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = ? AND end_ms IS NULL ORDER BY id DESC LIMIT 1',
    )
    .get(invocationId);
  const row = app
    .statement<ElapsedRow>(
      'SELECT elapsed_total_ms, elapsed_anchor_mono_ms FROM capacity_intervals WHERE invocation_id = ?',
    )
    .get(invocationId);
  const anchor = row?.elapsed_anchor_mono_ms;
  if (!seg || anchor === undefined || anchor === null) {
    return false;
  }
  const confirmedEnd =
    seg.start_elapsed_ms + Math.max(0, row!.elapsed_total_ms - (seg.base_elapsed_total_ms ?? 0));
  if (anchor <= confirmedEnd) {
    return false;
  }
  app
    .statement(
      'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
    )
    .run(endMs, confirmedEnd, invocationId);
  const continuingEnd = anchor + Math.max(0, mono - anchor);
  if (keepOpen) {
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, end_elapsed_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, ?, NULL, NULL, ?, ?)',
      )
      .run(invocationId, endMs, anchor, row!.elapsed_total_ms);
  } else {
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, end_elapsed_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(invocationId, endMs, endMs, continuingEnd, anchor, row!.elapsed_total_ms);
  }
  return confirmedEnd;
}
function elapsedTotal(app: AppDatabase, invocationId: string, monoNow: number | undefined): number {
  const row = app
    .statement<ElapsedRow>(
      'SELECT elapsed_total_ms, elapsed_anchor_mono_ms FROM capacity_intervals WHERE invocation_id = ?',
    )
    .get(invocationId);
  if (!row) {
    return 0;
  }
  if (monoNow === undefined || row.elapsed_anchor_mono_ms === null) {
    return row.elapsed_total_ms;
  }
  return row.elapsed_total_ms + Math.max(0, monoNow - row.elapsed_anchor_mono_ms);
}
function iso(ms: number): string {
  return new Date(ms).toISOString();
}
function validateScope(scopeType: unknown, scopeKey: unknown): void {
  if (!SCOPE_TYPES.includes(scopeType as ScopeType)) {
    throw new CapacityError(`invalid scopeType ${String(scopeType)}`);
  }
  if (typeof scopeKey !== 'string' || scopeKey.trim() === '') {
    throw new CapacityError('scopeKey must be non-empty');
  }
}
function validatePositive(value: unknown, name: string): void {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new CapacityError(`${name} must be a positive integer`);
  }
}

export function setCapacityLimit(
  app: AppDatabase,
  input: {
    scopeType: ScopeType;
    scopeKey: string;
    concurrency?: number | null;
    runtimeMs?: number | null;
  },
  deps: CapacityDeps = {},
): { version: number } {
  validateScope(input.scopeType, input.scopeKey);
  if (input.concurrency !== undefined && input.concurrency !== null) {
    validatePositive(input.concurrency, 'concurrency');
  }
  if (input.runtimeMs !== undefined && input.runtimeMs !== null) {
    validatePositive(input.runtimeMs, 'runtimeMs');
  }
  if (
    (input.concurrency === undefined || input.concurrency === null) &&
    (input.runtimeMs === undefined || input.runtimeMs === null)
  ) {
    throw new CapacityError('at least one limit is required');
  }
  const ts = iso(nowMs(deps));
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ version: number }>(
        'SELECT version FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(input.scopeType, input.scopeKey);
    const version = (existing?.version ?? 0) + 1;
    app
      .statement(
        `INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_key) DO UPDATE SET
       concurrency_limit = excluded.concurrency_limit, runtime_limit_ms = excluded.runtime_limit_ms,
       version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(
        input.scopeType,
        input.scopeKey,
        input.concurrency ?? null,
        input.runtimeMs ?? null,
        version,
        ts,
      );
    return { version };
  });
}

export function extendCapacityLimit(
  app: AppDatabase,
  input: {
    scopeType: ScopeType;
    scopeKey: string;
    kind: 'concurrency' | 'runtimeMs';
    newValue: number;
    expectedVersion: number;
    actor?: string;
  },
  deps: CapacityDeps = {},
): { version: number } {
  validateScope(input.scopeType, input.scopeKey);
  if (input.kind !== 'concurrency' && input.kind !== 'runtimeMs') {
    throw new CapacityError('invalid kind');
  }
  validatePositive(input.newValue, 'newValue');
  const ts = iso(nowMs(deps));
  return withWriteTransaction(app, () => {
    const row = app
      .statement<{
        concurrency_limit: number | null;
        runtime_limit_ms: number | null;
        version: number;
      }>(
        'SELECT concurrency_limit, runtime_limit_ms, version FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(input.scopeType, input.scopeKey);
    if (row === undefined) {
      throw new CapacityError('capacity policy not found');
    }
    if (row.version !== input.expectedVersion) {
      throw new CapacityError('stale version: extension denied');
    }
    const previous = input.kind === 'concurrency' ? row.concurrency_limit : row.runtime_limit_ms;
    if (previous === null) {
      throw new CapacityError('cannot extend an unset limit');
    }
    if (input.newValue <= previous) {
      throw new CapacityError('extension must increase the limit');
    }
    const version = row.version + 1;
    const col = input.kind === 'concurrency' ? 'concurrency_limit' : 'runtime_limit_ms';
    app
      .statement(
        `UPDATE capacity_policies SET ${col} = ?, version = ?, updated_at = ? WHERE scope_type = ? AND scope_key = ?`,
      )
      .run(input.newValue, version, ts, input.scopeType, input.scopeKey);
    app
      .statement(
        'INSERT INTO capacity_extensions (scope_type, scope_key, kind, previous_value, new_value, version, actor, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.scopeType,
        input.scopeKey,
        input.kind,
        previous,
        input.newValue,
        version,
        input.actor ?? 'operator',
        ts,
      );
    return { version };
  });
}

function resolveEffective(app: AppDatabase, scopes: ScopeKeys): EffectiveLimits {
  let best: EffectiveLimits = {
    concurrency: null,
    concurrencySource: null,
    runtimeMs: null,
    runtimeSource: null,
  };
  for (const type of SCOPE_TYPES) {
    const key = scopes[KEY_FIELD[type]];
    if (!key) {
      continue;
    }
    const row = app
      .statement<{ concurrency_limit: number | null; runtime_limit_ms: number | null }>(
        'SELECT concurrency_limit, runtime_limit_ms FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(type, key);
    if (!row) {
      continue;
    }
    if (
      row.concurrency_limit !== null &&
      (best.concurrency === null || row.concurrency_limit < best.concurrency)
    ) {
      best = { ...best, concurrency: row.concurrency_limit, concurrencySource: type };
    }
    if (
      row.runtime_limit_ms !== null &&
      (best.runtimeMs === null || row.runtime_limit_ms < best.runtimeMs)
    ) {
      best = { ...best, runtimeMs: row.runtime_limit_ms, runtimeSource: type };
    }
  }
  return best;
}

interface IntervalRow {
  id: number;
  invocation_id: string;
  scheduler_id: string;
  kind: string;
  idempotency_key: string;
  state: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  checkpoint_at_ms: number;
  owner_pid: number | null;
  elapsed_total_ms: number;
  elapsed_anchor_mono_ms: number | null;
  elapsed_checkpoint_ms: number | null;
  pending_boundary_ms?: number | null;
  pending_boundary_elapsed_ms?: number | null;
  pending_boundary_shared_ms?: number | null;
  pending_kind?: string | null;
  pending_anchor_mono_ms?: number | null;
  required_capabilities: string | null;
  project_key: string | null;
  task_key: string | null;
  plan_key: string | null;
  parent_key: string | null;
}

function countOccupying(app: AppDatabase, type: ScopeType, key: string): number {
  const row = app
    .statement<{ n: number }>(
      `SELECT COUNT(*) AS n FROM capacity_intervals WHERE ${KEY_COLUMN[type]} = ? AND state IN ('active','uncertain')`,
    )
    .get(key);
  return row?.n ?? 0;
}

export function unionRuntimeMs(
  app: AppDatabase,
  scopeType: ScopeType,
  scopeKey: string,
  now: number,
  elapsedNow?: number | (() => number),
): { unionMs: number; aggregateMs: number } {
  validateScope(scopeType, scopeKey);
  const intervals = app
    .statement<{
      invocation_id: string;
      state: string;
      checkpoint_at_ms: number;
      started_at_ms: number;
      elapsed_total_ms: number;
      elapsed_anchor_mono_ms: number | null;
      elapsed_checkpoint_ms: number | null;
    }>(
      `SELECT invocation_id, state, checkpoint_at_ms, started_at_ms, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE ${KEY_COLUMN[scopeType]} = ?`,
    )
    .all(scopeKey);
  const segments: [number, number][] = [];
  let aggregate = 0;
  for (const iv of intervals) {
    const segs = app
      .statement<{
        start_ms: number;
        end_ms: number | null;
        start_elapsed_ms: number;
        end_elapsed_ms: number | null;
        base_elapsed_total_ms: number | null;
      }>(
        'SELECT start_ms, end_ms, start_elapsed_ms, end_elapsed_ms, base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = ? ORDER BY id',
      )
      .all(iv.invocation_id);
    for (const s of segs) {
      let startE = s.start_elapsed_ms ?? s.start_ms - iv.started_at_ms;
      let endE: number;
      if (s.end_elapsed_ms !== null && s.end_elapsed_ms !== undefined) {
        endE = s.end_elapsed_ms;
      } else if (iv.state === 'uncertain') {
        endE = iv.elapsed_checkpoint_ms ?? startE;
      } else if (iv.elapsed_anchor_mono_ms !== null) {
        const mono =
          typeof elapsedNow === 'function'
            ? elapsedNow()
            : (elapsedNow ?? advanceSharedElapsedClock(app, {}));
        const sharedClock =
          elapsedNow === undefined ||
          (typeof elapsedNow === 'function' &&
            (elapsedNow as { sharedClock?: boolean }).sharedClock === true);
        if (sharedClock) {
          const confirmedEnd =
            startE + Math.max(0, (iv.elapsed_total_ms ?? 0) - (s.base_elapsed_total_ms ?? 0));
          if (iv.elapsed_anchor_mono_ms > confirmedEnd) {
            // Migrated claim: confirmed history stays put; ongoing work is
            // appended at the shared upgrade boundary, not merged into it.
            if (confirmedEnd > startE) {
              segments.push([startE, confirmedEnd]);
              aggregate += confirmedEnd - startE;
            }
            endE = Math.max(
              iv.elapsed_anchor_mono_ms + Math.max(0, mono - iv.elapsed_anchor_mono_ms),
              confirmedEnd,
            );
            startE = iv.elapsed_anchor_mono_ms;
          } else {
            endE = Math.max(
              startE +
                (iv.elapsed_total_ms ?? 0) +
                Math.max(0, mono - iv.elapsed_anchor_mono_ms) -
                (s.base_elapsed_total_ms ?? 0),
              iv.elapsed_checkpoint_ms ?? startE,
            );
          }
        } else {
          endE = Math.max(mono, iv.elapsed_checkpoint_ms ?? startE);
        }
      } else {
        endE = startE + (Math.max(now, iv.checkpoint_at_ms) - s.start_ms);
      }
      if (endE > startE) {
        segments.push([startE, endE]);
        aggregate += endE - startE;
      }
    }
  }
  segments.sort((a, b) => a[0] - b[0]);
  let union = 0;
  let curStart: number | null = null;
  let curEnd = 0;
  for (const [s, e] of segments) {
    if (curStart === null) {
      curStart = s;
      curEnd = e;
    } else if (s <= curEnd) {
      curEnd = Math.max(curEnd, e);
    } else {
      union += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  if (curStart !== null) {
    union += curEnd - curStart;
  }
  return { unionMs: union, aggregateMs: aggregate };
}

function activePauses(app: AppDatabase, scopes: ScopeKeys): PauseRow[] {
  const out: PauseRow[] = [];
  for (const type of SCOPE_TYPES) {
    const key = scopes[KEY_FIELD[type]];
    if (!key) {
      continue;
    }
    for (const r of app
      .statement<{
        id: number;
        scope_type: string;
        scope_key: string;
        reason: string;
        state: string;
        created_at: string;
        cleared_at: string | null;
      }>(
        "SELECT id, scope_type, scope_key, reason, state, created_at, cleared_at FROM capacity_pauses WHERE scope_type = ? AND scope_key = ? AND state = 'active' ORDER BY id",
      )
      .all(type, key)) {
      out.push({
        id: r.id,
        scopeType: r.scope_type as ScopeType,
        scopeKey: r.scope_key,
        reason: r.reason,
        state: r.state as 'active',
        createdAt: r.created_at,
        clearedAt: r.cleared_at,
      });
    }
  }
  return out;
}

function createPause(
  app: AppDatabase,
  scopeType: ScopeType,
  scopeKey: string,
  reason: string,
  ms: number,
  requiredCapabilities?: string[],
): number {
  const existing = app
    .statement<{ id: number; required_capabilities: string | null }>(
      "SELECT id, required_capabilities FROM capacity_pauses WHERE scope_type = ? AND scope_key = ? AND reason = ? AND state = 'active'",
    )
    .get(scopeType, scopeKey, reason);
  if (existing) {
    if (requiredCapabilities) {
      const merged = [
        ...new Set([
          ...(existing.required_capabilities ? JSON.parse(existing.required_capabilities) : []),
          ...requiredCapabilities,
        ]),
      ];
      if (JSON.stringify(merged) !== existing.required_capabilities) {
        app
          .statement('UPDATE capacity_pauses SET required_capabilities = ? WHERE id = ?')
          .run(JSON.stringify(merged), existing.id);
      }
    }
    return existing.id;
  }
  return Number(
    app
      .statement(
        "INSERT INTO capacity_pauses (scope_type, scope_key, reason, state, created_at, required_capabilities) VALUES (?, ?, ?, 'active', ?, ?)",
      )
      .run(
        scopeType,
        scopeKey,
        reason,
        iso(ms),
        requiredCapabilities ? JSON.stringify(requiredCapabilities) : null,
      ).lastInsertRowid,
  );
}
function policiesFor(
  app: AppDatabase,
  scopes: ScopeKeys,
): { type: ScopeType; key: string; concurrency: number | null; runtimeMs: number | null }[] {
  const out: {
    type: ScopeType;
    key: string;
    concurrency: number | null;
    runtimeMs: number | null;
  }[] = [];
  for (const type of SCOPE_TYPES) {
    const key = scopes[KEY_FIELD[type]];
    if (!key) {
      continue;
    }
    const row = app
      .statement<{ concurrency_limit: number | null; runtime_limit_ms: number | null }>(
        'SELECT concurrency_limit, runtime_limit_ms FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(type, key);
    if (row) {
      out.push({ type, key, concurrency: row.concurrency_limit, runtimeMs: row.runtime_limit_ms });
    }
  }
  return out;
}
type ScopeDenial = {
  admitted: false;
  reason: 'concurrency' | 'runtime_limit';
  pauseId?: number;
} | null;
function checkAllScopes(
  app: AppDatabase,
  scopes: ScopeKeys,
  ms: number,
  elapsedNow?: number | (() => number),
): ScopeDenial {
  for (const pol of policiesFor(app, scopes)) {
    if (pol.concurrency !== null && countOccupying(app, pol.type, pol.key) >= pol.concurrency) {
      return { admitted: false, reason: 'concurrency' };
    }
    if (
      pol.runtimeMs !== null &&
      unionRuntimeMs(app, pol.type, pol.key, ms, elapsedNow).unionMs >= pol.runtimeMs
    ) {
      return {
        admitted: false,
        reason: 'runtime_limit',
        pauseId: createPause(app, pol.type, pol.key, 'runtime_limit', ms),
      };
    }
  }
  return null;
}
function checkEvidence(
  app: AppDatabase,
  scopes: ScopeKeys,
  caps: string[],
  ms: number,
): { admitted: false; reason: 'missing_platform_evidence'; pauseId: number } | null {
  if (caps.length > 0 && !scopes.projectKey?.trim()) {
    throw new CapacityError('projectKey is required when requiredCapabilities are supplied');
  }
  const failed = caps.filter(
    (cap) =>
      app
        .statement<{ status: string }>(
          'SELECT status FROM capacity_platform_evidence WHERE scope_key = ? AND capability = ?',
        )
        .get(scopes.projectKey!, cap)?.status !== 'supported',
  );
  if (failed.length > 0) {
    return {
      admitted: false,
      reason: 'missing_platform_evidence',
      pauseId: createPause(
        app,
        'project',
        scopes.projectKey!,
        'missing_platform_evidence',
        ms,
        failed,
      ),
    };
  }
  return null;
}

export type AdmitResult =
  | { admitted: true; intervalId: number; invocationId: string }
  | {
      admitted: false;
      reason:
        | 'concurrency'
        | 'runtime_limit'
        | 'uncertain_ownership'
        | 'missing_platform_evidence'
        | 'paused';
      pauseId?: number;
    };

export function admitCapacity(
  app: AppDatabase,
  input: ScopeKeys & {
    schedulerId: string;
    invocationId: string;
    idempotencyKey: string;
    kind?: 'admit' | 'retry';
    requiredCapabilities?: string[];
  },
  deps: CapacityDeps = {},
): AdmitResult {
  if (!input.schedulerId?.trim() || !input.invocationId?.trim() || !input.idempotencyKey?.trim()) {
    throw new CapacityError('schedulerId, invocationId and idempotencyKey must be non-empty');
  }
  if (input.kind !== undefined && input.kind !== 'admit' && input.kind !== 'retry') {
    throw new CapacityError('invalid kind');
  }
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const prior = app
      .statement<{
        id: number;
        invocation_id: string;
        scheduler_id: string;
        kind: string;
        project_key: string | null;
        task_key: string | null;
        plan_key: string | null;
        parent_key: string | null;
        state: string;
        required_capabilities: string | null;
      }>(
        'SELECT id, invocation_id, scheduler_id, kind, project_key, task_key, plan_key, parent_key, state, required_capabilities FROM capacity_intervals WHERE idempotency_key = ?',
      )
      .get(input.idempotencyKey);
    if (prior) {
      const storedCaps = prior.required_capabilities ? JSON.parse(prior.required_capabilities) : [];
      const same =
        prior.invocation_id === input.invocationId &&
        prior.scheduler_id === input.schedulerId &&
        prior.kind === (input.kind ?? 'admit') &&
        prior.project_key === (input.projectKey ?? null) &&
        prior.task_key === (input.taskKey ?? null) &&
        prior.plan_key === (input.planKey ?? null) &&
        prior.parent_key === (input.parentKey ?? null) &&
        JSON.stringify([...storedCaps].sort()) ===
          JSON.stringify([...(input.requiredCapabilities ?? [])].sort());
      if (!same || !['active', 'closed'].includes(prior.state)) {
        throw new CapacityError('idempotency key reuse conflict');
      }
      return { admitted: true, intervalId: prior.id, invocationId: prior.invocation_id };
    }
    const evDenial = checkEvidence(app, input, input.requiredCapabilities ?? [], ms);
    if (evDenial) {
      return evDenial;
    }
    const pauses = activePauses(app, input);
    if (pauses.length > 0) {
      const pp = pauses[0]!;
      const reason: AdmitResult & { admitted: false } = (
        ['uncertain_ownership', 'runtime_limit', 'missing_platform_evidence'] as string[]
      ).includes(pp.reason)
        ? {
            admitted: false,
            reason: pp.reason as
              'uncertain_ownership' | 'runtime_limit' | 'missing_platform_evidence',
          }
        : { admitted: false, reason: 'paused' };
      return { ...reason, pauseId: pp.id };
    }
    const mono = !deps.elapsedMs ? resolveMono(app, deps) : undefined;
    if (mono !== undefined && hasUnresolvedGap(app)) {
      return { admitted: false, reason: 'paused' };
    }
    const runtimePolicies = policiesFor(app, input).filter((pol) => pol.runtimeMs !== null);
    if (!deps.elapsedMs && runtimePolicies.length > 0) {
      const verified = clockVerified.get(app) ?? new Set<string>();
      const unverified = runtimePolicies.filter((pol) => !verified.has(`${pol.type}:${pol.key}`));
      if (unverified.length > 0) {
        const row = app
          .statement<{ elapsed_ms: number; perf_ms: number }>(
            'SELECT elapsed_ms, perf_ms FROM capacity_elapsed_clock WHERE id = 1',
          )
          .get();
        if (row && (row.elapsed_ms > 0 || row.perf_ms > 0) && hasOpenClaims(app, unverified)) {
          return { admitted: false, reason: 'paused' };
        }
        for (const pol of unverified) {
          verified.add(`${pol.type}:${pol.key}`);
        }
        clockVerified.set(app, verified);
      }
    }
    const denial = checkAllScopes(app, input, ms, elapsedResolver(app, deps));
    if (denial) {
      return denial;
    }
    const id = Number(
      app
        .statement(
          `INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, task_key, plan_key, parent_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, required_capabilities, elapsed_total_ms, elapsed_anchor_mono_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          input.invocationId,
          input.schedulerId,
          input.kind ?? 'admit',
          input.idempotencyKey,
          input.projectKey ?? null,
          input.taskKey ?? null,
          input.planKey ?? null,
          input.parentKey ?? null,
          ms,
          ms,
          deps.pid ?? process.pid,
          JSON.stringify(input.requiredCapabilities ?? []),
          mono ?? advanceSharedElapsedClock(app, deps),
          iso(ms),
        ).lastInsertRowid,
    );
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms) VALUES (?, ?, NULL, ?)',
      )
      .run(input.invocationId, ms, mono ?? advanceSharedElapsedClock(app, deps));
    return { admitted: true, intervalId: id, invocationId: input.invocationId };
  });
}

export function recordCapacityWait(
  app: AppDatabase,
  input: ScopeKeys & { schedulerId: string; invocationId: string; idempotencyKey: string },
  deps: CapacityDeps = {},
): number {
  if (!input.schedulerId?.trim() || !input.invocationId?.trim() || !input.idempotencyKey?.trim()) {
    throw new CapacityError('schedulerId, invocationId and idempotencyKey must be non-empty');
  }
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ id: number }>('SELECT id FROM capacity_waits WHERE idempotency_key = ?')
      .get(input.idempotencyKey);
    if (existing) {
      return existing.id;
    }
    return Number(
      app
        .statement(
          'INSERT INTO capacity_waits (idempotency_key, scope_type, scope_key, scheduler_id, invocation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.idempotencyKey,
          'project',
          input.projectKey ?? '',
          input.schedulerId,
          input.invocationId,
          iso(nowMs(deps)),
        ).lastInsertRowid,
    );
  });
}

function loadInterval(app: AppDatabase, invocationId: string): IntervalRow {
  const row = app
    .statement<IntervalRow>('SELECT * FROM capacity_intervals WHERE invocation_id = ?')
    .get(invocationId);
  if (!row) {
    throw new CapacityError(`interval '${invocationId}' not found`);
  }
  return row;
}

export function pauseCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): void {
  const ms = nowMs(deps);
  withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state !== 'active') {
      throw new CapacityError(`interval '${invocationId}' in state ${row.state} cannot be paused`);
    }
    const effective = floorMs(ms, row.checkpoint_at_ms);
    let mono = resolveMono(app, deps);
    if (!deps.elapsedMs) {
      reconcileUnverifiedGapInner(app, invocationId);
      mono = advanceSharedElapsedClock(app, deps);
    }
    const elapsed = elapsedTotal(app, invocationId, mono);
    const end =
      mono !== undefined && row.elapsed_anchor_mono_ms !== null
        ? row.started_at_ms + (elapsed - row.elapsed_total_ms)
        : effective;
    let sharedEnd =
      row.elapsed_anchor_mono_ms !== null
        ? openSegmentEndElapsed(app, invocationId, mono ?? 0)
        : null;
    const unresolved =
      !deps.elapsedMs &&
      app
        .statement<{ n: number }>(
          'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
        )
        .get(invocationId)!.n > 0;
    if (unresolved) {
      // Split confirmed history from continuing work at the freeze so the
      // upgrade idle span is never charged when the segment is settled.
      const splitEnd = splitOpenSegmentAtBoundary(app, invocationId, mono ?? 0, end, true);
      if (splitEnd !== false) {
        sharedEnd = splitEnd;
      }
      // Keep the segment open and record the frozen boundary; settlement
      // finalizes it only at these immutable values once evidence lands.
      app
        .statement(
          "UPDATE capacity_intervals SET state = 'uncertain', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL, pending_boundary_ms = ?, pending_boundary_elapsed_ms = ?, pending_boundary_shared_ms = ?, pending_kind = 'gap', pending_anchor_mono_ms = ? WHERE invocation_id = ?",
        )
        .run(
          end,
          end,
          elapsed,
          sharedEnd ?? mono ?? 0,
          end,
          elapsed,
          sharedEnd ?? mono ?? 0,
          row.elapsed_anchor_mono_ms,
          invocationId,
        );
      return;
    }
    if (splitOpenSegmentAtBoundary(app, invocationId, mono ?? 0, end) === false) {
      app
        .statement(
          'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
        )
        .run(end, sharedEnd ?? Math.max(mono ?? 0, row.elapsed_checkpoint_ms ?? 0), invocationId);
    }
    {
      app
        .statement(
          "UPDATE capacity_intervals SET state = 'paused', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL WHERE invocation_id = ?",
        )
        .run(end, end, elapsed, sharedEnd ?? mono ?? 0, invocationId);
    }
  });
}
export function resumeCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): { resumed: true } | { resumed: false; reason: string; pauseId?: number } {
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state !== 'paused') {
      throw new CapacityError(`interval '${invocationId}' in state ${row.state} cannot be resumed`);
    }
    const scopes: ScopeKeys = {
      projectKey: row.project_key ?? undefined,
      taskKey: row.task_key ?? undefined,
      planKey: row.plan_key ?? undefined,
      parentKey: row.parent_key ?? undefined,
    };
    const caps: string[] = row.required_capabilities ? JSON.parse(row.required_capabilities) : [];
    const evDenial = checkEvidence(app, scopes, caps, ms);
    if (evDenial) {
      return { resumed: false, reason: evDenial.reason, pauseId: evDenial.pauseId };
    }
    const pauses = activePauses(app, scopes);
    if (pauses.length > 0) {
      return { resumed: false, reason: 'paused', pauseId: pauses[0]!.id };
    }
    const runtimePolicies = policiesFor(app, scopes).filter((pol) => pol.runtimeMs !== null);
    if (!deps.elapsedMs && runtimePolicies.length > 0) {
      const verified = clockVerified.get(app) ?? new Set<string>();
      const unverified = runtimePolicies.filter((pol) => !verified.has(`${pol.type}:${pol.key}`));
      if (unverified.length > 0) {
        const row = app
          .statement<{ elapsed_ms: number; perf_ms: number }>(
            'SELECT elapsed_ms, perf_ms FROM capacity_elapsed_clock WHERE id = 1',
          )
          .get();
        if (
          row &&
          (row.elapsed_ms > 0 || row.perf_ms > 0) &&
          hasOpenClaims(app, unverified, invocationId)
        ) {
          return { resumed: false, reason: 'paused' };
        }
        for (const pol of unverified) {
          verified.add(`${pol.type}:${pol.key}`);
        }
        clockVerified.set(app, verified);
      }
    }
    const resumeMono = !deps.elapsedMs ? advanceSharedElapsedClock(app, deps) : undefined;
    if (resumeMono !== undefined && hasUnresolvedGap(app)) {
      return { resumed: false, reason: 'paused' };
    }
    const denial = checkAllScopes(app, scopes, ms, elapsedResolver(app, deps));
    if (denial) {
      return { resumed: false, reason: denial.reason, pauseId: denial.pauseId };
    }
    const finalResumeMono = resumeMono ?? advanceSharedElapsedClock(app, deps);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, ?, NULL, ?, ?)',
      )
      .run(invocationId, floorMs(ms, row.checkpoint_at_ms), finalResumeMono, row.elapsed_total_ms);
    app
      .statement(
        "UPDATE capacity_intervals SET state = 'active', started_at_ms = ?, ended_at_ms = NULL, checkpoint_at_ms = ?, elapsed_anchor_mono_ms = ?, elapsed_checkpoint_ms = ? WHERE invocation_id = ?",
      )
      .run(
        floorMs(ms, row.checkpoint_at_ms),
        floorMs(ms, row.checkpoint_at_ms),
        finalResumeMono,
        finalResumeMono,
        invocationId,
      );
    return { resumed: true };
  });
}
export function checkpointCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): { checkpointed: true; paused: boolean; pauseId?: number } {
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state !== 'active') {
      throw new CapacityError(
        `interval '${invocationId}' in state ${row.state} cannot be checkpointed`,
      );
    }
    let mono = resolveMono(app, deps);
    if (!deps.elapsedMs) {
      reconcileUnverifiedGapInner(app, invocationId);
      mono = advanceSharedElapsedClock(app, deps);
    }
    const effective =
      mono !== undefined && row.elapsed_anchor_mono_ms !== null
        ? Math.max(
            row.checkpoint_at_ms,
            row.started_at_ms + (elapsedTotal(app, invocationId, mono) - row.elapsed_total_ms),
          )
        : Math.max(ms, row.checkpoint_at_ms);
    const sharedCheckpoint =
      row.elapsed_anchor_mono_ms !== null ? openSegmentEndElapsed(app, invocationId, mono) : null;
    // Persist the confirmed/continuing split at the first confirmed
    // checkpoint so a later restart never re-merges the idle gap.
    if (row.elapsed_anchor_mono_ms !== null) {
      splitOpenSegmentAtBoundary(app, invocationId, mono, effective, true);
    }
    app
      .statement(
        'UPDATE capacity_intervals SET checkpoint_at_ms = ?, elapsed_checkpoint_ms = ? WHERE invocation_id = ?',
      )
      .run(
        effective,
        sharedCheckpoint !== null
          ? Math.max(row.elapsed_checkpoint_ms ?? -Infinity, sharedCheckpoint)
          : Math.max(row.elapsed_checkpoint_ms ?? -Infinity, mono),
        invocationId,
      );
    const scopes: ScopeKeys = {
      projectKey: row.project_key ?? undefined,
      taskKey: row.task_key ?? undefined,
      planKey: row.plan_key ?? undefined,
      parentKey: row.parent_key ?? undefined,
    };
    for (const pol of policiesFor(app, scopes)) {
      if (
        pol.runtimeMs !== null &&
        unionRuntimeMs(app, pol.type, pol.key, effective, elapsedResolver(app, deps)).unionMs >=
          pol.runtimeMs
      ) {
        if (!splitOpenSegmentAtBoundary(app, invocationId, mono, effective)) {
          app
            .statement(
              'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
            )
            .run(
              effective,
              sharedCheckpoint ?? Math.max(mono, row.elapsed_checkpoint_ms ?? 0),
              invocationId,
            );
        }
        app
          .statement(
            "UPDATE capacity_intervals SET state = 'paused', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL WHERE invocation_id = ?",
          )
          .run(
            effective,
            effective,
            elapsedTotal(app, invocationId, mono),
            sharedCheckpoint ?? mono,
            invocationId,
          );
        return {
          checkpointed: true,
          paused: true,
          pauseId: createPause(app, pol.type, pol.key, 'runtime_limit', effective),
        };
      }
    }
    return { checkpointed: true, paused: false };
  });
}
export function closeCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): void {
  const ms = nowMs(deps);
  withWriteTransaction(app, () => {
    let row = loadInterval(app, invocationId);
    if (row.state === 'closed') {
      return;
    }
    if (row.state === 'uncertain') {
      if (row.pending_boundary_ms !== null && row.pending_boundary_ms !== undefined) {
        let adopted = false;
        if (!deps.elapsedMs) {
          adopted = reconcileUnverifiedGapInnerFull(app, invocationId).adopted;
          // Reload: reconciliation may have advanced the clock/claims; never
          // settle from the pre-reconcile row.
          const fresh = loadInterval(app, invocationId);
          const unresolvedClaims =
            app
              .statement<{ n: number }>(
                'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
              )
              .get(invocationId)!.n > 0;
          if (fresh.pending_kind !== 'gap') {
            // Restart or unknown (pre-v100) kind: require termination
            // evidence, and an explicit accounting decision for any
            // unresolved gap episode; dead PID alone settles nothing.
            // The explicit-accounting-decision guard runs BEFORE the
            // PID-liveness check: whether a recycled low PID (e.g. 99)
            // happens to be alive is platform-dependent (process.kill
            // succeeds on Linux/macOS, ESRCH on Windows), and a retained
            // budget hold must surface deterministically regardless of
            // liveness detection.
            if (unresolvedClaims && !deps.acceptUnverifiedGap) {
              throw new CapacityError(
                `interval '${invocationId}' has an unresolved unverified gap and requires an explicit accounting decision to close`,
              );
            }
            if (unresolvedClaims && deps.acceptUnverifiedGap) {
              // Explicit durable accounting decision: record it against the
              // episode and release the global hold exactly here, BEFORE
              // the liveness check — a recycled low PID (e.g. 99) that
              // happens to be alive on Linux/macOS must not veto a close
              // the operator has explicitly decided on. The frozen
              // pending boundary already charges only verified progress.
              app
                .statement(
                  'UPDATE capacity_unverified_gap_claims SET resolved_at_ms = ? WHERE invocation_id = ? AND resolved_at_ms IS NULL',
                )
                .run(performance.now(), invocationId);
              app
                .statement(
                  'UPDATE capacity_elapsed_clock SET unverified_gap_ms = 0, perf_ms = ? WHERE id = 1',
                )
                .run(productionElapsedMs());
            } else {
              const aliveFn = deps.isProcessAlive ?? isProcessAlive;
              if (fresh.owner_pid !== null && aliveFn(fresh.owner_pid)) {
                throw new CapacityError(
                  `interval '${invocationId}' ownership is unproven and cannot be closed`,
                );
              }
            }
          } else if (unresolvedClaims && !deps.acceptUnverifiedGap) {
            throw new CapacityError(
              `interval '${invocationId}' has an unresolved unverified gap and cannot be closed`,
            );
          } else if (unresolvedClaims && deps.acceptUnverifiedGap) {
            app
              .statement(
                'UPDATE capacity_unverified_gap_claims SET resolved_at_ms = ? WHERE invocation_id = ? AND resolved_at_ms IS NULL',
              )
              .run(performance.now(), invocationId);
            app
              .statement(
                'UPDATE capacity_elapsed_clock SET unverified_gap_ms = 0, perf_ms = ? WHERE id = 1',
              )
              .run(productionElapsedMs());
          }
          row = fresh;
        }
        const pendingElapsed = row.pending_boundary_elapsed_ms ?? row.elapsed_total_ms;
        // The frozen boundary already includes verified progress up to the
        // stop sample; retry delay after the freeze is never charged.
        let pendingShared =
          row.pending_boundary_shared_ms ?? row.elapsed_checkpoint_ms ?? pendingElapsed;
        if (adopted && row.pending_boundary_shared_ms === null) {
          const seg = app
            .statement<{ start_elapsed_ms: number; base_elapsed_total_ms: number | null }>(
              'SELECT start_elapsed_ms, base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = ? AND end_ms IS NULL ORDER BY id DESC LIMIT 1',
            )
            .get(invocationId);
          if (seg) {
            pendingShared =
              seg.start_elapsed_ms + Math.max(0, pendingElapsed - (seg.base_elapsed_total_ms ?? 0));
          }
        }
        const boundaryMs = row.pending_boundary_ms ?? row.checkpoint_at_ms;
        app
          .statement(
            'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
          )
          .run(boundaryMs, pendingShared, invocationId);
        app
          .statement(
            "UPDATE capacity_intervals SET state = 'closed', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL, pending_boundary_ms = NULL, pending_boundary_elapsed_ms = NULL, pending_boundary_shared_ms = NULL, pending_kind = NULL, pending_anchor_mono_ms = NULL WHERE invocation_id = ?",
          )
          .run(boundaryMs, boundaryMs, pendingElapsed, pendingShared, invocationId);
        return;
      }
      // Restart-ownership uncertain: no clock snapshot. Require termination
      // evidence (owner dead) and settle only at confirmed values; never
      // charge the shared clock that moved while ownership was unproven.
      if (!deps.elapsedMs) {
        // Same determinism rule as the pending-boundary branch: an
        // unresolved unverified gap requires an explicit accounting
        // decision before PID liveness is consulted.
        const unresolvedClaims =
          app
            .statement<{ n: number }>(
              'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
            )
            .get(invocationId)!.n > 0;
        if (unresolvedClaims && !deps.acceptUnverifiedGap) {
          throw new CapacityError(
            `interval '${invocationId}' has an unresolved unverified gap and requires an explicit accounting decision to close`,
          );
        }
        // An explicit accounting decision supersedes the raw-PID
        // liveness gate here too (recycled low PIDs are alive on
        // Linux/macOS but dead on Windows).
        if (!deps.acceptUnverifiedGap) {
          const aliveFn = deps.isProcessAlive ?? isProcessAlive;
          if (row.owner_pid !== null && aliveFn(row.owner_pid)) {
            throw new CapacityError(
              `interval '${invocationId}' ownership is unproven and cannot be closed`,
            );
          }
        }
      }
      const end = floorMs(ms, row.checkpoint_at_ms);
      const frozen = row.elapsed_checkpoint_ms ?? row.elapsed_total_ms;
      app
        .statement(
          'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
        )
        .run(end, frozen, invocationId);
      app
        .statement(
          "UPDATE capacity_intervals SET state = 'closed', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL, pending_boundary_ms = NULL, pending_boundary_elapsed_ms = NULL, pending_boundary_shared_ms = NULL, pending_kind = NULL, pending_anchor_mono_ms = NULL WHERE invocation_id = ?",
        )
        .run(end, end, row.elapsed_total_ms, frozen, invocationId);
      return;
    }
    let mono = resolveMono(app, deps);
    if (row.state === 'active' && !deps.elapsedMs) {
      reconcileUnverifiedGapInner(app, invocationId);
      mono = advanceSharedElapsedClock(app, deps);
    }
    if (
      row.state === 'active' &&
      !deps.elapsedMs &&
      app
        .statement<{ n: number }>(
          'SELECT COUNT(*) AS n FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
        )
        .get(invocationId)!.n > 0
    ) {
      // No monotonic evidence for this claim's gap: keep the confirmed
      // work and leave the claim uncertain so a later close can settle it.
      const end =
        mono !== undefined && row.elapsed_anchor_mono_ms !== null
          ? row.started_at_ms + (elapsedTotal(app, invocationId, mono) - row.elapsed_total_ms)
          : floorMs(ms, row.checkpoint_at_ms);
      const frozenElapsed = elapsedTotal(app, invocationId, mono ?? 0);
      const splitEnd = splitOpenSegmentAtBoundary(app, invocationId, mono ?? 0, end, true);
      const frozenShared =
        splitEnd === false ? openSegmentEndElapsed(app, invocationId, mono ?? 0) : splitEnd;
      app
        .statement(
          "UPDATE capacity_intervals SET state = 'uncertain', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL, pending_boundary_ms = ?, pending_boundary_elapsed_ms = ?, pending_boundary_shared_ms = ?, pending_kind = 'gap', pending_anchor_mono_ms = ? WHERE invocation_id = ?",
        )
        .run(
          end,
          end,
          frozenElapsed,
          frozenShared,
          end,
          frozenElapsed,
          frozenShared,
          row.elapsed_anchor_mono_ms,
          invocationId,
        );
      return;
    }
    const elapsed =
      row.state === 'active' ? elapsedTotal(app, invocationId, mono) : row.elapsed_total_ms;
    const end =
      row.state === 'active' && mono !== undefined && row.elapsed_anchor_mono_ms !== null
        ? row.started_at_ms + (elapsed - row.elapsed_total_ms)
        : floorMs(ms, row.checkpoint_at_ms);
    const sharedEnd =
      row.state === 'active' && row.elapsed_anchor_mono_ms !== null
        ? openSegmentEndElapsed(app, invocationId, mono ?? 0)
        : null;
    if (
      row.state === 'active' &&
      splitOpenSegmentAtBoundary(app, invocationId, mono ?? 0, end) === false
    ) {
      app
        .statement(
          'UPDATE capacity_segments SET end_ms = ?, end_elapsed_ms = ? WHERE invocation_id = ? AND end_ms IS NULL',
        )
        .run(end, sharedEnd ?? Math.max(mono ?? 0, row.elapsed_checkpoint_ms ?? 0), invocationId);
    }
    app
      .statement(
        "UPDATE capacity_intervals SET state = 'closed', ended_at_ms = ?, checkpoint_at_ms = ?, elapsed_total_ms = ?, elapsed_checkpoint_ms = ?, elapsed_anchor_mono_ms = NULL WHERE invocation_id = ?",
      )
      .run(end, end, elapsed, sharedEnd ?? mono ?? 0, invocationId);
  });
}

export function reconcileCapacityOnRestart(
  app: AppDatabase,
  deps: CapacityDeps = {},
): { uncertain: number } {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const rows = app
      .statement<{
        invocation_id: string;
        owner_pid: number | null;
        project_key: string | null;
        task_key: string | null;
        plan_key: string | null;
        parent_key: string | null;
      }>(
        "SELECT invocation_id, owner_pid, project_key, task_key, plan_key, parent_key FROM capacity_intervals WHERE state = 'active'",
      )
      .all();
    let uncertain = 0;
    for (const r of rows) {
      if (r.owner_pid !== null && alive(r.owner_pid)) {
        continue;
      }
      const cur = app
        .statement<{
          elapsed_total_ms: number;
          elapsed_checkpoint_ms: number | null;
          checkpoint_at_ms: number;
        }>(
          'SELECT elapsed_total_ms, elapsed_checkpoint_ms, checkpoint_at_ms FROM capacity_intervals WHERE invocation_id = ?',
        )
        .get(r.invocation_id);
      const seg = app
        .statement<{ start_elapsed_ms: number; base_elapsed_total_ms: number | null }>(
          'SELECT start_elapsed_ms, base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = ? AND end_ms IS NULL ORDER BY id DESC LIMIT 1',
        )
        .get(r.invocation_id);
      const shared = cur?.elapsed_checkpoint_ms ?? cur?.elapsed_total_ms ?? 0;
      const lifetime =
        seg !== undefined
          ? (seg.base_elapsed_total_ms ?? 0) + Math.max(0, shared - seg.start_elapsed_ms)
          : (cur?.elapsed_total_ms ?? 0);
      const res = app
        .statement(
          "UPDATE capacity_intervals SET state = 'uncertain', elapsed_anchor_mono_ms = NULL, pending_boundary_ms = COALESCE(pending_boundary_ms, checkpoint_at_ms), pending_boundary_elapsed_ms = ?, pending_boundary_shared_ms = ?, pending_kind = 'restart', pending_anchor_mono_ms = NULL WHERE invocation_id = ? AND state = 'active'",
        )
        .run(lifetime, shared, r.invocation_id);
      if (Number(res.changes) > 0) {
        uncertain++;
        for (const [type, key] of [
          ['project', r.project_key],
          ['task', r.task_key],
          ['plan', r.plan_key],
          ['parent', r.parent_key],
        ] as const) {
          if (key) {
            createPause(app, type, key, 'uncertain_ownership', ms);
          }
        }
      }
    }
    // Dead-owner evidence only backfills pending coordinates for
    // termination-kind rows. Gap episodes are never resolved by a dead
    // PID alone: termination bounds future activity but cannot establish
    // prior elapsed time, so the budget hold stays until monotonic
    // evidence or an explicit accounting decision settles the episode.
    const uncertainRows = app
      .statement<{ invocation_id: string; owner_pid: number | null }>(
        "SELECT invocation_id, owner_pid FROM capacity_intervals WHERE state = 'uncertain'",
      )
      .all();
    for (const r of uncertainRows) {
      if (r.owner_pid !== null && alive(r.owner_pid)) {
        continue;
      }
      app
        .statement(
          "UPDATE capacity_intervals SET pending_boundary_ms = COALESCE(pending_boundary_ms, checkpoint_at_ms), pending_boundary_shared_ms = COALESCE(pending_boundary_shared_ms, elapsed_checkpoint_ms, elapsed_total_ms), pending_kind = COALESCE(pending_kind, 'restart') WHERE invocation_id = ? AND pending_kind IS DISTINCT FROM 'gap'",
        )
        .run(r.invocation_id);
    }
    return { uncertain };
  });
}

export function recordPlatformEvidence(
  app: AppDatabase,
  input: { scopeKey: string; capability: string; status: EvidenceStatus; evidenceRef: string },
  deps: CapacityDeps = {},
): void {
  if (!input.scopeKey?.trim() || !input.capability?.trim() || !input.evidenceRef?.trim()) {
    throw new CapacityError('scopeKey, capability and evidenceRef must be non-empty');
  }
  if (!['supported', 'unsupported', 'unproven'].includes(input.status)) {
    throw new CapacityError(`invalid evidence status ${String(input.status)}`);
  }
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO capacity_platform_evidence (scope_key, capability, status, evidence_ref, probed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, capability) DO UPDATE SET status = excluded.status, evidence_ref = excluded.evidence_ref, probed_at = excluded.probed_at`,
      )
      .run(input.scopeKey, input.capability, input.status, input.evidenceRef, iso(nowMs(deps)));
  });
}

export function clearCapacityPause(
  app: AppDatabase,
  pauseId: number,
  deps: CapacityDeps = {},
): PauseRow {
  return withWriteTransaction(app, () => {
    const row = app
      .statement<{
        id: number;
        scope_type: string;
        scope_key: string;
        reason: string;
        state: string;
        created_at: string;
        cleared_at: string | null;
        required_capabilities: string | null;
      }>('SELECT * FROM capacity_pauses WHERE id = ?')
      .get(pauseId);
    if (!row) {
      throw new CapacityError(`pause ${pauseId} not found`);
    }
    if (row.reason === 'missing_platform_evidence') {
      const required: string[] = row.required_capabilities
        ? JSON.parse(row.required_capabilities)
        : [];
      if (required.length > 0) {
        const missing = required.filter(
          (cap) =>
            app
              .statement<{ status: string }>(
                'SELECT status FROM capacity_platform_evidence WHERE scope_key = ? AND capability = ?',
              )
              .get(row.scope_key, cap)?.status !== 'supported',
        );
        if (missing.length > 0) {
          throw new CapacityError(
            `cannot clear missing_platform_evidence pause: unsupported capabilities ${missing.join(', ')}`,
          );
        }
      } else {
        const ok = app
          .statement<{ n: number }>(
            "SELECT COUNT(*) AS n FROM capacity_platform_evidence WHERE scope_key = ? AND status = 'supported'",
          )
          .get(row.scope_key);
        if ((ok?.n ?? 0) === 0) {
          throw new CapacityError(
            'cannot clear missing_platform_evidence pause without supported evidence',
          );
        }
      }
    }
    if (row.reason === 'uncertain_ownership') {
      const col = KEY_COLUMN[row.scope_type as ScopeType];
      const still = app
        .statement<{ n: number }>(
          `SELECT COUNT(*) AS n FROM capacity_intervals WHERE ${col} = ? AND state = 'uncertain'`,
        )
        .get(row.scope_key);
      if ((still?.n ?? 0) > 0) {
        throw new CapacityError(
          'cannot clear uncertain_ownership pause while ownership is unproven',
        );
      }
    }
    const ts = iso(nowMs(deps));
    app
      .statement(
        "UPDATE capacity_pauses SET state = 'cleared', cleared_at = ? WHERE id = ? AND state = 'active'",
      )
      .run(ts, pauseId);
    return {
      id: row.id,
      scopeType: row.scope_type as ScopeType,
      scopeKey: row.scope_key,
      reason: row.reason,
      state: 'cleared',
      createdAt: row.created_at,
      clearedAt: ts,
    };
  });
}

export function getCapacityStatus(
  app: AppDatabase,
  scopes: ScopeKeys,
  deps: CapacityDeps = {},
): {
  effective: EffectiveLimits;
  remaining: { concurrency: number | null; runtimeMs: number | null };
  unionMs: number;
  aggregateMs: number;
  binding: {
    concurrency: { type: ScopeType; key: string } | undefined;
    runtime: { type: ScopeType; key: string } | undefined;
  };
  pauses: PauseRow[];
} {
  const ms = nowMs(deps);
  const elapsedNow = elapsedResolver(app, deps);
  const effective = resolveEffective(app, scopes);
  let unionMs = 0;
  let aggregateMs = 0;
  let remainingRuntime: number | null = null;
  if (effective.runtimeMs !== null && effective.runtimeSource) {
    const u = unionRuntimeMs(
      app,
      effective.runtimeSource,
      scopes[KEY_FIELD[effective.runtimeSource]]!,
      ms,
      elapsedNow,
    );
    unionMs = u.unionMs;
    aggregateMs = u.aggregateMs;
    remainingRuntime = Math.max(0, effective.runtimeMs - u.unionMs);
  }
  let remainingConcurrency: number | null = null;
  let runtimeRemaining: number | null = null;
  let bindingRuntime: { type: ScopeType; key: string } | undefined;
  let bindingConcurrency: { type: ScopeType; key: string } | undefined;
  for (const pol of policiesFor(app, scopes)) {
    if (pol.runtimeMs !== null) {
      const u = unionRuntimeMs(app, pol.type, pol.key, ms, elapsedNow);
      const rem = Math.max(0, pol.runtimeMs - u.unionMs);
      if (runtimeRemaining === null || rem < runtimeRemaining) {
        runtimeRemaining = rem;
        bindingRuntime = { type: pol.type, key: pol.key };
        unionMs = u.unionMs;
        aggregateMs = u.aggregateMs;
      }
    }
    if (pol.concurrency !== null) {
      const rem = Math.max(0, pol.concurrency - countOccupying(app, pol.type, pol.key));
      if (remainingConcurrency === null || rem < remainingConcurrency) {
        remainingConcurrency = rem;
        bindingConcurrency = { type: pol.type, key: pol.key };
      }
    }
  }
  if (runtimeRemaining !== null) {
    remainingRuntime = runtimeRemaining;
  }
  return {
    effective,
    remaining: { concurrency: remainingConcurrency, runtimeMs: remainingRuntime },
    unionMs,
    aggregateMs,
    binding: { concurrency: bindingConcurrency, runtime: bindingRuntime },
    pauses: activePauses(app, scopes),
  };
}
