/**
 * F5-3 retry schedule — the durable retry/fallback schedule lifecycle
 * (migration v19 + review/retry-schedule.ts).
 *
 * Acceptance-derived (plan F5-3 + ADR 0008 reviewer-outage section):
 * - migration v19: the reviewer_retry_schedule table + the closed
 *   phase/status vocabularies + the one-pending-per-(run,role) partial
 *   unique index;
 * - schedule/claim/settle/cancel lifecycle with its events;
 * - the single-active invariant (a duplicate pending schedule is refused;
 *   a duplicate claim never double-dispatches);
 * - the due-selection query is fake-clock testable (nextAttemptAt is
 *   injected — the store never reads a wall clock for scheduling).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { readEvents } from '../../src/server/board/events.js';
import { createRun } from '../../src/server/runs/store.js';
import {
  scheduleRetry,
  getPendingRetrySchedule,
  getRetrySchedule,
  listDueRetrySchedules,
  claimRetrySchedule,
  settleRetrySchedule,
  cancelRetrySchedules,
  type ScheduleRetryInput,
} from '../../src/server/review/retry-schedule.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;

const ACTOR = 'test-owner';
const CLOCK = (): Date => new Date('2026-12-12T00:00:00.000Z');
const DEPS = { actor: ACTOR, now: CLOCK };

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-retry-schedule-'));
  ({ projectId, cardId } = insertFixtures(app));
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function insertFixtures(db: AppDatabase): { projectId: number; cardId: number } {
  const projectId = Number(
    db
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-12T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  const cardId = Number(
    db
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  return { projectId, cardId };
}

function newRun(): number {
  return createRun(app, { cardId, projectId, goal: 'retry schedule' }, DEPS).id;
}

function scheduleInput(
  runId: number,
  overrides: Partial<ScheduleRetryInput> = {},
): ScheduleRetryInput {
  return {
    runId,
    proposalId: 'proposal-1',
    proposalDigest: 'digest-1',
    planRevisionId: 1,
    role: 'reviewer',
    attemptNumber: 1,
    phase: 'retry',
    routeAlias: 'litellm-primary',
    routeModel: 'model-a',
    routeClassification: 'cloud',
    operatorConfirmedLocal: false,
    settingsRevision: 3,
    nextAttemptAt: 5_000,
    windowStartAt: 1_000,
    failureCode: 'provider_error',
    ...overrides,
  };
}

describe('migration v19 — retry schedule', () => {
  it('creates the reviewer_retry_schedule table with the closed vocabularies', () => {
    const row = app
      .statement<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reviewer_retry_schedule'",
      )
      .get();
    expect(row?.sql).toContain('run_id');
    expect(row?.sql).toContain("CHECK (phase IN ('retry', 'fallback'))");
    expect(row?.sql).toContain(
      "CHECK (\n        status IN ('scheduled', 'dispatched', 'settled', 'cancelled', 'expired')\n      )",
    );
  });

  it('enforces at most ONE pending schedule per (run, role) at the store level', () => {
    const runId = newRun();
    scheduleRetry(app, scheduleInput(runId), DEPS);
    // A raw second pending INSERT for the same (run, role) violates the
    // partial unique index.
    expect(() =>
      app
        .statement(
          `INSERT INTO reviewer_retry_schedule
             (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number,
              phase, route_alias, route_model, route_classification, operator_confirmed_local,
              settings_revision, next_attempt_at, status, created_at, updated_at)
           VALUES (?, 'proposal-1', 'digest-1', 1, 'reviewer', 2, 'retry', 'a', 'm', 'cloud', 0,
                   3, 9_000, 'scheduled', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
        )
        .run(runId),
    ).toThrow();
  });
});

describe('retry schedule — lifecycle', () => {
  it('schedules a pending retry with its event', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId), DEPS);
    expect(record.status).toBe('scheduled');
    expect(record.phase).toBe('retry');
    expect(record.attemptNumber).toBe(1);
    expect(record.nextAttemptAt).toBe(5_000);
    expect(record.failureCode).toBe('provider_error');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(record.id);
    const events = readEvents(app, { runId }).events;
    const scheduled = events.filter((event) => event.type === 'reviewer.retry.scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.payload).toMatchObject({
      runId,
      scheduleId: record.id,
      role: 'reviewer',
      attemptNumber: 1,
      phase: 'retry',
    });
  });

  it('refuses a SECOND pending schedule for the same (run, role)', () => {
    const runId = newRun();
    scheduleRetry(app, scheduleInput(runId), DEPS);
    expect(() => scheduleRetry(app, scheduleInput(runId, { attemptNumber: 2 }), DEPS)).toThrow(
      /already has a pending reviewer retry schedule/,
    );
  });

  it('allows a new schedule for a DIFFERENT role (single-active is per role)', () => {
    const runId = newRun();
    scheduleRetry(app, scheduleInput(runId, { role: 'reviewer' }), DEPS);
    const other = scheduleRetry(app, scheduleInput(runId, { role: 'coordinator' }), DEPS);
    expect(other.status).toBe('scheduled');
    expect(getPendingRetrySchedule(app, runId, 'coordinator')?.id).toBe(other.id);
  });

  it('claims a scheduled attempt for dispatch and refuses a duplicate claim', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId), DEPS);
    const claimed = claimRetrySchedule(app, record.id, DEPS);
    expect(claimed.status).toBe('dispatched');
    // A duplicate/concurrent claim finds the row no longer scheduled.
    expect(() => claimRetrySchedule(app, record.id, DEPS)).toThrow(/not scheduled/);
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'reviewer.retry.dispatched')).toHaveLength(1);
  });

  it('settles a dispatched attempt and refuses a re-settle', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId), DEPS);
    claimRetrySchedule(app, record.id, DEPS);
    const settled = settleRetrySchedule(app, record.id, 'settled', DEPS);
    expect(settled.status).toBe('settled');
    expect(settled.settledAt).toBe('2026-12-12T00:00:00.000Z');
    expect(() => settleRetrySchedule(app, record.id, 'expired', DEPS)).toThrow(/not dispatched/);
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'reviewer.retry.settled')).toHaveLength(1);
  });

  it('refuses to settle a schedule that was never dispatched', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId), DEPS);
    expect(() => settleRetrySchedule(app, record.id, 'settled', DEPS)).toThrow(/not dispatched/);
  });

  it('cancels every pending schedule (user cancellation) and is idempotent', () => {
    const runId = newRun();
    const a = scheduleRetry(app, scheduleInput(runId, { role: 'reviewer' }), DEPS);
    scheduleRetry(app, scheduleInput(runId, { role: 'coordinator' }), DEPS);
    expect(cancelRetrySchedules(app, runId, DEPS)).toBe(2);
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRetrySchedule(app, a.id)?.status).toBe('cancelled');
    // Idempotent: nothing pending left.
    expect(cancelRetrySchedules(app, runId, DEPS)).toBe(0);
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'reviewer.retry.cancelled')).toHaveLength(2);
  });

  it('a cancelled schedule can never be claimed (stops future retries)', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId), DEPS);
    cancelRetrySchedules(app, runId, DEPS);
    expect(() => claimRetrySchedule(app, record.id, DEPS)).toThrow(/not scheduled/);
  });
});

describe('retry schedule — fake-clock due selection', () => {
  it('lists only the schedules whose nextAttemptAt has arrived', () => {
    const runId = newRun();
    scheduleRetry(app, scheduleInput(runId, { role: 'reviewer', nextAttemptAt: 5_000 }), DEPS);
    scheduleRetry(app, scheduleInput(runId, { role: 'coordinator', nextAttemptAt: 15_000 }), DEPS);
    // At t=10s: only the 5s schedule is due.
    expect(listDueRetrySchedules(app, 10_000)).toHaveLength(1);
    expect(listDueRetrySchedules(app, 10_000)[0]?.role).toBe('reviewer');
    // At t=20s: both are due, ordered by due time.
    const due = listDueRetrySchedules(app, 20_000);
    expect(due).toHaveLength(2);
    expect(due.map((row) => row.role)).toEqual(['reviewer', 'coordinator']);
    // Before the first due time: none.
    expect(listDueRetrySchedules(app, 1_000)).toHaveLength(0);
  });

  it('settled/cancelled schedules are never due again', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId, { nextAttemptAt: 5_000 }), DEPS);
    claimRetrySchedule(app, record.id, DEPS);
    settleRetrySchedule(app, record.id, 'settled', DEPS);
    expect(listDueRetrySchedules(app, 999_999)).toHaveLength(0);
  });
});

describe('retry schedule — input validation', () => {
  it('refuses a non-positive attempt number', () => {
    const runId = newRun();
    expect(() => scheduleRetry(app, scheduleInput(runId, { attemptNumber: 0 }), DEPS)).toThrow(
      /positive integer/,
    );
  });

  it('refuses a negative nextAttemptAt', () => {
    const runId = newRun();
    expect(() => scheduleRetry(app, scheduleInput(runId, { nextAttemptAt: -1 }), DEPS)).toThrow(
      /non-negative epoch-ms/,
    );
  });

  it('refuses a missing or negative windowStartAt (F4 — the anchor is required)', () => {
    const runId = newRun();
    // The retry-window anchor (migration v21) is REQUIRED: a schedule
    // without it would break the absolute-window guarantee the ADR 0008
    // retry window rests on.
    expect(() =>
      scheduleRetry(app, scheduleInput(runId, { windowStartAt: undefined }), DEPS),
    ).toThrow(/non-negative epoch-ms/);
    expect(() => scheduleRetry(app, scheduleInput(runId, { windowStartAt: -1 }), DEPS)).toThrow(
      /non-negative epoch-ms/,
    );
  });

  it('persists the window anchor on the record (F4 — inherited across attempts)', () => {
    const runId = newRun();
    const record = scheduleRetry(app, scheduleInput(runId, { windowStartAt: 42_000 }), DEPS);
    expect(record.windowStartAt).toBe(42_000);
    expect(getRetrySchedule(app, record.id)?.windowStartAt).toBe(42_000);
  });

  it('refuses an unknown phase (closed application vocabulary)', () => {
    const runId = newRun();
    expect(() =>
      scheduleRetry(
        app,
        // @ts-expect-error — the phase vocabulary is closed at the app level.
        scheduleInput(runId, { phase: 'not_a_phase' }),
        DEPS,
      ),
    ).toThrow(/unknown retry-schedule phase/);
  });

  it('reports a missing schedule as a typed 409 (claim and settle)', () => {
    expect(() => claimRetrySchedule(app, 999_999, DEPS)).toThrow(/not found/);
    expect(() => settleRetrySchedule(app, 999_999, 'settled', DEPS)).toThrow(/not found/);
  });

  it('refuses an invalid settle status', () => {
    // @ts-expect-error — the settle status is a closed two-value union.
    expect(() => settleRetrySchedule(app, 1, 'cancelled', DEPS)).toThrow(
      /must be 'settled' or 'expired'/,
    );
  });

  it('getRetrySchedule returns undefined for a missing id', () => {
    expect(getRetrySchedule(app, 999_999)).toBeUndefined();
  });
});

describe('retry schedule — default deps + optional-field paths', () => {
  it('works with default deps (no injected clock) across the lifecycle', () => {
    const runId = newRun();
    const noClock = { actor: ACTOR };
    // scheduleRetry / claimRetrySchedule / settleRetrySchedule /
    // cancelRetrySchedules all fall back to the real clock when deps.now
    // is absent (the `?? new Date()` + `deps.now === undefined` paths).
    const record = scheduleRetry(app, scheduleInput(runId), noClock);
    expect(record.status).toBe('scheduled');
    const claimed = claimRetrySchedule(app, record.id, noClock);
    expect(claimed.status).toBe('dispatched');
    const settled = settleRetrySchedule(app, record.id, 'expired', noClock);
    expect(settled.status).toBe('expired');
    // A second run exercises the cancel path with default deps.
    const run2 = newRun();
    scheduleRetry(app, scheduleInput(run2), noClock);
    expect(cancelRetrySchedules(app, run2, noClock)).toBe(1);
  });

  it('records the optional failedInvocationId / failureCode + a local route', () => {
    const runId = newRun();
    // failedInvocationId set + failureCode OMITTED (the undefined spread
    // paths) + operatorConfirmedLocal true (the `? 1` path).
    const record = scheduleRetry(
      app,
      scheduleInput(runId, {
        failedInvocationId: 'invocation-abc',
        failureCode: undefined,
        operatorConfirmedLocal: true,
        routeClassification: 'local',
      }),
      DEPS,
    );
    expect(record.failedInvocationId).toBe('invocation-abc');
    expect(record.failureCode).toBeNull();
    expect(record.operatorConfirmedLocal).toBe(true);
    const events = readEvents(app, { runId }).events;
    const scheduled = events.find((event) => event.type === 'reviewer.retry.scheduled');
    // The event payload carries the failedInvocationId but omits the
    // undefined failureCode.
    expect(scheduled?.payload).toMatchObject({ failedInvocationId: 'invocation-abc' });
    expect(scheduled?.payload).not.toHaveProperty('failureCode');
  });
});
