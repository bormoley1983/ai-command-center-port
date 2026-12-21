/**
 * F5-3 slice 2 part 2 + slice 3 — the retry scheduler
 * (`processDueRetries` + the `scheduleNextOutageAttempt` chaining hook +
 * the `dispatchReviewerReviewWithOutageChain` dispatch integration)
 * integration tests against the REAL role-call transport and a loopback
 * fake provider.
 *
 * Covers (plan F5-3 acceptance tests; ADR 0008 reviewer-outage section):
 * - the chaining hook: a retryable outage schedules the next retry/fallback;
 *   a non-retryable failure is a no-op; exhaustion pauses actionably
 *   (a `reviewer_outage` flow issue + the run pauses at the plan-approval
 *   resume surface);
 * - the scheduler core: a due retry re-dispatches through the existing F5-1
 *   dispatch and settles; a stale schedule (the run left reviewing / the
 *   settings drifted) expires; a due FALLBACK re-dispatches on its
 *   RECORDED target route (slice 3 part 1 — route-targeted dispatch).
 *
 * The dispatch-failure integration (slice 3 part 2 — the review route's
 * INITIAL dispatch failure chains the persisted retry window) is covered by
 * the `dispatchReviewerReviewWithOutageChain` describe below + the route-
 * level wiring test in command-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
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
import { assembleProposal, listProposals } from '../../src/server/proposals/store.js';
import {
  LITELLM_KEY_ENV_NAME,
  loadProviderSettings,
  saveProviderSettings,
  type ModelRoute,
  type ProviderSettings,
} from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import type { ReviewerInvocationRecord } from '../../src/server/review/invocations.js';
import {
  cancelRetrySchedules,
  claimRetrySchedule,
  getPendingRetrySchedule,
  getRetrySchedule,
  scheduleRetry,
} from '../../src/server/review/retry-schedule.js';
import { getOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import {
  dispatchReviewerReviewWithOutageChain,
  processDueRetries,
  scheduleNextOutageAttempt,
  completeOutageChainFromOutcome,
  recoverRecordedDispatchOutcome,
  reconcileStrandedDispatchedSchedules,
  resumePersistedSchedules,
  createRetryScheduler,
} from '../../src/server/review/retry-dispatch.js';
import {
  getOutageChainRecord,
  recordOutageChainDisposition,
} from '../../src/server/review/outage-chain-records.js';
import {
  recordDispatchBridgeClaim,
  recordDispatchBridgeOutcome,
  getDispatchBridgeClaim,
} from '../../src/server/review/dispatch-bridge.js';
import { DispatchBridgeConflictError } from '../../src/server/review/errors.js';
import {
  cancelActiveReviewerReview,
  dispatchReviewerReview,
  type ReviewDispatchResult,
} from '../../src/server/review/dispatch.js';
import {
  abandonUncertainReviewerInvocation,
  cancelReviewerInvocation,
  claimReviewerInvocation,
  completeReviewerInvocation,
  failReviewerInvocation,
  getReviewerInvocation,
  listReviewerInvocations,
  markUncertainReviewerInvocation,
} from '../../src/server/review/invocations.js';
import { retryScheduleError } from '../../src/server/review/errors.js';
import { readEvents } from '../../src/server/board/events.js';
import { createAdvancableClock } from '../fixtures/advancable-clock.js';
import {
  DEFAULT_REVIEWER_OUTAGE_CONFIG,
  normalizeOutageConfig,
  type ReviewerOutageConfig,
} from '../../src/server/review/retry-policy.js';

// Pass-through mock (repo pattern): appendEvent is the REAL event append by
// default; the round-1 P2-3 atomicity tests inject a write failure at a
// chosen event type via the hoisted `failOn` marker. NOTE the signature:
// appendEvent(app, input, deps) — the EVENT (`input`, carrying `.type`) is
// the SECOND argument, never the first.
const eventsMock = vi.hoisted(() => ({ failOn: null as string | null }));
vi.mock('../../src/server/board/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/board/events.js')>();
  return {
    ...actual,
    appendEvent: vi.fn(
      (
        app: Parameters<typeof actual.appendEvent>[0],
        input: Parameters<typeof actual.appendEvent>[1],
        ...rest: unknown[]
      ) => {
        if (eventsMock.failOn !== null && input.type === eventsMock.failOn) {
          throw new Error(`injected write failure on ${String(eventsMock.failOn)}`);
        }
        return (actual.appendEvent as (...args: unknown[]) => unknown)(app, input, ...rest);
      },
    ),
  };
});

// Pass-through mock (repo pattern, board-routes-guards.test.ts): the claim
// is the REAL store operation by default; one test overrides a single call
// to simulate a concurrent pass having claimed the row first (the race is
// not reproducible single-threaded; the store's own refusal is what the
// scheduler's catch handles). Round-9 P2 (finding 1): the optional `after`
// hook fires IMMEDIATELY AFTER the real claim returns — deterministically
// placing a concurrent public cancellation exactly at the "after schedule
// claim, before the scheduler's run read" boundary (the TOCTOU window the
// round-9 finding describes; there is no natural yield between the claim and
// the run read, so real timing cannot reproduce it single-threaded).
const claimScheduleMock = vi.hoisted(() => ({ after: null as null | (() => void) }));
vi.mock('../../src/server/review/retry-schedule.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/review/retry-schedule.js')>();
  return {
    ...actual,
    claimRetrySchedule: vi.fn(
      (app: Parameters<typeof actual.claimRetrySchedule>[0], ...rest: unknown[]) => {
        const claimed = (actual.claimRetrySchedule as (...args: unknown[]) => unknown)(
          app,
          ...rest,
        );
        if (claimScheduleMock.after !== null) {
          const after = claimScheduleMock.after;
          claimScheduleMock.after = null;
          after();
        }
        return claimed;
      },
    ),
  };
});

// Pass-through mock (round-3 P2, request 97a8997d): the F5-1 invocation
// claim is the REAL operation by default. The scheduler's preflight rechecks
// and the atomic claim run back-to-back with NO await between them, so a
// settings/candidate save that lands "between the preflight and the claim"
// (the TOCTOU boundary the round-2 P1 in-claim binding validation guards)
// is not reproducible single-threaded through real timing. This mock lets a
// test arm a state change that is applied IMMEDIATELY BEFORE the real claim
// reads state — deterministically placing the drift exactly at that
// boundary. The real claim then performs its own in-transaction binding
// validation against the drifted state (the real code path under test).
const claimMock = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock('../../src/server/review/invocations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/review/invocations.js')>();
  return {
    ...actual,
    claimReviewerInvocationWithEvent: vi.fn(
      (
        app: Parameters<typeof actual.claimReviewerInvocationWithEvent>[0],
        input: Parameters<typeof actual.claimReviewerInvocationWithEvent>[1],
        ...rest: unknown[]
      ) => {
        if (claimMock.before !== null) {
          const before = claimMock.before;
          claimMock.before = null;
          before();
        }
        return (actual.claimReviewerInvocationWithEvent as (...args: unknown[]) => unknown)(
          app,
          input,
          ...rest,
        );
      },
    ),
  };
});

// Pass-through mock (round-4 P2, request 101200a7): loadProviderSettings is
// the REAL settings load by default. The scheduler's preflight settings read
// and the dispatch's phase-1 settings read run back-to-back with NO await
// between them, so a settings save landing "after the preflight but before
// the dispatch's settings read" (the TOCTOU window the round-4 finding
// describes) is not reproducible single-threaded through real timing. This
// mock lets a test arm a drift returned from the SECOND loadProviderSettings
// read onward — deterministically placing the drift exactly in that window,
// BEFORE the dispatch's settings-null / local-only EARLY gates (which run
// before the claim the `claimMock` above injects at). The real early gates +
// the real binding validation are the code path under test.
const settingsDrift = vi.hoisted(() => ({
  armed: false,
  reads: 0,
  drifted: null as ProviderSettings | null,
  // Round-9 P2 (finding 1): an optional hook fired (ONCE, then cleared) after
  // a settings read. The scheduler's settings RECHECK read sits in the
  // "after the scheduler's run read, before the dispatch's run read" window
  // — firing a concurrent public cancellation there places it exactly at the
  // dispatch's EARLY state gate (the boundary the round-9 finding describes;
  // there is no natural yield there, so real timing cannot reproduce it
  // single-threaded).
  readHook: null as null | (() => void),
}));
vi.mock('../../src/server/provider/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/provider/settings.js')>();
  return {
    ...actual,
    loadProviderSettings: vi.fn((app: Parameters<typeof actual.loadProviderSettings>[0]) => {
      const real = actual.loadProviderSettings(app);
      if (settingsDrift.readHook !== null) {
        const fire = settingsDrift.readHook;
        settingsDrift.readHook = null;
        fire();
      }
      if (settingsDrift.armed) {
        settingsDrift.reads += 1;
        if (settingsDrift.reads > 1) {
          // From the 2nd read onward return the armed drift — `null` models
          // settings REMOVAL, an object models a drifted settings document.
          return settingsDrift.drifted;
        }
      }
      return real;
    }),
  };
});

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };
const NOW_MS = DEPS.now().getTime();
// Round-1 K3 (request 83fdd5e4): the recovery-checkpoint tests simulate a
// CRASHED owner — a stranded `dispatched` row is reconciled ONLY when its
// owner process is provably dead (the liveness predicate is injectable, the
// F4.1 reservation pattern). This predicate reports every owner dead (the
// post-crash recovery scenario); the live-owner K3 regression overrides it.
const RECOVERY_DEPS = { ...DEPS, isProcessAlive: (): boolean => false };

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

async function makeFake(
  responseText: string,
  options: { models?: string[] } = {},
): Promise<LitellmFake> {
  const fake = await startLitellmFake({ responseText, ...options });
  liveFakes.push(fake);
  return fake;
}

function saveSettings(
  endpoint: string,
  overrides: {
    reviewerAlternatives?: string[];
    models?: ModelRoute[];
    // F5 remediation slice 3 (finding 3): the operator retry timing rides
    // the stored settings document (absent = the ADR 0008 defaults).
    retryConfig?: ReviewerOutageConfig;
  } = {},
): void {
  // Read the CURRENT revision so repeated saves within one test work (the
  // first save on a fresh DB still uses expectedRevision 0 — unchanged
  // behavior; loadProviderSettings is the real load here, pre-arming).
  const currentRevision = loadProviderSettings(app)?.revision ?? 0;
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
      ...(overrides.retryConfig === undefined ? {} : { retryConfig: overrides.retryConfig }),
    },
    currentRevision,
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
  localOnly = false,
  attemptNumber = 2,
): number {
  return scheduleRetry(
    app,
    {
      runId,
      proposalId: candidate.proposalId,
      proposalDigest: candidate.proposalDigest,
      planRevisionId: candidate.planRevisionId,
      role: 'reviewer',
      attemptNumber,
      phase: 'retry',
      routeAlias: 'fake-local',
      routeModel: 'fake-local',
      routeClassification: 'local',
      operatorConfirmedLocal: true,
      localOnly,
      settingsRevision,
      nextAttemptAt,
      windowStartAt: NOW_MS - 120_000,
      failureCode: 'provider_transient',
    },
    DEPS,
  ).id;
}

/**
 * A fixture failed-invocation record for the chaining hook's BINDING input
 * (round-1 P1): the hook records the invocation's identity + policy — it
 * never looks the invocation up, so a fully-formed record exercises the
 * binding contract directly. The end-to-end binding (the chain consuming
 * the real failed re-dispatch's invocation) is covered by the
 * `processDueRetries` integration tests.
 */
function failedInvocationFixture(
  candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
  settingsRevision: number,
  overrides: Partial<ReviewerInvocationRecord> = {},
): ReviewerInvocationRecord {
  return {
    id: 'inv-fixture-1',
    runId,
    proposalId: candidate.proposalId,
    proposalDigest: candidate.proposalDigest,
    planRevisionId: candidate.planRevisionId,
    role: 'reviewer',
    routeAlias: 'fake-local',
    routeModel: 'fake-local',
    routeClassification: 'local',
    operatorConfirmedLocal: true,
    settingsRevision,
    probeEvidence: null,
    status: 'failed',
    failureCode: 'provider_transient',
    failureReason: 'fixture outage',
    result: null,
    dispatchedAt: '2026-12-07T11:59:00.000Z',
    terminalAt: '2026-12-07T12:00:00.000Z',
    serviceInstance: 'test-instance',
    ...overrides,
  };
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
  // Reset the round-3/round-4 pass-through mock state so an armed drift (or
  // an un-applied claim hook) can never leak into the next test. Round-9 P2
  // (finding 1): also reset the schedule-claim `after` hook + the settings
  // read hook (an un-applied boundary injection must not leak).
  claimMock.before = null;
  claimScheduleMock.after = null;
  settingsDrift.armed = false;
  settingsDrift.reads = 0;
  settingsDrift.drifted = null;
  settingsDrift.readHook = null;
});

