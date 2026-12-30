import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  CapacityError,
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
  setCapacityLimit,
  unionRuntimeMs,
} from '../../src/server/operations/capacity.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());

const at = (ms: number) => ({ now: () => new Date(ms) });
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
      unionMs: 3_000,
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
      { scopeType: 'project', scopeKey: 'project:9', runtimeMs: 100 },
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
    expect(() => closeCapacityInterval(app, 'u', at(2))).toThrow(CapacityError);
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
});
