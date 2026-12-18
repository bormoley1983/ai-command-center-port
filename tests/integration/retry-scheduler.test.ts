/**
 * K1 (round-1 review remediation) — the LIFECYCLE-MANAGED production retry
 * scheduler. Before K1 the only production caller of the scheduler ran a
 * SINGLE pass at server startup; a review that failed after startup, a row
 * that became due shortly after startup, and every follow-up chained during
 * that startup pass waited for another restart.
 *
 * These tests exercise the production scheduler with an injectable clock +
 * a controllable wakeup (the scheduler's `tick`), on a FILE-BACKED database
 * that is CLOSED and REOPENED — verifying the persisted schedule survives the
 * restart AND the scheduler processes a not-yet-due row once its due time
 * passes (the slice-5 restart case called the helper on the same in-memory
 * handle and never verified persistence across a real restart).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import {
  getPendingRetrySchedule,
  getRetrySchedule,
  scheduleRetry,
} from '../../src/server/review/retry-schedule.js';
import { createRetryScheduler } from '../../src/server/review/retry-dispatch.js';
import { createAdvancableClock } from '../fixtures/advancable-clock.js';
import {
  LITELLM_KEY_ENV_NAME,
  loadProviderSettings,
  saveProviderSettings,
} from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId = 0;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };
const NOW_MS = DEPS.now().getTime();

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

/** Drive a run to `reviewing` with an assembled candidate; return its identity. */
function seedReviewingRun(): {
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
} {
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  run = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const proposal = submitRunProposal(
    app,
    run.id,
    { analysisResult: { summary: 'analysis' } },
    DEPS,
  ).proposal;
  runId = run.id;
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    planRevisionId: revision.id,
  };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'k1-scheduler-')));
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