describe('scheduleNextOutageAttempt — the chaining hook', () => {
  it('schedules a same-route retry after a retryable failure within the window', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Round-1 P1: the hook BINDS the failed invocation's recorded policy —
    // the schedule records the invocation's route/identity/revision.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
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
    // Round-1 P1: the binding fields are recorded on the schedule.
    expect(pending!.failedInvocationId).toBe('inv-fixture-1');
    expect(pending!.routeAlias).toBe('fake-local');
    expect(pending!.settingsRevision).toBe(settings.revision);
    expect(pending!.localOnly).toBe(false);
  });

  it('skips a non-retryable failure (the run keeps its state; no schedule)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'capability_denied',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('skipped');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('pauses actionably on exhaustion (no eligible fallback route)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Attempt 4 is past the 3-delay retry window; with no eligible
    // alternative the outage is exhausted -> the actionable pause.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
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
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Attempt 4 is past the retry window; an eligible alternative exists ->
    // the fallback is scheduled (route-targeted re-dispatch is the next step).
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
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

  it('targets a DISTINCT alternative for the fallback — never the failed primary the settings repeat (F5-3 slice-3 review F2)', () => {
    // The settings list the PRIMARY among its alternatives (a misordered
    // operator list). The fallback must still target the distinct backup —
    // never re-dispatch the SAME failed primary.
    saveSettings('http://127.0.0.1:1', {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-local', 'fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4, // the retry window is exhausted -> fallback
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('fallback');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending!.routeAlias).toBe('fake-alt');
    expect(pending!.routeAlias).not.toBe('fake-local');
  });

  it('pauses actionably when the ONLY alternative is the failed primary itself (F5-3 slice-3 review F2)', () => {
    // No DISTINCT backup exists: the fallback is impermissible — the
    // outage EXHAUSTS into the actionable pause (never a silent re-target
    // onto the failed primary, never a silent outage end).
    saveSettings('http://127.0.0.1:1', {
      reviewerAlternatives: ['fake-local'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.status).toBe('open');
  });

  it('pauses actionably when the provider settings are no longer configured', () => {
    // NO settings saved: a retryable outage cannot be retried or fallen
    // back from -> the actionable pause (not a silent drop).
    const candidate = seedReviewingRun();
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, 0),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('records the outage on a run that already left reviewing (no second pause)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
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
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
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
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      { actor: 'owner' },
    );
    expect(result.action).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('binds the failed invocation identity + policy — never a reloaded candidate (round-1 P1)', () => {
    // Round-1 P1: the chaining hook records the FAILED INVOCATION's binding
    // context (proposal identity, route, claim-time settings revision,
    // local-only constraint) — an old attempt can never seed a retry for a
    // NEW proposal, and the local-only constraint rides the chain.
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision, {
          proposalId: 'stale-proposal-id',
          proposalDigest: 'stale-digest',
          planRevisionId: 999,
        }),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: true,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending!.proposalId).toBe('stale-proposal-id');
    expect(pending!.proposalDigest).toBe('stale-digest');
    expect(pending!.planRevisionId).toBe(999);
    expect(pending!.failedInvocationId).toBe('inv-fixture-1');
    expect(pending!.localOnly).toBe(true);
    expect(pending!.routeAlias).toBe('fake-local'); // the invocation's route
    expect(pending!.settingsRevision).toBe(settings.revision);
  });

  it('targets the FIRST ELIGIBLE alternative for the fallback even when a stale alias leads the list (round-1 P3)', () => {
    // The WRITE path validates every reviewer alternative as a configured
    // alias; a document violating that invariant can only exist through
    // direct database access. Round-1 P3: availability AND selection use
    // the SAME ordered eligible list — the fallback targets the first
    // CONFIGURED alternative ('fake-alt'), never the stale leading alias
    // ('ghost-model'), and the recorded route fields are the target's
    // real ones (never a silent "unknown" retarget).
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
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Attempt 4: past the retry window; ONE eligible alternative ('fake-alt')
    // exists -> a fallback is scheduled at the FIRST ELIGIBLE route.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 4,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('fallback');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending!.routeAlias).toBe('fake-alt');
    expect(pending!.routeModel).toBe('fake-alt');
    expect(pending!.routeClassification).toBe('local');
    expect(pending!.operatorConfirmedLocal).toBe(true);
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

  it('pauses actionably when the settings drifted during the outage (round-1 P2-2 — never a silent outage end)', async () => {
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
    // Round-1 P2-2: the drift while the run still owns the outage pauses
    // actionably (a reviewer_outage flow issue + the plan-approval resume
    // surface) — never a silent outage end, and NEVER a re-dispatch on
    // stale/changed settings.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.status).toBe('open');
    // Zero provider sends for the stale attempt (the recheck precedes dispatch).
    expect(fake.requests()).toHaveLength(0);
  });

  it('re-dispatches a due FALLBACK schedule on its RECORDED target route (F5-3 slice 3)', async () => {
    // The fallback targets the schedule's recorded alternative — never the
    // current resolved reviewer route (a silent re-target).
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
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
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    const outcome = result.outcomes[0]!;
    if (outcome.outcome !== 'redispatched') {
      return;
    }
    expect(outcome.dispatch.status).toBe('completed');
    expect(outcome.dispatch.invocation.routeAlias).toBe('fake-alt');
    // The schedule settled (the outage ended — the fallback review applied).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    // The reviewer call + the capability probes targeted the fallback alias
    // ITSELF (never the default model's results).
    const completionModels = fake
      .requests()
      .filter((r) => r.url.includes('/chat/completions'))
      .map((r) => ((r.body ?? {}) as { model?: string }).model);
    expect(completionModels).toContain('fake-alt');
  });

  it('recovers a MISSING DEFAULT: the fallback target is probed ITSELF and receives the review (F5-3 slice-3 review F0)', async () => {
    // The endpoint's discovery lists ONLY the configured alternative —
    // the DEFAULT model is missing. The default's failed availability
    // must not suppress the target's OWN capability probes: the target
    // is probed itself (own availability + own checks) and the fallback
    // review APPLIES (the run advances).
    const fake = await makeFake(reviewerResponse(), { models: ['fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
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
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    const outcome = result.outcomes[0]!;
    if (outcome.outcome !== 'redispatched') {
      return;
    }
    // The fallback target RECEIVED the review on its OWN evidence and the
    // run ADVANCED (the missing default did not refuse the fallback).
    expect(outcome.dispatch.status).toBe('completed');
    expect(outcome.dispatch.invocation.routeAlias).toBe('fake-alt');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    // The capability probes + the review call targeted fake-alt ITSELF.
    const completionModels = fake
      .requests()
      .filter((r) => r.url.includes('/chat/completions'))
      .map((r) => ((r.body ?? {}) as { model?: string }).model);
    expect(completionModels).toContain('fake-alt');
    expect(completionModels).not.toContain('fake-local');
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
    // Round-1 P1: the chain binds the FAILED RE-DISPATCH's invocation record
    // (identity + route + claim-time settings revision) — never a reloaded
    // current candidate.
    const firstOutcome = result.outcomes[0]!;
    if (firstOutcome.outcome === 'redispatched') {
      expect(chained!.failedInvocationId).toBe(firstOutcome.dispatch.invocation.id);
    }
    expect(chained!.routeAlias).toBe('fake-local');
    expect(chained!.settingsRevision).toBe(settings.revision);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('pauses actionably when the schedule candidate is no longer current (round-1 P2-2 — the stale attempt never seeds a retry for the new proposal)', async () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // The schedule binds a proposal that is NOT the run's current candidate
    // (a new candidate was assembled during the outage) -> stale.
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
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // Round-1 P2-2: the run still owns the outage -> the actionable pause
    // (never a silent outage end); the stale attempt is never re-dispatched.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('pauses actionably when the provider settings were removed during the outage (round-1 P2-2)', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // The settings are removed before the retry is due.
    app.statement('DELETE FROM provider_settings').run();

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // Round-1 P2-2: the run still owns the outage -> the actionable pause
    // (never a silent outage end), with zero provider sends.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('expires without chaining when the re-dispatch fails NON-retryably', async () => {
    // Malformed reviewer output: the re-dispatch fails with a PERMANENT
    // observed-response failure (invalid JSON -> `provider_error`; round-1
    // P2-5 moved permanent rejections OUT of the retryable set) -> the
    // schedule expires; no further attempt is chained (the run keeps its
    // existing state — a permanent rejection never consumes the retry
    // budget).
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

  it('never sends the proposal to a destination changed during the outage — the drift pauses actionably (round-1 P1)', async () => {
    // The round-1 P1 scenario, end to end: a LOCAL-ONLY retry is due; the
    // operator changes the reviewer route to a CLOUD model WHILE the
    // re-dispatched call is in flight; a fully observed transient 503
    // fails the attempt. The chain is bound to the failed invocation's
    // route + claim-time revision + local-only constraint; the next tick
    // sees the settings drift and pauses actionably — the proposal is
    // NEVER sent to the new destination.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision, NOW_MS - 1000, true);

    let roleCallCount = 0;
    const changeRouteAndFail503: typeof fetch = async () => {
      roleCallCount += 1;
      // The operator re-saves settings MID-CALL: the reviewer route moves
      // to a cloud model (a new settings revision).
      saveProviderSettings(
        app,
        {
          endpoint: fake.url,
          defaultModel: 'fake-cloud',
          models: [
            { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
            { alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false },
          ],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        settings.revision,
        DEPS,
      );
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };

    const first = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
      providerDeps: { fetchImpl: changeRouteAndFail503 },
    });
    const firstOutcome = first.outcomes[0]!;
    expect(firstOutcome.outcome).toBe('redispatched');
    if (firstOutcome.outcome !== 'redispatched') {
      return;
    }
    // The first attempt settled (the chain replaces it).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    // The chain is BOUND to the failed re-dispatch's invocation: its route
    // (fake-local), its claim-time settings revision, localOnly=true.
    const chained = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(chained).toBeDefined();
    expect(chained!.failedInvocationId).toBe(firstOutcome.dispatch.invocation.id);
    expect(chained!.routeAlias).toBe('fake-local');
    expect(chained!.localOnly).toBe(true);
    expect(chained!.settingsRevision).toBe(settings.revision);

    // The retry is due; the settings DRIFTED during the outage -> the
    // actionable pause. The proposal is never sent to the new destination.
    const second = await processDueRetries(app, chained!.nextAttemptAt, DEPS);
    expect(second.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, chained!.id)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Exactly ONE role call ever left (the first re-dispatch); the drifted
    // attempt sent nothing to the cloud route.
    expect(roleCallCount).toBe(1);
  });

  it('a manual invocation conflict expires the claimed row and the batch CONTINUES (round-1 P2-1)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision);

    // A SECOND unrelated due row on another run — the batch must not stop
    // at the expected conflict.
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // A MANUAL review dispatch on run A is in flight (the role call is
    // gated) — it holds the single-active barrier.
    const gate = gatedFetch(fetch);
    const manualPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        providerDeps: { fetchImpl: gate.fetchImpl },
      },
    );
    await gate.entered;

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    expect(result.considered).toBe(2);
    // Row A: the PRE-TRANSMISSION claim conflict (the typed single-active
    // barrier) expires the claimed row — nothing was transmitted by the
    // refused attempt; the F5-1 uncertainty barrier is preserved (the
    // blocking invocation owns the review).
    const outcomeA = result.outcomes[0]!;
    expect(outcomeA.outcome).toBe('expired');
    if (outcomeA.outcome !== 'expired') {
      return;
    }
    expect(outcomeA.reason).toContain('pre-transmission dispatch conflict');
    expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('expired');
    // ...and the BATCH CONTINUES: row B (unrelated) re-dispatched normally.
    const outcomeB = result.outcomes[1]!;
    expect(outcomeB.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
    expect(getRun(app, runB.id)?.state).toBe('awaiting_acceptance');
    // Run A was NOT re-dispatched by the conflicted row (still reviewing —
    // the manual dispatch owns it).
    expect(getRun(app, runId)?.state).toBe('reviewing');

    gate.release({ validResponse: true });
    await manualPromise;
  });

  it('propagates an unexpected storage error — never misreported as a concurrency expiry (round-1 P2-1)', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    vi.mocked(claimRetrySchedule).mockImplementationOnce(() => {
      throw new Error('injected storage failure');
    });

    await expect(processDueRetries(app, NOW_MS, DEPS)).rejects.toThrow('injected storage failure');
    // The row was untouched (the claim never happened) — the error surfaced
    // instead of being swallowed as an expiry.
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('scheduled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('rolls back the whole settle+chain on an injected write failure (round-1 P2-3 — no partial outcome)', async () => {
    // An unreachable endpoint: the re-dispatch fails retryably (probe_error)
    // -> settle + chain. The chain's schedule event write fails -> the WHOLE
    // unit rolls back: the row stays dispatched (never settled-without-
    // continuation), no partial settle event, no chained schedule, the run
    // is unchanged.
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    eventsMock.failOn = 'reviewer.retry.scheduled';
    try {
      await expect(processDueRetries(app, NOW_MS, DEPS)).rejects.toThrow(
        'injected write failure on reviewer.retry.scheduled',
      );
    } finally {
      eventsMock.failOn = null;
    }

    // The settlement rolled back WITH the failed continuation (one unit):
    // the ORIGINAL row stays 'dispatched' and NO chained schedule was
    // committed — the only pending row is the original one (the chain's new
    // row rolled back with it).
    //
    // Round-2 P2-c (request d1347051): this 'dispatched' row is STRANDED,
    // NOT "the recoverable state the next pass resumes" — `listDueRetrySchedules`
    // loads ONLY 'scheduled' rows, and the re-dispatch's invocation already
    // committed separately (terminal `failed`). The active-schedule index
    // (status IN ('scheduled','dispatched')) also blocks a replacement. So an
    // injected one-off chain-write failure leaves the review stuck after
    // storage recovers UNLESS a recovery checkpoint reconciles the claimed
    // schedule to its retry invocation. Production ticking is NOT yet enabled
    // (dispatch integration = slice 3, restart/recovery tick = slice 4), so
    // this cannot strand a live review yet; the recovery checkpoint is recorded
    // as a slice-4 prerequisite in docs/dev/f5-3-outages-retries-fallback.md.
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(scheduleId);
    const eventTypes = readEvents(app, { runId }).events.map((event) => event.type);
    expect(eventTypes).not.toContain('reviewer.retry.settled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('the owning scheduler reconciles its OWN failed attempt on the next tick — the stranded row (live pid) is recovered, the exact invocation named, no provider send, unrelated due work advances (round-8 P2-3)', async () => {
    // Round-8 P2-3: a LOCAL settlement/chaining failure AFTER the dispatch
    // committed strands the row `dispatched` under the scheduler's OWN live
    // pid — the K3 liveness check would skip it on every pass until process
    // exit (the active index blocks a replacement). The scheduler records its
    // own failed attempt; the next recovery pass reconciles it (the known-failed
    // set bypasses the liveness check for exactly that row), while a row NOT in
    // the set (a live owner / a second instance mid-dispatch) keeps the K3
    // protection. Inject a one-off chain failure (run A), leave the service
    // running, tick again: run A's stranded row is reconciled to the EXACT
    // linked invocation (no provider send); run B's unrelated due work advances.
    saveSettings('http://127.0.0.1:1'); // unreachable -> probe_error (retryable)
    const candidate = seedReviewingRun(); // run A (module-level runId)
    const runAId = runId;
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision); // due NOW

    // Run B: an unrelated due row — but NOT yet due at the first tick.
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS + 60_000, // NOT due at tick 1
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const clock = createAdvancableClock(NOW_MS);
    const errors: unknown[] = [];
    const scheduler = createRetryScheduler({
      app,
      now: (): number => clock.nowMs(),
      intervalMs: 1_000_000, // the interval never fires — the test drives tick()
      deps: { actor: 'owner' },
      onError: (err): void => {
        errors.push(err);
      },
    });

    try {
      // TICK 1: run A's retry is due; the dispatch commits (the probe fails
      // retryably), then the LOCAL chain write fails (injected) -> the row is
      // stranded `dispatched` under the scheduler's OWN live pid + the id is
      // recorded. Run B is NOT yet due (not processed).
      eventsMock.failOn = 'reviewer.retry.scheduled';
      try {
        await scheduler.tick();
      } finally {
        eventsMock.failOn = null;
      }
      expect(errors).toHaveLength(1); // the pass failure is reported (never crashes)
      // Run A's row is STRANDED (dispatched) — the K3 liveness check would skip
      // it (the owner is the scheduler's own LIVE pid).
      expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('dispatched');

      // TICK 2: advance past run B's due time. The recovery reconciles run A's
      // stranded row (the scheduler KNOWS the attempt failed — the known-failed
      // set bypasses the liveness check); run B's unrelated due work advances.
      clock.setTime(NOW_MS + 61_000);
      await scheduler.tick();

      // Run A: the stranded row is RECONCILED (settled expired) — NO provider
      // send (the recovery reconciles to the EXACT linked invocation, never
      // re-dispatching). The reconciliation names the linked invocation.
      expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('expired');
      const invocationsA = listReviewerInvocations(app, { runId: runAId });
      expect(invocationsA).toHaveLength(1); // the tick-1 dispatch's invocation
      expect(invocationsA[0]!.status).toBe('failed');
      const reconciled = readEvents(app, { runId: runAId }).events.find(
        (event) => event.type === 'reviewer.retry.reconciled',
      );
      expect(reconciled).toBeDefined();
      expect((reconciled!.payload as { retryInvocationId?: string }).retryInvocationId).toBe(
        invocationsA[0]!.id,
      );
      // Run A is NOT re-dispatched (no second invocation, no new chain).
      expect(getPendingRetrySchedule(app, runAId, 'reviewer')).toBeUndefined();

      // Run B: the unrelated due work ADVANCED (processed — not skipped by run
      // A's failure): its row settled + the next attempt chained.
      expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
      expect(getPendingRetrySchedule(app, runB.id, 'reviewer')).toBeDefined();
    } finally {
      await scheduler.stop();
    }
  });

  it('a public cancel landing IMMEDIATELY AFTER the schedule claim is honored — the cancelled row stays terminal, no invocation, the batch continues (round-9 P2, boundary 1)', async () => {
    // Round-9 P2 (finding 1): a public cancel on a second connection landing
    // after claimRetrySchedule but BEFORE the scheduler's run read cancels the
    // row + transitions the run. The scheduler's run read sees the cancelled
    // run -> the run-left-reviewing settle hits the ALREADY-CANCELLED row:
    // settleRetrySchedule throws a typed conflict that (unwrapped) escapes the
    // per-row guard (aborting the batch + skipping the remaining due rows). The
    // settle now HONORS the terminal state (the row stays cancelled); the batch
    // CONTINUES (the unrelated due row is processed).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun(); // run A (module-level runId)
    const runAId = runId;
    const settings = loadProviderSettings(app)!;
    // Run A's row is due FIRST (earlier nextAttemptAt -> processed first).
    const scheduleIdA = seedDueRetry(candidate, settings.revision, NOW_MS - 2000);

    // Run B: an unrelated due row (processed after run A — the batch continues).
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000, // due, but AFTER run A
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The PUBLIC CANCEL lands IMMEDIATELY AFTER the schedule claim (before the
    // scheduler's run read): cancel the schedule + transition the run (the
    // run-cancel route's effect — a second connection).
    claimScheduleMock.after = (): void => {
      cancelRetrySchedules(app, runAId, DEPS);
      const liveA = getRun(app, runAId)!;
      transitionRun(
        app,
        runAId,
        {
          to: 'cancelled',
          expectedStateVersion: liveA.stateVersion,
          reason: 'operator cancellation',
        },
        DEPS,
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the cancel did NOT abort the pass).
    expect(result.considered).toBe(2);
    // Run A: the cancelled row is PRESERVED TERMINAL (the settle honored the
    // terminal state — no expired overwrite); NO invocation (the run-left-
    // reviewing path settled before any dispatch).
    expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('cancelled');
    expect(listReviewerInvocations(app, { runId: runAId })).toHaveLength(0);
    // Run B: the unrelated due work ADVANCED (the batch continued).
    expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
    expect(getRun(app, runB.id)?.state).toBe('awaiting_acceptance');
  });

  it('a public cancel landing at the dispatch EARLY state gate is a per-row outcome — the cancelled row stays terminal, no invocation, the batch continues (round-9 P2, boundary 2)', async () => {
    // Round-9 P2 (finding 1): a public cancel landing AFTER the scheduler's run
    // read (which saw `reviewing`) but BEFORE the dispatch's run read — the
    // dispatch's EARLY run-state gate sees the cancelled run. For a claimed
    // retry (expected binding) the refusal is routed through the typed
    // ReviewerRetryBindingError the batch guard handles per-row (a cancelled
    // row preserved terminal; the batch continues) instead of a plain error
    // that escapes the guard (aborting the batch).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun(); // run A
    const runAId = runId;
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision, NOW_MS - 2000); // due FIRST

    // Run B: an unrelated due row (processed after run A — the batch continues).
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000, // due, but AFTER run A
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The PUBLIC CANCEL lands at the scheduler's settings RECHECK read — the
    // boundary AFTER the scheduler's run read (which saw `reviewing`) and
    // BEFORE the dispatch's run read. The dispatch's EARLY state gate then
    // sees the cancelled run.
    settingsDrift.readHook = (): void => {
      cancelRetrySchedules(app, runAId, DEPS);
      const liveA = getRun(app, runAId)!;
      transitionRun(
        app,
        runAId,
        {
          to: 'cancelled',
          expectedStateVersion: liveA.stateVersion,
          reason: 'operator cancellation',
        },
        DEPS,
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the refusal did NOT abort the pass).
    expect(result.considered).toBe(2);
    // Run A: the cancelled row is PRESERVED TERMINAL (the batch guard resolved
    // the typed refusal per-row); NO invocation (the dispatch refused at the
    // EARLY gate — before the claim).
    expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('cancelled');
    expect(listReviewerInvocations(app, { runId: runAId })).toHaveLength(0);
    // Run B: the unrelated due work ADVANCED (the batch continued).
    expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
    expect(getRun(app, runB.id)?.state).toBe('awaiting_acceptance');
  });

  it('a dispatch FINALIZATION failure after a fully observed approval is tracked as known-failed — the next tick reconciles the stranded row to the EXACT linked invocation, no second provider send, unrelated due work advances (round-9 P2, finding 2)', async () => {
    // Round-9 P2 (finding 2): a dispatch FINALIZATION failure AFTER the
    // provider approval was fully observed (the completion event write fails ->
    // the finalize transaction rolls back -> the dispatch REJECTS) leaves the
    // schedule + linked invocation claims committed but the row STRANDED
    // `dispatched` under the scheduler's OWN live pid. The round-8 hook wrapped
    // only settleAndChain (after the dispatch returned) — a dispatch REJECTION
    // was never recorded, so every later tick skipped the row (live pid). The
    // WHOLE attempt is now tracked from the schedule claim: the rejection
    // leaves the id known-failed, and the next recovery pass reconciles the
    // stranded row to the EXACT linked invocation (no second provider send).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun(); // run A (module-level runId)
    const runAId = runId;
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision); // due NOW

    // Run B: an unrelated due row — but NOT yet due at the first tick.
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS + 60_000, // NOT due at tick 1
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    const clock = createAdvancableClock(NOW_MS);
    const errors: unknown[] = [];
    const scheduler = createRetryScheduler({
      app,
      now: (): number => clock.nowMs(),
      intervalMs: 1_000_000, // the interval never fires — the test drives tick()
      deps: { actor: 'owner' },
      onError: (err): void => {
        errors.push(err);
      },
    });

    try {
      // TICK 1: run A's retry is due; the dispatch claims + probes + the role
      // call OBSERVES the approval, then the completion event write FAILS
      // (injected) -> the finalize transaction rolls back -> the dispatch
      // REJECTS. The whole-attempt tracking records the id (the dispatch
      // rejection is NOT settleAndChain — the round-8 hook would miss it). Run
      // B is NOT yet due (not processed).
      eventsMock.failOn = 'review.invocation.completed';
      try {
        await scheduler.tick();
      } finally {
        eventsMock.failOn = null;
      }
      expect(errors).toHaveLength(1); // the pass failure is reported (never crashes)
      // Run A's row is STRANDED (dispatched) — the K3 liveness check would skip
      // it (the owner is the scheduler's own LIVE pid); the linked invocation
      // is barrier-held (dispatched — the finalize rolled back).
      expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('dispatched');

      // TICK 2: advance past run B's due time. The recovery reconciles run A's
      // stranded row (the scheduler KNOWS the attempt failed — the known-failed
      // set bypasses the liveness check); run B's unrelated due work advances.
      clock.setTime(NOW_MS + 61_000);
      await scheduler.tick();

      // Run A: the stranded row is RECONCILED (settled expired) — NO second
      // provider send (the recovery reconciles to the EXACT linked invocation,
      // never re-dispatching). The reconciliation names the linked invocation
      // (barrier-held — status 'dispatched').
      expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('expired');
      const invocationsA = listReviewerInvocations(app, { runId: runAId });
      expect(invocationsA).toHaveLength(1); // the tick-1 dispatch's invocation ONLY
      const reconciled = readEvents(app, { runId: runAId }).events.find(
        (event) => event.type === 'reviewer.retry.reconciled',
      );
      expect(reconciled).toBeDefined();
      expect((reconciled!.payload as { retryInvocationId?: string }).retryInvocationId).toBe(
        invocationsA[0]!.id,
      );
      // The actionable pause (the run still owned the outage — reviewing).
      expect(getRun(app, runAId)?.state).toBe('paused');
      expect(getOpenFlowIssue(app, runAId, 'reviewer_outage')).toBeDefined();

      // Run B: the unrelated due work ADVANCED (processed — not skipped by run
      // A's failure): its row settled + the review applied.
      expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
      expect(getRun(app, runB.id)?.state).toBe('awaiting_acceptance');
    } finally {
      await scheduler.stop();
    }
  });

  it('rolls back a partial exhaustion — no issue, no event, no pause without the transition (round-1 P2-3)', async () => {
    // Attempt 4 with no eligible alternative: the chain is EXHAUSTION. The
    // pause's event write fails -> the whole unit rolls back: NO flow issue,
    // NO exhaustion event, NO pause — the recoverable state is the untouched
    // dispatched row (the settlement rolled back with it).
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision, NOW_MS - 1000, false, 4);

    eventsMock.failOn = 'reviewer.outage.exhausted';
    try {
      await expect(processDueRetries(app, NOW_MS, DEPS)).rejects.toThrow(
        'injected write failure on reviewer.outage.exhausted',
      );
    } finally {
      eventsMock.failOn = null;
    }

    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeUndefined();
    const eventTypes = readEvents(app, { runId }).events.map((event) => event.type);
    expect(eventTypes).not.toContain('reviewer.outage.exhausted');
    expect(eventTypes).not.toContain('reviewer.retry.settled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('preserves a concurrently cancelled schedule terminal — no settle, no chaining (round-1 P2-4)', async () => {
    // The cancellation lands DURING the re-dispatched role call — BOTH the
    // invocation and the durable schedule are cancelled (the slice-4 cancel
    // flow). The late (valid) completion is refused (not-applied); the
    // scheduler must resolve the pass WITHOUT throwing on the cancelled row
    // and WITHOUT settling or chaining it.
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
    cancelRetrySchedules(app, runId, DEPS);
    gate.release({ validResponse: true });

    const result = await processPromise; // resolves — never throws

    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('cancelled');
    // The cancelled row stays terminal (never settled/expired by the
    // scheduler); no next attempt is created.
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('cancelled');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('chains after a fully observed transient 503 — the retryable case (round-1 P2-5)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const transient503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      providerDeps: { fetchImpl: transient503 },
    });

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    // The transient outage chains the next attempt (the window continues).
    const chained = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(chained).toBeDefined();
    expect(chained!.attemptNumber).toBe(3); // attempt 2 failed -> retry attempt 3
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('does NOT chain after a fully observed permanent 401 (round-1 P2-5 — the retry budget is not consumed)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const permanent401: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'bad credentials' } }), { status: 401 });

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      providerDeps: { fetchImpl: permanent401 },
    });

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // A permanent auth rejection never chains (no retry, no fallback).
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });
});

describe('round-2 review remediation (request d1347051)', () => {
  // --- P1: the TOCTOU claim-binding validation -------------------------
  it('the claim REFUSES a retry whose expected binding drifted before the claim — no proposal send to the changed destination (round-2 P1)', async () => {
    // The deterministic intervening settings save: the schedule's expected
    // binding is captured at the claim-time revision/route, THEN the operator
    // re-saves the settings (a second connection / the reviewer route moves to
    // a cloud model at a new revision). The retry re-dispatch carries the
    // (now stale) expected binding into the F5-1 claim, which validates it
    // against the CURRENT settings/route/candidate under the claim's OWN write
    // transaction — the drifted binding is refused and NOTHING is transmitted
    // (the TOCTOU gap closed; the proposal never reaches the new route).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const expectedBinding = {
      settingsRevision: settings.revision,
      routeAlias: 'fake-local',
      proposalId: candidate.proposalId,
      proposalDigest: candidate.proposalDigest,
      planRevisionId: candidate.planRevisionId,
    };
    // The INTERVENING save (new revision; the reviewer route moves to cloud).
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-cloud',
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false },
        ],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      settings.revision,
      DEPS,
    );

    await expect(
      dispatchReviewerReview(
        app,
        runId,
        { expectedBinding },
        { ...DEPS, serviceInstance: 'test-instance' },
      ),
    ).rejects.toThrow(/drifted before the retry claim|changed before the retry claim/);

    // No invocation was claimed (the refusal leaves NO claim behind) and the
    // proposal was NEVER sent to the changed destination.
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    expect(fake.requests()).toHaveLength(0);
  });

  // --- P2-d: the discovery transient-vs-permanent HTTP classification ----
  it('does NOT chain after a PERMANENT discovery HTTP rejection (a /v1/models 404 -> provider_error, round-2 P2-d)', async () => {
    // The endpoint ANSWERS the discovery request with a permanent rejection
    // (404): the probe's reachability disposition is 'permanent', so the
    // dispatch records the NON-retryable provider_error — a retry must not
    // chase a permanent rejection (the retry budget is not consumed).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const discovery404: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/v1/models')) {
        return new Response(JSON.stringify({ error: { message: 'no models endpoint' } }), {
          status: 404,
        });
      }
      return new Response(reviewerResponse(), { status: 200 });
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      probeDeps: { fetchImpl: discovery404 },
    });

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // A permanent discovery rejection never chains (no retry, no fallback).
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('chains after a TRANSIENT discovery failure (a /v1/models 503 -> probe_error, round-2 P2-d)', async () => {
    // The endpoint answers the discovery request with a TRANSIENT status
    // (503): the probe's reachability disposition is 'transient' -> the
    // retryable probe_error -> the scheduler chains the next attempt.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const discovery503: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/v1/models')) {
        return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
          status: 503,
        });
      }
      return new Response(reviewerResponse(), { status: 200 });
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      probeDeps: { fetchImpl: discovery503 },
    });

    expect(result.outcomes[0]!.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    // The transient discovery outage chains the next attempt.
    const chained = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(chained).toBeDefined();
    expect(chained!.attemptNumber).toBe(3);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  // --- P2-a: drift detected DURING the dispatch settles AND pauses --------
  it('settles AND pauses actionably when the dispatch is refused on settings drift at the apply gate (round-2 P2-a — never a silent expire)', async () => {
    // The role call SUCCEEDS (a fully observed response), but the settings
    // DRIFT during the call (the operator re-saves at a new revision). The
    // finalize's apply-gate revalidation refuses the stale completion
    // (settings_drifted) — and the scheduler must settle AND pause
    // actionably (the run still owns the outage), never a silent expire that
    // leaves a reviewing run with no issue and no pause.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    const driftDuringCall: typeof fetch = async () => {
      // The operator re-saves the settings WHILE the call is outstanding (a
      // new revision; the route is unchanged, so the revision is the drift).
      saveProviderSettings(
        app,
        {
          endpoint: fake.url,
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        settings.revision,
        DEPS,
      );
      // The OpenAI-style completion envelope the role-call transport expects
      // (the review JSON rides `choices[0].message.content`).
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          created: 0,
          model: 'fake-local',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reviewerResponse() },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200 },
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
      providerDeps: { fetchImpl: driftDuringCall },
    });

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // Round-2 P2-a: the drift-during-dispatch outcome settles AND pauses
    // actionably (a reviewer_outage flow issue + the plan-approval resume
    // surface) — never a silent expire.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // No further attempt is chained (the drift ends the outage at the pause).
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });
});

