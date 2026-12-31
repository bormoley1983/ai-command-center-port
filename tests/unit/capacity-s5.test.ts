import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { withWriteTransaction } from '../../src/server/db/transaction.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  CapacityError,
  checkpointCapacityInterval,
  admitCapacity,
  clearCapacityPause,
  closeCapacityInterval,
  extendCapacityLimit,
  getCapacityStatus,
  pauseCapacityInterval,
  reconcileCapacityOnRestart,
  recordCapacityWait,
  recordPlatformEvidence,
  resumeCapacityInterval,
  type AdmitResult,
  setCapacityLimit,
  advanceSharedElapsedClock,
  productionElapsedMs,
  reconcileUnverifiedGap,
  unionRuntimeMs,
} from '../../src/server/operations/capacity.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());

const at = (ms: number) => ({ now: () => new Date(ms), elapsedMs: () => ms });
const scope = {
  projectKey: 'project:1',
  taskKey: 'task:1',
  planKey: 'plan:1',
  parentKey: 'parent:1',
};

describe('M2 S5 capacity', () => {
  it('local default is unlimited; tightest ceiling wins and task cannot raise project', () => {
    expect(getCapacityStatus(app, scope).effective).toEqual({
      concurrency: null,
      concurrencySource: null,
      runtimeMs: null,
      runtimeSource: null,
    });
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', concurrency: 2, runtimeMs: 60_000 },
      at(0),
    );
    setCapacityLimit(
      app,
      { scopeType: 'task', scopeKey: 'task:1', concurrency: 1, runtimeMs: 30_000 },
      at(0),
    );
    const s = getCapacityStatus(app, scope);
    expect(s.effective).toMatchObject({
      concurrency: 1,
      concurrencySource: 'task',
      runtimeMs: 30_000,
      runtimeSource: 'task',
    });
    expect(s.remaining).toEqual({ concurrency: 1, runtimeMs: 30_000 });
  });

  it('two schedulers share concurrency; waiting consumes no slot and survives as durable row', () => {
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:1', concurrency: 2 }, at(0));
    const a = admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-a' },
      at(1000),
    );
    const b = admitCapacity(
      app,
      { ...scope, schedulerId: 's2', invocationId: 'b', idempotencyKey: 'k-b' },
      at(1000),
    );
    const c = admitCapacity(
      app,
      { ...scope, schedulerId: 's2', invocationId: 'c', idempotencyKey: 'k-c' },
      at(1000),
    );
    expect(a.admitted && b.admitted).toBe(true);
    expect(c).toMatchObject({ admitted: false, reason: 'concurrency' });
    expect(
      recordCapacityWait(
        app,
        { ...scope, schedulerId: 's2', invocationId: 'c', idempotencyKey: 'w-c' },
        at(1000),
      ),
    ).toBe(1);
    expect(
      recordCapacityWait(
        app,
        { ...scope, schedulerId: 's2', invocationId: 'c', idempotencyKey: 'w-c' },
        at(1000),
      ),
    ).toBe(1);
    closeCapacityInterval(app, 'a', at(2000));
    expect(
      admitCapacity(
        app,
        { ...scope, schedulerId: 's2', invocationId: 'c2', idempotencyKey: 'k-c2' },
        at(2000),
      ).admitted,
    ).toBe(true);
  });

  it('runtime is union (overlap counted once) and aggregate is sum; pause freezes, boundary at limit pauses', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 60_000 },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-a' },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, schedulerId: 's2', invocationId: 'b', idempotencyKey: 'k-b' },
      at(20_000),
    );
    closeCapacityInterval(app, 'a', at(40_000));
    closeCapacityInterval(app, 'b', at(60_000));
    const u = unionRuntimeMs(app, 'project', 'project:1', 60_000);
    expect(u).toEqual({ unionMs: 60_000, aggregateMs: 80_000 });
    // 59s admitted in fresh scope, 60s limit reached
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:2', runtimeMs: 60_000 },
      at(0),
    );
    const s2 = { ...scope, projectKey: 'project:2' };
    admitCapacity(
      app,
      { ...s2, schedulerId: 's', invocationId: 'x', idempotencyKey: 'k-x' },
      at(0),
    );
    closeCapacityInterval(app, 'x', at(59_000));
    expect(
      admitCapacity(
        app,
        { ...s2, schedulerId: 's', invocationId: 'y', idempotencyKey: 'k-y' },
        at(59_000),
      ).admitted,
    ).toBe(true);
    closeCapacityInterval(app, 'y', at(60_000));
    expect(
      admitCapacity(
        app,
        { ...s2, schedulerId: 's', invocationId: 'z', idempotencyKey: 'k-z' },
        at(60_000),
      ),
    ).toMatchObject({ admitted: false, reason: 'runtime_limit' });
    expect(getCapacityStatus(app, s2).pauses.some((p) => p.reason === 'runtime_limit')).toBe(true);
  });

  it('pause/resume freezes interval; retry is a new counted admission', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', concurrency: 1, runtimeMs: 10_000 },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k-a' },
      at(0),
    );
    pauseCapacityInterval(app, 'a', at(2_000));
    expect(
      admitCapacity(
        app,
        { ...scope, schedulerId: 's', invocationId: 'b', idempotencyKey: 'k-b' },
        at(3_000),
      ).admitted,
    ).toBe(true);
    closeCapacityInterval(app, 'b', at(4_000));
    resumeCapacityInterval(app, 'a', at(5_000));
    closeCapacityInterval(app, 'a', at(6_000));
    expect(unionRuntimeMs(app, 'project', 'project:1', 6_000)).toEqual({
      unionMs: 4_000,
      aggregateMs: 4_000,
    });
    // retry after settle: new admission
    expect(
      admitCapacity(
        app,
        {
          ...scope,
          schedulerId: 's',
          invocationId: 'a-retry',
          idempotencyKey: 'k-a-retry',
          kind: 'retry',
        },
        at(7_000),
      ).admitted,
    ).toBe(true);
  });

  it('restart with dead owner makes interval uncertain, holds slot, and pauses admission', () => {
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:1', concurrency: 1 }, at(0));
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k-a' },
      { now: () => new Date(0), pid: 999 },
    );
    expect(
      reconcileCapacityOnRestart(app, { now: () => new Date(5_000), isProcessAlive: () => false }),
    ).toEqual({ uncertain: 1 });
    expect(
      getCapacityStatus(app, scope).pauses.some((p) => p.reason === 'uncertain_ownership'),
    ).toBe(true);
    expect(
      admitCapacity(
        app,
        { ...scope, schedulerId: 's2', invocationId: 'b', idempotencyKey: 'k-b' },
        at(5_000),
      ),
    ).toMatchObject({ admitted: false, reason: 'uncertain_ownership' });
    expect(
      reconcileCapacityOnRestart(app, { now: () => new Date(6_000), isProcessAlive: () => false }),
    ).toEqual({ uncertain: 0 });
  });

  it('missing platform evidence pauses visibly and enforceably; clear requires supported evidence', () => {
    const r = admitCapacity(
      app,
      {
        ...scope,
        schedulerId: 's',
        invocationId: 'a',
        idempotencyKey: 'k-a',
        requiredCapabilities: ['fs-write'],
      },
      at(0),
    );
    expect(r).toMatchObject({ admitted: false, reason: 'missing_platform_evidence' });
    expect(getCapacityStatus(app, scope).pauses).toHaveLength(1);
    const pauseId = getCapacityStatus(app, scope).pauses[0]!.id;
    expect(() => clearCapacityPause(app, pauseId, at(1))).toThrow(CapacityError);
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:1', capability: 'fs-write', status: 'unproven', evidenceRef: 'probe:1' },
      at(1),
    );
    expect(
      admitCapacity(
        app,
        {
          ...scope,
          schedulerId: 's',
          invocationId: 'a2',
          idempotencyKey: 'k-a2',
          requiredCapabilities: ['fs-write'],
        },
        at(2),
      ),
    ).toMatchObject({ admitted: false, reason: 'missing_platform_evidence' });
    recordPlatformEvidence(
      app,
      {
        scopeKey: 'project:1',
        capability: 'fs-write',
        status: 'supported',
        evidenceRef: 'probe:2',
      },
      at(3),
    );
    expect(clearCapacityPause(app, pauseId, at(4)).state).toBe('cleared');
    expect(
      admitCapacity(
        app,
        {
          ...scope,
          schedulerId: 's',
          invocationId: 'a3',
          idempotencyKey: 'k-a3',
          requiredCapabilities: ['fs-write'],
        },
        at(5),
      ).admitted,
    ).toBe(true);
  });

  it('extension is versioned, only increases, stale version denied', () => {
    const v = setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 1_000 },
      at(0),
    ).version;
    expect(() =>
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'project:1',
          kind: 'runtimeMs',
          newValue: 500,
          expectedVersion: v,
        },
        at(1),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'project:1',
          kind: 'runtimeMs',
          newValue: 2_000,
          expectedVersion: 99,
        },
        at(1),
      ),
    ).toThrow(CapacityError);
    expect(
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'project:1',
          kind: 'runtimeMs',
          newValue: 2_000,
          expectedVersion: v,
        },
        at(1),
      ).version,
    ).toBe(v + 1);
    expect(getCapacityStatus(app, scope).effective.runtimeMs).toBe(2_000);
  });

  it('covers remaining validation and lifecycle branches', () => {
    expect(() =>
      setCapacityLimit(app, { scopeType: 'project', scopeKey: ' ', concurrency: 1 }, at(0)),
    ).toThrow(CapacityError);
    expect(() => setCapacityLimit(app, { scopeType: 'project', scopeKey: 'x' }, at(0))).toThrow(
      CapacityError,
    );
    expect(() =>
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'missing',
          kind: 'runtimeMs',
          newValue: 1,
          expectedVersion: 1,
        },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'x',
          kind: 'bogus' as never,
          newValue: 1,
          expectedVersion: 1,
        },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() => unionRuntimeMs(app, 'bogus' as never, 'x', 0)).toThrow(CapacityError);
    expect(unionRuntimeMs(app, 'project', 'none', 0)).toEqual({ unionMs: 0, aggregateMs: 0 });
    expect(() =>
      admitCapacity(
        app,
        { ...scope, schedulerId: '', invocationId: 'a', idempotencyKey: 'k' },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      admitCapacity(
        app,
        {
          ...scope,
          schedulerId: 's',
          invocationId: 'a',
          idempotencyKey: 'k',
          kind: 'bogus' as never,
        },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      recordCapacityWait(
        app,
        { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: ' ' },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      recordPlatformEvidence(
        app,
        { scopeKey: ' ', capability: 'c', status: 'supported', evidenceRef: 'e' },
        at(0),
      ),
    ).toThrow(CapacityError);
    const v = setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:9', concurrency: 1, runtimeMs: 100 },
      at(0),
    ).version;
    expect(
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'project:9',
          kind: 'concurrency',
          newValue: 3,
          expectedVersion: v,
        },
        at(1),
      ).version,
    ).toBe(v + 1);
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k-a' },
      { now: () => new Date(0), pid: 7 },
    );
    expect(
      reconcileCapacityOnRestart(app, { now: () => new Date(1), isProcessAlive: () => true }),
    ).toEqual({ uncertain: 0 });
    closeCapacityInterval(app, 'a', at(10));
    closeCapacityInterval(app, 'a', at(20));
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'u', idempotencyKey: 'k-u' },
      { now: () => new Date(0), pid: 99 },
    );
    reconcileCapacityOnRestart(app, { now: () => new Date(1), isProcessAlive: () => false });
    closeCapacityInterval(app, 'u', at(2)); // no gap snapshot: settles directly
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:77', runtimeMs: 10_000 },
      at(0),
    );
    expect(getCapacityStatus(app, { projectKey: 'project:77' }, at(0)).remaining.runtimeMs).toBe(
      10_000,
    );
  });

  it('validation, idempotent replay, unknown interval, evidence validation', () => {
    expect(() =>
      setCapacityLimit(app, { scopeType: 'bogus' as never, scopeKey: 'x', concurrency: 1 }, at(0)),
    ).toThrow(CapacityError);
    expect(() =>
      setCapacityLimit(app, { scopeType: 'project', scopeKey: 'x', concurrency: 0 }, at(0)),
    ).toThrow(CapacityError);
    expect(() =>
      setCapacityLimit(app, { scopeType: 'project', scopeKey: 'x', runtimeMs: -1 }, at(0)),
    ).toThrow(CapacityError);
    expect(() =>
      recordPlatformEvidence(
        app,
        { scopeKey: 'x', capability: 'c', status: 'bogus' as never, evidenceRef: 'e' },
        at(0),
      ),
    ).toThrow(CapacityError);
    expect(() => closeCapacityInterval(app, 'nope', at(0))).toThrow(CapacityError);
    expect(() => pauseCapacityInterval(app, 'nope', at(0))).toThrow(CapacityError);
    expect(() => resumeCapacityInterval(app, 'nope', at(0))).toThrow(CapacityError);
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:1', concurrency: 1 }, at(0));
    const first = admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k' },
      at(0),
    );
    const replay = admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k' },
      at(9),
    );
    expect(first).toEqual(replay);
    expect(() => clearCapacityPause(app, 999, at(0))).toThrow(CapacityError);
    // pause a closed interval is an error
    closeCapacityInterval(app, 'a', at(1));
    expect(() => pauseCapacityInterval(app, 'a', at(2))).toThrow(CapacityError);
    expect(() => resumeCapacityInterval(app, 'a', at(2))).toThrow(CapacityError);
  });
  it('checks every applicable scope, not only the tightest number', () => {
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:1', concurrency: 2 }, at(0));
    setCapacityLimit(app, { scopeType: 'task', scopeKey: 'task:1', concurrency: 1 }, at(0));
    admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-a' },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, taskKey: 'task:2', schedulerId: 's2', invocationId: 'b', idempotencyKey: 'k-b' },
      at(0),
    );
    // task:1 limit 1 exhausted by a; a fresh task:1 claim must be denied by project occupancy + task limit
    expect(
      admitCapacity(
        app,
        { ...scope, schedulerId: 's3', invocationId: 'c', idempotencyKey: 'k-c' },
        at(1),
      ),
    ).toMatchObject({ admitted: false, reason: 'concurrency' });
    expect(getCapacityStatus(app, scope).remaining.concurrency).toBe(0);
  });

  it('resume rechecks slots and stays paused when denied; checkpoint pauses at runtime limit and is monotonic', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', concurrency: 1, runtimeMs: 10_000 },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'a', idempotencyKey: 'k-a' },
      at(0),
    );
    pauseCapacityInterval(app, 'a', at(2_000));
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'b', idempotencyKey: 'k-b' },
      at(3_000),
    );
    expect(resumeCapacityInterval(app, 'a', at(4_000))).toMatchObject({
      resumed: false,
      reason: 'concurrency',
    });
    closeCapacityInterval(app, 'b', at(5_000));
    expect(resumeCapacityInterval(app, 'a', at(6_000))).toEqual({ resumed: true });
    // checkpoint at 12s exceeds 10s union -> paused, runtime_limit pause; clock jump back stays monotonic
    expect(checkpointCapacityInterval(app, 'a', at(16_000))).toMatchObject({ paused: true });
    expect(unionRuntimeMs(app, 'project', 'project:1', 1_000).unionMs).toBe(14_000);
  });

  it('checkpoint forced pause with explicit elapsedMs uses the monotonic fallback', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 10_000 },
      at(0),
    );
    admitCapacity(
      app,
      { ...scope, schedulerId: 's', invocationId: 'fp-x', idempotencyKey: 'k-fp-x' },
      { ...at(0), elapsedMs: () => 0 },
    );
    expect(
      checkpointCapacityInterval(app, 'fp-x', { ...at(16_000), elapsedMs: () => 12_000 }),
    ).toMatchObject({ paused: true });
    expect(
      app
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'fp-x'",
        )
        .get()?.state,
    ).toBe('paused');
  });

  it('legacy uncertain interval without pending boundary requires termination evidence', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'uncertain', 0, NULL, 1_000, 99, 400, NULL, 700, '2026-12-30T00:00:00.000Z')",
      )
      .run('legacy-u', 'k-legacy-u');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, 0, NULL)',
      )
      .run('legacy-u');
    expect(() =>
      closeCapacityInterval(app, 'legacy-u', {
        now: () => new Date(60_000),
        isProcessAlive: () => true,
      }),
    ).toThrow('ownership is unproven');
    closeCapacityInterval(app, 'legacy-u', {
      now: () => new Date(60_000),
      isProcessAlive: () => false,
    });
    const row = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'legacy-u'",
      )
      .get()!;
    expect(row).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 400,
      elapsed_checkpoint_ms: 700,
    });
    const seg = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'legacy-u' AND end_ms IS NOT NULL",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBe(700);
  });

  it('legacy uncertain without pending boundary requires an explicit accounting decision before liveness', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'uncertain', 0, NULL, 1_000, 99, 400, NULL, 700, '2026-12-30T00:00:00.000Z')",
      )
      .run('legacy-gap', 'k-legacy-gap');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, 0, NULL)',
      )
      .run('legacy-gap');
    app
      .statement(
        'INSERT INTO capacity_unverified_gap_claims (invocation_id, episode, gap_ms, detected_wall_ms, scope_type, scope_key, resolved_at_ms) VALUES (?, 1, 10000, 1000, ?, ?, NULL)',
      )
      .run('legacy-gap', 'project', 'project:1');
    // Even with a live (recycled) owner PID, the retained hold surfaces
    // the explicit-accounting-decision error, not the ownership error.
    expect(() =>
      closeCapacityInterval(app, 'legacy-gap', {
        now: () => new Date(60_000),
        isProcessAlive: () => true,
      }),
    ).toThrow('explicit accounting decision');
    // An explicit decision permits the close at confirmed values.
    closeCapacityInterval(app, 'legacy-gap', {
      now: () => new Date(60_000),
      isProcessAlive: () => false,
      acceptUnverifiedGap: true,
    });
    expect(
      app
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'legacy-gap'",
        )
        .get()!.state,
    ).toBe('closed');
  });

  it('restart without an open segment keeps confirmed lifetime and backfills pending coordinates', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'active', 0, NULL, 500, 99, 300, NULL, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run('no-seg-rs', 'k-no-seg-rs');
    reconcileCapacityOnRestart(app, { now: () => new Date(1_000), isProcessAlive: () => false });
    const pending = app
      .statement<{
        pending_boundary_elapsed_ms: number;
        pending_boundary_shared_ms: number;
        pending_kind: string;
        pending_boundary_ms: number;
      }>(
        "SELECT pending_boundary_elapsed_ms, pending_boundary_shared_ms, pending_kind, pending_boundary_ms FROM capacity_intervals WHERE invocation_id = 'no-seg-rs'",
      )
      .get()!;
    expect(pending).toMatchObject({
      pending_boundary_elapsed_ms: 300,
      pending_boundary_shared_ms: 300,
      pending_kind: 'restart',
      pending_boundary_ms: 500,
    });
    closeCapacityInterval(app, 'no-seg-rs', {
      now: () => new Date(2_000),
      isProcessAlive: () => false,
    });
    const closed = app
      .statement<{ state: string; elapsed_total_ms: number }>(
        "SELECT state, elapsed_total_ms FROM capacity_intervals WHERE invocation_id = 'no-seg-rs'",
      )
      .get()!;
    expect(closed).toMatchObject({ state: 'closed', elapsed_total_ms: 300 });
  });

  it('dead-owner restart pass backfills pending coordinates for legacy uncertain rows', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'uncertain', 0, NULL, 1000, 99, 400, NULL, 700, '2026-12-30T00:00:00.000Z')",
      )
      .run('backfill-rs', 'k-backfill-rs');
    reconcileCapacityOnRestart(app, { now: () => new Date(2_000), isProcessAlive: () => false });
    const pending = app
      .statement<{
        pending_boundary_ms: number;
        pending_boundary_shared_ms: number;
        pending_kind: string;
        pending_boundary_elapsed_ms: number | null;
      }>(
        "SELECT pending_boundary_ms, pending_boundary_shared_ms, pending_kind, pending_boundary_elapsed_ms FROM capacity_intervals WHERE invocation_id = 'backfill-rs'",
      )
      .get()!;
    expect(pending).toMatchObject({
      pending_boundary_ms: 1000,
      pending_boundary_shared_ms: 700,
      pending_kind: 'restart',
      pending_boundary_elapsed_ms: null,
    });
    closeCapacityInterval(app, 'backfill-rs', {
      now: () => new Date(3_000),
      isProcessAlive: () => false,
    });
    const closed = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'backfill-rs'",
      )
      .get()!;
    expect(closed).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 400,
      elapsed_checkpoint_ms: 700,
    });
  });

  it('v100-to-head upgrade classifies pending restart rows and requires termination evidence', () => {
    // Build a database stopped at v100, then upgrade to head.
    const v99 = allMigrations.filter((m) => m.version <= 100);
    const upg = openDatabase({
      path: join(mkdtempSync(join(tmpdir(), 'capacity-upg-')), 'app.db'),
    });
    runMigrations(upg, v99);
    upg
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, pending_boundary_ms, pending_boundary_elapsed_ms, created_at) VALUES ('upg-rs', 's', 'admit', 'k-upg-rs', 'project:1', 'uncertain', 0, 500, 500, 42, 400, NULL, 700, 500, 400, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    runMigrations(upg, allMigrations);
    const row = upg
      .statement<{ pending_kind: string; pending_boundary_shared_ms: number }>(
        "SELECT pending_kind, pending_boundary_shared_ms FROM capacity_intervals WHERE invocation_id = 'upg-rs'",
      )
      .get()!;
    expect(row).toMatchObject({ pending_kind: 'restart', pending_boundary_shared_ms: 700 });
    // Owner still alive: close must be refused despite the pending boundary.
    expect(() =>
      closeCapacityInterval(upg, 'upg-rs', {
        now: () => new Date(1_000),
        isProcessAlive: () => true,
      }),
    ).toThrow('ownership is unproven');
    closeCapacityInterval(upg, 'upg-rs', {
      now: () => new Date(2_000),
      isProcessAlive: () => false,
    });
    const closed = upg
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'upg-rs'",
      )
      .get()!;
    expect(closed).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 400,
      elapsed_checkpoint_ms: 700,
    });
    upg.close();
  });

  it('adoption with no open segment keeps the frozen shared endpoint', () => {
    app
      .statement(
        'UPDATE capacity_elapsed_clock SET elapsed_ms = 1000, perf_ms = ?, wall_ms = 0, unverified_gap_ms = 0 WHERE id = 1',
      )
      .run(productionElapsedMs());
    advanceSharedElapsedClock(app, {});
    app
      .statement(
        'UPDATE capacity_elapsed_clock SET perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
      )
      .run(productionElapsedMs() + 5_000, 10_000);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, pending_boundary_ms, pending_boundary_elapsed_ms, pending_boundary_shared_ms, pending_kind, pending_anchor_mono_ms, created_at) VALUES (?, 's1', 'admit', ?, 'project:1', 'uncertain', 0, 200, 200, 999, 1000, NULL, 1000, 200, 1000, 1000, 'gap', 970, '2026-12-30T00:00:00.000Z')",
      )
      .run('adopt-noseg', 'k-adopt-noseg');
    app
      .statement(
        'INSERT INTO capacity_unverified_gap_claims (invocation_id, episode, gap_ms, detected_wall_ms, scope_type, scope_key, resolved_at_ms) VALUES (?, 1, 10000, 200, ?, ?, NULL)',
      )
      .run('adopt-noseg', 'project', 'project:1');
    closeCapacityInterval(app, 'adopt-noseg', { now: () => new Date(300) });
    const closed = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'adopt-noseg'",
      )
      .get()!;
    expect(closed.state).toBe('closed');
    expect(closed.elapsed_total_ms).toBe(1_000);
    expect(closed.elapsed_checkpoint_ms).toBe(1_000);
  });

  it('closing a paused interval with a null checkpoint falls back to mono', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'paused', 0, 100, 100, 1, 100, NULL, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run('paused-null-ckpt', 'k-paused-null-ckpt');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, 0, NULL, 0, 0)',
      )
      .run('paused-null-ckpt');
    closeCapacityInterval(app, 'paused-null-ckpt', { now: () => new Date(200) });
    const closed = app
      .statement<{ state: string; elapsed_total_ms: number }>(
        "SELECT state, elapsed_total_ms FROM capacity_intervals WHERE invocation_id = 'paused-null-ckpt'",
      )
      .get()!;
    expect(closed).toMatchObject({ state: 'closed', elapsed_total_ms: 100 });
  });

  it('closing an active anchor-less interval falls back to mono and null checkpoint', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'active', 0, NULL, 100, 1, 100, NULL, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run('active-no-anchor', 'k-active-no-anchor');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, 0, NULL, 0, 0)',
      )
      .run('active-no-anchor');
    closeCapacityInterval(app, 'active-no-anchor', {
      now: () => new Date(200),
      elapsedMs: () => 120,
    });
    const closed = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'active-no-anchor'",
      )
      .get()!;
    expect(closed).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 100,
      elapsed_checkpoint_ms: 120,
    });
  });

  it('restart with a null checkpoint derives lifetime from elapsed total and segment base', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'active', 0, NULL, 500, 99, 300, NULL, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run('null-base-rs', 'k-null-base-rs');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, 100, NULL, 100, 50)',
      )
      .run('null-base-rs');
    reconcileCapacityOnRestart(app, { now: () => new Date(1_000), isProcessAlive: () => false });
    const pending = app
      .statement<{ pending_boundary_elapsed_ms: number; pending_boundary_shared_ms: number }>(
        "SELECT pending_boundary_elapsed_ms, pending_boundary_shared_ms FROM capacity_intervals WHERE invocation_id = 'null-base-rs'",
      )
      .get()!;
    expect(pending).toMatchObject({
      pending_boundary_elapsed_ms: 250,
      pending_boundary_shared_ms: 300,
    });
  });

  it('restart derives resumed-segment lifetime from segment base plus confirmed duration', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'active', 0, NULL, 10600, 99, 1000, NULL, 10600, '2026-12-30T00:00:00.000Z')",
      )
      .run('resumed-rs', 'k-resumed-rs');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, 10000, NULL, 10000, 1000)',
      )
      .run('resumed-rs');
    reconcileCapacityOnRestart(app, { now: () => new Date(20_000), isProcessAlive: () => false });
    closeCapacityInterval(app, 'resumed-rs', {
      now: () => new Date(21_000),
      isProcessAlive: () => false,
    });
    const row = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'resumed-rs'",
      )
      .get()!;
    expect(row).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 1_600,
      elapsed_checkpoint_ms: 10_600,
    });
    const seg = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'resumed-rs' AND end_ms IS NOT NULL",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBe(10_600);
  });

  it('legacy uncertain through restart keeps confirmed lifetime and requires dead owner on close', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'uncertain', 0, NULL, 1000, 99, 400, NULL, 700, '2026-12-30T00:00:00.000Z')",
      )
      .run('legacy-rs', 'k-legacy-rs');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, 0, NULL)',
      )
      .run('legacy-rs');
    reconcileCapacityOnRestart(app, { now: () => new Date(2_000), isProcessAlive: () => false });
    expect(() =>
      closeCapacityInterval(app, 'legacy-rs', {
        now: () => new Date(3_000),
        isProcessAlive: () => true,
      }),
    ).toThrow('ownership is unproven');
    closeCapacityInterval(app, 'legacy-rs', {
      now: () => new Date(3_000),
      isProcessAlive: () => false,
    });
    const row = app
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'legacy-rs'",
      )
      .get()!;
    expect(row).toMatchObject({
      state: 'closed',
      elapsed_total_ms: 400,
      elapsed_checkpoint_ms: 700,
    });
  });

  it('checkpoint forced pause on a legacy anchorless interval uses the monotonic fallback', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 10_000 },
      at(0),
    );
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:1', 'active', 0, NULL, 0, 1, 0, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run('legacy-x', 'k-legacy-x');
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, 0, NULL)',
      )
      .run('legacy-x');
    expect(
      checkpointCapacityInterval(app, 'legacy-x', { ...at(16_000), elapsedMs: () => 12_000 }),
    ).toMatchObject({ paused: true });
    expect(
      app
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'legacy-x'",
        )
        .get()?.state,
    ).toBe('paused');
  });

  it('binds replay to original request, evidence pause to failing capabilities, rejects unset extension', () => {
    admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-replay' },
      at(0),
    );
    expect(
      admitCapacity(
        app,
        { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-replay' },
        at(1),
      ),
    ).toMatchObject({ admitted: true });
    expect(() =>
      admitCapacity(
        app,
        { ...scope, schedulerId: 's1', invocationId: 'other', idempotencyKey: 'k-replay' },
        at(1),
      ),
    ).toThrow(CapacityError);
    const denied = admitCapacity(
      app,
      {
        ...scope,
        schedulerId: 's',
        invocationId: 'e1',
        idempotencyKey: 'k-e1',
        requiredCapabilities: ['capX'],
      },
      at(2),
    ) as Extract<AdmitResult, { admitted: false }>;
    expect(denied).toMatchObject({ admitted: false, reason: 'missing_platform_evidence' });
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:1', capability: 'capY', status: 'supported', evidenceRef: 'ev-y' },
      at(3),
    );
    expect(() => clearCapacityPause(app, denied.pauseId!, at(4))).toThrow(CapacityError);
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:1', capability: 'capX', status: 'supported', evidenceRef: 'ev-x' },
      at(5),
    );
    expect(clearCapacityPause(app, denied.pauseId!, at(6)).state).toBe('cleared');
    const v = setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:55', concurrency: 1 },
      at(0),
    ).version;
    expect(() =>
      extendCapacityLimit(
        app,
        {
          scopeType: 'project',
          scopeKey: 'project:55',
          kind: 'runtimeMs',
          newValue: 5_000,
          expectedVersion: v,
        },
        at(1),
      ),
    ).toThrow(CapacityError);
  });

  it('uncertain task-only claim holds its task scope and pause cannot be cleared while uncertain', () => {
    setCapacityLimit(app, { scopeType: 'task', scopeKey: 'task:9', concurrency: 1 }, at(0));
    admitCapacity(
      app,
      {
        projectKey: 'project:9',
        taskKey: 'task:9',
        schedulerId: 's',
        invocationId: 't1',
        idempotencyKey: 'k-t1',
      },
      { now: () => new Date(0), pid: 4242 },
    );
    expect(
      reconcileCapacityOnRestart(app, { now: () => new Date(1), isProcessAlive: () => false }),
    ).toEqual({ uncertain: 1 });
    const denied = admitCapacity(
      app,
      {
        projectKey: 'project:9',
        taskKey: 'task:9',
        schedulerId: 's',
        invocationId: 't2',
        idempotencyKey: 'k-t2',
      },
      at(2),
    ) as Extract<AdmitResult, { admitted: false }>;
    expect(denied).toMatchObject({ admitted: false, reason: 'uncertain_ownership' });
    expect(() => clearCapacityPause(app, denied.pauseId!, at(3))).toThrow(CapacityError);
  });
  it('covers checkpoint, resume-denial, close-while-paused, legacy pause clearing, uncertain union', () => {
    admitCapacity(
      app,
      { projectKey: 'project:7', schedulerId: 's', invocationId: 'np', idempotencyKey: 'k-np' },
      { now: () => new Date(0), pid: 5, elapsedMs: () => 0 },
    );
    expect(checkpointCapacityInterval(app, 'np', at(100))).toEqual({
      checkpointed: true,
      paused: false,
    });
    expect(checkpointCapacityInterval(app, 'np', at(50))).toEqual({
      checkpointed: true,
      paused: false,
    });
    // uncertain union uses checkpoint, not now
    reconcileCapacityOnRestart(app, { now: () => new Date(200), isProcessAlive: () => false });
    expect(unionRuntimeMs(app, 'project', 'project:7', 999_999).unionMs).toBe(100);
    // close while paused charges only the active segment
    admitCapacity(
      app,
      { projectKey: 'project:8', schedulerId: 's', invocationId: 'pw', idempotencyKey: 'k-pw' },
      at(0),
    );
    pauseCapacityInterval(app, 'pw', at(1_000));
    closeCapacityInterval(app, 'pw', at(9_000));
    expect(unionRuntimeMs(app, 'project', 'project:8', 9_000)).toEqual({
      unionMs: 1_000,
      aggregateMs: 1_000,
    });
    // resume denied by evidence and by active pause
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:6', capability: 'capR', status: 'unsupported', evidenceRef: 'ev' },
      at(0),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:6',
        schedulerId: 's',
        invocationId: 'rw',
        idempotencyKey: 'k-rw',
        requiredCapabilities: ['capR'],
      },
      at(0),
    );
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:6', capability: 'capR', status: 'supported', evidenceRef: 'ev2' },
      at(1),
    );
    clearCapacityPause(
      app,
      getCapacityStatus(app, { projectKey: 'project:6' }, at(2)).pauses[0]!.id,
      at(2),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:6',
        schedulerId: 's',
        invocationId: 'rw3',
        idempotencyKey: 'k-rw3',
        requiredCapabilities: ['capR'],
      },
      at(2),
    );
    pauseCapacityInterval(app, 'rw3', at(3));
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:6', capability: 'capR', status: 'unsupported', evidenceRef: 'ev3' },
      at(4),
    );
    expect(resumeCapacityInterval(app, 'rw3', at(5))).toMatchObject({
      resumed: false,
      reason: 'missing_platform_evidence',
    });
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:6', capability: 'capR', status: 'supported', evidenceRef: 'ev4' },
      at(5),
    );
    const st = getCapacityStatus(app, { projectKey: 'project:6' }, at(5));
    expect(st.pauses.some((pp) => pp.reason === 'missing_platform_evidence')).toBe(true);
    expect(resumeCapacityInterval(app, 'rw3', at(6))).toMatchObject({
      resumed: false,
      reason: 'paused',
    });
    const legacyPause = st.pauses.find((pp) => pp.reason === 'missing_platform_evidence')!;
    expect(clearCapacityPause(app, legacyPause.id, at(7)).state).toBe('cleared');
    expect(resumeCapacityInterval(app, 'rw3', at(8))).toEqual({ resumed: true });
    // replay with missing scope fields binds strictly
    expect(() =>
      admitCapacity(app, { schedulerId: 's', invocationId: 'np', idempotencyKey: 'k-np' }, at(9)),
    ).toThrow(CapacityError);
    expect(
      recordCapacityWait(
        app,
        { schedulerId: 's', invocationId: 'w1', idempotencyKey: 'k-w1' },
        at(0),
      ),
    ).toBeGreaterThan(0);
  });
  it('monotonic floors, capability-bound replay, merged pause requirements, projectKey guard', () => {
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:9', concurrency: 5 }, at(0));
    admitCapacity(
      app,
      { projectKey: 'project:9', schedulerId: 's', invocationId: 'mono', idempotencyKey: 'k-mono' },
      at(10_000),
    );
    pauseCapacityInterval(app, 'mono', at(4_000));
    expect(unionRuntimeMs(app, 'project', 'project:9', 20_000).unionMs).toBe(0);
    closeCapacityInterval(app, 'mono', at(1_000));
    expect(unionRuntimeMs(app, 'project', 'project:9', 20_000).unionMs).toBe(0);
    expect(() =>
      admitCapacity(
        app,
        {
          projectKey: 'project:9',
          schedulerId: 's',
          invocationId: 'mono',
          idempotencyKey: 'k-mono',
          requiredCapabilities: ['extra'],
        },
        at(20_000),
      ),
    ).toThrow(CapacityError);
    expect(() =>
      admitCapacity(
        app,
        {
          schedulerId: 's',
          invocationId: 'npk',
          idempotencyKey: 'k-npk',
          requiredCapabilities: ['capX'],
        },
        at(0),
      ),
    ).toThrow(CapacityError);
    // two evidence failures merge into one pause requiring both capabilities
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:9', capability: 'capA', status: 'unsupported', evidenceRef: 'e1' },
      at(0),
    );
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:9', capability: 'capB', status: 'unsupported', evidenceRef: 'e2' },
      at(0),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:9',
        schedulerId: 's',
        invocationId: 'm1',
        idempotencyKey: 'k-m1',
        requiredCapabilities: ['capA'],
      },
      at(0),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:9',
        schedulerId: 's',
        invocationId: 'm2',
        idempotencyKey: 'k-m2',
        requiredCapabilities: ['capB'],
      },
      at(1),
    );
    const st = getCapacityStatus(app, { projectKey: 'project:9' }, at(2));
    expect(st.pauses).toHaveLength(1);
    expect(st.binding.concurrency).toEqual({ type: 'project', key: 'project:9' });
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:9', capability: 'capA', status: 'supported', evidenceRef: 'e3' },
      at(3),
    );
    expect(() => clearCapacityPause(app, st.pauses[0]!.id, at(4))).toThrow(CapacityError);
    recordPlatformEvidence(
      app,
      { scopeKey: 'project:9', capability: 'capB', status: 'supported', evidenceRef: 'e4' },
      at(5),
    );
    expect(clearCapacityPause(app, st.pauses[0]!.id, at(6)).state).toBe('cleared');
  });
  it('elapsed monotonic clock survives wall rollback and enforces limits', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:10', runtimeMs: 2_000 },
      at(0),
    );
    let wall = 10_000;
    let mono = 0;
    const deps = () => ({ now: () => new Date(wall), elapsedMs: () => mono });
    admitCapacity(
      app,
      { projectKey: 'project:10', schedulerId: 's', invocationId: 'el1', idempotencyKey: 'k-el1' },
      deps(),
    );
    wall = 11_000;
    mono = 1_000;
    expect(checkpointCapacityInterval(app, 'el1', deps())).toMatchObject({ paused: false });
    wall = 4_000;
    mono = 2_500;
    expect(checkpointCapacityInterval(app, 'el1', deps())).toMatchObject({ paused: true });
    // forward wall jump after pause does not resurrect usage
    expect(unionRuntimeMs(app, 'project', 'project:10', 99_999).unionMs).toBeGreaterThanOrEqual(
      2_000,
    );
  });

  it('status binding names the tightest scope, not the global minimum', () => {
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:11', concurrency: 2 }, at(0));
    setCapacityLimit(app, { scopeType: 'task', scopeKey: 'task:11', concurrency: 1 }, at(0));
    admitCapacity(
      app,
      {
        projectKey: 'project:11',
        taskKey: 'task:11',
        schedulerId: 's',
        invocationId: 'b1',
        idempotencyKey: 'k-b1',
      },
      at(0),
    );
    const st = getCapacityStatus(app, { projectKey: 'project:11', taskKey: 'task:11' }, at(1));
    expect(st.remaining.concurrency).toBe(0);
    expect(st.binding.concurrency).toEqual({ type: 'task', key: 'task:11' });
  });
  it('forward wall jump while active does not inflate elapsed usage', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:12', runtimeMs: 2_000 },
      at(0),
    );
    let wall = 10_000;
    let mono = 0;
    const deps = () => ({ now: () => new Date(wall), elapsedMs: () => mono });
    admitCapacity(
      app,
      { projectKey: 'project:12', schedulerId: 's', invocationId: 'fj', idempotencyKey: 'k-fj' },
      deps(),
    );
    wall = 70_000;
    mono = 100;
    expect(checkpointCapacityInterval(app, 'fj', deps())).toMatchObject({ paused: false });
    pauseCapacityInterval(app, 'fj', deps());
    expect(unionRuntimeMs(app, 'project', 'project:12', 99_999).unionMs).toBe(100);
    closeCapacityInterval(app, 'fj', deps());
    expect(unionRuntimeMs(app, 'project', 'project:12', 99_999).unionMs).toBe(100);
  });
  it('overlapping segments across a wall jump union on the elapsed timeline', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:ov', runtimeMs: 2_000 },
      at(10_000),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:ov',
        schedulerId: 's',
        invocationId: 'ov-a',
        idempotencyKey: 'k-ov-a',
      },
      { now: () => new Date(10_000), elapsedMs: () => 0 },
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:ov',
        schedulerId: 's',
        invocationId: 'ov-b',
        idempotencyKey: 'k-ov-b',
      },
      { now: () => new Date(70_000), elapsedMs: () => 100 },
    );
    expect(unionRuntimeMs(app, 'project', 'project:ov', 71_100, () => 1_100)).toEqual({
      unionMs: 1_100,
      aggregateMs: 2_100,
    });
  });

  it('resume across a wall jump uses elapsed timeline, not wall', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:rj', runtimeMs: 5_000 },
      at(10_000),
    );
    admitCapacity(
      app,
      { projectKey: 'project:rj', schedulerId: 's', invocationId: 'rj', idempotencyKey: 'k-rj' },
      { now: () => new Date(10_000), elapsedMs: () => 0 },
    );
    pauseCapacityInterval(app, 'rj', { now: () => new Date(11_000), elapsedMs: () => 1_000 });
    expect(
      resumeCapacityInterval(app, 'rj', { now: () => new Date(90_000), elapsedMs: () => 1_100 }),
    ).toMatchObject({ resumed: true });
    expect(unionRuntimeMs(app, 'project', 'project:rj', 90_500, () => 1_600)).toEqual({
      unionMs: 1_500,
      aggregateMs: 1_500,
    });
  });

  it('default production clock path does not spuriously pause on wall jump', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:def', runtimeMs: 60_000 },
      { now: () => new Date(10_000) },
    );
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:def',
          schedulerId: 's',
          invocationId: 'def-a',
          idempotencyKey: 'k-def-a',
        },
        { now: () => new Date(10_000) },
      ).admitted,
    ).toBe(true);
    expect(checkpointCapacityInterval(app, 'def-a', { now: () => new Date(70_000) })).toMatchObject(
      { paused: false },
    );
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:def',
          schedulerId: 's',
          invocationId: 'def-b',
          idempotencyKey: 'k-def-b',
        },
        { now: () => new Date(70_000) },
      ).admitted,
    ).toBe(true);
    expect(
      getCapacityStatus(app, { projectKey: 'project:def' }).pauses.filter(
        (pp) => pp.reason === 'runtime_limit',
      ),
    ).toHaveLength(0);
  });
  it('intervals fall back to wall when no elapsed clock is supplied', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:fb', runtimeMs: 10_000 },
      at(0),
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:fb',
        schedulerId: 's',
        invocationId: 'fb-a',
        idempotencyKey: 'k-fb-a',
      },
      at(0),
    );
    expect(checkpointCapacityInterval(app, 'fb-a', at(1_000))).toMatchObject({ paused: false });
    pauseCapacityInterval(app, 'fb-a', at(2_000));
    expect(unionRuntimeMs(app, 'project', 'project:fb', 2_500, 2_500)).toEqual({
      unionMs: 2_000,
      aggregateMs: 2_000,
    });
    expect(resumeCapacityInterval(app, 'fb-a', at(3_000))).toMatchObject({ resumed: true });
    closeCapacityInterval(app, 'fb-a', at(4_000));
    expect(unionRuntimeMs(app, 'project', 'project:fb', 4_000)).toEqual({
      unionMs: 3_000,
      aggregateMs: 3_000,
    });
    const pauseId = Number(
      app
        .statement(
          "INSERT INTO capacity_pauses (scope_type, scope_key, reason, state, created_at) VALUES ('project', 'project:fb', 'missing_platform_evidence', 'active', ?)",
        )
        .run(5_000).lastInsertRowid,
    );
    expect(() => clearCapacityPause(app, pauseId, { now: () => new Date(5_000) })).toThrow(
      /without supported evidence/,
    );
  });
  it('v88 to head upgrade preserves disjoint, overlapping, active and uncertain claims', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const insertInterval = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) => {
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:up', ?, ?, ?, ?, 424242, ?, NULL, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, end === null ? 0 : end - start);
      app
        .statement(
          'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)',
        )
        .run(id, start, end);
    };
    insertInterval('up-a', 'closed', 10_000, 11_000, 11_000);
    insertInterval('up-b', 'closed', 12_000, 13_000, 13_000);
    insertInterval('up-c', 'closed', 10_500, 11_500, 11_500);
    insertInterval('up-d', 'active', 10_000, null, 12_500);
    app
      .statement(
        "UPDATE capacity_intervals SET elapsed_total_ms = 2500, elapsed_anchor_mono_ms = 2500 WHERE invocation_id = 'up-d'",
      )
      .run();
    insertInterval('up-e', 'uncertain', 30_000, null, 30_400);
    runMigrations(app, allMigrations);
    expect(
      app
        .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
        .get()!.value,
    ).toBe('103');
    expect(unionRuntimeMs(app, 'project', 'project:up', 20_000)).toEqual({
      unionMs: 3_400,
      aggregateMs: 5_900,
    });
  });

  it('closed-only v87 upgrade anchors first production admission at rebased history end', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('co-a', 's', 'admit', 'k-co-a', 'project:co', 'closed', 10000, 11000, 11000, 1, 1000, NULL, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement('INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)')
      .run('co-a', 10_000, 11_000);
    runMigrations(app, allMigrations);
    expect(
      app
        .statement<{ elapsed_ms: number }>(
          'SELECT elapsed_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.elapsed_ms,
    ).toBeGreaterThanOrEqual(1_000);
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:co', runtimeMs: 1_500 },
      at(12_000),
    );
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:co',
          schedulerId: 's',
          invocationId: 'co-b',
          idempotencyKey: 'k-co-b',
        },
        { now: () => new Date(12_000) },
      ).admitted,
    ).toBe(true);
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:co',
          schedulerId: 's',
          invocationId: 'co-c',
          idempotencyKey: 'k-co-c',
        },
        { now: () => new Date(12_500), elapsedMs: () => 1_600 },
      ),
    ).toMatchObject({ admitted: false, reason: 'runtime_limit' });
    closeCapacityInterval(app, 'co-b', { now: () => new Date(13_000), elapsedMs: () => 2_000 });
    const cu = unionRuntimeMs(app, 'project', 'project:co', 13_000, () => 2_000);
    expect(cu.unionMs).toBeGreaterThan(1_999);
    expect(cu.unionMs).toBeLessThan(2_001);
    expect(cu.aggregateMs).toBe(cu.unionMs);
  });

  it('mixed legacy active and closed history preserves duration across pause, resume, close and admission', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const insertInterval = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
      elapsedTotal: number,
      anchor: number | null,
    ) => {
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:mx', ?, ?, ?, ?, 424242, ?, ?, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, elapsedTotal, anchor);
      app
        .statement(
          'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)',
        )
        .run(id, start, end);
    };
    insertInterval('mx-a', 'closed', 10_000, 11_000, 11_000, 1_000, null);
    insertInterval('mx-b', 'closed', 12_000, 13_000, 13_000, 1_000, null);
    insertInterval('mx-c', 'closed', 10_500, 11_500, 11_500, 1_000, null);
    insertInterval('mx-d', 'active', 10_000, null, 12_500, 2_500, 2_500);
    insertInterval('mx-e', 'uncertain', 30_000, null, 30_400, 0, null);
    runMigrations(app, allMigrations);
    expect(unionRuntimeMs(app, 'project', 'project:mx', 20_000, () => 2_500)).toEqual({
      unionMs: 3_400,
      aggregateMs: 5_900,
    });
    pauseCapacityInterval(app, 'mx-d', { now: () => new Date(12_600), elapsedMs: () => 2_600 });
    expect(
      resumeCapacityInterval(app, 'mx-d', { now: () => new Date(12_700), elapsedMs: () => 2_700 }),
    ).toMatchObject({ resumed: true });
    closeCapacityInterval(app, 'mx-d', { now: () => new Date(13_400), elapsedMs: () => 3_400 });
    expect(unionRuntimeMs(app, 'project', 'project:mx', 13_400, () => 3_400)).toEqual({
      unionMs: 3_800,
      aggregateMs: 6_600,
    });
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:mx', runtimeMs: 3_800 },
      at(13_400),
    );
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:mx',
          schedulerId: 's',
          invocationId: 'mx-f',
          idempotencyKey: 'k-mx-f',
        },
        { now: () => new Date(13_500), elapsedMs: () => 3_400 },
      ),
    ).toMatchObject({ admitted: false, reason: 'runtime_limit' });
  });

  it('open-only v87 upgrade anchors production checkpoint and pause at confirmed checkpoint, not wall time', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('oo-d', 's', 'admit', 'k-oo-d', 'project:oo', 'active', 10000, NULL, 12500, 424242, 2500, 2500, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement('INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)')
      .run('oo-d', 10_000, null);
    runMigrations(app, allMigrations);
    expect(
      app
        .statement<{ elapsed_ms: number }>(
          'SELECT elapsed_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.elapsed_ms,
    ).toBe(2_500);
    expect(unionRuntimeMs(app, 'project', 'project:oo', 20_000, () => 2_500)).toEqual({
      unionMs: 2_500,
      aggregateMs: 2_500,
    });
    expect(checkpointCapacityInterval(app, 'oo-d', { now: () => new Date(12_600) })).toMatchObject({
      checkpointed: true,
      paused: false,
    });
    pauseCapacityInterval(app, 'oo-d', { now: () => new Date(12_700) });
    const seg = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'oo-d'",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBeGreaterThanOrEqual(2_500);
    expect(seg.end_elapsed_ms).toBeLessThan(3_000);
  });

  it('v86 upgrade backfills a segment-less uncertain claim and preserves its confirmed portion', () => {
    const v85 = allMigrations.filter((m) => m.version <= 86);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v85);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, created_at) VALUES ('un-a', 's', 'admit', 'k-un-a', 'project:un', 'uncertain', 10000, NULL, 10400, 424242, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    runMigrations(app, allMigrations);
    expect(
      app
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'un-a'",
        )
        .get()!.state,
    ).toBe('uncertain');
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM capacity_segments WHERE invocation_id = 'un-a'",
        )
        .get()!.n,
    ).toBe(1);
    expect(unionRuntimeMs(app, 'project', 'project:un', 20_000)).toEqual({
      unionMs: 400,
      aggregateMs: 400,
    });
  });

  it('legacy small perf stamp is re-anchored at stored elapsed, not interpreted as an epoch', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('lg-a', 's', 'admit', 'k-lg-a', 'project:lg', 'active', 10000, NULL, 10000, 1, 0, 0, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms) VALUES (?, ?, NULL, 0)',
      )
      .run('lg-a', 10_000);
    app
      .statement(
        'UPDATE capacity_elapsed_clock SET elapsed_ms = 100, perf_ms = 100, wall_ms = 10000 WHERE id = 1',
      )
      .run();
    const u = unionRuntimeMs(app, 'project', 'project:lg', 10_300);
    expect(u.unionMs).toBeLessThan(1_000);
    expect(u.unionMs).toBeGreaterThanOrEqual(100);
    expect(
      app
        .statement<{ perf_ms: number }>('SELECT perf_ms FROM capacity_elapsed_clock WHERE id = 1')
        .get()!.perf_ms,
    ).toBeGreaterThanOrEqual(1e11);
  });

  it('mixed upgrade with default clock does not let a far uncertain checkpoint advance live claims', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const insertInterval = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
      elapsedTotal: number,
      anchor: number | null,
    ) => {
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:md', ?, ?, ?, ?, 424242, ?, ?, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, elapsedTotal, anchor);
      app
        .statement(
          'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)',
        )
        .run(id, start, end);
    };
    insertInterval('md-a', 'closed', 10_000, 11_000, 11_000, 1_000, null);
    insertInterval('md-b', 'closed', 12_000, 13_000, 13_000, 1_000, null);
    insertInterval('md-c', 'closed', 10_500, 11_500, 11_500, 1_000, null);
    insertInterval('md-d', 'active', 10_000, null, 12_500, 2_500, 2_500);
    insertInterval('md-e', 'uncertain', 30_000, null, 30_400, 0, null);
    runMigrations(app, allMigrations);
    expect(
      app
        .statement<{ elapsed_ms: number }>(
          'SELECT elapsed_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.elapsed_ms,
    ).toBe(20_400);
    expect(checkpointCapacityInterval(app, 'md-d', { now: () => new Date(12_600) })).toMatchObject({
      checkpointed: true,
      paused: false,
    });
    pauseCapacityInterval(app, 'md-d', { now: () => new Date(12_700) });
    const seg = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'md-d'",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBeGreaterThanOrEqual(2_500);
    expect(seg.end_elapsed_ms).toBeLessThan(2_600);
    const mu = unionRuntimeMs(app, 'project', 'project:md', 13_400, () => 3_400);
    expect(mu.unionMs).toBeGreaterThan(3_399);
    expect(mu.unionMs).toBeLessThan(3_410);
    expect(mu.aggregateMs).toBeGreaterThanOrEqual(5_900);
    expect(mu.aggregateMs).toBeLessThan(6_000);
  });

  it('v86 upgrade backfills disjoint uncertain claims on the historical offset alongside closed history', () => {
    const v85 = allMigrations.filter((m) => m.version <= 86);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v85);
    const insertInterval = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) => {
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, created_at) VALUES (?, 's', 'admit', ?, 'project:du', ?, ?, ?, ?, 424242, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint);
    };
    insertInterval('du-a', 'closed', 10_000, 11_000, 11_000);
    insertInterval('du-b', 'uncertain', 20_000, null, 20_400);
    insertInterval('du-c', 'uncertain', 30_000, null, 30_400);
    runMigrations(app, allMigrations);
    expect(unionRuntimeMs(app, 'project', 'project:du', 20_000)).toEqual({
      unionMs: 1_800,
      aggregateMs: 1_800,
    });
  });

  it('fresh handle distrusts a large comparable delta from a younger process (wall jump)', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('wj-a', 's', 'admit', 'k-wj-a', 'project:wj', 'active', 10000, NULL, 10000, 1, 0, 0, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms) VALUES (?, ?, NULL, 0)',
      )
      .run('wj-a', 10_000);
    app
      .statement(
        'UPDATE capacity_elapsed_clock SET elapsed_ms = 100, perf_ms = ?, wall_ms = 100000 WHERE id = 1',
      )
      .run(Date.now() - 60_000);
    const u = unionRuntimeMs(app, 'project', 'project:wj', 10_300);
    expect(u.unionMs).toBeLessThanOrEqual(5_200);
    expect(u.unionMs).toBeGreaterThanOrEqual(100);
  });

  it('v86 upgrade uses one offset for existing and missing segments when no closed history exists', () => {
    const v85 = allMigrations.filter((m) => m.version <= 86);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v85);
    const insertInterval = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) => {
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, created_at) VALUES (?, 's', 'admit', ?, 'project:uo', ?, ?, ?, ?, 424242, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint);
    };
    insertInterval('uo-a', 'active', 10_000, null, 10_400);
    insertInterval('uo-b', 'uncertain', 20_000, null, 20_400);
    insertInterval('uo-c', 'active', 10_500, null, 11_500);
    runMigrations(app, allMigrations);
    // One offset (10000): a [0,400], b [10000,10400], c [500,1500] -> union 1900, aggregate 1900
    const u = unionRuntimeMs(app, 'project', 'project:uo', 20_000);
    expect(u.unionMs).toBeCloseTo(1_800, -1);
    expect(u.aggregateMs).toBeCloseTo(1_800, -1);
  });

  it('fresh handle holds an ambiguous >5s comparable delta in both uptime orderings', () => {
    const setup = (wallMs: number) => {
      app.close();
      app = openDatabase({ path: ':memory:' });
      runMigrations(app, allMigrations);
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('wj-a', 's', 'admit', 'k-wj-a', 'project:wj', 'active', 10000, NULL, 10000, 1, 0, 0, '2026-12-30T00:00:00.000Z')",
        )
        .run();
      app
        .statement(
          'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms) VALUES (?, ?, NULL, 0)',
        )
        .run('wj-a', 10_000);
      app
        .statement(
          'UPDATE capacity_elapsed_clock SET elapsed_ms = 100, perf_ms = ?, wall_ms = ? WHERE id = 1',
        )
        .run(Date.now() - 60_000, wallMs);
    };
    for (const wallMs of [100, 100_000]) {
      setup(wallMs);
      const u = unionRuntimeMs(app, 'project', 'project:wj', 10_300);
      expect(u.unionMs).toBeLessThanOrEqual(5_200);
      expect(u.unionMs).toBeGreaterThanOrEqual(100);
    }
  });

  it('production shared clock keeps segment endpoints in shared coordinates across pause/resume/close (no elapsedMs)', () => {
    app.statement('DELETE FROM capacity_elapsed_clock').run();
    app
      .statement(
        'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms) VALUES (1, 0, 0, 100000000000)',
      )
      .run();
    admitCapacity(
      app,
      {
        projectKey: 'project:sc',
        schedulerId: 's',
        invocationId: 'sc-a',
        idempotencyKey: 'k-sc-a',
      },
      { now: () => new Date(1_000) },
    );
    pauseCapacityInterval(app, 'sc-a', { now: () => new Date(2_000) });
    expect(resumeCapacityInterval(app, 'sc-a', { now: () => new Date(10_000) })).toMatchObject({
      resumed: true,
    });
    closeCapacityInterval(app, 'sc-a', { now: () => new Date(11_000) });
    const segs = app
      .statement<{ start_elapsed_ms: number; end_elapsed_ms: number | null }>(
        "SELECT start_elapsed_ms, end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'sc-a' ORDER BY id",
      )
      .all();
    expect(segs).toHaveLength(2);
    for (const s of segs) {
      expect(s.end_elapsed_ms).not.toBeNull();
      expect(s.end_elapsed_ms!).toBeGreaterThanOrEqual(s.start_elapsed_ms);
    }
    expect(segs[1]!.start_elapsed_ms).toBeGreaterThanOrEqual(segs[0]!.end_elapsed_ms! - 1);
    const u = unionRuntimeMs(app, 'project', 'project:sc', 11_000);
    expect(u.unionMs).toBeGreaterThanOrEqual(0);
    expect(u.aggregateMs).toBe(u.unionMs);
  });

  it('open-only upgrade: live limit pauses production checkpoint at confirmed duration and blocks new admission', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('ol-d', 's', 'admit', 'k-ol-d', 'project:ol', 'active', 10000, NULL, 12500, 424242, 2500, 2500, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement('INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)')
      .run('ol-d', 10_000, null);
    runMigrations(app, allMigrations);
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:ol', runtimeMs: 2_500 },
      { now: () => new Date(12_000) },
    );
    expect(getCapacityStatus(app, { projectKey: 'project:ol' }).unionMs).toBeGreaterThanOrEqual(
      2_500,
    );
    expect(checkpointCapacityInterval(app, 'ol-d', { now: () => new Date(12_600) })).toMatchObject({
      paused: true,
    });
    const seg = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'ol-d'",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBeGreaterThanOrEqual(2_500);
    expect(
      admitCapacity(
        app,
        {
          projectKey: 'project:ol',
          schedulerId: 's',
          invocationId: 'ol-new',
          idempotencyKey: 'k-ol-new',
        },
        { now: () => new Date(12_700) },
      ),
    ).toMatchObject({ admitted: false, reason: 'runtime_limit' });
  });

  it('fresh-handle ambiguous delta is held durably, never adopted as elapsed', () => {
    const fresh = (deltaMs: number) => {
      const db = openDatabase({ path: ':memory:' });
      runMigrations(db, allMigrations);
      db.statement('DELETE FROM capacity_elapsed_clock').run();
      db.statement(
        'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms) VALUES (1, 0, 0, ?)',
      ).run(productionElapsedMs() - deltaMs);
      const read = advanceSharedElapsedClock(db, {});
      const gap = db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms;
      return { db, read, gap };
    };
    const jitter = fresh(600);
    expect(jitter.read).toBeGreaterThanOrEqual(500);
    expect(jitter.gap).toBe(0);
    jitter.db.close();
    const large = fresh(4_000);
    expect(large.read).toBe(0);
    expect(large.gap).toBeGreaterThanOrEqual(3_800);
    // No monotonic evidence on the detecting handle: reconcile charges nothing.
    expect(reconcileUnverifiedGap(large.db)).toBe(0);
    expect(
      large.db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBeGreaterThanOrEqual(3_800);
    large.db.close();
  });

  it('reconcile on a fresh handle without a prior sample keeps the hold', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 500, 0, ?, 10000)',
    ).run(productionElapsedMs());
    expect(reconcileUnverifiedGap(db)).toBe(500);
    expect(
      db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBe(10_000);
    db.close();
  });

  it('checkpoint forcing pause on a migrated claim uses the split path', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const ins = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) =>
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:cp', ?, ?, ?, ?, 1, ?, NULL, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, end === null ? 0 : end - start);
    ins('cp-d', 'active', 0, null, 2500);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('cp-d', 0);
    ins('cp-e', 'uncertain', 20000, null, 20400);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('cp-e', 20000);
    runMigrations(app, allMigrations);
    setCapacityLimit(app, { scopeType: 'project', scopeKey: 'project:cp', runtimeMs: 2000 });
    const res = checkpointCapacityInterval(app, 'cp-d', { elapsedMs: () => 3_100 });
    expect(res.paused).toBe(true);
    const ends = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'cp-d' ORDER BY id",
      )
      .all()
      .map((r) => r.end_elapsed_ms);
    expect(ends).toEqual([2_500, 20_400]);
  });

  it('union skips a zero-duration confirmed span on a migrated claim', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const ins = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) =>
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:zero', ?, ?, ?, ?, 1, ?, NULL, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, end === null ? 0 : end - start);
    ins('z-d', 'active', 0, null, 0);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('z-d', 0);
    ins('z-e', 'uncertain', 20000, null, 20400);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('z-e', 20000);
    runMigrations(app, allMigrations);
    expect(unionRuntimeMs(app, 'project', 'project:zero', 20_000).unionMs).toBe(400);
  });

  it('invalid owner write does not commit a gap adoption', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 0, 0, ?, 0)',
    ).run(productionElapsedMs() - 60_000);
    expect(advanceSharedElapsedClock(db, {})).toBe(0);
    expect(() => checkpointCapacityInterval(db, 'no-such', { now: () => new Date(1) })).toThrow();
    const row = db
      .statement<{ unverified_gap_ms: number; elapsed_ms: number }>(
        'SELECT unverified_gap_ms, elapsed_ms FROM capacity_elapsed_clock WHERE id = 1',
      )
      .get()!;
    expect(row.elapsed_ms).toBe(0);
    expect(row.unverified_gap_ms).toBeGreaterThanOrEqual(59_800);
    db.close();
  });

  it('checkpoint split survives restart without merging the idle gap', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    const ins = (
      id: string,
      state: string,
      start: number,
      end: number | null,
      checkpoint: number,
    ) =>
      app
        .statement(
          "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES (?, 's', 'admit', ?, 'project:rs2', ?, ?, ?, ?, 1, ?, NULL, '2026-12-30T00:00:00.000Z')",
        )
        .run(id, `k-${id}`, state, start, end, checkpoint, end === null ? 0 : end - start);
    ins('rs2-d', 'active', 0, null, 2500);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('rs2-d', 0);
    ins('rs2-e', 'uncertain', 20000, null, 20400);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('rs2-e', 20000);
    runMigrations(app, allMigrations);
    checkpointCapacityInterval(app, 'rs2-d', { elapsedMs: () => 3_100 });
    checkpointCapacityInterval(app, 'rs2-d', { elapsedMs: () => 21_000 });
    reconcileCapacityOnRestart(app, {
      now: () => new Date(30_000),
      isProcessAlive: () => false,
    });
    // 2500 confirmed + 600 continuation + 400 from rs2-e; the 17900 idle gap is excluded.
    expect(unionRuntimeMs(app, 'project', 'project:rs2', 30_000, () => 21_000).unionMs).toBe(3_500);
  });

  it('fresh handle with a pre-existing hold keeps it without a prior sample', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 42, 0, ?, 5000)',
    ).run(productionElapsedMs());
    // No claims are affected by this hold: it is historical and re-derived.
    expect(advanceSharedElapsedClock(db, {})).toBeGreaterThanOrEqual(42);
    expect(advanceSharedElapsedClock(db, {})).toBeLessThan(43);
    expect(
      db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBe(0);
    db.close();
  });

  it('fresh handle on a pre-existing hold with affected claims returns the baseline', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement(
      'INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at, project_key) VALUES (?, ?, ?, ?, ?, 0, 0, 1, 0, NULL, ?, ?)',
    ).run('fh-a', 's', 'admit', 'k-fh', 'active', '2026-12-30T00:00:00.000Z', 'proj:fh');
    db.statement(
      'INSERT INTO capacity_unverified_gap_claims (invocation_id, episode, gap_ms, detected_wall_ms, scope_type, scope_key) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('fh-a', 1, 9000, 1, 'project', 'proj:fh');
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 77, 0, ?, 9000)',
    ).run(productionElapsedMs());
    expect(advanceSharedElapsedClock(db, {})).toBe(77);
    expect(
      db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBe(9_000);
    db.close();
  });

  it('reconcile with no clock row returns 0', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    expect(reconcileUnverifiedGap(db)).toBe(0);
    db.close();
  });

  it('idle reopen with a hold and no affected claims advances post-boundary work', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 100, 0, ?, 10000)',
    ).run(productionElapsedMs() - 10_000);
    expect(advanceSharedElapsedClock(db, {})).toBeGreaterThan(10_000);
    const after = advanceSharedElapsedClock(db, {});
    expect(after).toBeGreaterThan(10_000);
    db.close();
  });

  it('a rolled-back hold detection is discarded by the next same-handle read', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms) VALUES (1, 0, 0, ?)',
    ).run(productionElapsedMs() - 10_000);
    expect(() =>
      withWriteTransaction(db, () => {
        // Seed an affected claim and detect the gap inside the outer write.
        db.statement(
          'INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at, project_key) VALUES (?, ?, ?, ?, ?, 0, 0, 1, 0, NULL, ?, ?)',
        ).run('rb-a', 's', 'admit', 'k-rb', 'active', '2026-12-30T00:00:00.000Z', 'proj:rb');
        advanceSharedElapsedClock(db, {});
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    // The interval row was rolled back too, so there are no affected claims;
    // the next read must re-derive from the restored stamp, not adopt the
    // rolled-back detecting sample. Gap detection is re-run on a fresh seed:
    db.statement(
      'INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at, project_key) VALUES (?, ?, ?, ?, ?, 0, 0, 1, 0, NULL, ?, ?)',
    ).run('rb-a', 's', 'admit', 'k-rb', 'active', '2026-12-30T00:00:00.000Z', 'proj:rb');
    expect(advanceSharedElapsedClock(db, {})).toBe(0);
    db.close();
  });

  it('standalone reconcile adopts monotonic elapsed only with pre-hold evidence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'capacity-ev-'));
    const path = join(dir, 'app.db');
    try {
      const h1 = openDatabase({ path });
      runMigrations(h1, allMigrations);
      advanceSharedElapsedClock(h1, {});
      const h2 = openDatabase({ path });
      h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
        productionElapsedMs() - 10_000,
      );
      advanceSharedElapsedClock(h2, {});
      const adopted = reconcileUnverifiedGap(h1, 'some-claim');
      expect(adopted).toBeLessThan(1_000);
      expect(
        h1
          .statement<{ unverified_gap_ms: number }>(
            'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
          )
          .get()!.unverified_gap_ms,
      ).toBe(0);
      h1.close();
      h2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gap snapshots attribute to each claim by its primary scope', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    const ins = (id: string, col: string, key: string) =>
      db
        .statement(
          `INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at, ${col}) VALUES (?, 's', 'admit', ?, 'active', 0, 0, 1, 0, NULL, '2026-12-30T00:00:00.000Z', ?)`,
        )
        .run(id, `k-${id}`, key);
    ins('sc-task', 'task_key', 'task:1');
    ins('sc-plan', 'plan_key', 'plan:1');
    ins('sc-parent', 'parent_key', 'parent:1');
    db.statement(
      "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('sc-none', 's', 'admit', 'k-sc-none', 'active', 0, 0, 1, 0, NULL, '2026-12-30T00:00:00.000Z')",
    ).run();
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms) VALUES (1, 0, 0, ?)',
    ).run(productionElapsedMs() - 10_000);
    advanceSharedElapsedClock(db, {});
    const rows = db
      .statement<{ invocation_id: string; scope_type: string }>(
        'SELECT invocation_id, scope_type FROM capacity_unverified_gap_claims ORDER BY invocation_id',
      )
      .all();
    expect(rows).toEqual([
      { invocation_id: 'sc-parent', scope_type: 'parent' },
      { invocation_id: 'sc-plan', scope_type: 'plan' },
      { invocation_id: 'sc-task', scope_type: 'task' },
    ]);
    db.close();
  });

  it('rollback of an outer transaction invalidates the cached clock sample', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms, unverified_gap_ms) VALUES (1, 1000, 0, ?, 0)',
    ).run(productionElapsedMs());
    expect(advanceSharedElapsedClock(db, {})).toBeGreaterThanOrEqual(1000);
    // Force a persisted regression simulating an outer rollback: the cached
    // sample must be discarded rather than re-persisted.
    db.statement('UPDATE capacity_elapsed_clock SET elapsed_ms = 0 WHERE id = 1').run();
    expect(advanceSharedElapsedClock(db, {})).toBeLessThan(1);
    db.close();
  });

  it('held gap survives repeated reads and is charged only with monotonic evidence', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement('DELETE FROM capacity_elapsed_clock').run();
    db.statement(
      'INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, state, started_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at, project_key) VALUES (?, ?, ?, ?, ?, 0, 0, 1, 0, NULL, ?, ?)',
    ).run('held-a', 's', 'admit', 'k-held', 'active', '2026-12-30T00:00:00.000Z', 'proj:held');
    db.statement(
      'INSERT INTO capacity_elapsed_clock (id, elapsed_ms, wall_ms, perf_ms) VALUES (1, 0, 0, ?)',
    ).run(productionElapsedMs() - 10_000);
    expect(advanceSharedElapsedClock(db, {})).toBe(0);
    expect(advanceSharedElapsedClock(db, {})).toBe(0);
    expect(advanceSharedElapsedClock(db, {})).toBe(0);
    expect(
      db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBeGreaterThanOrEqual(9_800);
    // The detecting handle has no pre-hold monotonic sample: nothing is charged.
    expect(reconcileUnverifiedGap(db)).toBe(0);
    expect(
      db
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBeGreaterThanOrEqual(9_800);
    db.close();
  });

  it('multi-segment v87-to-head upgrade preserves prior closed durations in elapsed_total_ms', () => {
    const v87 = allMigrations.filter((m) => m.version <= 88);
    app.close();
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, v87);
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('ms-a', 's', 'admit', 'k-ms-a', 'project:ms', 'active', 20000, NULL, 20400, 1, 0, 20000, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement('INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)')
      .run('ms-a', 10_000, 11_000);
    app
      .statement(
        'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, NULL)',
      )
      .run('ms-a', 20_000);
    runMigrations(app, allMigrations);
    const row = app
      .statement<{ elapsed_total_ms: number }>(
        "SELECT elapsed_total_ms FROM capacity_intervals WHERE invocation_id = 'ms-a'",
      )
      .get()!;
    expect(row.elapsed_total_ms).toBe(1_400);
    const open = app
      .statement<{ base_elapsed_total_ms: number }>(
        "SELECT base_elapsed_total_ms FROM capacity_segments WHERE invocation_id = 'ms-a' AND end_ms IS NULL",
      )
      .get()!;
    expect(open.base_elapsed_total_ms).toBe(1_000);
    closeCapacityInterval(app, 'ms-a', { now: () => new Date(20_400) });
    const closed = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'ms-a' AND end_ms IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get()!;
    // Resumed segment spans [10000, 10400] (400 ms of confirmed work);
    // elapsed_total_ms preserves the prior 1000 ms closed duration.
    expect(closed.end_elapsed_ms).toBeGreaterThanOrEqual(10_400);
    expect(closed.end_elapsed_ms).toBeLessThan(10_410);
    const resumed = app
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'ms-a' AND start_elapsed_ms = 10000",
      )
      .get()!;
    expect(resumed.end_elapsed_ms).toBe(closed.end_elapsed_ms);
  });

  it('checkpoint on a closed interval throws', () => {
    const a = admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'chk-1', idempotencyKey: 'k-chk-1' },
      at(1000),
    );
    expect(a.admitted).toBe(true);
    closeCapacityInterval(app, 'chk-1', at(2000));
    expect(() => checkpointCapacityInterval(app, 'chk-1', at(3000))).toThrow(CapacityError);
  });

  it('production resume holds when clock is unverified and another claim is open', () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 60_000 },
      at(0),
    );
    const a = admitCapacity(
      app,
      { ...scope, schedulerId: 's1', invocationId: 'res-1', idempotencyKey: 'k-res-1' },
      at(1000),
    );
    const b = admitCapacity(
      app,
      { ...scope, schedulerId: 's2', invocationId: 'res-2', idempotencyKey: 'k-res-2' },
      at(1000),
    );
    expect(a.admitted && b.admitted).toBe(true);
    pauseCapacityInterval(app, 'res-1', at(2000));
    app
      .statement('UPDATE capacity_elapsed_clock SET elapsed_ms = 2000, perf_ms = 1 WHERE id = 1')
      .run();
    const result = resumeCapacityInterval(app, 'res-1', { now: () => new Date(3000) });
    expect(result).toEqual({ resumed: false, reason: 'paused' });
  });

  it('shared-coordinate helpers cover null-segment, no-anchor and explicit-elapsed union paths', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, created_at) VALUES ('ns-a', 's', 'admit', 'k-ns-a', 'project:ns', 'active', 1000, NULL, 1000, 1, 0, 0, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    pauseCapacityInterval(app, 'ns-a', at(2_000));
    expect(
      app
        .statement<{ elapsed_checkpoint_ms: number }>(
          "SELECT elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'ns-a'",
        )
        .get()!.elapsed_checkpoint_ms,
    ).toBe(2_000);
    closeCapacityInterval(app, 'ns-a', at(3_000));
    admitCapacity(
      app,
      {
        projectKey: 'project:ns2',
        schedulerId: 's',
        invocationId: 'ns-b',
        idempotencyKey: 'k-ns-b',
      },
      at(0),
    );
    expect(
      unionRuntimeMs(app, 'project', 'project:ns2', 100, () => 50).unionMs,
    ).toBeGreaterThanOrEqual(0);
  });

  it('union falls back to wall duration for anchor-less legacy open segments', () => {
    app
      .statement(
        "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, created_at) VALUES ('la-a', 's', 'admit', 'k-la-a', 'project:la', 'active', 1000, NULL, 1500, 1, '2026-12-30T00:00:00.000Z')",
      )
      .run();
    app
      .statement('INSERT INTO capacity_segments (invocation_id, start_ms, end_ms) VALUES (?, ?, ?)')
      .run('la-a', 1000, null);
    expect(unionRuntimeMs(app, 'project', 'project:la', 2000)).toEqual({
      unionMs: 1000,
      aggregateMs: 1000,
    });
    expect(unionRuntimeMs(app, 'project', 'project:la', 1200)).toEqual({
      unionMs: 500,
      aggregateMs: 500,
    });
    pauseCapacityInterval(app, 'la-a', at(2_000));
    expect(
      app
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'la-a'",
        )
        .get()!.state,
    ).toBe('paused');
  });

  it('resume with no runtime policies succeeds and hasOpenClaims short-circuits', () => {
    admitCapacity(
      app,
      {
        projectKey: 'project:np2',
        schedulerId: 's',
        invocationId: 'np2-a',
        idempotencyKey: 'k-np2-a',
      },
      at(0),
    );
    pauseCapacityInterval(app, 'np2-a', at(1_000));
    expect(resumeCapacityInterval(app, 'np2-a', at(2_000))).toMatchObject({ resumed: true });
  });
});