describe('K1 — the lifecycle-managed production retry scheduler', () => {
  it('processes a NOT-YET-DUE row once its due time passes, persisted across a file-backed close/reopen', async () => {
    // The file-backed database: the schedule is seeded, the connection is
    // CLOSED (shutdown) and REOPENED (restart) — the persisted row must
    // survive the restart AND the scheduler must process it once due.
    const dbPath = join(sandboxRoot, 'k1-retry.db');

    // --- Phase 1: seed a reviewing run + a NOT-YET-DUE retry, then CLOSE. ---
    const seedDb = openDatabase({ path: dbPath });
    runMigrations(seedDb, allMigrations);
    {
      const seedProjectId = Number(
        seedDb
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'ws')).lastInsertRowid,
      );
      const seedCardId = Number(
        seedDb
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(seedProjectId).lastInsertRowid,
      );
      let run = createRun(
        seedDb,
        { cardId: seedCardId, projectId: seedProjectId, goal: 'feature' },
        DEPS,
      );
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(seedDb, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(seedDb, run.id, revision.revision, DEPS);
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const proposal = submitRunProposal(
        seedDb,
        run.id,
        { analysisResult: { summary: 'a' } },
        DEPS,
      ).proposal;
      const seededRunId = run.id;
      saveProviderSettings(
        seedDb,
        {
          endpoint: 'http://127.0.0.1:1',
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        0,
        DEPS,
      );
      const settingsRevision = loadProviderSettings(seedDb)!.revision;
      // The row is NOT yet due: its deadline is NOW_MS + 60s (the clock starts
      // at NOW_MS). The scheduler's startup pass must NOT process it.
      const scheduleId = scheduleRetry(
        seedDb,
        {
          runId: seededRunId,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          planRevisionId: proposal.planRevisionId,
          role: 'reviewer',
          attemptNumber: 2,
          phase: 'retry',
          routeAlias: 'fake-local',
          routeModel: 'fake-local',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          localOnly: false,
          settingsRevision,
          nextAttemptAt: NOW_MS + 60_000,
          windowStartAt: NOW_MS,
          failureCode: 'provider_transient',
        },
        DEPS,
      ).id;
      seedDb.close();

      // --- Phase 2: REOPEN (restart) + drive the scheduler with a controllable clock. ---
      const db = openDatabase({ path: dbPath });
      const clock = createAdvancableClock(NOW_MS);
      let passes = 0;
      const scheduler = createRetryScheduler({
        app: db,
        now: () => clock.nowMs(),
        intervalMs: 1_000,
        deps: { actor: 'owner' },
        onPass: (result) => {
          passes += result.resumed.considered;
        },
      });
      // The startup pass runs at NOW_MS — the row is NOT yet due (deadline
      // NOW_MS + 60s): it stays `scheduled` (the startup pass does NOT process
      // a not-yet-due row).
      await scheduler.start();
      expect(getRetrySchedule(db, scheduleId)?.status).toBe('scheduled');
      expect(passes).toBe(0);

      // Advance PAST the due time + tick (the controllable wakeup / the
      // interval's pass): the row is now due -> the scheduler processes it.
      clock.setTime(NOW_MS + 61_000);
      await scheduler.tick();
      expect(getRetrySchedule(db, scheduleId)?.status).not.toBe('scheduled');
      expect(passes).toBe(1);
      // The persisted schedule survived the close/reopen (the row was there to
      // be processed) — the run is the seeded one (persistence verified).
      expect(getRun(db, seededRunId)).toBeDefined();

      await scheduler.stop();
      db.close();
    }
  });

  it('stop() halts the scheduler — a stopped scheduler no longer processes due rows', async () => {
    // Shutdown handling: after stop(), the scheduler's ticks are no-ops (the
    // interval is cleared + a stopped scheduler refuses further passes).
    const fake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = scheduleRetry(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000, // DUE
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const clock = createAdvancableClock(NOW_MS);
    const scheduler = createRetryScheduler({
      app,
      now: () => clock.nowMs(),
      intervalMs: 1_000,
      deps: { actor: 'owner' },
    });
    await scheduler.start();
    // The startup pass processed the DUE row (the review completed).
    expect(getRetrySchedule(app, scheduleId)?.status).not.toBe('scheduled');

    // A SECOND due row — but the scheduler is STOPPED first: its tick is a
    // no-op (the row stays scheduled; shutdown halted the scheduler).
    await scheduler.stop();
    const candidate2 = seedReviewingRun();
    const settings2 = loadProviderSettings(app)!;
    const scheduleId2 = scheduleRetry(
      app,
      {
        runId,
        proposalId: candidate2.proposalId,
        proposalDigest: candidate2.proposalDigest,
        planRevisionId: candidate2.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings2.revision,
        nextAttemptAt: NOW_MS - 1000, // DUE
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;
    await scheduler.tick();
    expect(getRetrySchedule(app, scheduleId2)?.status).toBe('scheduled');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(scheduleId2);
  });

  it('stop() DRAINS an in-flight pass before returning — the attempt settles before the database closes (round-8 P2-4)', async () => {
    // Round-8 P2-4: stop() stops NEW ticks AND DRAINS the in-flight pass, so
    // the owned-db close (which awaits stop()) never closes the database while
    // a pass is mid-settlement. A gated role call: the startup pass begins the
    // retry and blocks at the gate; stop() is called DURING the gate (it must
    // NOT resolve — the drain awaits the pass); the gate is released; the pass
    // settles the row; stop() resolves; the database closes cleanly.
    const fake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = scheduleRetry(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000, // DUE
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // A gated role-call transport: the role call blocks until released (the
    // probe uses the fake's default fetch — only the role call is gated).
    let markEntered!: () => void;
    let markReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      markReleased = resolve;
    });
    const gatedFetch: typeof fetch = async (input, init) => {
      markEntered();
      await released;
      return fetch(input, init);
    };

    const scheduler = createRetryScheduler({
      app,
      now: (): number => NOW_MS,
      intervalMs: 1_000,
      deps: { actor: 'owner', providerDeps: { fetchImpl: gatedFetch } },
    });
    // The startup pass begins the retry; the role call blocks at the gate.
    const startPromise = scheduler.start();
    await entered; // the role call is in flight (gated)

    try {
      // stop() DURING the gate — it must DRAIN (await the in-flight pass), so
      // it does NOT resolve while the pass is gated. (The async wrapper keeps
      // this a clean assertion at HEAD, where stop() returned void.)
      let stopResolved = false;
      const stopPromise = (async (): Promise<void> => {
        await scheduler.stop();
        stopResolved = true;
      })();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stopResolved).toBe(false); // the drain awaits the gated pass

      // Release the gate — the pass completes (settles the row).
      markReleased();
      await stopPromise;
      expect(stopResolved).toBe(true);
      await startPromise;

      // The attempt SETTLED during the drain (before stop() returned) — the
      // row is no longer scheduled/dispatched. The database closes cleanly
      // (no in-flight access — the drain completed).
      const finalStatus = getRetrySchedule(app, scheduleId)?.status;
      expect(finalStatus).not.toBe('scheduled');
      expect(finalStatus).not.toBe('dispatched');
    } finally {
      markReleased(); // a failing assertion cannot strand the gated pass
      await startPromise;
      await scheduler.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// F5 remediation slice 3 (finding 3, P2): the RESTART-PROCESSING side of the
// production retry timing. ADR 0008: the retry window and each delay are
// CONFIGURABLE. The operator timing rides the stored settings document
// (migration v33); the lifecycle scheduler's production deps carry NO
// injected outageConfig, so every chain decision the scheduler makes —
// including the one taken while processing a row AFTER a real file-database
// close/reopen — resolves the effective timing from the CURRENT stored
// settings. The CHANGED setting below ([2, 4] s retries + 8 s fallback)
// produces a 4 s chained deadline where the shipped defaults would produce
// 15 s — the two are unmistakably distinct.
// ---------------------------------------------------------------------------
describe('finding 3 — operator retry timing at the restart-processing entry', () => {
  it('a due row re-dispatched after a restart chains at the STORED operator timing', async () => {
    const dbPath = join(sandboxRoot, 'k1-retry-config.db');
    // The probe rides the LIVE fake (the alias evidence resolves); the ROLE
    // call is the injected 503 transport (the observed transient failure).
    const fake = await startLitellmFake({ responseText: 'fake-ok' });
    liveFakes.push(fake);

    // --- Phase 1: seed the run + settings + a DUE retry, then CLOSE. ---
    const seedDb = openDatabase({ path: dbPath });
    runMigrations(seedDb, allMigrations);
    let seededRunId = 0;
    let settingsRevision = 0;
    let scheduleId = 0;
    let candidate: { proposalId: string; proposalDigest: string; planRevisionId: number };
    {
      const seedProjectId = Number(
        seedDb
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'ws')).lastInsertRowid,
      );
      const seedCardId = Number(
        seedDb
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(seedProjectId).lastInsertRowid,
      );
      let run = createRun(
        seedDb,
        { cardId: seedCardId, projectId: seedProjectId, goal: 'feature' },
        DEPS,
      );
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(seedDb, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(seedDb, run.id, revision.revision, DEPS);
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        seedDb,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const proposal = submitRunProposal(
        seedDb,
        run.id,
        { analysisResult: { summary: 'a' } },
        DEPS,
      ).proposal;
      seededRunId = run.id;
      candidate = {
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
      };
      // The OPERATOR-CONFIGURED timing (changed): [2, 4] s retries + 8 s
      // fallback — the shipped defaults ([5, 15, 30] + 60) are distinct.
      saveProviderSettings(
        seedDb,
        {
          endpoint: fake.url,
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
          retryConfig: { retryDelaysSeconds: [2, 4], fallbackDelaySeconds: 8 },
        },
        0,
        DEPS,
      );
      settingsRevision = loadProviderSettings(seedDb)!.revision;
      expect(loadProviderSettings(seedDb)!.retryConfig).toEqual({
        retryDelaysSeconds: [2, 4],
        fallbackDelaySeconds: 8,
      });
      // A DUE row (attempt 2 of the chain, deadline already passed at the
      // scheduler's clock) bound to the run's current candidate.
      scheduleId = scheduleRetry(
        seedDb,
        {
          runId: seededRunId,
          proposalId: candidate.proposalId,
          proposalDigest: candidate.proposalDigest,
          planRevisionId: candidate.planRevisionId,
          role: 'reviewer',
          attemptNumber: 2,
          phase: 'retry',
          routeAlias: 'fake-local',
          routeModel: 'fake-local',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          localOnly: false,
          settingsRevision,
          nextAttemptAt: NOW_MS - 1000,
          windowStartAt: NOW_MS,
          failureCode: 'provider_transient',
        },
        DEPS,
      ).id;
    }
    seedDb.close(); // the RESTART boundary

    // --- Phase 2: REOPEN + drive the PRODUCTION scheduler (no injected
    // outageConfig — the production deps shape). The startup pass re-dispatches
    // the due row; the role call fails with the observed transient 503; the
    // chain decision resolves the STORED operator timing. ---
    const db = openDatabase({ path: dbPath });
    const scheduler = createRetryScheduler({
      app: db,
      now: () => NOW_MS,
      intervalMs: 1000,
      deps: {
        actor: 'owner',
        serviceInstance: 'test-instance',
        providerDeps: {
          fetchImpl: (async () =>
            new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
              status: 503,
            })) as unknown as typeof fetch,
        },
      },
    });
    try {
      await scheduler.start(); // the startup pass processes the due row

      // The seeded attempt SETTLED (the re-dispatch was made; it failed
      // retryably; the chain replaced it).
      expect(getRetrySchedule(db, scheduleId)?.status).toBe('settled');

      // The chained attempt carries the STORED operator timing: attempt 2 of
      // the [2, 4] s window failed -> retry attempt 3 due at windowStart +
      // delays[1] = 4 s (the shipped defaults would give 15 s).
      const chained = getPendingRetrySchedule(db, seededRunId, 'reviewer');
      expect(chained).toBeDefined();
      expect(chained!.attemptNumber).toBe(3);
      expect(chained!.phase).toBe('retry');
      expect(chained!.windowStartAt).toBe(NOW_MS);
      expect(chained!.nextAttemptAt).toBe(NOW_MS + 4000);
      // The chain binds the failed re-dispatch's invocation (not a fixture).
      expect(chained!.failedInvocationId).not.toBeNull();
    } finally {
      await scheduler.stop();
      db.close();
    }
  });
});