describe('round-3 review remediation (request 97a8997d)', () => {
  // --- P2: the expected claim-time BINDING refusal is settled AND paused ----
  it('settles AND pauses when the settings drift between the preflight and the claim — the row is never stranded and the batch continues (round-3 P2)', async () => {
    // The round-3 P2 scenario, end to end: a due retry's expected binding is
    // validated INSIDE the F5-1 claim (round-2 P1). A settings save that
    // lands AFTER the scheduler's preflight rechecks but BEFORE the atomic
    // claim (the TOCTOU boundary — there is no natural yield between them, so
    // the drift is injected immediately before the real claim via the
    // pass-through claim mock) makes the claim refuse the retry
    // (ReviewerRetryBindingError). The batch guard must handle that ordinary
    // pre-transmission policy refusal by settling the row AND pausing
    // actionably — never let it escape (which would strand the row
    // `dispatched`, leave the run reviewing with no issue/pause, and skip the
    // remaining due rows).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision);

    // A SECOND unrelated due row on another run — the batch must not stop at
    // the binding refusal.
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The INTERVENING settings save: applied IMMEDIATELY BEFORE the F5-1
    // claim reads state (the TOCTOU boundary). The reviewer route moves to a
    // cloud model at a NEW revision — the schedule's expected binding (the
    // claim-time revision + route) no longer matches the current state.
    claimMock.before = (): void => {
      saveProviderSettings(
        app,
        {
          endpoint: fake.url,
          defaultModel: 'fake-cloud',
          models: [
            { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
            { alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false },
          ],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        settings.revision,
        DEPS,
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the refusal did not abort the pass).
    expect(result.considered).toBe(2);
    expect(result.outcomes).toHaveLength(2);

    // Row A: the expected-binding refusal was handled — the row is settled
    // (terminal `expired`, NEVER stranded `dispatched`) and the run still
    // owning the outage is paused actionably.
    const outcomeA = result.outcomes[0]!;
    expect(outcomeA.outcome).toBe('expired');
    if (outcomeA.outcome !== 'expired') {
      return;
    }
    expect(outcomeA.reason).toContain('refused at the claim');
    expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Zero proposal sends + NO retry invocation: the claim was refused BEFORE
    // any transmission (the proposal never reached the changed destination).
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    // No further attempt is chained for the refused row.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();

    // Row B: the batch CONTINUED — the second (unrelated) due row was
    // processed (its outcome recorded), never skipped by the refusal.
    const outcomeB = result.outcomes[1]!;
    expect(['redispatched', 'expired']).toContain(outcomeB.outcome);
    expect(getRetrySchedule(app, scheduleIdB)?.status).not.toBe('scheduled');
  });

  it('settles AND pauses when the run candidate moves on between the preflight and the claim (round-3 P2 — the candidate-change boundary)', async () => {
    // The analogous candidate-change boundary: the run's candidate proposal
    // is REPLACED after the scheduler's preflight (which still sees the bound
    // candidate) but before the atomic claim. The claim's in-transaction
    // binding validation refuses the stale retry (ReviewerRetryBindingError);
    // the guard settles the row AND pauses — the stale attempt is never
    // re-targeted onto the new proposal, and nothing is transmitted.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    // The INTERVENING candidate change: a NEW proposal is assembled for the
    // run IMMEDIATELY BEFORE the claim (the bound candidate is no longer the
    // run's current candidate). `assembleProposal` is used directly (it does
    // NOT gate on the run state — only the orchestration's `submitRunProposal`
    // does), so the run stays `reviewing` while its candidate moves on; a
    // later clock makes the new proposal the CURRENT candidate (listProposals
    // orders by created_at, id).
    claimMock.before = (): void => {
      assembleProposal(
        app,
        { runId, analysisResult: { summary: 'a newer candidate' } },
        { now: (): Date => new Date('2026-12-07T13:00:00.000Z') },
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('refused at the claim');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Zero proposal sends + no retry invocation (the stale retry was refused
    // before transmission; it never targeted the new proposal).
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('refuses a retry whose schedule the public cancel won before the claim — no fresh invocation attached to the cancelled schedule, the row stays terminal, the batch continues (round-8 P2)', async () => {
    // Round-8 P2 (finding 2 — the pre-claim cancellation gap): a public
    // cancellation on a second connection lands AFTER the scheduler's preflight
    // but BEFORE the atomic invocation claim. The cancel cancels the schedule
    // (+ transitions the run). The claim's in-transaction validation (the live
    // run + the claimed-unlinked schedule) REFUSES the retry — without it the
    // claim would commit a fresh invocation and the link would attach it to the
    // CANCELLED schedule (a provider probe + new invocation could already
    // occur; the pre-send gate only stops the proposal transmission). The batch
    // guard resolves the cancelled row as a per-row terminal outcome (preserved
    // terminal; no settle, no chaining) and CONTINUES the unrelated row.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleIdA = seedDueRetry(candidate, settings.revision);

    // A SECOND unrelated due row on another run — the batch must not stop at
    // the cancelled row's refusal.
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The INTERVENING PUBLIC CANCEL: applied IMMEDIATELY BEFORE the F5-1 claim
    // reads state (the race boundary). It cancels run A's schedule + transitions
    // the run to cancelled (the run-cancel route's effect — a second connection).
    claimMock.before = (): void => {
      cancelRetrySchedules(app, runId, DEPS);
      const liveA = getRun(app, runId)!;
      transitionRun(
        app,
        runId,
        {
          to: 'cancelled',
          expectedStateVersion: liveA.stateVersion,
          reason: 'operator cancellation',
        },
        DEPS,
      );
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the refusal did not abort the pass).
    expect(result.considered).toBe(2);
    expect(result.outcomes).toHaveLength(2);

    // Row A: the claim was REFUSED (the cancelled schedule / moved-on run) —
    // NO fresh invocation. The claim refusal precedes the dispatch's probe, so
    // run A's attempt makes NO provider request either (the probe runs AFTER
    // the claim the refusal guards). Row B (unrelated) makes its own requests.
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    // The cancelled row is PRESERVED TERMINAL (never settled/expired by the
    // scheduler; no chaining) — the per-row terminal outcome.
    const outcomeA = result.outcomes[0]!;
    expect(outcomeA.outcome).toBe('expired');
    if (outcomeA.outcome !== 'expired') {
      return;
    }
    expect(outcomeA.reason).toContain('cancelled');
    expect(getRetrySchedule(app, scheduleIdA)?.status).toBe('cancelled');
    // The run is cancelled (the cancel transitioned it; no second pause).
    expect(getRun(app, runId)?.state).toBe('cancelled');

    // Row B: the batch CONTINUED — the unrelated due row was processed.
    const outcomeB = result.outcomes[1]!;
    expect(outcomeB.outcome).toBe('redispatched');
    expect(getRetrySchedule(app, scheduleIdB)?.status).toBe('settled');
    expect(getRun(app, runB.id)?.state).toBe('awaiting_acceptance');
  });
});

describe('round-4 review remediation (request 101200a7)', () => {
  // --- P2: the EARLY-gate remainder of the expected-binding refusal --------
  it("settles AND pauses when a local-only retry's reviewer route moves to cloud between the preflight and the dispatch settings read (round-4 P2 — the early-gate remainder)", async () => {
    // The round-4 remainder: a LOCAL-ONLY retry passes the scheduler's
    // preflight on LOCAL settings; a cloud reviewer save lands AFTER that
    // read but BEFORE the dispatch's phase-1 settings read, so the dispatch's
    // EARLY local-only gate (which runs BEFORE the claim the round-3 tests
    // inject at) would throw the plain localOnlyDenialError that escapes the
    // guard — stranding the row + aborting the batch. The early gate must
    // route the expected-binding retry through the typed refusal
    // (ReviewerRetryBindingError) -> the guard settles the row AND pauses.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision, NOW_MS - 1000, true);

    // A SECOND unrelated due row on another run — the batch must not stop at
    // the early-gate refusal (the finding's "continued batch processing").
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The drift: the reviewer route moves to a CLOUD model at a new revision,
    // returned from the 2nd settings read onward — i.e. AFTER the preflight
    // (read 1, local) but BEFORE the dispatch's settings read (read 2, cloud).
    settingsDrift.armed = true;
    settingsDrift.reads = 0;
    settingsDrift.drifted = {
      ...settings,
      defaultModel: 'fake-cloud',
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false },
      ],
      revision: settings.revision + 1,
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the early-gate refusal did not abort
    // the pass).
    expect(result.considered).toBe(2);
    expect(result.outcomes).toHaveLength(2);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('refused');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Zero proposal sends + no retry invocation (refused before transmission).
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    // Row B: the batch CONTINUED — the second (unrelated) due row was
    // processed (its outcome recorded), never skipped by the refusal.
    const outcomeB = result.outcomes[1]!;
    expect(['redispatched', 'expired']).toContain(outcomeB.outcome);
    expect(getRetrySchedule(app, scheduleIdB)?.status).not.toBe('scheduled');
  });

  it('settles AND pauses when the provider settings are REMOVED between the preflight and the dispatch settings read (round-4 P2 — the early-gate remainder)', async () => {
    // The settings-removal remainder: the preflight saw settings, but the
    // dispatch's phase-1 settings read (read 2) sees NULL. The early
    // settings-null gate must route the expected-binding retry through the
    // typed refusal (ReviewerRetryBindingError), not the plain
    // providerNotConfiguredError that would escape the guard (stranding the
    // row + aborting the batch).
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);

    // A SECOND unrelated due row on another run — the batch must not stop at
    // the early-gate refusal (the finding's "continued batch processing").
    let runB = createRun(app, { cardId, projectId, goal: 'feature-b' }, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'planning', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const revB = savePlanRevision(app, { runId: runB.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runB.id, revB.revision, DEPS);
    runB = transitionRun(
      app,
      runB.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    runB = transitionRun(
      app,
      runB.id,
      { to: 'executing', expectedStateVersion: runB.stateVersion },
      DEPS,
    );
    const propB = submitRunProposal(
      app,
      runB.id,
      { analysisResult: { summary: 'analysis' } },
      DEPS,
    ).proposal;
    const scheduleIdB = scheduleRetry(
      app,
      {
        runId: runB.id,
        proposalId: propB.id,
        proposalDigest: propB.proposalDigest,
        planRevisionId: revB.id,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;

    // The drift: settings REMOVED (null) from the 2nd read onward.
    settingsDrift.armed = true;
    settingsDrift.reads = 0;
    settingsDrift.drifted = null;

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    // The batch CONSIDERED BOTH rows (the early-gate refusal did not abort
    // the pass).
    expect(result.considered).toBe(2);
    expect(result.outcomes).toHaveLength(2);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('refused');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    // Row B: the batch CONTINUED — the second (unrelated) due row was
    // processed (its outcome recorded), never skipped by the refusal.
    const outcomeB = result.outcomes[1]!;
    expect(['redispatched', 'expired']).toContain(outcomeB.outcome);
    expect(getRetrySchedule(app, scheduleIdB)?.status).not.toBe('scheduled');
  });
});

describe('route-targeted fallback — impermissible targets (F5-3 slice 3, D4)', () => {
  // The acceptance mapping: "permitted and forbidden fallback" + "local-only
  // denial" — an impermissible fallback target (removed, or denied by the
  // local-only policy) is REFUSED through the typed refusal path: the row
  // is settled AND the run pauses actionably (the reviewer_outage issue) —
  // never a silent re-target onto another route, never a silent outage end.

  function seedFallbackSchedule(
    settings: { revision: number },
    candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
    over: {
      routeAlias?: string;
      routeClassification?: 'local' | 'cloud' | 'unknown';
      operatorConfirmedLocal?: boolean;
      localOnly?: boolean;
    } = {},
  ): number {
    return scheduleRetry(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        attemptNumber: 5,
        phase: 'fallback',
        routeAlias: over.routeAlias ?? 'fake-alt',
        routeModel: over.routeAlias ?? 'fake-alt',
        routeClassification: over.routeClassification ?? 'local',
        operatorConfirmedLocal: over.operatorConfirmedLocal ?? true,
        localOnly: over.localOnly ?? false,
        settingsRevision: settings.revision,
        nextAttemptAt: NOW_MS - 1000,
        windowStartAt: NOW_MS - 120_000,
        failureCode: 'provider_transient',
      },
      DEPS,
    ).id;
  }

  it('settles AND pauses when the fallback target is removed at the same revision before dispatch', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedFallbackSchedule(settings, candidate);

    // The hand-edited drift (SAME revision): the target is no longer
    // configured when the dispatch reads the settings. The pass-through
    // settings mock places it exactly between the scheduler's preflight
    // (read 1, real) and the dispatch's phase-1 settings read (read 2).
    settingsDrift.armed = true;
    settingsDrift.reads = 0;
    settingsDrift.drifted = {
      ...settings,
      models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
      reviewerAlternatives: [],
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    expect(result.considered).toBe(1);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('refused');
    expect(outcome.reason).toContain('no longer a configured alias');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Zero proposal sends + no retry invocation (refused before the claim).
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('settles AND pauses when the local-only policy denies the cloud fallback target', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    // The configured alternative is a CLOUD route (a legitimate settings
    // document); the schedule's bound local-only constraint must be
    // honoured at dispatch — the cloud target is impermissible.
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'cloud', operatorConfirmedLocal: false },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedFallbackSchedule(settings, candidate, {
      routeClassification: 'cloud',
      operatorConfirmedLocal: false,
      localOnly: true,
    });

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });

    expect(result.considered).toBe(1);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    if (outcome.outcome !== 'expired') {
      return;
    }
    expect(outcome.reason).toContain('refused');
    expect(outcome.reason).toContain('local-only');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // Zero proposal sends + no retry invocation (refused before the claim) —
    // the fallback is NEVER re-targeted onto the local route or sent to the
    // cloud destination.
    expect(fake.requests()).toHaveLength(0);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('ends with the ACTIONABLE pause when the endpoint does not offer the fallback target (F5-3 slice-3 review F1)', async () => {
    // The default is healthy and offered; the fallback target is NOT in
    // the endpoint's discovery list. The denial is capability_denied on
    // the target's OWN missing availability — ADR 0008: the outage ends
    // with the actionable pause (never a silent expire that leaves the
    // run reviewing with no issue and no pause).
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedFallbackSchedule(settings, candidate);

    const result = await processDueRetries(app, NOW_MS, DEPS);

    expect(result.outcomes[0]!.outcome).toBe('expired');
    // Terminal schedule + durable, target-specific pause.
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.status).toBe('open');
    expect(issue!.reason).toContain('fake-alt');
    expect(issue!.reason).toContain('capability_denied');
    // ZERO proposal sends: every recorded chat call is a capability
    // probe — the review was never transmitted to any route.
    const chatCalls = fake.requests().filter((r) => r.url.includes('/chat/completions'));
    expect(chatCalls.length).toBeGreaterThan(0);
    for (const call of chatCalls) {
      const body = call.body as { messages?: { content?: string }[] } | undefined;
      expect(['Call the probe_tool function now.', 'Return a JSON object.']).toContain(
        body?.messages?.[0]?.content,
      );
    }
  });

  it('ends with the ACTIONABLE pause when the fallback target fails its OWN capability gate (F5-3 slice-3 review F1)', async () => {
    // The endpoint offers the target, but the target's capability probe
    // fails: it is denied on its OWN evidence (capability_denied) — the
    // default's healthy headline checks never override the target's own
    // gate.
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedFallbackSchedule(settings, candidate);

    // The capability probe against fake-alt fails (a 500 on ITS chat
    // completions); discovery + the default's probes pass through.
    const probeFailAlt: typeof fetch = async (url, init) => {
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : undefined;
      if (body?.model === 'fake-alt') {
        return new Response('capability probe boom', { status: 500 });
      }
      return fetch(url, init);
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      probeDeps: { fetchImpl: probeFailAlt },
    });

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.reason).toContain('fake-alt');
    expect(issue!.reason).toContain('capability_denied');
    // ZERO proposal sends: no recorded chat call carried the review.
    const chatCalls = fake.requests().filter((r) => r.url.includes('/chat/completions'));
    for (const call of chatCalls) {
      const body = call.body as { messages?: { content?: string }[] } | undefined;
      expect(['Call the probe_tool function now.', 'Return a JSON object.']).toContain(
        body?.messages?.[0]?.content,
      );
    }
  });

  it('ends with the ACTIONABLE pause when the fallback exhausts the route with a PERMANENT provider rejection (F5-3 slice-3 review F1)', async () => {
    // The endpoint offers the target and its capability probes pass; the
    // ROLE CALL observes a PERMANENT 401 rejection (provider_error). The
    // fallback exhausts the available route -> the actionable pause.
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedFallbackSchedule(settings, candidate);

    // The role call against the fallback target observes a permanent 401;
    // everything else passes through to the fake. The counter proves the
    // proposal was sent EXACTLY ONCE (never re-sent after the rejection).
    let fallbackCalls = 0;
    const rejectAlt: typeof fetch = async (url, init) => {
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : undefined;
      if (body?.model === 'fake-alt') {
        fallbackCalls += 1;
        return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
          status: 401,
        });
      }
      return fetch(url, init);
    };

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      providerDeps: { fetchImpl: rejectAlt },
    });

    expect(result.outcomes[0]!.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue!.reason).toContain('fake-alt');
    expect(issue!.reason).toContain('provider_error');
    expect(fallbackCalls).toBe(1);
  });
});

describe('dispatch integration — the initial dispatch chains its retryable outage (F5-3 slice 3)', () => {
  // The dispatch-failure integration (the module contract): the review
  // route's INITIAL dispatch failure chains the persisted retry window
  // (ADR 0008) through the wrapper the route applies — a RETRYABLE failure
  // persists the schedule; a non-retryable failure / completion / durable
  // uncertainty leaves the state untouched; an ALREADY-pending schedule
  // keeps ownership of the chain (one pending per (run, role)).

  it('chains a retry when the initial dispatch fails with a retryable outage (observed 503)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    // The probe passes against the fake; the role call observes a TRANSIENT
    // 503 — the retryable infrastructure outage (round-1 P2-5).
    const transient503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        providerDeps: { fetchImpl: transient503 },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('provider_transient');
    // The retry window STARTS: attempt 2 (the first retry) is persisted,
    // bound to the failed invocation (+5s — the first ADR 0008 delay).
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.nextAttemptAt).toBe(NOW_MS + 5000);
    expect(pending!.failedInvocationId).toBe(result.invocation.id);
    expect(pending!.proposalId).toBe(candidate.proposalId);
    expect(pending!.proposalDigest).toBe(candidate.proposalDigest);
    expect(pending!.planRevisionId).toBe(candidate.planRevisionId);
    expect(pending!.routeAlias).toBe('fake-local');
    expect(pending!.settingsRevision).toBe(settings.revision);
    expect(pending!.localOnly).toBe(false);
    expect(pending!.failureCode).toBe('provider_transient');
    // The run stays reviewing (the outage continues on the schedule).
    expect(getRun(app, runId)?.state).toBe('reviewing');
    // The scheduled event is recorded (auditable).
    const eventTypes = readEvents(app, { runId }).events.map((event) => event.type);
    expect(eventTypes).toContain('reviewer.retry.scheduled');
  });

  it('chained deadlines are ABSOLUTE — anchored at the first failure, never stretched by attempt duration (F5-3 slice-3 review F4)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    seedReviewingRun();

    // The chain-time clock IS the episode's window start (F4). It starts at
    // NOW_MS and the test ADVANCES it to simulate attempt duration.
    const T0 = NOW_MS;
    let nowMs = T0;
    const advancingNow = (): Date => new Date(nowMs);
    const transient503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });

    const first = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        now: advancingNow,
        providerDeps: { fetchImpl: transient503 },
      },
    );
    expect(first.status).toBe('failed');
    const s1 = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(s1!.phase).toBe('retry');
    expect(s1!.attemptNumber).toBe(2);
    expect(s1!.nextAttemptAt).toBe(T0 + 5_000);
    expect(s1!.windowStartAt).toBe(T0);

    // Attempt duration stretches REAL time: the scheduler ticks 60s later
    // (a slow attempt, a busy tick queue — whatever the cause). The
    // re-dispatch observes the SAME transient 503 (the outage continues).
    nowMs = T0 + 60_000;
    await processDueRetries(app, nowMs, {
      ...DEPS,
      now: advancingNow,
      providerDeps: { fetchImpl: transient503 },
    });

    // The chained deadline stays ABSOLUTE: attempt 3 is due at T0 + 15s
    // (ADR 0008 anchors at the FIRST failure) — NEVER a gap-based
    // T0 + 65s. The late row keeps its absolute deadline; the scheduler
    // processes it on the next tick (already due).
    const s2 = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(s2!.phase).toBe('retry');
    expect(s2!.attemptNumber).toBe(3);
    expect(s2!.nextAttemptAt).toBe(T0 + 15_000);
    expect(s2!.windowStartAt).toBe(T0);
    expect(s2!.status).toBe('scheduled');
    expect(s1!.id).not.toBe(s2!.id);
    expect(getRetrySchedule(app, s1!.id)!.status).toBe('settled');
  });

  it('chains the retry window when the probe fails reachability (probe_error — unreachable endpoint)', async () => {
    // No fake: the endpoint is unreachable (connection refused) — the
    // TRANSIENT reachability failure (round-2 P2-d) -> retryable probe_error.
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('probe_error');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.failureCode).toBe('probe_error');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('leaves state on a NON-retryable failure (observed 401 -> provider_error: no schedule)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    seedReviewingRun();
    // A PERMANENT observed rejection never consumes the retry budget
    // (round-1 P2-5): no schedule, the run keeps its F5-1 state.
    const permanent401: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'bad credentials' } }), { status: 401 });

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        providerDeps: { fetchImpl: permanent401 },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('provider_error');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('does not chain a COMPLETED dispatch (the review applied; no schedule)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('completed');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('does not chain a NOT-APPLIED outcome (durable uncertainty — the F5-1 barrier owns it)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    seedReviewingRun();
    // The role call settles LOCALLY without an observed response (a
    // transport failure): durable uncertainty -> not-applied. The scheduler
    // NEVER blind-replays an uncertain remote call — no chaining.
    const transportFailure: typeof fetch = async () => {
      throw new Error('connection reset');
    };

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        providerDeps: { fetchImpl: transportFailure },
      },
    );

    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('provider_settlement_uncertain');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('skips chaining when a pending schedule already tracks the outage (one pending per run+role)', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // A retry is ALREADY pending (e.g. the operator re-dispatched manually
    // while a retry was pending): the existing schedule owns the chain (it
    // rechecks the proposal identity + settings at its own dispatch).
    const seededId = seedDueRetry(candidate, settings.revision, NOW_MS + 60_000, false, 3);

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('probe_error');
    // Exactly ONE pending schedule — the seeded one, UNCHANGED (never a
    // second pending row; the dispatch result is still returned).
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending?.id).toBe(seededId);
    expect(pending?.attemptNumber).toBe(3);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('carries the local-only constraint into the chained schedule', async () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();

    const result = await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      { localOnly: true },
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('failed');
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.localOnly).toBe(true);
  });

  it('honors the injected outage config window', async () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();

    await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      {
        ...DEPS,
        serviceInstance: 'test-instance',
        outageConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: 2 },
      },
    );

    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.nextAttemptAt).toBe(NOW_MS + 1000);
  });

  it('chains on the INTERNAL clock when no clock is injected', async () => {
    saveSettings('http://127.0.0.1:1');
    seedReviewingRun();

    await dispatchReviewerReviewWithOutageChain(
      app,
      runId,
      {},
      { actor: 'owner', serviceInstance: 'test-instance' },
    );

    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    // The real clock + the first ADR 0008 delay (5s) ahead.
    expect(pending!.nextAttemptAt).toBeGreaterThan(Date.now() + 4000);
  });
});

