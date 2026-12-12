/**
 * Reviewer outage retry scheduler (F5-3 slice 2 part 2) — the
 * `processDueRetries` scheduler core + the `scheduleNextOutageAttempt`
 * hook that chains a retryable outage through the retry window, the
 * fallback and the actionable pause (ADR 0008 reviewer-outage section +
 * plan F5-3).
 *
 * Flow:
 * - `scheduleNextOutageAttempt` is the CHAINING hook: after a retryable
 *   infrastructure outage on an attempt, it decides (via the pure
 *   `decideOutageSchedule`) the next step and persists it — a same-route
 *   RETRY or the FALLBACK schedule (durable), or, on exhaustion, the
 *   ACTIONABLE PAUSE (a `reviewer_outage` flow issue + the run pauses at
 *   the plan-approval resume surface). The dispatch-failure integration
 *   (slice 3) calls it for the INITIAL dispatch; `processDueRetries` calls
 *   it after a re-dispatched attempt fails retryably.
 * - `processDueRetries` is the SCHEDULER CORE: it selects the DUE retry
 *   schedules (the fake clock drives `nowMs`), rechecks the run state +
 *   proposal identity + route policy, claims the schedule, RE-DISPATCHES
 *   the reviewer through the existing F5-1 `dispatchReviewerReview`
 *   (same-route retry — the dispatch targets the current reviewer route),
 *   settles the schedule with the outcome and chains the next attempt.
 *
 * ROUTE-TARGETED FALLBACK (the next step): `dispatchReviewerReview` targets
 * the CURRENT resolved reviewer route, so a same-route RETRY re-dispatches
 * through it directly. A FALLBACK to an alternative `reviewerAlternatives`
 * route needs route-targeted dispatch (a `targetRoute` extension on the
 * dispatch input / `callRole`). The fallback SCHEDULE is created durably
 * here (the chain is persisted + restart-safe); its route-targeted
 * re-dispatch is the separate, focused change that follows. `processDueRetries`
 * therefore processes the due RETRY schedules this slice and leaves a due
 * FALLBACK schedule pending (never silently mis-dispatched to the wrong
 * route) for the route-targeting step.
 *
 * Fail-closed rules (ADR 0008 + the F5-1 dispatch contract):
 * - a schedule whose run left `reviewing`, or whose proposal/digest/plan
 *   revision moved on, is settled `expired` (never re-dispatched stale);
 * - a route that is no longer policy-permitted (settings removed, the
 *   alternative no longer a configured permitted reviewer route, or a
 *   local-only task no longer allowed) settles the schedule `expired` —
 *   the outage is never retried onto an impermissible route;
 * - a non-retryable failure leaves the run in its existing F5-1/F5-2 state
 *   (the schedule is settled `expired`; no further attempt is chained);
 * - a durable-uncertainty / cancellation outcome (`not-applied`) settles
 *   the schedule `expired` — the F5-1 barrier + recovery own it, the
 *   scheduler never blind-replays an uncertain remote call.
 */
import type { AppDatabase } from '../db/database.js';
import { getRun, transitionRun } from '../runs/store.js';
import { listProposals, type ProposalRecord } from '../proposals/store.js';
import { loadProviderSettings, type ProviderSettings } from '../provider/settings.js';
import type { RoleCallDeps } from '../provider/client.js';
import type { ProbeDeps } from '../provider/probe.js';
import { dispatchReviewerReview, type ReviewDispatchResult } from './dispatch.js';
import {
  claimRetrySchedule,
  listDueRetrySchedules,
  scheduleRetry,
  settleRetrySchedule,
  type RetryScheduleDeps,
  type RetryScheduleRecord,
} from './retry-schedule.js';
import {
  decideOutageSchedule,
  isRetryableOutageCode,
  normalizeOutageConfig,
  type ReviewerOutageConfig,
} from './retry-policy.js';
import { ensureOpenFlowIssue } from './flow-issues.js';
import { appendEvent } from '../board/events.js';
import { retryScheduleError } from './errors.js';

export interface ProcessDueRetriesDeps extends RetryScheduleDeps {
  /** Role-call transport deps (tests: fetchImpl/timeoutMs/apiKey). */
  providerDeps?: RoleCallDeps;
  /** Probe deps (tests: fetchImpl/timeoutMs). */
  probeDeps?: ProbeDeps;
  /** Server instance identity (ownership evidence). */
  serviceInstance?: string;
  /** Private data directory override for the proposed-content store. */
  privateDataDir?: string;
  /** The retry/fallback timing config (defaults: ADR 0008 [5,15,30]s + 60s). */
  outageConfig?: ReviewerOutageConfig;
}

