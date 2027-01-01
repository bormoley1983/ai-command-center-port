import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  clearQueue,
  CoordinatorActionError,
  recheckRun,
  removeQueueItems,
  stopRun,
} from '../../src/server/operations/coordinator-actions.js';

let app: AppDatabase;
const NOW = new Date('2026-12-29T10:00:00.000Z');

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app
    .statement(
      "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', '/tmp/fixture', 0, '2026-12-29T00:00:00.000Z', 1)",
    )
    .run();
});
afterEach(() => app.close());

function seedRun(state = 'executing'): number {
  const cardId = app
    .statement(
      "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1, 'default', 'feature', '', 'open', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
    )
    .run().lastInsertRowid as number;
  return app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, 1, 'goal', ?, 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
    )
    .run(cardId, state).lastInsertRowid as number;
}
function seedReservation(runId: number, ownerPid: number | null): number {
  return app
    .statement(
      "INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at, owner_pid) VALUES (1, ?, '/tmp/fixture', 'held', '2026-12-29T00:00:00.000Z', ?)",
    )
    .run(runId, ownerPid).lastInsertRowid as number;
}
function seedWaiting(runId: number | null, schedulerId = 'sched'): number {
  app
    .statement(
      "INSERT INTO scheduler_budget_accounts (scope, limit_amount, created_at) VALUES ('acct', 100, '2026-12-29T00:00:00.000Z') ON CONFLICT(scope) DO NOTHING",
    )
    .run();
  return app
    .statement(
      "INSERT INTO scheduler_budget_ledger (account_id, scheduler_id, run_id, kind, amount, state, idempotency_key, created_at, updated_at) VALUES (1, ?, ?, 'waiting', 2, 'waiting', ?, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
    )
    .run(schedulerId, runId, `k-${schedulerId}-${Math.random()}`).lastInsertRowid as number;
}
const resState = (id: number): string =>
  app.statement<{ state: string }>('SELECT state FROM reservations WHERE id = ?').get(id)!.state;
const runState = (id: number): string =>
  app.statement<{ state: string }>('SELECT state FROM runs WHERE id = ?').get(id)!.state;

describe('stopRun revalidates against current worker', () => {
  it('stops the current reservation and leaves the run non-terminal until proof', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, 111);
    const out = stopRun(app, runId, {
      expectedReservationId: resId,
      expectedOwnerPid: 111,
      now: () => NOW,
    });
    expect(out).toMatchObject({ outcome: 'stopping', reservationId: resId });
    expect(resState(resId)).toBe('stopping');
    expect(runState(runId)).toBe('executing');
  });
  it('refuses a stale reservation id without mutating the replacement worker', () => {
    const runId = seedRun();
    const oldId = seedReservation(runId, 111);
    app.statement("UPDATE reservations SET state='released' WHERE id=?").run(oldId);
    const newId = seedReservation(runId, 222);
    expect(() =>
      stopRun(app, runId, { expectedReservationId: oldId, expectedOwnerPid: 111, now: () => NOW }),
    ).toThrowError(CoordinatorActionError);
    expect(resState(newId)).toBe('held');
  });
  it('refuses a stale owner pid', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, 222);
    expect(() => stopRun(app, runId, { expectedOwnerPid: 111, now: () => NOW })).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
    expect(resState(resId)).toBe('held');
  });
});

describe('recheckRun terminates only on proven dead owner', () => {
  it('releases and cancels when the current owner is dead', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, 999);
    stopRun(app, runId, { now: () => NOW });
    const out = recheckRun(app, runId, { now: () => NOW, isProcessAlive: () => false });
    expect(out).toMatchObject({ outcome: 'terminated', reservationId: resId });
    expect(resState(resId)).toBe('released');
    expect(runState(runId)).toBe('cancelled');
  });
  it('keeps reservation when owner still alive (interrupted termination recovers)', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, 111);
    stopRun(app, runId, { now: () => NOW });
    expect(recheckRun(app, runId, { now: () => NOW, isProcessAlive: () => true })).toMatchObject({
      outcome: 'still-running',
    });
    expect(resState(resId)).toBe('stopping');
    expect(runState(runId)).toBe('executing');
  });
  it('reports no active worker and refuses stale identity', () => {
    const runId = seedRun();
    expect(recheckRun(app, runId, { now: () => NOW })).toMatchObject({
      outcome: 'no-active-worker',
    });
    const resId = seedReservation(runId, 111);
    expect(() =>
      recheckRun(app, runId, { expectedReservationId: resId + 9, now: () => NOW }),
    ).toThrowError(expect.objectContaining({ statusCode: 409 }));
  });
});

describe('queue removal / clear report per-item outcomes', () => {
  it('removes only waiting items, skipping active and missing', () => {
    const waiting = seedWaiting(1);
    const active = seedWaiting(2);
    app.statement("UPDATE scheduler_budget_ledger SET state='active' WHERE id=?").run(active);
    const out = removeQueueItems(app, [waiting, active, 9999], { now: () => NOW });
    expect(out.items).toEqual([
      { ledgerId: waiting, outcome: 'removed' },
      { ledgerId: active, outcome: 'skipped', reason: 'not-waiting' },
      { ledgerId: 9999, outcome: 'skipped', reason: 'not-found' },
    ]);
    expect(
      app
        .statement<{ state: string }>('SELECT state FROM scheduler_budget_ledger WHERE id=?')
        .get(waiting),
    ).toMatchObject({ state: 'released' });
  });
  it('clear removes every waiting item and reports count', () => {
    const a = seedWaiting(1);
    const b = seedWaiting(2);
    const out = clearQueue(app, { now: () => NOW });
    expect(out).toMatchObject({
      removedCount: 2,
      items: [
        { ledgerId: a, outcome: 'removed' },
        { ledgerId: b, outcome: 'removed' },
      ],
    });
    expect(clearQueue(app, { now: () => NOW })).toMatchObject({ removedCount: 0, items: [] });
  });
});

describe('extra revalidation branches', () => {
  it('stop without held reservation and matching owner pid', () => {
    const runId = seedRun();
    expect(() => stopRun(app, runId, { now: () => NOW })).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
    const resId = seedReservation(runId, 111);
    expect(
      stopRun(app, runId, { expectedReservationId: resId, expectedOwnerPid: 111, now: () => NOW }),
    ).toMatchObject({ ownerPid: 111 });
  });
  it('recheck terminates unknown owner and accepts matching identity', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, null);
    expect(
      recheckRun(app, runId, {
        expectedReservationId: resId,
        expectedOwnerPid: undefined,
        now: () => NOW,
      }),
    ).toMatchObject({ outcome: 'terminated' });
    expect(resState(resId)).toBe('released');
  });
  it('recheck with matching owner pid and alive owner keeps running', () => {
    const runId = seedRun();
    seedReservation(runId, 111);
    expect(
      recheckRun(app, runId, { expectedOwnerPid: 111, now: () => NOW, isProcessAlive: () => true }),
    ).toMatchObject({ outcome: 'still-running' });
  });
});

describe('default clocks and owner-pid mismatch', () => {
  it('uses default now and covers owner pid mismatch in recheck', () => {
    const runId = seedRun();
    const resId = seedReservation(runId, 111);
    expect(stopRun(app, runId)).toMatchObject({ reservationId: resId });
    expect(() => recheckRun(app, runId, { expectedOwnerPid: 999 })).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
    const w = seedWaiting(runId);
    expect(removeQueueItems(app, [w]).removedCount).toBe(1);
    seedWaiting(runId);
    expect(clearQueue(app).removedCount).toBe(1);
  });
});