describe('slice-3 review round 2 (G1/G2): recorded-outcome recovery + durable stage-2 records', () => {
  // The round-2 remediation surface (the route-level regressions live in
  // command-routes.test.ts): the recovery MAPPING (a stale-claim reap
  // recovers the recorded outcome from the claim-atomic dispatch bridge)
  // + the durable stage-2 records (scheduled / paused / superseded) +
  // the records module itself.

  function claimFor(
    candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
    idempotencyKey?: string,
    localOnly = false,
  ): ReviewerInvocationRecord {
    return claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
        ...(idempotencyKey === undefined
          ? {}
          : {
              dispatchBridge: {
                idempotencyKey,
                intentHash: `intent-${idempotencyKey}`,
                localOnly,
              },
            }),
      },
      DEPS,
    );
  }

  /** The recovery context matching claimFor's intent hash. */
  function recoveryContext(key: string): { runId: number; intentHash: string } {
    return { runId, intentHash: `intent-${key}` };
  }

  function failedResult(invocation: ReviewerInvocationRecord): ReviewDispatchResult {
    return { status: 'failed', applied: false, invocation, failureCode: 'provider_transient' };
  }

  it('recovers a terminal FAILED invocation as the exact failed result (G2)', () => {
    const candidate = seedReviewingRun();
    const invocation = claimFor(candidate, 'key-failed');
    failReviewerInvocation(
      app,
      invocation.id,
      { code: 'provider_transient', reason: 'upstream boom' },
      DEPS,
    );

    const recovery = recoverRecordedDispatchOutcome(
      app,
      'key-failed',
      recoveryContext('key-failed'),
    );
    expect(recovery.kind).toBe('replayed');
    if (recovery.kind !== 'replayed') {
      return;
    }
    expect(recovery.result.status).toBe('failed');
    expect(recovery.result.applied).toBe(false);
    expect(recovery.result.failureCode).toBe('provider_transient');
    expect(recovery.result.failureReason).toBe('upstream boom');
    expect(recovery.result.invocation.id).toBe(invocation.id);
  });

  it('recovers COMPLETED, CANCELLED and ABANDONED invocations as their reconstructed outcomes (G2)', () => {
    const candidate = seedReviewingRun();
    // Sequential claims on the SAME run (the single-active barrier): each
    // invocation is terminal before the next claim.
    const done = claimFor(candidate, 'key-done');
    completeReviewerInvocation(app, done.id, { result: '{"review":1}' }, DEPS);
    const cancelled = claimFor(candidate, 'key-cancelled');
    cancelReviewerInvocation(app, cancelled.id, DEPS);
    const abandoned = claimFor(candidate, 'key-abandoned');
    markUncertainReviewerInvocation(
      app,
      abandoned.id,
      { localSettlementReason: 'local settlement unobserved' },
      DEPS,
    );
    abandonUncertainReviewerInvocation(app, abandoned.id, { reason: 'authorized recovery' }, DEPS);

    const doneRecovery = recoverRecordedDispatchOutcome(
      app,
      'key-done',
      recoveryContext('key-done'),
    );
    expect(doneRecovery.kind).toBe('replayed');
    if (doneRecovery.kind === 'replayed') {
      expect(doneRecovery.result.status).toBe('completed');
      expect(doneRecovery.result.applied).toBe(true);
    }
    const cancelledRecovery = recoverRecordedDispatchOutcome(
      app,
      'key-cancelled',
      recoveryContext('key-cancelled'),
    );
    expect(cancelledRecovery.kind).toBe('replayed');
    if (cancelledRecovery.kind === 'replayed') {
      expect(cancelledRecovery.result.status).toBe('not-applied');
      expect(cancelledRecovery.result.applied).toBe(false);
    }
    const abandonedRecovery = recoverRecordedDispatchOutcome(
      app,
      'key-abandoned',
      recoveryContext('key-abandoned'),
    );
    expect(abandonedRecovery.kind).toBe('replayed');
    if (abandonedRecovery.kind === 'replayed') {
      expect(abandonedRecovery.result.status).toBe('not-applied');
    }
  });

  it('treats a NON-terminal invocation as barrier-owned — never a blind replay (G2)', () => {
    const candidate = seedReviewingRun();
    const invocation = claimFor(candidate, 'key-live');
    const recovery = recoverRecordedDispatchOutcome(app, 'key-live', recoveryContext('key-live'));
    expect(recovery.kind).toBe('barrier-owned');
    if (recovery.kind !== 'barrier-owned') {
      return;
    }
    expect(recovery.invocation.id).toBe(invocation.id);
  });

  it('returns none for a missing key or a key without an association (G2)', () => {
    seedReviewingRun();
    expect(recoverRecordedDispatchOutcome(app, undefined, { runId, intentHash: 'x' }).kind).toBe(
      'none',
    );
    expect(
      recoverRecordedDispatchOutcome(app, 'key-unknown', recoveryContext('key-unknown')).kind,
    ).toBe('none');
  });

  it('replays a failed invocation WITHOUT a failure code defensively (G2)', () => {
    const candidate = seedReviewingRun();
    const invocation = claimFor(candidate, 'key-null-code');
    failReviewerInvocation(app, invocation.id, { code: 'provider_transient', reason: 'x' }, DEPS);
    // Defensive: a failed row without a code (not reachable through the
    // validated write path) replays WITHOUT the failureCode field.
    app.db.exec(
      `UPDATE reviewer_invocations SET failure_code = NULL WHERE id = '${invocation.id}'`,
    );

    const recovery = recoverRecordedDispatchOutcome(
      app,
      'key-null-code',
      recoveryContext('key-null-code'),
    );
    expect(recovery.kind).toBe('replayed');
    if (recovery.kind !== 'replayed') {
      return;
    }
    expect(recovery.result.failureCode).toBeUndefined();
  });

  it('records SUPERSEDED when the run is gone (G1)', () => {
    const candidate = seedReviewingRun();
    const fixture = failedInvocationFixture(candidate, 0);
    // A run that has LEFT the review (a fresh run in its initial state):
    // the replay never restarts a foreign outage — the supersession is
    // recorded durably (the run exists, so the record's event is valid).
    const foreign = createRun(app, { cardId, projectId, goal: 'foreign' }, DEPS);
    completeOutageChainFromOutcome(
      app,
      foreign.id,
      { localOnly: false },
      failedResult(fixture),
      DEPS,
    );

    const record = getOutageChainRecord(app, fixture.id);
    expect(record).toBeDefined();
    expect(record!.disposition).toBe('superseded');
    expect(record!.detail).toContain('no longer reviewing');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('records SUPERSEDED when the bound candidate is no longer current (G1)', () => {
    seedReviewingRun();
    const staleCandidate = {
      proposalId: 'stale-proposal',
      proposalDigest: 'stale-digest',
      planRevisionId: 999,
    };
    const fixture = failedInvocationFixture(staleCandidate, 0);
    completeOutageChainFromOutcome(app, runId, { localOnly: false }, failedResult(fixture), DEPS);

    const record = getOutageChainRecord(app, fixture.id);
    expect(record).toBeDefined();
    expect(record!.disposition).toBe('superseded');
    expect(record!.detail).toContain('current candidate');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('records PAUSED when the chain applies the actionable pause (G1)', () => {
    const candidate = seedReviewingRun();
    // NO settings saved (fresh db): the chain cannot retry or fall back ->
    // the actionable pause -> the record is 'paused' (atomic with it).
    const fixture = failedInvocationFixture(candidate, 0);
    completeOutageChainFromOutcome(app, runId, { localOnly: false }, failedResult(fixture), DEPS);

    const record = getOutageChainRecord(app, fixture.id);
    expect(record).toBeDefined();
    expect(record!.disposition).toBe('paused');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it.each([null, 'invalid timestamp'])(
    'anchors a recovered retry to the service clock when terminalAt is %j',
    (terminalAt) => {
      saveSettings('http://127.0.0.1:1');
      const candidate = seedReviewingRun();
      const settings = loadProviderSettings(app)!;
      const fixture = { ...failedInvocationFixture(candidate, settings.revision), terminalAt };

      completeOutageChainFromOutcome(app, runId, {}, failedResult(fixture), DEPS);

      expect(getOutageChainRecord(app, fixture.id)?.disposition).toBe('scheduled');
      expect(getPendingRetrySchedule(app, runId, 'reviewer')).toMatchObject({
        windowStartAt: NOW_MS,
        nextAttemptAt: NOW_MS + 5000,
        failedInvocationId: fixture.id,
      });
    },
  );

  it('records without a detail and reads a missing record as undefined (records module)', () => {
    seedReviewingRun();
    const record = recordOutageChainDisposition(
      app,
      { invocationId: 'inv-plain', runId, disposition: 'scheduled' },
      { actor: 'owner' },
    );
    expect(record.detail).toBeNull();
    expect(getOutageChainRecord(app, 'inv-plain')?.detail).toBeNull();
    expect(getOutageChainRecord(app, 'inv-missing')).toBeUndefined();
  });

  it('two same-outcome completions resolve with ONE schedule + ONE disposition (H3)', () => {
    const candidate = seedReviewingRun();
    saveSettings('http://127.0.0.1:1');
    const fixture = failedInvocationFixture(candidate, 0);
    const result = failedResult(fixture);

    // The FIRST completion: the genuinely missing stage -> the schedule +
    // the 'scheduled' record commit as ONE transaction.
    completeOutageChainFromOutcome(app, runId, { localOnly: false }, result, DEPS);
    const first = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(first).toBeDefined();
    expect(getOutageChainRecord(app, fixture.id)?.disposition).toBe('scheduled');

    // The SECOND completion (the concurrent same-outcome resolve — the
    // writer lock serializes the two transactions): the committed record
    // replays CLEANLY — no second schedule, no surfaced conflict.
    expect(() =>
      completeOutageChainFromOutcome(app, runId, { localOnly: false }, result, DEPS),
    ).not.toThrow();
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(first!.id);
    // ONE disposition (the record is unchanged) + ONE schedule.
    expect(getOutageChainRecord(app, fixture.id)?.disposition).toBe('scheduled');
  });

  it('never rebinds an existing bridge key — a matching intent does not authorize a new invocation (I2 claim guard)', () => {
    seedReviewingRun();
    recordDispatchBridgeClaim(app, {
      idempotencyKey: 'key-guard',
      runId,
      invocationId: 'inv-first',
      intentHash: 'intent-one',
      localOnly: true,
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    // A MATCHING re-claim (same run + intent) is REFUSED: a matching intent
    // identifies the SAME logical operation and must not authorize a new
    // invocation — the first association + receipt are preserved.
    expect(() =>
      recordDispatchBridgeClaim(app, {
        idempotencyKey: 'key-guard',
        runId,
        invocationId: 'inv-second',
        intentHash: 'intent-one',
        localOnly: true,
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    ).toThrow(DispatchBridgeConflictError);
    expect(getDispatchBridgeClaim(app, 'key-guard')?.invocationId).toBe('inv-first');
    // An UNRELATED claim (different intent) is equally refused.
    expect(() =>
      recordDispatchBridgeClaim(app, {
        idempotencyKey: 'key-guard',
        runId,
        invocationId: 'inv-third',
        intentHash: 'intent-two',
        localOnly: false,
        createdAt: '2026-06-01T00:00:02.000Z',
      }),
    ).toThrow(DispatchBridgeConflictError);
    expect(getDispatchBridgeClaim(app, 'key-guard')?.invocationId).toBe('inv-first');
    // A DIFFERENT RUN is equally refused.
    expect(() =>
      recordDispatchBridgeClaim(app, {
        idempotencyKey: 'key-guard',
        runId: runId + 1000,
        invocationId: 'inv-fourth',
        intentHash: 'intent-one',
        localOnly: true,
        createdAt: '2026-06-01T00:00:03.000Z',
      }),
    ).toThrow(DispatchBridgeConflictError);
    expect(getDispatchBridgeClaim(app, 'key-guard')?.invocationId).toBe('inv-first');
  });

  it('a deterministic interleaving: recovery sees no bridge, the atomic claim sees the winning association — the refusal preserves the first association + receipt (I2)', () => {
    const candidate = seedReviewingRun();
    // A's recovery reads NO bridge (nothing committed under the key yet).
    expect(
      recoverRecordedDispatchOutcome(app, 'key-race', {
        runId,
        intentHash: 'intent-key-race',
      }).kind,
    ).toBe('none');
    // B wins the race: B's claim creates the invocation + the bridge
    // association; B's dispatch fails retryably; B's receipt is recorded.
    const bInvocation = claimFor(candidate, 'key-race');
    failReviewerInvocation(
      app,
      bInvocation.id,
      { code: 'provider_transient', reason: 'b saw 503' },
      DEPS,
    );
    // The receipt carries the COMMITTED failed invocation (the exact
    // record the dispatch returns — re-fetched post-failure).
    const bFailed = getReviewerInvocation(app, bInvocation.id);
    recordDispatchBridgeOutcome(
      app,
      'key-race',
      bInvocation.id,
      JSON.stringify({
        status: 'failed',
        applied: false,
        invocation: bFailed,
        failureCode: 'provider_transient',
      }),
    );
    // A resumes: A's claim (same run + intent — a MATCHING intent) sees
    // the WINNING association — it must REFUSE (never a new invocation).
    expect(() => claimFor(candidate, 'key-race')).toThrow(DispatchBridgeConflictError);
    // B's association + receipt are preserved.
    const bridge = getDispatchBridgeClaim(app, 'key-race');
    expect(bridge?.invocationId).toBe(bInvocation.id);
    expect(bridge?.outcomeJson).toContain('b saw 503');
    // A's refusal routes to existing-outcome recovery: A's recovery now
    // replays B's committed outcome (never a second invocation).
    const aRecovery = recoverRecordedDispatchOutcome(app, 'key-race', {
      runId,
      intentHash: 'intent-key-race',
    });
    expect(aRecovery.kind).toBe('replayed');
    if (aRecovery.kind === 'replayed') {
      expect(aRecovery.result.status).toBe('failed');
      expect(aRecovery.result.failureCode).toBe('provider_transient');
      expect(aRecovery.result.invocation.id).toBe(bInvocation.id);
    }
  });
});

describe('P2-c recovery checkpoint + restart tick (F5-3 slice 4)', () => {
  // The recovery checkpoint reconciles STRANDED `dispatched` schedule rows
  // (claimed for dispatch but never settled — the process died between
  // `claimRetrySchedule` and `settleAndChain`) WITHOUT another provider
  // send: the row settles `expired` + the run pauses actionably; a
  // barrier-owned retry invocation stays under the F5-1 barrier (the
  // abandonment/recovery path resolves it). The restart tick
  // (`resumePersistedSchedules`) runs the checkpoint BEFORE resuming the due
  // `scheduled` rows, so the active-schedule index never blocks a
  // replacement. A prerequisite of the production tick.

  /** Seed a due retry + CLAIM it (stranded `dispatched`, never settled). */
  function seedStrandedDispatched(
    candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
    settingsRevision: number,
  ): number {
    const scheduleId = seedDueRetry(candidate, settingsRevision);
    claimRetrySchedule(app, scheduleId, DEPS);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    return scheduleId;
  }

  it('reconciles a stranded `dispatched` row — settled expired + the run pauses, WITHOUT another provider send (P2-c)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);

    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(1);
    // The stranded row settles `expired` (it is NEVER re-dispatched).
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    // The run pauses actionably (the outage is unresolved; conservative —
    // never a silent outage end, never silently continue).
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // NO provider send + NO retry invocation claimed by the checkpoint.
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    // The settlement + the reconciliation are recorded.
    const eventTypes = readEvents(app, { runId }).events.map((event) => event.type);
    expect(eventTypes).toContain('reviewer.retry.reconciled');
    expect(eventTypes).toContain('reviewer.retry.settled');
  });

  it('reconciles a stranded row whose link is a KNOWN ABSENCE with the conservative "transmission could not be established" reason — never the unsupported "nothing was transmitted" (round-8 P3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // The link points to a record that is a KNOWN ABSENCE (a dangling link):
    // point retry_invocation_id at a non-existent invocation (the typed 404
    // not-found the lookup raises) — NOT the no-link case. The lookup must NOT
    // conflate this with "nothing was transmitted".
    app
      .statement('UPDATE reviewer_retry_schedule SET retry_invocation_id = ? WHERE id = ?')
      .run('inv-dangling-absent', scheduleId);

    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    const event = readEvents(app, { runId }).events.find(
      (candidate2) => candidate2.type === 'reviewer.retry.reconciled',
    );
    expect(event).toBeDefined();
    const payload = event!.payload as {
      reason: string;
      retryInvocationId?: string;
      retryInvocationStatus?: string | null;
    };
    // The conservative reason: transmission COULD NOT BE ESTABLISHED (a KNOWN
    // record absence / dangling link) — NEVER the unsupported "nothing was
    // transmitted" the no-link case may carry.
    expect(payload.reason).toContain('COULD NOT BE ESTABLISHED');
    expect(payload.reason).toContain('KNOWN record absence');
    expect(payload.reason).not.toContain('nothing was transmitted');
    // The dangling link's id is recorded; the status is unknown (null).
    expect(payload.retryInvocationId).toBe('inv-dangling-absent');
    expect(payload.retryInvocationStatus).toBeNull();
  });

  it('leaves a barrier-owned retry invocation to the F5-1 barrier — never re-dispatched or force-settled (P2-c)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // The stranded row's retry invocation WAS claimed (the process died
    // after the claim, before settling) — it is barrier-owned.
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);

    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // The barrier-owned invocation is LEFT to the F5-1 barrier (the
    // abandonment/recovery path resolves it) — NOT force-settled, NOT
    // re-dispatched by the checkpoint.
    expect(getReviewerInvocation(app, invocation.id)?.status).toBe('dispatched');
    expect(listReviewerInvocations(app, { runId })).toHaveLength(1);
    // The run pauses actionably (the stranded attempt is unresolved).
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('the restart tick reconciles stranded rows BEFORE resuming the due scheduled rows, and is idempotent (P2-c)', async () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const strandedId = seedStrandedDispatched(candidate, settings.revision);

    // The restart tick: the recovery checkpoint reconciles the stranded row
    // (settled expired + the run pauses) BEFORE the due-row resume. The
    // stranded row is now `expired` (not `scheduled`), so the resume pass
    // finds no due rows for the run.
    const first = await resumePersistedSchedules(app, NOW_MS, RECOVERY_DEPS);
    expect(first.recovered.considered).toBe(1);
    expect(first.recovered.reconciled).toBe(1);
    expect(getRetrySchedule(app, strandedId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(first.resumed.considered).toBe(0);

    // Idempotent: a second tick finds no stranded rows (the first reconciled
    // it) and resumes nothing.
    const second = await resumePersistedSchedules(app, NOW_MS, RECOVERY_DEPS);
    expect(second.recovered.considered).toBe(0);
    expect(second.recovered.reconciled).toBe(0);
    expect(second.resumed.considered).toBe(0);
    expect(getRetrySchedule(app, strandedId)?.status).toBe('expired');
  });

  it('the STARTUP tick (createServer) runs the recovery checkpoint at server startup (P2-c)', async () => {
    // The production-tick wiring: createServer runs the restart/recovery
    // tick at startup (against the provided db) — a stranded `dispatched`
    // row is reconciled BEFORE the server is returned. (Lazy import: the
    // server module is only loaded for this integration check.)
    const { createServer } = await import('../../src/server/index.js');
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const strandedId = seedStrandedDispatched(candidate, settings.revision);

    const server = await createServer({
      db: app,
      clientDir: null,
      logger: false,
      // Round-1 K3: simulate a DEAD owner so the startup recovery reconciles
      // the stranded row (production uses real PID liveness — the stranded
      // row's owner here is the (simulated-crashed) claiming process).
      isProcessAlive: (): boolean => false,
    });
    try {
      // The startup tick reconciled the stranded row + paused the run.
      expect(getRetrySchedule(app, strandedId)?.status).toBe('expired');
      expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
      expect(getRun(app, runId)?.state).toBe('paused');
      expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
      // NO provider send (the checkpoint never re-dispatches).
      expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  // ---- Round-1 K2 (request 83fdd5e4): the recovery checkpoint reconciles a
  // stranded `dispatched` row to its EXACT retry invocation via the
  // schedule->retry-invocation link (recorded ATOMICALLY with the claim),
  // never the run's current non-terminal invocation (misattribution) and
  // never "nothing was claimed" when the retry already committed a terminal
  // outcome. The link rides the claim: a retry re-dispatch that claims an
  // invocation links it to the schedule (migration v25).

  it('links the retry invocation to the schedule ATOMICALLY with the claim (round-1 K2)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // The scheduler CLAIMS the schedule before the retry re-dispatches
    // (scheduled -> dispatched) — the real flow's state at the invocation
    // claim (the claim's in-transaction validation requires a claimed,
    // unlinked schedule; the round-8 P2 cancel-race guard).
    claimRetrySchedule(app, scheduleId, DEPS);
    // Before the claim the row carries NO link.
    expect(getRetrySchedule(app, scheduleId)?.retryInvocationId).toBeNull();
    // The retry's invocation claim carries the schedule id — the link is
    // recorded in the SAME write transaction as the claim.
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
        retryScheduleId: scheduleId,
      },
      DEPS,
    );
    expect(getRetrySchedule(app, scheduleId)?.retryInvocationId).toBe(invocation.id);
  });

  it('reconciles a stranded row to its EXACT linked invocation after a terminal failure + restart — no provider send (round-1 K2)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // The retry claimed its invocation (the link rides the claim) + the
    // attempt committed a TERMINAL provider failure — but the schedule
    // settlement/chain FAILED, stranding the row `dispatched`.
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
        retryScheduleId: scheduleId,
      },
      DEPS,
    );
    failReviewerInvocation(
      app,
      invocation.id,
      { code: 'provider_transient', reason: 'the retry attempt failed retryably' },
      DEPS,
    );
    expect(getRetrySchedule(app, scheduleId)?.retryInvocationId).toBe(invocation.id);

    // The restart/recovery tick: the checkpoint reconciles the stranded row
    // to its EXACT linked invocation (terminal evidence) — NEVER "no
    // invocation was claimed" (the K2 miss for a terminal linked attempt).
    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    // The run pauses actionably (the outage is unresolved).
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getRun(app, runId)?.resumeState).toBe('awaiting_plan_approval');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // NO provider send + NO NEW invocation claimed by the checkpoint (the
    // linked invocation is preserved terminal — terminal evidence).
    expect(listReviewerInvocations(app, { runId })).toHaveLength(1);
    expect(getReviewerInvocation(app, invocation.id)?.status).toBe('failed');
    // The reconciliation names the EXACT linked invocation + its status.
    const reconciled = readEvents(app, { runId }).events.find(
      (event) => event.type === 'reviewer.retry.reconciled',
    );
    expect(reconciled?.payload).toMatchObject({
      scheduleId,
      retryInvocationId: invocation.id,
      retryInvocationStatus: 'failed',
    });
    expect(reconciled?.payload?.reason).toContain(invocation.id);
  });

  it('does NOT misattribute an unrelated active invocation — the checkpoint reconciles the LINKED invocation, leaving the unrelated one to the barrier (round-1 K2)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // The stranded row's OWN retry invocation (linked) — committed a
    // terminal failure before the settlement failed.
    const linked = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
        retryScheduleId: scheduleId,
      },
      DEPS,
    );
    failReviewerInvocation(
      app,
      linked.id,
      { code: 'provider_transient', reason: 'the retry attempt failed retryably' },
      DEPS,
    );
    // An UNRELATED active (non-terminal) invocation on the SAME run — the
    // pre-K2 checkpoint would attribute THIS (the run's current non-terminal
    // invocation) to the stranded schedule.
    const unrelated = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(getReviewerInvocation(app, unrelated.id)?.status).toBe('dispatched');

    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // The reconciliation names the LINKED invocation — NOT the unrelated one.
    const reconciled = readEvents(app, { runId }).events.find(
      (event) => event.type === 'reviewer.retry.reconciled',
    );
    expect(reconciled?.payload).toMatchObject({
      scheduleId,
      retryInvocationId: linked.id,
      retryInvocationStatus: 'failed',
    });
    // The unrelated invocation is LEFT to the F5-1 barrier (untouched) — the
    // barrier is NOT weakened by the reconciliation.
    expect(getReviewerInvocation(app, unrelated.id)?.status).toBe('dispatched');
    expect(listReviewerInvocations(app, { runId })).toHaveLength(2);
    // The run pauses actionably.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  // ---- Round-1 K3 (request 83fdd5e4): the recovery checkpoint reconciles a
  // stranded `dispatched` row ONLY when its OWNER PROCESS is provably dead —
  // mirroring the F4.1 workspace-reservation ownership model (v9 `owner_pid`,
  // F4 review #9, the pattern the K3 finding names via reservations.ts). A
  // SECOND service instance sharing the database never expires a LIVE retry;
  // an UNKNOWN (NULL — legacy) owner is left alone (conservative).

  it('records the OWNER PROCESS on the claimed row — the liveness evidence recovery uses (round-1 K3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // Before the claim the row carries NO owner.
    expect(getRetrySchedule(app, scheduleId)?.ownerPid).toBeNull();
    // The claim records the owner process (deps.pid ?? process.pid).
    claimRetrySchedule(app, scheduleId, { ...DEPS, pid: 4242 });
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    expect(getRetrySchedule(app, scheduleId)?.ownerPid).toBe(4242);
  });

  it('leaves a stranded row with a LIVE owner alone — a second instance never expires a live retry (round-1 K3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // The K3 scenario: the row is `dispatched` but its owner is ALIVE (a
    // second instance / the same instance mid-dispatch). Recovery must NOT
    // expire a live retry.
    const result = reconcileStrandedDispatchedSchedules(app, {
      ...DEPS,
      isProcessAlive: (): boolean => true,
    });
    // CONSIDERED but NOT reconciled — the live owner keeps its row.
    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    // The run is NOT paused + NO reconciliation event (the live retry owns it).
    expect(getRun(app, runId)?.state).toBe('reviewing');
    const eventTypes = readEvents(app, { runId }).events.map((event) => event.type);
    expect(eventTypes).not.toContain('reviewer.retry.reconciled');
  });

  it('reconciles a stranded row whose owner is PROVABLY DEAD — the orphan-cleanup intent (round-1 K3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    claimRetrySchedule(app, scheduleId, { ...DEPS, pid: 4242 });
    // The owner (4242) is DEAD; every other pid is alive.
    const result = reconcileStrandedDispatchedSchedules(app, {
      ...DEPS,
      isProcessAlive: (pid): boolean => pid !== 4242,
    });
    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
  });

  it('leaves a stranded row with a NULL (legacy/unknown) owner alone — conservative, never invalidate what cannot be proven orphaned (round-1 K3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    claimRetrySchedule(app, scheduleId, DEPS);
    // Simulate a LEGACY row (a pre-v26 claim recorded no owner):
    app
      .statement('UPDATE reviewer_retry_schedule SET owner_pid = NULL WHERE id = ?')
      .run(scheduleId);
    // Even when EVERY pid would be judged dead, a NULL owner is UNKNOWN —
    // recovery leaves it alone (conservative).
    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);
    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('uses the REAL PID liveness predicate by default — a stranded row owned by a LIVE process is never expired (round-1 K3)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // The stranded row's owner is the CURRENT process (the claim records
    // deps.pid ?? process.pid) — and this process IS running.
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // NO predicate injected: the recovery uses the REAL PID liveness
    // (the F4.1 helper — process.kill(pid, 0); a self-signal always
    // succeeds). The live owner keeps its row — the production default is
    // the conservative one.
    const result = reconcileStrandedDispatchedSchedules(app, DEPS);
    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('dispatched');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('reconciles a stranded row whose linked invocation was ABANDONED — terminal evidence names it, the abandonment is untouched (round-1 K2)', () => {
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedStrandedDispatched(candidate, settings.revision);
    // The retry claimed its invocation (the link rides the claim); the
    // remote outcome stayed UNCERTAIN and the authorized abandonment
    // resolved it TERMINAL (`abandoned`) — but the schedule settlement
    // failed, stranding the row `dispatched`.
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: settings.revision,
        serviceInstance: 'test-instance',
        retryScheduleId: scheduleId,
      },
      DEPS,
    );
    markUncertainReviewerInvocation(
      app,
      invocation.id,
      { localSettlementReason: 'local settlement unobserved' },
      DEPS,
    );
    abandonUncertainReviewerInvocation(app, invocation.id, { reason: 'authorized recovery' }, DEPS);
    expect(getReviewerInvocation(app, invocation.id)?.status).toBe('abandoned');

    const result = reconcileStrandedDispatchedSchedules(app, RECOVERY_DEPS);

    expect(result.considered).toBe(1);
    expect(result.reconciled).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    // The abandonment is TERMINAL evidence — the reconciliation names it.
    const reconciled = readEvents(app, { runId }).events.find(
      (event) => event.type === 'reviewer.retry.reconciled',
    );
    expect(reconciled?.payload).toMatchObject({
      scheduleId,
      retryInvocationId: invocation.id,
      retryInvocationStatus: 'abandoned',
    });
    // The abandoned invocation is UNTOUCHED (the checkpoint never re-settles
    // a committed outcome); NO provider send.
    expect(getReviewerInvocation(app, invocation.id)?.status).toBe('abandoned');
    expect(listReviewerInvocations(app, { runId })).toHaveLength(1);
  });
});

