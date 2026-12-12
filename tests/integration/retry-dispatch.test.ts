/**
 * F5-3 slice 2 part 2 — the retry scheduler (`processDueRetries` + the
 * `scheduleNextOutageAttempt` chaining hook) integration tests against the
 * REAL role-call transport and a loopback fake provider.
 *
 * Covers (plan F5-3 acceptance tests; ADR 0008 reviewer-outage section):
 * - the chaining hook: a retryable outage schedules the next retry/fallback;
 *   a non-retryable failure is a no-op; exhaustion pauses actionably
 *   (a `reviewer_outage` flow issue + the run pauses at the plan-approval
 *   resume surface);
 * - the scheduler core: a due retry re-dispatches through the existing F5-1
 *   dispatch and settles; a stale schedule (the run left reviewing / the
 *   settings drifted) expires; a due FALLBACK schedule is left pending
 *   (route-targeted re-dispatch is the separate next step).
 *
 * The route-targeted FALLBACK re-dispatch is the separate, focused change
 * that follows this slice; the fallback SCHEDULE is created durably here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { listProposals } from '../../src/server/proposals/store.js';
import {
  LITELLM_KEY_ENV_NAME,
  loadProviderSettings,
  saveProviderSettings,
  type ModelRoute,
} from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import {
  claimRetrySchedule,
  getPendingRetrySchedule,
  getRetrySchedule,
  scheduleRetry,
} from '../../src/server/review/retry-schedule.js';
import { getOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import {
  processDueRetries,
  scheduleNextOutageAttempt,
} from '../../src/server/review/retry-dispatch.js';
import { cancelActiveReviewerReview } from '../../src/server/review/dispatch.js';
import { retryScheduleError } from '../../src/server/review/errors.js';

// Pass-through mock (repo pattern, board-routes-guards.test.ts): the claim
// is the REAL store operation by default; one test overrides a single call
// to simulate a concurrent pass having claimed the row first (the race is
// not reproducible single-threaded; the store's own refusal is what the
// scheduler's catch handles).
vi.mock('../../src/server/review/retry-schedule.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/review/retry-schedule.js')>();
  return { ...actual, claimRetrySchedule: vi.fn(actual.claimRetrySchedule) };
});

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };
const NOW_MS = DEPS.now().getTime();

function reviewerResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'approved',
    findings: [],
    observedCheckIds: [],
    ...overrides,
  });
}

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

async function makeFake(responseText: string): Promise<LitellmFake> {
  const fake = await startLitellmFake({ responseText });
  liveFakes.push(fake);
  return fake;
}

function saveSettings(
  endpoint: string,
  overrides: { reviewerAlternatives?: string[]; models?: ModelRoute[] } = {},
): void {
  saveProviderSettings(
    app,
    {
      endpoint,
      defaultModel: 'fake-local',
      models: overrides.models ?? [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
      ],
      roleOverrides: {},
      reviewerAlternatives: overrides.reviewerAlternatives ?? [],
    },
    0,
    DEPS,
  );
}

/**
 * A gating role-call transport (the review-dispatch.test.ts pattern): the
 * call blocks until `release`, so a cancellation deterministically lands
 * DURING the in-flight role call. `release({ validResponse: true })` strips
 * the caller signal — the response is OBSERVED (independent support that
 * the remote settled) despite the local abort.
 */
function gatedFetch(passThrough: typeof fetch): {
  fetchImpl: typeof fetch;
  entered: Promise<void>;
  release: (outcome?: { error?: Error; validResponse?: boolean }) => void;
} {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let markReleased!: (outcome: { error?: Error; validResponse?: boolean }) => void;
  const released = new Promise<{ error?: Error; validResponse?: boolean }>((resolve) => {
    markReleased = resolve;
  });
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    markEntered();
    const outcome = await released;
    if (outcome.error !== undefined) {
      throw outcome.error;
    }
    if (outcome.validResponse === true) {
      return passThrough(input, { ...init, signal: undefined });
    }
    return passThrough(input, init);
  }) as typeof fetch;
  return { fetchImpl, entered, release: (outcome) => markReleased(outcome ?? {}) };
}

/** A run moved to `reviewing` with an assembled analysis-only proposal. */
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

/** Seed a DUE retry schedule bound to the run's current candidate. */
function seedDueRetry(
  candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
  settingsRevision: number,
  nextAttemptAt = NOW_MS - 1000,
): number {
  return scheduleRetry(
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
      settingsRevision,
      nextAttemptAt,
      failureCode: 'provider_error',
    },
    DEPS,
  ).id;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-retry-dispatch-')));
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

