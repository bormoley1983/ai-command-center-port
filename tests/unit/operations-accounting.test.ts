import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  AccountingError,
  claimBudget,
  countedUsage,
  createBudgetAccount,
  getBudgetAccount,
  listLedger,
  reconcileBudgetAccountingOnRestart,
  releaseBudget,
  settleBudget,
} from '../../src/server/operations/accounting.js';
import { acquireResources } from '../../src/server/workspace/reservations.js';
import { buildActiveRunsView } from '../../src/server/operations/active-runs.js';
import {
  acquireReservation,
  reconcileStaleReservations,
} from '../../src/server/workspace/reservations.js';

let app: AppDatabase;
let projectId: number;
let runId: number;
const NOW = { now: () => new Date('2026-12-29T08:00:00.000Z') };

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture','/tmp/fixture',0,'2026-12-06T00:00:00.000Z',1)",
      )
      .run().lastInsertRowid,
  );
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  runId = Number(
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'goal', 'executing', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(cardId, projectId).lastInsertRowid,
  );
});
afterEach(() => app.close());

describe('durable shared budget accounting (S5)', () => {
  it('two independent schedulers respect one shared limit; excess waits durably', () => {
    createBudgetAccount(app, { scope: 'global', limitAmount: 10 }, NOW);
    const a = claimBudget(
      app,
      { scope: 'global', schedulerId: 'sched-a', runId, amount: 6, idempotencyKey: 'k1' },
      { ...NOW, pid: 111 },
    );
    const b = claimBudget(
      app,
      { scope: 'global', schedulerId: 'sched-b', runId, amount: 5, idempotencyKey: 'k2' },
      { ...NOW, pid: 222 },
    );
    expect(a.state).toBe('active');
    expect(b.state).toBe('waiting');
    expect(countedUsage(app, a.accountId)).toBe(6);
    const view = buildActiveRunsView(app, { now: NOW.now, isProcessAlive: () => true });
    expect(view.waiting).toMatchObject([{ schedulerId: 'sched-b', queuePosition: 1, amount: 5 }]);
  });

  it('idempotent replay returns original claim (no duplicate child)', () => {
    createBudgetAccount(app, { scope: 'global', limitAmount: 10 }, NOW);
    const first = claimBudget(
      app,
      { scope: 'global', schedulerId: 'sched-a', runId, amount: 3, idempotencyKey: 'dup' },
      { ...NOW, pid: 111 },
    );
    const again = claimBudget(
      app,
      { scope: 'global', schedulerId: 'sched-a', runId, amount: 3, idempotencyKey: 'dup' },
      { ...NOW, pid: 111 },
    );
    expect(again.id).toBe(first.id);
    expect(countedUsage(app, first.accountId)).toBe(3);
  });

  it('retries count against the same limit; release/settle free budget', () => {
    createBudgetAccount(app, { scope: 'global', limitAmount: 10 }, NOW);
    const r = claimBudget(
      app,
      { scope: 'global', schedulerId: 'a', runId, amount: 4, idempotencyKey: 'r1' },
      { ...NOW, pid: 1 },
    );
    const retry = claimBudget(
      app,
      { scope: 'global', schedulerId: 'a', runId, amount: 7, idempotencyKey: 'r2', kind: 'retry' },
      { ...NOW, pid: 1 },
    );
    expect(retry.state).toBe('waiting'); // 4+7 > 10
    expect(settleBudget(app, 'r1', NOW).state).toBe('settled');
    expect(countedUsage(app, r.accountId)).toBe(0);
    expect(releaseBudget(app, 'r2', NOW).state).toBe('released'); // waiting can be withdrawn
    expect(() => settleBudget(app, 'r2', NOW)).toThrow(AccountingError); // released cannot settle
  });

  it('restart with unknown/dead owner: budget stays counted, becomes uncertain, recovery reachable', () => {
    createBudgetAccount(app, { scope: 'global', limitAmount: 10 }, NOW);
    claimBudget(
      app,
      { scope: 'global', schedulerId: 'a', runId, amount: 4, idempotencyKey: 'u1' },
      { ...NOW, pid: 424242 },
    );
    // Simulate a pre-v9/unknown owner row.
    app
      .statement('UPDATE scheduler_budget_ledger SET owner_pid = NULL WHERE idempotency_key = ?')
      .run('u1');
    expect(
      reconcileBudgetAccountingOnRestart(app, { ...NOW, isProcessAlive: () => false }),
    ).toEqual({ uncertain: 1 });
    const account = getBudgetAccount(app, 'global');
    expect(countedUsage(app, account.id)).toBe(4); // still counted
    const view = buildActiveRunsView(app, { now: NOW.now, isProcessAlive: () => false });
    expect(view.recovery.some((r) => r.runId === runId)).toBe(true);
    expect(view.active[0]?.countedBudget).toBe(4);
  });

  it('restart with unknown owner leaves workspace reservation held and recovery reachable', () => {
    const res = acquireReservation(app, { projectId, runId }, { ...NOW, pid: 999 });
    app.statement('UPDATE reservations SET owner_pid = NULL WHERE id = ?').run(res.id);
    expect(reconcileStaleReservations(app, { isProcessAlive: () => false })).toEqual({
      reservations: 0,
      resources: 0,
    });
    const view = buildActiveRunsView(app, { now: NOW.now, isProcessAlive: () => false });
    expect(view.active[0]).toMatchObject({ reservationState: 'held', ownerCertainty: 'unknown' });
    expect(view.recovery).toContainEqual(
      expect.objectContaining({ reservationId: res.id, recoveryReachable: true }),
    );
  });

  it('covers duplicate account, validation, alive-owner restart and ledger listing', () => {
    const account = createBudgetAccount(app, { scope: 'global', limitAmount: 5 }, NOW);
    expect(createBudgetAccount(app, { scope: 'global', limitAmount: 5 }, NOW).id).toBe(account.id);
    expect(() =>
      claimBudget(app, { scope: 'global', schedulerId: ' ', amount: 1, idempotencyKey: 'k' }),
    ).toThrow(AccountingError);
    expect(() =>
      claimBudget(app, { scope: 'global', schedulerId: 'a', amount: 1.5, idempotencyKey: 'k' }),
    ).toThrow(AccountingError);
    claimBudget(
      app,
      { scope: 'global', schedulerId: 'a', amount: 2, idempotencyKey: 'alive' },
      { ...NOW, pid: 42 },
    );
    expect(reconcileBudgetAccountingOnRestart(app, { ...NOW, isProcessAlive: () => true })).toEqual(
      { uncertain: 0 },
    );
    expect(listLedger(app, account.id).map((e) => e.idempotencyKey)).toEqual(['alive']);
    expect(() => settleBudget(app, 'missing')).toThrow(AccountingError);
  });

  it('active view: terminal runs excluded, stale flag, resources and unresolved operation recovery', () => {
    const res = acquireReservation(app, { projectId, runId }, { ...NOW, pid: 1 });
    acquireResources(app, { reservationId: res.id, names: ['verify'] }, NOW);
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'done', 'accepted', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(runId, projectId);
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence) VALUES ('op-1', 'file_apply', ?, ?, 'started', '2026-12-06T00:00:00.000Z', 'x')",
      )
      .run(runId, projectId);
    app
      .statement(
        "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-1', 'src/a.ts', 'uncertain')",
      )
      .run();
    const view = buildActiveRunsView(app, {
      now: () => new Date('2026-12-29T09:00:00.000Z'),
      isProcessAlive: () => true,
    });
    expect(view.active).toHaveLength(1);
    expect(view.active[0]).toMatchObject({
      resources: ['verify'],
      stale: true,
      ownerCertainty: 'known-alive',
    });
    expect(view.recovery).toContainEqual(expect.objectContaining({ operationId: 'op-1' }));
    expect(buildActiveRunsView(app, { projectId: 999 })).toEqual(
      expect.objectContaining({ active: [], waiting: [], recovery: [] }),
    );
  });

  it('active view: dead owner certainty and queue position for a waiting run', () => {
    createBudgetAccount(app, { scope: 'global', limitAmount: 2 }, NOW);
    claimBudget(
      app,
      { scope: 'global', schedulerId: 'a', runId, amount: 3, idempotencyKey: 'q1' },
      { ...NOW, pid: 1 },
    );
    acquireReservation(app, { projectId, runId }, { ...NOW, pid: 424242 });
    const view = buildActiveRunsView(app, { now: NOW.now, isProcessAlive: () => false });
    expect(view.active[0]).toMatchObject({
      ownerCertainty: 'known-dead',
      queuePosition: 1,
      countedBudget: 0,
    });
    expect(view.recovery).toContainEqual(expect.objectContaining({ ownerCertainty: 'known-dead' }));
  });

  it('validates inputs and unknown accounts', () => {
    expect(() => createBudgetAccount(app, { scope: ' ', limitAmount: 1 })).toThrow(AccountingError);
    expect(() => createBudgetAccount(app, { scope: 'x', limitAmount: 0 })).toThrow(AccountingError);
    expect(() =>
      claimBudget(app, { scope: 'missing', schedulerId: 'a', amount: 1, idempotencyKey: 'k' }),
    ).toThrow(AccountingError);
    expect(() => getBudgetAccount(app, 'missing')).toThrow(AccountingError);
    createBudgetAccount(app, { scope: 'global', limitAmount: 5 }, NOW);
    expect(() => createBudgetAccount(app, { scope: 'global', limitAmount: 6 }, NOW)).toThrow(
      AccountingError,
    );
    expect(() => releaseBudget(app, 'nope')).toThrow(AccountingError);
  });
});
