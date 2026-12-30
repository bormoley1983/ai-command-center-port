import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  admitCapacity,
  advanceSharedElapsedClock,
  checkpointCapacityInterval,
  closeCapacityInterval,
  getCapacityStatus,
  productionElapsedMs,
  recordCapacityWait,
  unionRuntimeMs,
  pauseCapacityInterval,
  reconcileCapacityOnRestart,
  resumeCapacityInterval,
} from '../../src/server/operations/capacity.js';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capacity-s5-'));
  path = join(dir, 'app.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const at = (ms: number) => ({ now: () => new Date(ms), elapsedMs: () => ms });
const scope = {
  projectKey: 'project:1',
  taskKey: 'task:1',
  planKey: 'plan:1',
  parentKey: 'parent:1',
};

describe('capacity across independent file-backed connections', () => {
  it('two schedulers contend for last slot; interrupted claim holds after reopen', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:1', 2, NULL, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    const h2 = openDatabase({ path });
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'a', idempotencyKey: 'k-a' },
        { now: () => new Date(0), pid: 111 },
      ).admitted,
    ).toBe(true);
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'b', idempotencyKey: 'k-b' },
        { now: () => new Date(0), pid: 222 },
      ).admitted,
    ).toBe(true);
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'c', idempotencyKey: 'k-c' },
        at(1),
      ),
    ).toMatchObject({ admitted: false, reason: 'concurrency' });
    const waitId = recordCapacityWait(
      h2,
      { ...scope, schedulerId: 's2', invocationId: 'c', idempotencyKey: 'k-wait-c' },
      at(1),
    );
    expect(waitId).toBeGreaterThan(0);
    h1.close();
    const h3 = openDatabase({ path });
    expect(
      reconcileCapacityOnRestart(h3, { now: () => new Date(2), isProcessAlive: () => false }),
    ).toEqual({ uncertain: 2 });
    expect(
      admitCapacity(
        h3,
        { ...scope, schedulerId: 's3', invocationId: 'd', idempotencyKey: 'k-d' },
        at(3),
      ),
    ).toMatchObject({ admitted: false, reason: 'uncertain_ownership' });
    const waits = h3
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM capacity_waits WHERE idempotency_key = 'k-wait-c'",
      )
      .get()!;
    expect(waits.n).toBe(1);
    h2.close();
    h3.close();
  });

  it('three concurrent processes contend for two slots; exactly two admitted', async () => {
    const worker = fileURLToPath(new URL('./capacity-worker.ts', import.meta.url));
    const runs = ['w1', 'w2', 'w3'].map(
      (inv) =>
        new Promise<{ inv: string; result: unknown }>((resolve, reject) => {
          const out = join(dir, `${inv}.json`);
          const child = spawn(process.execPath, ['--import', 'tsx', worker, path, inv, out], {
            cwd: process.cwd(),
            stdio: 'ignore',
          });
          child.on('exit', (code) => {
            if (code !== 0) {
              return reject(new Error(`worker ${inv} exited ${code}`));
            }
            resolve({ inv, result: JSON.parse(readFileSync(out, 'utf8')) as unknown });
          });
          child.on('error', reject);
        }),
    );
    const results = await Promise.all(runs);
    expect(
      results.filter((r) => (r.result as { admitted?: boolean }).admitted === true),
    ).toHaveLength(2);
    const db = openDatabase({ path });
    expect(getCapacityStatus(db, { projectKey: 'project:conc' }).remaining.concurrency).toBe(0);
    db.close();
  });
  it('elapsed usage persists across reopen for checkpoint enforcement', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:el', NULL, 2000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      { projectKey: 'project:el', schedulerId: 's', invocationId: 'el', idempotencyKey: 'k-el' },
      { now: () => new Date(10_000), elapsedMs: () => 0 },
    );
    checkpointCapacityInterval(h1, 'el', { now: () => new Date(11_000), elapsedMs: () => 1_000 });
    h1.close();
    const h2 = openDatabase({ path });
    expect(
      checkpointCapacityInterval(h2, 'el', { now: () => new Date(4_000), elapsedMs: () => 2_500 }),
    ).toMatchObject({ paused: true });
    h2.close();
  });
  it('rollback checkpoint retains elapsed usage through reopen and reconciliation', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:rb', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      { projectKey: 'project:rb', schedulerId: 's', invocationId: 'rb', idempotencyKey: 'k-rb' },
      { now: () => new Date(10_000), pid: 424242, elapsedMs: () => 0 },
    );
    expect(
      checkpointCapacityInterval(h1, 'rb', { now: () => new Date(4_000), elapsedMs: () => 2_500 }),
    ).toMatchObject({ paused: false });
    h1.close();
    const h2 = openDatabase({ path });
    const rec = reconcileCapacityOnRestart(h2, {
      now: () => new Date(99_999),
      isProcessAlive: () => false,
    });
    expect(rec.uncertain).toBe(1);
    expect(unionRuntimeMs(h2, 'project', 'project:rb', 99_999)).toEqual({
      unionMs: 2_500,
      aggregateMs: 2_500,
    });
    expect(
      getCapacityStatus(h2, { projectKey: 'project:rb' }).pauses.some(
        (pp) => pp.reason === 'uncertain_ownership',
      ),
    ).toBe(true);
    h2.close();
  });
  it('two independent handles share the elapsed clock across a wall jump', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:shared', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      {
        projectKey: 'project:shared',
        schedulerId: 's1',
        invocationId: 'sh-a',
        idempotencyKey: 'k-sh-a',
      },
      { now: () => new Date(10_000) },
    );
    const h2 = openDatabase({ path });
    admitCapacity(
      h2,
      {
        projectKey: 'project:shared',
        schedulerId: 's2',
        invocationId: 'sh-b',
        idempotencyKey: 'k-sh-b',
      },
      { now: () => new Date(70_100) },
    );
    const u = unionRuntimeMs(h1, 'project', 'project:shared', 71_100);
    expect(u.unionMs).toBeLessThan(500);
    expect(u.aggregateMs).toBeLessThan(500);
    h1.close();
    h2.close();
  });
  it('fresh handle sees elapsed time advanced since the last write', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:delay', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      {
        projectKey: 'project:delay',
        schedulerId: 's1',
        invocationId: 'dl-a',
        idempotencyKey: 'k-dl-a',
      },
      { now: () => new Date(10_000) },
    );
    const start = Date.now();
    while (Date.now() - start < 300) {
      /* wait for real elapsed time */
    }
    const h2 = openDatabase({ path });
    expect(unionRuntimeMs(h2, 'project', 'project:delay', 10_300).unionMs).toBeGreaterThan(200);
    h1.close();
    h2.close();
  });
  it('first-touch handle on a nonzero clock is held instead of admitted blind', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:hold', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      {
        projectKey: 'project:hold',
        schedulerId: 's1',
        invocationId: 'hd-a',
        idempotencyKey: 'k-hd-a',
      },
      { now: () => new Date(10_000) },
    );
    checkpointCapacityInterval(h1, 'hd-a', { now: () => new Date(11_000) });
    const h2 = openDatabase({ path });
    const res = admitCapacity(
      h2,
      {
        projectKey: 'project:hold',
        schedulerId: 's2',
        invocationId: 'hd-b',
        idempotencyKey: 'k-hd-b',
      },
      { now: () => new Date(11_000) },
    );
    expect(res.admitted).toBe(false);
    if (!res.admitted) {
      expect(res.reason).toBe('paused');
    }
    h1.close();
    h2.close();
  });
  it('fresh handle admits into unrelated scope when only another project has an open claim', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:a', NULL, 5000, 1, '2026-12-30T00:00:00.000Z'), ('project', 'project:b', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      {
        projectKey: 'project:a',
        schedulerId: 's1',
        invocationId: 'sc-a',
        idempotencyKey: 'k-sc-a',
      },
      { now: () => new Date(10_000) },
    );
    const h2 = openDatabase({ path });
    expect(
      admitCapacity(
        h2,
        {
          projectKey: 'project:a',
          schedulerId: 's2',
          invocationId: 'sc-a2',
          idempotencyKey: 'k-sc-a2',
        },
        { now: () => new Date(11_000) },
      ).admitted,
    ).toBe(false);
    expect(
      admitCapacity(
        h2,
        {
          projectKey: 'project:b',
          schedulerId: 's2',
          invocationId: 'sc-b',
          idempotencyKey: 'k-sc-b',
        },
        { now: () => new Date(11_000) },
      ).admitted,
    ).toBe(true);
    h1.close();
    h2.close();
  });
  it('fresh handle resume is held while a scoped open claim exists', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:rh', NULL, 5000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    admitCapacity(
      h1,
      {
        projectKey: 'project:rh',
        schedulerId: 's1',
        invocationId: 'rh-a',
        idempotencyKey: 'k-rh-a',
      },
      { now: () => new Date(10_000) },
    );
    pauseCapacityInterval(h1, 'rh-a', { now: () => new Date(11_000) });
    const h2 = openDatabase({ path });
    // The paused row itself does not self-block: with no other open claims in
    // scope, a fresh handle re-anchors and resumes, excluding idle time.
    expect(resumeCapacityInterval(h2, 'rh-a', { now: () => new Date(12_000) }).resumed).toBe(true);
    h1.close();
    h2.close();
  });

  it('gap is attributed to claims open across it, charged only with monotonic evidence, and blocks admission', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    h1.statement(
      "INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:1', 5, 100000, 1, '2026-12-30T00:00:00.000Z')",
    ).run();
    // h1 primes the shared clock and admits a claim before any jump.
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'gap-a', idempotencyKey: 'k-gap-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    // h2 observes a 10s wall-epoch jump: hold, snapshotted to gap-a only.
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    expect(advanceSharedElapsedClock(h2, {})).toBeGreaterThanOrEqual(0);
    expect(
      h2
        .statement<{ unverified_gap_ms: number }>(
          'SELECT unverified_gap_ms FROM capacity_elapsed_clock WHERE id = 1',
        )
        .get()!.unverified_gap_ms,
    ).toBeGreaterThanOrEqual(9_800);
    expect(
      h2
        .statement<{ count: number }>(
          'SELECT COUNT(*) AS count FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
        )
        .get('gap-a')!.count,
    ).toBe(4); // one snapshot row per affected budget scope
    // A later admission into the held scope is blocked, not charged the gap.
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'gap-b', idempotencyKey: 'k-gap-b' },
        { now: () => new Date(1_000), pid: 998 },
      ),
    ).toMatchObject({ admitted: false, reason: 'paused' });
    // h1, primed before the jump, reconciles by monotonic delta only on close.
    closeCapacityInterval(h1, 'gap-a', { now: () => new Date(2_000) });
    const row = h1
      .statement<{ elapsed_total_ms: number }>(
        "SELECT elapsed_total_ms FROM capacity_intervals WHERE invocation_id = 'gap-a'",
      )
      .get()!;
    expect(row.elapsed_total_ms).toBeLessThan(1_000);
    expect(
      h1
        .statement<{ count: number }>(
          'SELECT COUNT(*) AS count FROM capacity_unverified_gap_claims WHERE invocation_id = ? AND resolved_at_ms IS NULL',
        )
        .get('gap-a')!.count,
    ).toBe(0);
    h1.close();
    h2.close();
  });

  it('pause across a gap keeps the segment open and settles at the frozen boundary', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'pb-a', idempotencyKey: 'k-pb-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    const confirmed = h1
      .statement<{ elapsed_total_ms: number }>(
        "SELECT elapsed_total_ms FROM capacity_intervals WHERE invocation_id = 'pb-a'",
      )
      .get()!.elapsed_total_ms;
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    pauseCapacityInterval(h2, 'pb-a', { now: () => new Date(200) });
    expect(
      h2
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'pb-a'",
        )
        .get()?.state,
    ).toBe('uncertain');
    expect(
      h2
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM capacity_segments WHERE invocation_id = 'pb-a' AND end_ms IS NULL",
        )
        .get()!.n,
    ).toBe(1);
    closeCapacityInterval(h1, 'pb-a', { now: () => new Date(9_999) });
    const closed = h1
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'pb-a'",
      )
      .get()!;
    expect(closed.state).toBe('closed');
    expect(closed.elapsed_total_ms).toBeGreaterThanOrEqual(confirmed);
    expect(closed.elapsed_total_ms).toBeLessThanOrEqual(confirmed + 1_000);
    const seg = h1
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'pb-a' AND end_ms IS NOT NULL ORDER BY end_ms DESC LIMIT 1",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBe(closed.elapsed_checkpoint_ms);
    expect(seg.end_elapsed_ms).toBeGreaterThanOrEqual(closed.elapsed_total_ms);
    h1.close();
    h2.close();
  });

  it('restart-uncertain close requires termination evidence and keeps confirmed usage', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'ru-a', idempotencyKey: 'k-ru-a' },
        { now: () => new Date(0), pid: 99, elapsedMs: () => 0 },
      ).admitted,
    ).toBe(true);
    checkpointCapacityInterval(h1, 'ru-a', { now: () => new Date(1_000), elapsedMs: () => 1_000 });
    const preRestart = h1
      .statement<{ elapsed_total_ms: number; elapsed_checkpoint_ms: number | null }>(
        "SELECT elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'ru-a'",
      )
      .get()!;
    reconcileCapacityOnRestart(h1, { now: () => new Date(2_000), isProcessAlive: () => false });
    advanceSharedElapsedClock(h1, {});
    closeCapacityInterval(h1, 'ru-a', { now: () => new Date(60_000), isProcessAlive: () => false });
    const closed = h1
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'ru-a'",
      )
      .get()!;
    expect(closed).toMatchObject({
      state: 'closed',
      elapsed_total_ms: preRestart.elapsed_checkpoint_ms,
      elapsed_checkpoint_ms: preRestart.elapsed_checkpoint_ms,
    });
    const seg = h1
      .statement<{ end_elapsed_ms: number }>(
        "SELECT end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'ru-a' AND end_ms IS NOT NULL ORDER BY end_ms DESC LIMIT 1",
      )
      .get()!;
    expect(seg.end_elapsed_ms).toBe(preRestart.elapsed_checkpoint_ms);
    h1.close();
  });

  it('all pre-gap handles gone: restart termination evidence releases the budget', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'hg-a', idempotencyKey: 'k-hg-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    h1.close(); // last pre-gap handle gone before detection
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    advanceSharedElapsedClock(h2, {});
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'hg-b', idempotencyKey: 'k-hg-b' },
        { now: () => new Date(100), pid: 998 },
      ).admitted,
    ).toBe(false);
    closeCapacityInterval(h2, 'hg-a', { now: () => new Date(200) });
    expect(
      h2
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'hg-a'",
        )
        .get()?.state,
    ).toBe('uncertain');
    expect(() => closeCapacityInterval(h2, 'hg-a', { now: () => new Date(300) })).toThrow(
      'unresolved unverified gap',
    );
    reconcileCapacityOnRestart(h2, { now: () => new Date(400), isProcessAlive: () => false });
    closeCapacityInterval(h2, 'hg-a', { now: () => new Date(500) });
    expect(
      h2
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'hg-a'",
        )
        .get()?.state,
    ).toBe('closed');
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'hg-c', idempotencyKey: 'k-hg-c' },
        { now: () => new Date(600), pid: 997 },
      ).admitted,
    ).toBe(true);
    h2.close();
  });

  it('settlement charges confirmed monotonic progress established before the stop boundary', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    // Seed the clock at 1000ms confirmed elapsed, then prime this handle's
    // pre-gap monotonic sample so its cached elapsed tracks the clock.
    h1.statement(
      'UPDATE capacity_elapsed_clock SET elapsed_ms = 1000, perf_ms = ?, wall_ms = 0, unverified_gap_ms = 0 WHERE id = 1',
    ).run(productionElapsedMs());
    advanceSharedElapsedClock(h1, {});
    // Now hold a gap whose detection stamp postdates the pre-gap sample.
    h1.statement(
      'UPDATE capacity_elapsed_clock SET perf_ms = ?, unverified_gap_ms = ? WHERE id = 1',
    ).run(productionElapsedMs() + 5_000, 10_000);
    h1.statement(
      "INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, elapsed_total_ms, elapsed_anchor_mono_ms, elapsed_checkpoint_ms, pending_boundary_ms, pending_boundary_elapsed_ms, pending_boundary_shared_ms, pending_kind, pending_anchor_mono_ms, created_at) VALUES ('cg-seed', 's1', 'admit', 'k-cg-seed', 'project:1', 'uncertain', 0, 200, 200, 999, 1000, NULL, 1000, 200, 1000, 1000, 'gap', ?, '2026-12-30T00:00:00.000Z')",
    ).run(970);
    h1.statement(
      'INSERT INTO capacity_segments (invocation_id, start_ms, end_ms, start_elapsed_ms, base_elapsed_total_ms) VALUES (?, 0, NULL, 0, 0)',
    ).run('cg-seed');
    h1.statement(
      'INSERT INTO capacity_unverified_gap_claims (invocation_id, episode, gap_ms, detected_wall_ms, scope_type, scope_key, resolved_at_ms) VALUES (?, 1, 10000, 200, ?, ?, NULL)',
    ).run('cg-seed', 'project', 'project:1');
    closeCapacityInterval(h1, 'cg-seed', { now: () => new Date(300) });
    const closed = h1
      .statement<{ state: string; elapsed_total_ms: number; elapsed_checkpoint_ms: number }>(
        "SELECT state, elapsed_total_ms, elapsed_checkpoint_ms FROM capacity_intervals WHERE invocation_id = 'cg-seed'",
      )
      .get()!;
    expect(closed.state).toBe('closed');
    expect(closed.elapsed_total_ms).toBeGreaterThan(1_000);
    expect(closed.elapsed_total_ms).toBeLessThanOrEqual(1_500);
    expect(closed.elapsed_checkpoint_ms).toBe(closed.elapsed_total_ms);
    h1.close();
  });

  it('first-touch admission samples the clock first and is denied while a gap is held', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'ft-a', idempotencyKey: 'k-ft-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    // Fresh handle, no prior status read: admission itself must detect the
    // gap and be denied rather than admitted at the frozen baseline.
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    expect(
      admitCapacity(
        h2,
        { ...scope, schedulerId: 's2', invocationId: 'ft-b', idempotencyKey: 'k-ft-b' },
        { now: () => new Date(1_000), pid: 998 },
      ),
    ).toMatchObject({ admitted: false, reason: 'paused' });
    expect(
      h2
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM capacity_intervals WHERE invocation_id = 'ft-b'",
        )
        .get()!.n,
    ).toBe(0);
    h1.close();
    h2.close();
  });

  it('first-touch resume samples the clock first and stays paused during a hold', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'rs-a', idempotencyKey: 'k-rs-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'rs-other', idempotencyKey: 'k-rs-other' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    pauseCapacityInterval(h1, 'rs-a', { now: () => new Date(100) });
    // Fresh handle, no prior read: resume itself must detect the gap.
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    expect(resumeCapacityInterval(h2, 'rs-a', { now: () => new Date(200) })).toMatchObject({
      resumed: false,
      reason: 'paused',
    });
    expect(
      h2
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM capacity_segments WHERE invocation_id = 'rs-a' AND end_ms IS NULL",
        )
        .get()!.n,
    ).toBe(0);
    h1.close();
    h2.close();
  });

  it('fresh pause across a gap stays uncertain and settles with evidence', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'fp-a', idempotencyKey: 'k-fp-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    pauseCapacityInterval(h2, 'fp-a', { now: () => new Date(200) });
    expect(
      h2
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'fp-a'",
        )
        .get()?.state,
    ).toBe('uncertain');
    expect(() => closeCapacityInterval(h2, 'fp-a', { now: () => new Date(300) })).toThrow(
      'unresolved unverified gap',
    );
    closeCapacityInterval(h1, 'fp-a', { now: () => new Date(400) });
    expect(
      h1
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'fp-a'",
        )
        .get()?.state,
    ).toBe('closed');
    const seg = h1
      .statement<{ end_ms: number | null; end_elapsed_ms: number | null }>(
        "SELECT end_ms, end_elapsed_ms FROM capacity_segments WHERE invocation_id = 'fp-a' AND end_ms IS NOT NULL ORDER BY end_ms DESC LIMIT 1",
      )
      .get();
    expect(seg?.end_ms).not.toBeNull();
    expect(seg?.end_elapsed_ms).not.toBeNull();
    h1.close();
    h2.close();
  });

  it('fresh close after a gap stays uncertain until evidence settles it', () => {
    const h1 = openDatabase({ path });
    runMigrations(h1, allMigrations);
    advanceSharedElapsedClock(h1, {});
    expect(
      admitCapacity(
        h1,
        { ...scope, schedulerId: 's1', invocationId: 'fc-a', idempotencyKey: 'k-fc-a' },
        { now: () => new Date(0), pid: 999 },
      ).admitted,
    ).toBe(true);
    // Only the fresh handle remains after the gap; close must not finalize
    // at the frozen baseline or orphan the claim.
    const h2 = openDatabase({ path });
    h2.statement('UPDATE capacity_elapsed_clock SET perf_ms = ? WHERE id = 1').run(
      productionElapsedMs() - 10_000,
    );
    closeCapacityInterval(h2, 'fc-a', { now: () => new Date(2_000) });
    expect(
      h2
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'fc-a'",
        )
        .get()?.state,
    ).toBe('uncertain');
    expect(() => closeCapacityInterval(h2, 'fc-a', { now: () => new Date(3_000) })).toThrow(
      'unresolved unverified gap',
    );
    // The pre-gap handle reconciles and settles on close.
    closeCapacityInterval(h1, 'fc-a', { now: () => new Date(5_000) });
    expect(
      h1
        .statement<{ state: string }>(
          "SELECT state FROM capacity_intervals WHERE invocation_id = 'fc-a'",
        )
        .get()?.state,
    ).toBe('closed');
    h1.close();
    h2.close();
  });
});