describe('scheduleNextOutageAttempt — the chaining hook', () => {
  it('schedules a same-route retry after a retryable failure within the window', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      1,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('retry');
    expect(result.attemptNumber).toBe(2);
    expect(result.delayMs).toBe(5000); // the first ADR 0008 retry delay
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.nextAttemptAt).toBe(NOW_MS + 5000);
    expect(pending!.proposalId).toBe(candidate.proposalId);
  });

  it('skips a non-retryable failure (the run keeps its state; no schedule)', () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      1,
      'capability_denied',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('skipped');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('pauses actionably on exhaustion (no eligible fallback route)', () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    // Attempt 4 is past the 3-delay retry window; with no eligible
    // alternative the outage is exhausted -> the actionable pause.
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      4,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.status).toBe('open');
  });

  it('schedules the fallback when an eligible alternative exists', () => {
    saveSettings('http://127.0.0.1:1', {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    seedReviewingRun();
    // Attempt 4 is past the retry window; an eligible alternative exists ->
    // the fallback is scheduled (route-targeted re-dispatch is the next step).
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      4,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('fallback');
    expect(result.attemptNumber).toBe(5);
    expect(result.delayMs).toBe(60000); // the ADR 0008 fallback delay
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending!.phase).toBe('fallback');
    expect(pending!.routeAlias).toBe('fake-alt');
  });

  it('pauses actionably when the provider settings are no longer configured', () => {
    // NO settings saved: a retryable outage cannot be retried or fallen
    // back from -> the actionable pause (not a silent drop).
    seedReviewingRun();
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      1,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('records the outage on a run that already left reviewing (no second pause)', () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    // The run leaves `reviewing` before the exhaustion is chained: the
    // flow issue still records the outage, but the run is NOT paused again.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      4,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Still paused (the operator's pause), not re-transitioned.
    expect(getRun(app, runId)?.state).toBe('paused');
  });

  it('pauses actionably WITHOUT an injected clock (the internal clock is used)', () => {
    // deps.now is OPTIONAL: the whole pause path (flow issue + event +
    // run transition) must work on the internal clock — the defensive
    // `now` spreads are exercised, never a silent drop.
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      4,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      { actor: 'owner' },
    );
    expect(result.action).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('fails closed with a typed error when the run has no proposal to retry', () => {
    // Defensive guard: the chaining hook binds the schedule to the run's
    // CURRENT candidate; a run without a proposal can never be scheduled
    // (a typed error — never a silent drop, never a dangling schedule).
    saveSettings('http://127.0.0.1:1');
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    expect(() =>
      scheduleNextOutageAttempt(app, run.id, 1, 'provider_error', run.stateVersion, DEPS),
    ).toThrow(/no proposal to retry/);
  });

  it('degrades the fallback route fields to "unknown" on a settings document violating the configured-alias invariant (defense in depth)', () => {
    // The WRITE path validates every reviewer alternative as a configured
    // alias; a document violating that invariant can only exist through
    // direct database access. The scheduler must NEVER crash on it and
    // never silently retarget: the fallback's recorded route fields degrade
    // to "unknown" (the policy recheck at dispatch governs whether the
    // route is ever used).
    saveSettings('http://127.0.0.1:1');
    app
      .statement(
        'UPDATE provider_settings SET models_json = ?, reviewer_alternatives_json = ? WHERE id = 1',
      )
      .run(
        JSON.stringify([
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
        ]),
        JSON.stringify(['ghost-model', 'fake-alt']),
      );
    seedReviewingRun();
    // Attempt 4: past the retry window; ONE eligible alternative ('fake-alt')
    // exists -> a fallback is scheduled. Its route (alternatives[0]) is the
    // STALE 'ghost-model' — not a configured alias.
    const result = scheduleNextOutageAttempt(
      app,
      runId,
      4,
      'provider_error',
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('fallback');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending!.routeAlias).toBe('ghost-model');
    expect(pending!.routeModel).toBe('unknown');
    expect(pending!.routeClassification).toBe('unknown');
    expect(pending!.operatorConfirmedLocal).toBe(false);
  });
});

describe('processDueRetries — the scheduler core', () => {
  it('re-dispatches a due retry through the F5-1 dispatch and settles it on success', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    expect(result.considered).toBe(1);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    // The schedule settled; the re-dispatch completed the review (approved).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('expires a stale schedule when the run left reviewing (no re-dispatch)', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // The run leaves `reviewing` before the retry is due.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
  });

  it('expires a schedule whose settings drifted (no re-dispatch on stale settings)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const scheduleId = seedDueRetry(candidate, 0);
    // The settings revision advances (the operator re-saved settings).
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      1,
      DEPS,
    );

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // The run was NOT re-dispatched (still reviewing).
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('leaves a due FALLBACK schedule pending (route-targeting is the next step)', async () => {
    saveSettings('http://127.0.0.1:1');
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
        attemptNumber: 5,
        phase: 'fallback',
        routeAlias: 'fake-alt',
        routeModel: 'fake-alt',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        failureCode: 'provider_error',
      },
      DEPS,
    ).id;

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('pending-route-targeting');
    // The fallback schedule is untouched (still scheduled — never mis-dispatched).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('scheduled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('chains the next attempt when the re-dispatch fails with a retryable outage', async () => {
    // An unreachable endpoint: the re-dispatch's capability probe /
    // reachability fails -> a RETRYABLE outage -> the scheduler chains the
    // next attempt (the retry window continues).
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    // The attempted schedule settled; the next retry was chained (a new
    // pending schedule exists, bound to the same candidate).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    const chained = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(chained).toBeDefined();
    expect(chained!.id).not.toBe(scheduleId);
    expect(chained!.proposalId).toBe(candidate.proposalId);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('expires a schedule bound to a candidate that is no longer current', async () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // The schedule binds a proposal that is NOT the run's current candidate
    // (a new candidate was assembled during the outage) -> stale, expired.
    const scheduleId = scheduleRetry(
      app,
      {
        runId,
        proposalId: 'stale-proposal-id',
        proposalDigest: 'stale-digest',
        planRevisionId: 999,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        failureCode: 'provider_error',
      },
      DEPS,
    ).id;

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
  });

  it('expires a schedule when the provider settings were removed during the outage', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // The settings are removed before the retry is due.
    app.statement('DELETE FROM provider_settings').run();

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('expires without chaining when the re-dispatch fails NON-retryably', async () => {
    // Malformed reviewer output: the re-dispatch fails with invalid_output
    // (a NON-retryable failure) -> the schedule expires; no further attempt
    // is chained (the run keeps its existing state).
    const fake = await makeFake('this is not JSON at all');
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // No chained attempt (a non-retryable failure does not continue the window).
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('chains the next attempt on the INTERNAL clock when no clock is injected', async () => {
    // deps.now is OPTIONAL through the whole scheduler: the re-dispatch's
    // retryable failure chains the next attempt on the internal clock (the
    // defensive `now` spreads in the dispatch deps + the chaining hook).
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const result = await processDueRetries(app, NOW_MS, { actor: 'owner' });

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    const chained = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(chained).toBeDefined();
    expect(chained!.id).not.toBe(scheduleId);
    expect(chained!.proposalId).toBe(candidate.proposalId);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('forwards the injected transport deps + private data dir to the dispatch', async () => {
    // The scheduler forwards EVERY injectable dep (clock, provider/probe
    // transport overrides, service identity, private data dir) to the F5-1
    // dispatch; the review completes through them exactly as the default
    // path does.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      providerDeps: { timeoutMs: 30000 },
      probeDeps: { timeoutMs: 5000 },
      serviceInstance: 'test-instance',
      privateDataDir: sandboxRoot,
    });

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('expires the schedule WITHOUT chaining when the re-dispatch is not applied (mid-call cancellation)', async () => {
    // A cancellation lands DURING the re-dispatched role call; the late
    // (valid) completion is observed but refused -> not-applied. The
    // scheduler expires the schedule and NEVER blind-replays it (the
    // F5-1 barrier + recovery own the uncertain remote call).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const gate = gatedFetch(fetch);
    const processPromise = processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
      providerDeps: { fetchImpl: gate.fetchImpl },
    });
    await gate.entered;
    cancelActiveReviewerReview(app, runId, DEPS);
    gate.release({ validResponse: true });

    const result = await processPromise;

    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    // The not-applied outcome carries the F5-1 refusal reason (the lapsed
    // invocation's cancellation) — never a silent continue, never a chain.
    expect(outcome.reason.length).toBeGreaterThan(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('skips a schedule a concurrent pass already claimed (never double-dispatches)', async () => {
    // The store refuses a second claim of a non-'scheduled' row (the real
    // concurrency guard — duplicate triggers never double-dispatch). The
    // race is not reproducible single-threaded, so the ONE claim throws
    // exactly as the store would; the scheduler must skip the schedule
    // and leave the row untouched for the pass that owns it.
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    vi.mocked(claimRetrySchedule).mockImplementationOnce(() => {
      throw retryScheduleError(
        `retry schedule ${String(scheduleId)} is dispatched, not scheduled — only a scheduled ` +
          'attempt can be claimed for dispatch',
      );
    });

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.considered).toBe(1);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('concurrent pass');
    // The row was NOT dispatched by this pass (the claim was refused): it
    // stays scheduled for the pass that owns it.
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('scheduled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });
});