describe('F5-3 acceptance mapping (slice 5)', () => {
  // The plan's F5-3 acceptance tests (docs/dev/f5-3-outages-retries-fallback.md
  // "Acceptance mapping"), driven by the advancable fake clock (F5-0 §7).
  //
  // Covered HERE (end to end): fake-clock scheduling and exhaustion,
  // provider failure distinguished from a finding, no local runtime/usage
  // quota, restart (the startup tick resumes the persisted schedule),
  // duplicate triggers, cancellation at the boundary.
  //
  // Covered by the EXISTING slice-2/3 suites above (the chaining hook +
  // `processDueRetries` describes, reviewer-approved): permitted and forbidden
  // fallback (the fallback targets the first DISTINCT eligible alternative;
  // the only-alternative-is-the-failed-primary case exhausts into the
  // actionable pause) and local-only denial (a local-only task policy denies
  // a cloud fallback target at dispatch -> the actionable pause). The late-
  // response row is preserved by the F5-1 gates (the cancellation tests above
  // + the F5-1 dispatch/invocation suites).

  const CHANGE_REQUESTED = JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'changes_requested',
    findings: [
      {
        severity: 'error',
        message: 'the handler does not guard the empty list',
      },
    ],
    observedCheckIds: [],
  });

  it('fake-clock scheduling and exhaustion: retries fire at +5/+15/+30s, the window exhausts -> the fallback is scheduled', async () => {
    // The headline acceptance row: an advancable fake clock drives
    // `processDueRetries` tick by tick — each retry fires at its ABSOLUTE
    // window deadline (+5/+15/+30s after the first failure), and after the
    // retry window exhausts the FALLBACK is scheduled (+60s) bound to the
    // eligible alternative.
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveSettings(fake.url, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    const clock = createAdvancableClock(NOW_MS);
    const deps = {
      now: clock.now,
      actor: 'owner' as const,
      serviceInstance: 'test-instance',
    };
    // The first failure anchors the window at NOW_MS. Every role call
    // observes a transient 503 (a retryable outage) -> each attempt fails +
    // chains the next at its ABSOLUTE deadline.
    const transient503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    const passDeps = { ...deps, providerDeps: { fetchImpl: transient503 } };

    // Attempt 2 is due at windowStart + 5s (as the chaining hook records it).
    let scheduleId = scheduleRetry(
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
        nextAttemptAt: NOW_MS + 5_000,
        windowStartAt: NOW_MS,
        failureCode: 'provider_transient',
      },
      deps,
    ).id;

    // BEFORE attempt 2's deadline: nothing is due (the clock never fires
    // early — deterministic scheduling).
    clock.setTime(NOW_MS + 4_000);
    expect((await processDueRetries(app, clock.nowMs(), passDeps)).considered).toBe(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('scheduled');

    // +5s: attempt 2 fires (503 -> chains attempt 3 at the ABSOLUTE +15s).
    clock.setTime(NOW_MS + 5_000);
    expect((await processDueRetries(app, clock.nowMs(), passDeps)).considered).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    let chained = getPendingRetrySchedule(app, runId, 'reviewer')!;
    expect(chained.attemptNumber).toBe(3);
    expect(chained.nextAttemptAt).toBe(NOW_MS + 15_000);
    scheduleId = chained.id;

    // +15s: attempt 3 fires (chains attempt 4 at the ABSOLUTE +30s).
    clock.setTime(NOW_MS + 15_000);
    expect((await processDueRetries(app, clock.nowMs(), passDeps)).considered).toBe(1);
    chained = getPendingRetrySchedule(app, runId, 'reviewer')!;
    expect(chained.attemptNumber).toBe(4);
    expect(chained.nextAttemptAt).toBe(NOW_MS + 30_000);
    scheduleId = chained.id;

    // +30s: attempt 4 fires — the retry window EXHAUSTS -> the FALLBACK is
    // scheduled at the ABSOLUTE +60s, bound to the eligible alternative.
    clock.setTime(NOW_MS + 30_000);
    expect((await processDueRetries(app, clock.nowMs(), passDeps)).considered).toBe(1);
    chained = getPendingRetrySchedule(app, runId, 'reviewer')!;
    expect(chained.phase).toBe('fallback');
    expect(chained.routeAlias).toBe('fake-alt');
    expect(chained.nextAttemptAt).toBe(NOW_MS + 60_000);
    // The run is still reviewing (the outage is unresolved; no silent end).
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('provider failure is distinguished from a finding: an outage is an invocation FAILURE (retry chained), never a review; a changes_requested review is NOT retried', async () => {
    // An outage (a fully observed transient 503) is an invocation FAILURE:
    // the invocation is `failed` (retryable -> a retry is chained), the run
    // stays `reviewing`, and NO review/finding is recorded.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    const transient503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
      providerDeps: { fetchImpl: transient503 },
    });
    const failed = listReviewerInvocations(app, { runId }).filter((row) => row.status === 'failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0]!.failureCode).toBe('provider_transient');
    // NO review was recorded for the outage (it is a failure, not a finding);
    // the run stays reviewing + the retry chain continues.
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeDefined();
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');

    // A reviewer `changes_requested` is a REVIEW OUTCOME — recorded, NOT
    // retried (no outage schedule is chained for it).
    const fake2 = await makeFake(CHANGE_REQUESTED);
    saveSettings(fake2.url);
    const candidate2 = seedReviewingRun();
    const settings2 = loadProviderSettings(app)!;
    seedDueRetry(candidate2, settings2.revision);
    await processDueRetries(app, NOW_MS, { ...DEPS, serviceInstance: 'test-instance' });
    // The changes_requested review WAS RECORDED (a review outcome — the run
    // left `reviewing` for a fix cycle) AND no retry schedule was chained (a
    // review outcome is never retried as an outage). Asserting the run state
    // is what makes this prove the distinction: a VALID changes_requested
    // review advances the run, whereas a validation failure (the earlier
    // invalid-severity fixture) would chain nothing WITHOUT recording a
    // review — the same assertion, the wrong evidence.
    expect(getRun(app, runId)?.state).toBe('executing');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('no local runtime/usage quota is silently introduced: the outage config carries only the retry/fallback knobs', () => {
    // F5-3 adds NO runtime/token/cost quota. The ONLY outage configuration is
    // the retry window + the fallback delay (ReviewerOutageConfig) — no
    // quota field/gate exists anywhere in the outage config.
    const config = DEFAULT_REVIEWER_OUTAGE_CONFIG;
    expect(Object.keys(config).sort()).toEqual(['fallbackDelaySeconds', 'retryDelaysSeconds']);
    expect(config.retryDelaysSeconds).toEqual([5, 15, 30]);
    expect(config.fallbackDelaySeconds).toBe(60);
    // The normalized config (fail-closed validation) carries the SAME two
    // knobs — never a quota.
    const normalized = normalizeOutageConfig({
      retryDelaysSeconds: [1, 2],
      fallbackDelaySeconds: 3,
    });
    expect(Object.keys(normalized).sort()).toEqual(['fallbackDelaySeconds', 'retryDelaysSeconds']);
  });

  it('restart: a persisted scheduled row survives a restart; the startup tick resumes it (fake-clock)', async () => {
    // The persisted schedule survives a restart (the DB is durable); the
    // startup tick (resumePersistedSchedules) resumes the DUE row.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision, NOW_MS - 1000);

    // The restart tick at a time AFTER the row's deadline resumes it.
    const clock = createAdvancableClock(NOW_MS);
    clock.setTime(NOW_MS);
    const result = await resumePersistedSchedules(app, clock.nowMs(), {
      ...DEPS,
      serviceInstance: 'test-instance',
    });
    // No stranded rows (the recovery checkpoint found none); the due row was
    // resumed (re-dispatched + settled — the review completed).
    expect(result.recovered.considered).toBe(0);
    expect(result.resumed.considered).toBe(1);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('settled');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('duplicate triggers: a repeated/duplicate tick never double-dispatches a settled row', async () => {
    // The single-active index + the atomic claim: a DUPLICATE trigger (a
    // second tick after the row settled) never double-dispatches.
    const fake = await makeFake(reviewerResponse());
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    seedDueRetry(candidate, settings.revision, NOW_MS - 1000);

    // The first tick dispatches + settles (the review completes).
    const first = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });
    expect(first.considered).toBe(1);
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    const callsAfterFirst = fake
      .requests()
      .filter((r) => r.url.includes('/chat/completions')).length;

    // The DUPLICATE trigger: a second tick finds NO due row (the row settled;
    // the review completed -> the run advanced) — nothing is re-dispatched.
    const second = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });
    expect(second.considered).toBe(0);
    const callsAfterSecond = fake
      .requests()
      .filter((r) => r.url.includes('/chat/completions')).length;
    expect(callsAfterSecond).toBe(callsAfterFirst);
  });

  it('cancellation at the boundary: a cancelled schedule is never dispatched (cancel before the retry fires)', async () => {
    // User cancellation marks the pending schedule `cancelled`; the scheduler
    // NEVER dispatches a cancelled row (a late/duplicate trigger is moot).
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision, NOW_MS - 1000);

    // The user cancels the run's pending schedules.
    cancelRetrySchedules(app, runId, DEPS);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('cancelled');

    // The scheduler never dispatches the cancelled row (even though it is due).
    const result = await processDueRetries(app, NOW_MS, DEPS);
    expect(result.considered).toBe(0);
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('cancelled');
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });
});