export interface ScheduleNextOutageAttemptDeps extends RetryScheduleDeps {
  /** The retry/fallback timing config (defaults: ADR 0008 [5,15,30]s + 60s). */
  outageConfig?: ReviewerOutageConfig;
}

/** The outcome of chaining one retryable outage forward. */
export type OutageChainResult =
  | { action: 'scheduled'; phase: 'retry' | 'fallback'; attemptNumber: number; delayMs: number }
  | { action: 'paused'; reason: string }
  | { action: 'skipped'; reason: string };

/** The per-schedule outcome of one `processDueRetries` pass. */
export type ProcessDueRetryOutcome =
  | { scheduleId: number; outcome: 'redispatched'; dispatch: ReviewDispatchResult }
  | { scheduleId: number; outcome: 'expired'; reason: string }
  | { scheduleId: number; outcome: 'pending-route-targeting' };

export interface ProcessDueRetriesResult {
  /** The due schedules considered this pass. */
  considered: number;
  outcomes: ProcessDueRetryOutcome[];
}

/**
 * The number of policy-ELIGIBLE reviewer routes for the run: the primary
 * reviewer route plus the configured `reviewerAlternatives` that are still
 * configured model aliases. An alternative that is no longer a configured
 * alias is NOT eligible (settings drift) — the fallback never targets a
 * route the settings no longer offer.
 */
function countEligibleReviewerRoutes(settings: ProviderSettings): number {
  const configured = new Set(settings.models.map((model) => model.alias));
  const eligibleAlternatives = settings.reviewerAlternatives.filter((alias) =>
    configured.has(alias),
  );
  return 1 + eligibleAlternatives.length;
}

/**
 * CHAIN one retryable reviewer outage forward (the scheduling hook). After
 * a retryable infrastructure outage on the attempt numbered
 * `failedAttemptNumber`, decide (pure `decideOutageSchedule`) the next step
 * and persist it:
 * - a same-route RETRY or the FALLBACK schedule (durable, restart-safe,
 *   fake-clock testable — `nextAttemptAt` is the caller's clock + the
 *   decision's delay);
 * - or, on exhaustion, the ACTIONABLE PAUSE: a `reviewer_outage` flow issue
 *   (the operator's recovery surface) + the run pauses at the plan-approval
 *   resume surface.
 *
 * A NON-retryable failure is a no-op here (the run keeps its existing
 * F5-1/F5-2 state — the dispatch already recorded the failure). The caller
 * passes the run's CURRENT state version (read at the failure point) for
 * the exhaustion pause.
 */
export function scheduleNextOutageAttempt(
  app: AppDatabase,
  runId: number,
  failedAttemptNumber: number,
  failureCode: string,
  currentStateVersion: number,
  deps: ScheduleNextOutageAttemptDeps,
): OutageChainResult {
  if (!isRetryableOutageCode(failureCode)) {
    return { action: 'skipped', reason: `failure '${failureCode}' is not a retryable outage` };
  }
  const settings = loadProviderSettings(app);
  if (settings === null) {
    // No provider settings: the outage cannot be retried or fallen back
    // from — pause actionably rather than silently dropping the outage.
    return pauseForOutageExhaustion(
      app,
      runId,
      currentStateVersion,
      'the provider settings are no longer configured — the reviewer outage cannot be retried',
      deps,
    );
  }
  const eligibleRouteCount = countEligibleReviewerRoutes(settings);
  const config = normalizeOutageConfig(deps.outageConfig);
  const decision = decideOutageSchedule(config, failedAttemptNumber, eligibleRouteCount);
  if (decision.action === 'exhausted') {
    return pauseForOutageExhaustion(app, runId, currentStateVersion, decision.reason, deps);
  }
  // The schedule's route: a retry stays on the primary route; the fallback
  // targets the next eligible alternative (routeIndex 1). The route fields
  // are recorded for the (route-targeted) re-dispatch + audit; the
  // same-route retry re-dispatches through the current reviewer route.
  const routeAlias =
    decision.routeIndex === 0
      ? (settings.roleOverrides.reviewer ?? settings.defaultModel)
      : (settings.reviewerAlternatives[decision.routeIndex - 1] ?? settings.defaultModel);
  const route = settings.models.find((model) => model.alias === routeAlias);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const candidate = currentCandidate(app, runId);
  scheduleRetry(
    app,
    {
      runId,
      proposalId: candidate.id,
      proposalDigest: candidate.proposalDigest,
      planRevisionId: candidate.planRevisionId,
      role: 'reviewer',
      attemptNumber: decision.attemptNumber,
      phase: decision.phase,
      routeAlias,
      routeModel: route?.alias ?? 'unknown',
      routeClassification: route?.classification ?? 'unknown',
      operatorConfirmedLocal: route?.operatorConfirmedLocal ?? false,
      settingsRevision: settings.revision,
      nextAttemptAt: nowMs + decision.delayMs,
      failureCode,
    },
    deps,
  );
  return {
    action: 'scheduled',
    phase: decision.phase,
    attemptNumber: decision.attemptNumber,
    delayMs: decision.delayMs,
  };
}

