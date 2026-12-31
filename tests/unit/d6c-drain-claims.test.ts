import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  confirmShutdown,
  createDrainRequest,
  isDraining,
  reconcileDrain,
  releaseDrainGate,
} from '../../src/server/lifecycle/store.js';
import { claimPlanningIntent } from '../../src/server/launch/store.js';
import { transitionRun } from '../../src/server/runs/store.js';
import { claimRetrySchedule, scheduleRetry } from '../../src/server/review/retry-schedule.js';
import { AssistanceService } from '../../src/server/routing/assistance.js';

function removeDir(dir: string): void {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      removeDir(dir);
      return;
    } catch {
      // Windows SQLite handles release asynchronously; retry briefly.
    }
  }
}

function freshDb(): AppDatabase {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.prepare(
    "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'p', '/tmp/p', 0, '2026-01-01T00:00:00.000Z')",
  ).run();
  db.prepare(
    "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (1, 1, 't', 'backlog', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  ).run();
  return db;
}

function insertRun(db: AppDatabase, id: number, state: string): void {
  db.prepare(
    `INSERT INTO runs (id, card_id, project_id, goal, state, created_at, updated_at)
     VALUES (${String(id)}, 1, 1, 'g', '${state}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run();
}

describe('D6c drain: terminal run states', () => {
  it('accepted and rejected runs do not block a clean drain; a live run still 409s', () => {
    const db = freshDb();
    insertRun(db, 1, 'awaiting_acceptance');
    insertRun(db, 2, 'awaiting_plan_approval');
    const drain = createDrainRequest(db, {
      requestedBy: 'owner',
      reason: 'terminal states',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    // Live runs block.
    expect(() => reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:01.000Z'))).toThrow(
      /active runs/,
    );
    // Real lifecycle transitions into terminal states.
    const v1 = (db.prepare('SELECT state_version AS v FROM runs WHERE id=1').get() as { v: number })
      .v;
    transitionRun(db, 1, { to: 'accepted', expectedStateVersion: v1 }, { actor: 'owner' });
    const v2 = (db.prepare('SELECT state_version AS v FROM runs WHERE id=2').get() as { v: number })
      .v;
    transitionRun(db, 2, { to: 'rejected', expectedStateVersion: v2 }, { actor: 'owner' });
    expect(reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:02.000Z'))?.status).toBe(
      'reconciled',
    );
    expect(confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:03.000Z'))?.status).toBe(
      'confirmed',
    );
    db.close();
  });
});

describe('D6c drain: retry and assistance claim gates', () => {
  it('claimRetrySchedule is refused while draining, uncertain and reconciled', () => {
    const db = freshDb();
    const now = new Date('2026-01-01T00:00:00.000Z');
    insertRun(db, 1, 'cancelled');
    const schedule = scheduleRetry(
      db,
      {
        runId: 1,
        proposalId: 'p1',
        proposalDigest: 'd1',
        planRevisionId: 1,
        role: 'reviewer',
        attemptNumber: 1,
        phase: 'retry',
        routeAlias: 'reviewer',
        routeModel: 'model',
        routeClassification: 'cloud',
        operatorConfirmedLocal: false,
        settingsRevision: 3,
        nextAttemptAt: 0,
        windowStartAt: 0,
      },
      { actor: 'owner', now: () => now },
    );
    const drain = createDrainRequest(db, { requestedBy: 'owner', reason: 'retry gate', now });
    expect(() => claimRetrySchedule(db, schedule.id, { actor: 'owner' })).toThrow(/drain/i);
    // Settle the drain (no work) and confirm: gate stays closed.
    reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:01.000Z'));
    expect(() => claimRetrySchedule(db, schedule.id, { actor: 'owner' })).toThrow(/drain/i);
    confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:02.000Z'));
    expect(() => claimRetrySchedule(db, schedule.id, { actor: 'owner' })).toThrow(/drain/i);
    releaseDrainGate(db, drain.id, new Date('2026-01-01T00:00:03.000Z'));
    expect(claimRetrySchedule(db, schedule.id, { actor: 'owner' }).status).toBe('dispatched');
    db.close();
  });

  it('assistance claimDispatchAttempt returns not-due while the drain gate is closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-assistance-'));
    try {
      const db = freshDb();
      const service = new AssistanceService(
        join(dir, 'assistance.json'),
        { assistanceEnabled: true, reviewerRetryDelaysMs: [1000], reviewerFallbackAtMs: 5000 },
        () => isDraining(db),
      );
      service.recordOutage('ext-reviewer', Date.now());
      service.recordRetry('ext-reviewer');
      // Due retry, but the drain gate blocks the claim: no lease, no owner.
      const drain = createDrainRequest(db, {
        requestedBy: 'owner',
        reason: 'assistance gate',
        now: new Date('2026-01-01T00:00:00.000Z'),
      });
      void drain;
      expect(service.claimDispatchAttempt('h1', 'ext-reviewer', Date.now() + 4000)).toMatchObject({
        status: 'not-due',
      });
      db.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('D6c drain: concurrent claim versus confirmation on two connections', () => {
  it('confirmation from a second connection blocks claims; release reopens the gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-two-conn-'));
    const dbPath = join(dir, 'app.sqlite');
    try {
      const first = openDatabase({ path: dbPath });
      runMigrations(first, allMigrations);
      first
        .prepare(
          "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'p', '/tmp/p', 0, '2026-01-01T00:00:00.000Z')",
        )
        .run();
      first
        .prepare(
          "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (1, 1, 't', 'backlog', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run();
      insertRun(first, 1, 'awaiting_plan_approval');
      const drain = createDrainRequest(first, {
        requestedBy: 'owner',
        reason: 'two connections',
        now: new Date('2026-01-01T00:00:00.000Z'),
      });
      const second = openDatabase({ path: dbPath });
      // A claim from the second connection is refused while draining.
      expect(() => claimPlanningIntent(second, 42, { actor: 'owner' })).toThrow(/drain/i);
      // Settle the run on the second connection, reconcile on the first.
      const v = (
        second.prepare('SELECT state_version AS v FROM runs WHERE id=1').get() as { v: number }
      ).v;
      transitionRun(second, 1, { to: 'rejected', expectedStateVersion: v }, { actor: 'owner' });
      expect(reconcileDrain(first, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
        'reconciled',
      );
      // Work appearing between reconcile and confirm blocks confirmation.
      second
        .prepare(
          "INSERT INTO runs (id, card_id, project_id, goal, state, created_at, updated_at) VALUES (2, 1, 1, 'g2', 'planning', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run();
      expect(() => confirmShutdown(first, drain.id, new Date('2026-01-01T00:00:02.000Z'))).toThrow(
        /active runs/,
      );
      second.prepare("UPDATE runs SET state='cancelled' WHERE id=2").run();
      expect(confirmShutdown(first, drain.id, new Date('2026-01-01T00:00:03.000Z'))?.status).toBe(
        'confirmed',
      );
      // Gate stays closed after confirmation on both connections.
      expect(() => claimPlanningIntent(second, 42, { actor: 'owner' })).toThrow(/drain/i);
      expect(releaseDrainGate(second, drain.id, new Date('2026-01-01T00:00:04.000Z'))?.status).toBe(
        'released',
      );
      expect(claimPlanningIntent(second, 42, { actor: 'owner' })).toBeNull();
      first.close();
      second.close();
      // Give SQLite handles a moment to release on Windows.
      await new Promise((res) => setTimeout(res, 50));
    } finally {
      removeDir(dir);
    }
  });
});