describe('round-1 remediation (request 83fdd5e4, commit 26a82ea)', () => {
  // The five P2 findings of the round-1 verdict (REVIEW_FAILED at 26a82ea).
  // Each regression is RED-verified (fails at 26a82ea) and turns GREEN with
  // the fix. K5 (startup-log content) first; K4/K2/K3/K1 follow below.

  it('K5: the startup tick logs ONLY operational counts — never the raw reviewer result or the run snapshot', async () => {
    // Round-1 K5: the startup info log serialized the WHOLE resumed result —
    // every redispatched outcome embedded the full ReviewDispatchResult,
    // including the invocation's RAW reviewer result (findings/evidence) and
    // the run snapshot. The startup log must carry operational COUNTS + safe
    // identifiers only; review content stays in its access-controlled stores.
    const { createServer } = await import('../../src/server/index.js');
    const MARKER = 'K5-STARTUP-LOG-FIXTURE-MARKER-7Q2X';
    // The reviewer result carries a fixture marker (in a finding) — the
    // redispatched outcome's dispatch embeds it (invocation.result).
    const fake = await makeFake(
      JSON.stringify({
        schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
        outcome: 'changes_requested',
        findings: [{ severity: 'error', message: MARKER }],
        observedCheckIds: [],
      }),
    );
    saveSettings(fake.url);
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // A DUE scheduled row -> the startup tick re-dispatches it; the review
    // completes and the redispatched outcome embeds the dispatch result.
    seedDueRetry(candidate, settings.revision, NOW_MS - 1000);

    // Capture the startup log via an injected pino logger instance (a real
    // logger Fastify accepts) writing into an in-memory stream.
    const captured: string[] = [];
    const captureStream = new Writable({
      write(
        chunk: unknown,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ): void {
        captured.push(String(chunk));
        callback();
      },
    });
    const captureLogger = pino({ level: 'info' }, captureStream);

    const server = await createServer({
      db: app,
      clientDir: null,
      loggerInstance: captureLogger,
    });
    try {
      const logBlob = captured.join('\n');
      // The operational summary IS logged (the message + the counts).
      expect(logBlob).toContain('Resumed the persisted reviewer retry schedule');
      expect(logBlob).toMatch(/resumedConsidered/);
      // The raw reviewer result (the fixture marker) must NEVER reach the
      // startup log — only summary fields.
      expect(logBlob).not.toContain(MARKER);
    } finally {
      await server.close();
    }
  });

  it('K1: a failing scheduler pass is reported via onError — the server still starts; the stranded row is untouched (the next pass retries)', async () => {
    // Round-1 K1: the lifecycle-managed scheduler must NEVER crash the
    // server on a pass failure — the failure is reported via onError (the
    // next pass retries; the pass is idempotent). The injected throwing
    // liveness predicate fails the startup pass at its recovery boundary
    // (the stranded row's owner probe); the recovery transaction rolls
    // back, the server starts, and the failure is logged.
    const { createServer } = await import('../../src/server/index.js');
    saveSettings('http://127.0.0.1:1');
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const strandedId = seedDueRetry(candidate, settings.revision);
    claimRetrySchedule(app, strandedId, DEPS);

    // Capture the log via an injected pino logger instance (the K5 pattern).
    const captured: string[] = [];
    const captureStream = new Writable({
      write(
        chunk: unknown,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ): void {
        captured.push(String(chunk));
        callback();
      },
    });
    const captureLogger = pino({ level: 'info' }, captureStream);

    const server = await createServer({
      db: app,
      clientDir: null,
      loggerInstance: captureLogger,
      // The liveness probe THROWS -> the startup pass fails -> onError.
      isProcessAlive: (): boolean => {
        throw new Error('injected liveness failure');
      },
    });
    try {
      // The server STARTED (a pass failure never crashes the scheduler) and
      // the failure is reported (the next pass retries).
      expect(captured.join('\n')).toContain('The retry scheduler pass failed');
      // The stranded row is UNTOUCHED (the recovery transaction rolled
      // back) + the run is NOT paused (no partial outcome).
      expect(getRetrySchedule(app, strandedId)?.status).toBe('dispatched');
      expect(getRun(app, runId)?.state).toBe('reviewing');
      expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F5 remediation slice 3 (finding 3, P2): the PRODUCTION retry timing.
//
// ADR 0008: "the retry window and each delay are CONFIGURABLE". The
// operator-configured timing rides the versioned provider settings document
// (migration v33); the chain entry (`scheduleNextOutageAttempt` — the
// function the review route's stage-2 completer AND the scheduler's
// settleAndChain call in production, with NO injected config) resolves the
// effective config from the CURRENT stored settings on EVERY decision:
// changed settings apply to the next decision, absent settings keep the
// shipped ADR 0008 defaults, and a malformed stored config (external
// tampering — every write path validates) fails CLOSED as the actionable
// pause. The restart-processing side (the lifecycle scheduler reading the
// stored config after a file-DB close/reopen) is in retry-scheduler.test.ts.
// ---------------------------------------------------------------------------
describe('finding 3 — operator retry timing at the production chain entry', () => {
  it('the initial-scheduling chain applies the STORED changed timing (not the defaults)', () => {
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 3 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    expect(settings.retryConfig).toEqual({ retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 3 });

    // The production shape: NO injected outageConfig — the chain entry
    // resolves the timing from the stored settings document.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    // The CONFIGURED first delay (1s), never the default 5s.
    expect(result.phase).toBe('retry');
    expect(result.delayMs).toBe(1000);
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending?.nextAttemptAt).toBe(NOW_MS + 1000);
  });

  it('the stored window LENGTH drives the fallback timing (configured fallback delay)', () => {
    saveSettings('http://127.0.0.1:1', {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
      retryConfig: { retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 3 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    // A failure AFTER the configured retry window (attempt 3 of the
    // [1, 2] window) -> the fallback at the CONFIGURED 3s, never the
    // default 60s.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 3,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.phase).toBe('fallback');
    expect(result.attemptNumber).toBe(4); // len(delays) + 2 with the 2-entry window
    expect(result.delayMs).toBe(3000);
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending?.nextAttemptAt).toBe(NOW_MS + 3000);
    expect(pending?.routeAlias).toBe('fake-alt');
  });

  it('settings WITHOUT retryConfig keep the shipped ADR 0008 defaults (default preservation)', () => {
    saveSettings('http://127.0.0.1:1'); // no retryConfig — the NULL-column state
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    expect(settings.retryConfig).toBeUndefined();

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    // The ADR 0008 default first delay (5s) — the defaults are the
    // consumers' resolution of the ABSENT field, unchanged.
    expect(result.delayMs).toBe(5000);
  });

  it('an injected outageConfig still overrides the stored config (the test seam is preserved)', () => {
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: 2 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      { ...DEPS, outageConfig: { retryDelaysSeconds: [7], fallbackDelaySeconds: 8 } },
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    // The INJECTED config wins over the stored one (1s stored vs 7s injected).
    expect(result.delayMs).toBe(7000);
  });

  it('a malformed STORED retry timing (external tampering) fails CLOSED: the actionable pause', () => {
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Tamper OUTSIDE every validated write path (the shape gate the route +
    // saveProviderSettings enforce never produced this).
    app
      .statement(
        `UPDATE provider_settings SET retry_config_json = '{"retryDelaysSeconds":[],"fallbackDelaySeconds":9}' WHERE id = 1`,
      )
      .run();
    // The load does NOT throw and does NOT surface the malformed window as a
    // config: it is decoded/validated at read and the failure is the
    // explicit marker (slice-3 review round-1 finding 3).
    expect(loadProviderSettings(app)?.retryConfig).toBeUndefined();
    expect(loadProviderSettings(app)?.retryConfigDecodeError).toBeDefined();

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    // The actionable pause — NEVER a silent fallback to the defaults and
    // never a wedged chain: the operator's recovery surface (the flow issue
    // + the paused run) names the undecodable/invalid stored timing.
    expect(result.action).toBe('paused');
    if (result.action !== 'paused') {
      return;
    }
    expect(result.reason).toContain('could not be decoded');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeDefined();
    // No pending schedule was created from the malformed window.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  // Final-review finding 2 (P2): the HTTP contract rejects unknown keys
  // (providerRetryConfigSchema is .strict()), but the DB loader used to pass
  // the parsed JSON straight to normalizeOutageConfig — which validates ONLY
  // the two required fields and silently DROPS any extra key. A stored
  // document the HTTP contract rejects could therefore be acted on, contrary
  // to ADR 0008 ("a malformed stored value ... fails closed as the actionable
  // pause"). The loader must apply the SAME strict shape gate.
  it('an EXTRA-KEY stored retry timing (valid required fields + an unknown key — the shape the strict HTTP schema rejects) fails CLOSED: the actionable pause (final-review finding 2)', () => {
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Tamper OUTSIDE every validated write path with a document whose required
    // fields are VALID but which carries an unknown key — exactly the shape
    // the strict HTTP schema (providerRetryConfigSchema .strict()) refuses.
    app
      .statement(
        `UPDATE provider_settings SET retry_config_json = '{"retryDelaysSeconds":[9],"fallbackDelaySeconds":9,"surpriseKey":1}' WHERE id = 1`,
      )
      .run();
    // The load does NOT throw and does NOT surface the stored window as a
    // config: the strict shape gate fails and the failure is the explicit
    // marker, so the chain entry pauses instead of acting on it.
    expect(loadProviderSettings(app)?.retryConfig).toBeUndefined();
    expect(loadProviderSettings(app)?.retryConfigDecodeError).toBeDefined();

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    // The actionable pause — NEVER a silent continue on a document the HTTP
    // contract rejects and never a wedged chain.
    expect(result.action).toBe('paused');
    if (result.action !== 'paused') {
      return;
    }
    expect(result.reason).toContain('could not be decoded');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('a SYNTACTICALLY INVALID stored retry_config_json fails closed too, and a recoverable settings update restores the chain (finding 3)', () => {
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    // Tamper with SYNTACTICALLY INVALID JSON (not merely an invalid shape):
    // the plain JSON.parse would THROW from the load before the scheduling
    // catch — the settings reader must surface the decode marker instead.
    app
      .statement(`UPDATE provider_settings SET retry_config_json = '{not-json' WHERE id = 1`)
      .run();
    // The load does NOT throw; the document is intact + the marker is set.
    const loaded = loadProviderSettings(app);
    expect(loaded?.retryConfig).toBeUndefined();
    expect(loaded?.retryConfigDecodeError).toBeDefined();
    expect(loaded?.endpoint).toBe('http://127.0.0.1:1');

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    if (result.action !== 'paused') {
      return;
    }
    expect(result.reason).toContain('could not be decoded');
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();

    // RECOVERABLE: a valid settings save over the tampered column (the
    // reader never threw, so the write path works) restores the chain —
    // the next decision schedules at the stored timing again.
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
        retryConfig: { retryDelaysSeconds: [3], fallbackDelaySeconds: 4 },
      },
      loadProviderSettings(app)!.revision,
      DEPS,
    );
    const repaired = loadProviderSettings(app)!;
    expect(repaired.retryConfigDecodeError).toBeUndefined();
    expect(repaired.retryConfig).toEqual({ retryDelaysSeconds: [3], fallbackDelaySeconds: 4 });
  });

  it('the DUE-ROW restart path settles into the actionable pause on an undecodable stored timing (finding 3)', async () => {
    // The due-row path loads the settings document BEFORE reaching the
    // chain entry — the decode marker must be handled at the preflight too:
    // the claimed row settles (expired) and the run pauses actionably,
    // never a wedged retry and never a silent continue.
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    const scheduleId = seedDueRetry(candidate, settings.revision);
    // Tamper with SYNTACTICALLY INVALID JSON (the plain load would throw).
    app
      .statement(`UPDATE provider_settings SET retry_config_json = '{not-json' WHERE id = 1`)
      .run();

    const result = await processDueRetries(app, NOW_MS, {
      ...DEPS,
      serviceInstance: 'test-instance',
    });
    expect(result.outcomes).toHaveLength(1);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('expired');
    expect(getRetrySchedule(app, scheduleId)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('paused');
    const issue = getOpenFlowIssue(app, runId, 'reviewer_outage');
    expect(issue).toBeDefined();
    expect(issue?.reason).toContain('could not be decoded');
    // No role call ever left (the preflight refused before the dispatch).
  });

  it('a config whose deadline is unschedulable (unsafe integer epoch-ms) fails CLOSED at the chain entry (finding 2)', () => {
    // A whole-second config that PASSES the write gates (each value times
    // 1000 is a safe integer) but whose ABSOLUTE deadline (window start +
    // offset) overflows the safe-integer range — the chain-entry guard.
    const hugeDelay = 9006000000000; // * 1000 = 9.006e15 — safe on its own
    expect(Number.isSafeInteger(hugeDelay * 1000)).toBe(true);
    expect(NOW_MS + hugeDelay * 1000 > Number.MAX_SAFE_INTEGER).toBe(true);
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [hugeDelay], fallbackDelaySeconds: 8 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;
    expect(settings.retryConfigDecodeError).toBeUndefined();

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    if (result.action !== 'paused') {
      return;
    }
    expect(result.reason).toContain('unschedulable');
    expect(getRun(app, runId)?.state).toBe('paused');
    // Nothing unschedulable was persisted.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('the FALLBACK deadline gets the same safe-integer guard (finding 2)', () => {
    const hugeFallback = 9006000000000;
    saveSettings('http://127.0.0.1:1', {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
      retryConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: hugeFallback },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    // A failure AFTER the retry window -> the fallback decision; its
    // absolute deadline (window start + the huge fallback) is unschedulable.
    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 2,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('paused');
    if (result.action !== 'paused') {
      return;
    }
    expect(result.reason).toContain('unschedulable');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
  });

  it('the largest schedulable whole-second config persists its exact absolute deadline (finding 2 boundary)', () => {
    // The boundary BELOW the overflow: value * 1000 is a safe integer AND
    // windowStart + value * 1000 stays within the safe-integer range ->
    // the schedule persists the exact deadline (no rounding, no refusal).
    const maxSafeDelay = Math.floor((Number.MAX_SAFE_INTEGER - NOW_MS) / 1000);
    expect(Number.isSafeInteger(maxSafeDelay * 1000)).toBe(true);
    expect(NOW_MS + maxSafeDelay * 1000).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    saveSettings('http://127.0.0.1:1', {
      retryConfig: { retryDelaysSeconds: [maxSafeDelay], fallbackDelaySeconds: 8 },
    });
    const candidate = seedReviewingRun();
    const settings = loadProviderSettings(app)!;

    const result = scheduleNextOutageAttempt(
      app,
      {
        invocation: failedInvocationFixture(candidate, settings.revision),
        failedAttemptNumber: 1,
        failureCode: 'provider_transient',
        localOnly: false,
        windowStartMs: NOW_MS,
      },
      getRun(app, runId)!.stateVersion,
      DEPS,
    );
    expect(result.action).toBe('scheduled');
    if (result.action !== 'scheduled') {
      return;
    }
    expect(result.delayMs).toBe(maxSafeDelay * 1000);
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending?.nextAttemptAt).toBe(NOW_MS + maxSafeDelay * 1000);
    expect(Number.isSafeInteger(pending?.nextAttemptAt)).toBe(true);
  });
});