/** The run's CURRENT candidate proposal (the latest proposal) — or a typed error. */
function currentCandidate(app: AppDatabase, runId: number): ProposalRecord {
  const proposals = listProposals(app, { runId });
  const candidate = proposals[proposals.length - 1];
  if (candidate === undefined) {
    throw retryScheduleError(`run ${String(runId)} has no proposal to retry`);
  }
  return candidate;
}

/**
 * The ACTIONABLE PAUSE on outage exhaustion: open the `reviewer_outage`
 * flow issue (the operator's recovery surface, resolved when the run
 * reaches a terminal state or the outage recovers) + pause the run at the
 * plan-approval resume surface with the exhaustion reason. A run that is
 * no longer `reviewing` (it left the review — cancelled/paused/terminal)
 * is NOT paused again (the flow issue still records the outage).
 */
function pauseForOutageExhaustion(
  app: AppDatabase,
  runId: number,
  currentStateVersion: number,
  reason: string,
  deps: ScheduleNextOutageAttemptDeps,
): OutageChainResult {
  ensureOpenFlowIssue(
    app,
    { runId, type: 'reviewer_outage', reason },
    { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) },
  );
  appendEvent(
    app,
    {
      type: 'reviewer.outage.exhausted',
      actor: deps.actor,
      runId,
      payload: { runId, reason },
    },
    deps.now === undefined ? {} : { now: deps.now },
  );
  const run = getRun(app, runId);
  if (run?.state === 'reviewing') {
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: currentStateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: `reviewer outage exhausted — paused for operator intervention: ${reason}`,
      },
      { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) },
    );
  }
  return { action: 'paused', reason };
}

/**
 * The SCHEDULER CORE: process the DUE retry schedules (the fake clock
 * drives `nowMs`). For each due RETRY schedule: recheck the run state +
 * proposal identity + route policy, claim the schedule, re-dispatch the
 * reviewer through the existing F5-1 `dispatchReviewerReview` (same-route
 * retry), settle the schedule with the outcome and chain the next attempt.
 *
 * A due FALLBACK schedule is left PENDING this slice (its route-targeted
 * re-dispatch is the separate, focused change that follows) — it is never
 * silently mis-dispatched to the wrong (current) route.
 */
export async function processDueRetries(
  app: AppDatabase,
  nowMs: number,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetriesResult> {
  const due = listDueRetrySchedules(app, nowMs);
  const outcomes: ProcessDueRetryOutcome[] = [];
  for (const schedule of due) {
    outcomes.push(await processOneDueRetry(app, schedule, deps));
  }
  return { considered: due.length, outcomes };
}

async function processOneDueRetry(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetryOutcome> {
  const { runId } = schedule;
  // A FALLBACK schedule needs route-targeted dispatch (the next step) —
  // leave it pending rather than mis-dispatch it to the current route.
  if (schedule.phase === 'fallback') {
    return { scheduleId: schedule.id, outcome: 'pending-route-targeting' };
  }
  // Claim the schedule FIRST (scheduled -> dispatched, atomic). The claim is
  // the single entry: a concurrent pass finds the row no longer 'scheduled'
  // and the claim is refused -> skip (never double-dispatch). Claiming first
  // also lets every recheck below settle the row through the store's
  // dispatched -> expired transition (the store settles only a dispatched row).
  let claimed: RetryScheduleRecord;
  try {
    claimed = claimRetrySchedule(app, schedule.id, deps);
  } catch {
    return {
      scheduleId: schedule.id,
      outcome: 'expired',
      reason: 'already claimed or cancelled by a concurrent pass',
    };
  }
  // Recheck the run state: the retry only proceeds while the run is still
  // `reviewing` (the proposal is still under review). A run that left the
  // review (cancelled/paused/terminal) is never re-dispatched.
  const run = getRun(app, runId);
  if (run?.state !== 'reviewing') {
    settleRetrySchedule(app, schedule.id, 'expired', deps);
    return { scheduleId: schedule.id, outcome: 'expired', reason: 'run left reviewing' };
  }
  // Recheck the proposal identity: the run's CURRENT candidate must still
  // be the bound proposal (id + digest + plan revision). A new candidate
  // assembled during the outage blocks the stale retry.
  const proposals = listProposals(app, { runId });
  const candidate = proposals[proposals.length - 1];
  if (
    candidate?.id !== schedule.proposalId ||
    candidate?.proposalDigest !== schedule.proposalDigest ||
    candidate?.planRevisionId !== schedule.planRevisionId
  ) {
    settleRetrySchedule(app, schedule.id, 'expired', deps);
    return { scheduleId: schedule.id, outcome: 'expired', reason: 'candidate changed' };
  }
  // Recheck the route policy: the retry only proceeds on a route the
  // CURRENT settings still offer at the same revision. A removed setting or
  // a drifted revision settles the schedule expired — never retry onto
  // stale settings (the local-only policy is rechecked by the dispatch).
  const settings = loadProviderSettings(app);
  if (settings === null) {
    settleRetrySchedule(app, schedule.id, 'expired', deps);
    return { scheduleId: schedule.id, outcome: 'expired', reason: 'settings removed' };
  }
  if (settings.revision !== schedule.settingsRevision) {
    settleRetrySchedule(app, schedule.id, 'expired', deps);
    return { scheduleId: schedule.id, outcome: 'expired', reason: 'settings drifted' };
  }
  // Re-dispatch the reviewer through the existing F5-1 dispatch (same-route
  // retry — the dispatch targets the current reviewer route, gates, probes,
  // calls + finalizes with the full fail-closed contract).
  const dispatch = await dispatchReviewerReview(
    app,
    runId,
    {},
    {
      actor: deps.actor,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.providerDeps === undefined ? {} : { providerDeps: deps.providerDeps }),
      ...(deps.probeDeps === undefined ? {} : { probeDeps: deps.probeDeps }),
      ...(deps.serviceInstance === undefined ? {} : { serviceInstance: deps.serviceInstance }),
      ...(deps.privateDataDir === undefined ? {} : { privateDataDir: deps.privateDataDir }),
    },
  );
  // Settle the schedule with the outcome + chain the next attempt.
  return settleAndChain(app, claimed, dispatch, deps);
}

/**
 * Settle a claimed retry schedule with the dispatch outcome and chain the
 * next outage step:
 * - `completed` (the review was applied) -> `settled` (the outage ended);
 * - `failed` with a RETRYABLE code -> `settled` (the attempt was made) +
 *   chain the next attempt (retry/fallback/pause);
 * - `failed` NON-retryably -> `expired` (the run keeps its existing
 *   F5-1/F5-2 state — no further outage attempt);
 * - `not-applied` (a late response after cancellation/state change, or a
 *   LOCAL settlement recorded as durable uncertainty) -> `expired` (the
 *   F5-1 barrier + recovery own it; the scheduler never blind-replays an
 *   uncertain remote call).
 */
function settleAndChain(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  dispatch: ReviewDispatchResult,
  deps: ProcessDueRetriesDeps,
): ProcessDueRetryOutcome {
  if (dispatch.status === 'completed') {
    settleRetrySchedule(app, schedule.id, 'settled', deps);
    return { scheduleId: schedule.id, outcome: 'redispatched', dispatch };
  }
  if (
    dispatch.status === 'failed' &&
    dispatch.failureCode !== undefined &&
    isRetryableOutageCode(dispatch.failureCode)
  ) {
    // The attempt was made (it failed retryably): settle it, then chain the
    // next outage step. The attempt number advances (this retry was the
    // schedule's attempt).
    settleRetrySchedule(app, schedule.id, 'settled', deps);
    const run = getRun(app, schedule.runId);
    scheduleNextOutageAttempt(
      app,
      schedule.runId,
      schedule.attemptNumber,
      dispatch.failureCode,
      run?.stateVersion ?? 0,
      deps,
    );
    return { scheduleId: schedule.id, outcome: 'redispatched', dispatch };
  }
  // Non-retryable failure or not-applied: settle expired (no chaining).
  const reason =
    dispatch.status === 'not-applied'
      ? (dispatch.failureReason ??
        'the re-dispatch was not applied (cancellation / durable uncertainty)')
      : (dispatch.failureReason ?? `the re-dispatch failed (${dispatch.failureCode ?? 'unknown'})`);
  settleRetrySchedule(app, schedule.id, 'expired', deps);
  return { scheduleId: schedule.id, outcome: 'expired', reason };
}
