/**
 * Reviewer outage retry scheduler (F5-3 slice 2 part 2) — the
 * `processDueRetries` scheduler core + the `scheduleNextOutageAttempt`
 * chaining hook that chains a retryable outage through the retry window,
 * the fallback and the actionable pause (ADR 0008 reviewer-outage section
 * + plan F5-3).
 *
 * Round-1 review remediation (request 4243d52a):
 * - P1: the chaining hook BINDS the failed invocation and its policy to
 *   the schedule — invocation id, proposal identity, the invocation's
 *   recorded route, its settings revision and the dispatch's local-only
 *   constraint — instead of reloading the current candidate/route. A
 *   retry re-dispatch carries the bound local-only constraint into the
 *   F5-1 local-only gate; a settings revision drift pauses actionably
 *   (never a silent retry onto a changed destination).
 * - P2-1: one schedule's pre-transmission dispatch rejection (the
 *   single-active barrier — e.g. a manual review invocation is active)
 *   settles that row expired and the BATCH CONTINUES; expected typed
 *   claim conflicts are distinguished from unexpected storage errors
 *   (which propagate — never misreported as concurrency expiries).
 * - P2-2: a candidate/settings drift settles the row AND applies the
 *   D3 actionable pause (a `reviewer_outage` flow issue + the run pause)
 *   where the run still owns the outage — never a silent outage end.
 * - P2-3: the local settlement, the chained schedule or pause and their
 *   events commit as ONE transaction after the dispatch returns (no
 *   partial outcomes under interruption).
 * - P2-4: a concurrently CANCELLED schedule is preserved terminal at
 *   settlement (no throw, no chaining).
 * - P3: the fallback availability count and the route selection use the
 *   SAME ordered eligible-alternative list.
 *
 * Flow:
 * - `scheduleNextOutageAttempt` is the CHAINING hook: after a retryable
 *   infrastructure outage on an attempt, it decides (via the pure
 *   `decideOutageSchedule`) the next step and persists it — a same-route
 *   RETRY or the FALLBACK schedule (durable), or, on exhaustion, the
 *   ACTIONABLE PAUSE (a `reviewer_outage` flow issue + the run pauses at
 *   the plan-approval resume surface). The dispatch-failure integration
 *   (`dispatchReviewerReviewWithOutageChain` — slice 3, the review route's
 *   entry) calls it for the INITIAL dispatch; `processDueRetries` calls it
 *   after a re-dispatched attempt fails retryably.
 * - `processDueRetries` is the SCHEDULER CORE: it selects the DUE retry
 *   schedules (the fake clock drives `nowMs`), rechecks the run state +
 *   proposal identity + route policy, claims the schedule, RE-DISPATCHES
 *   the reviewer through the existing F5-1 `dispatchReviewerReview`
 *   (same-route retry — the dispatch targets the current reviewer route),
 *   settles the schedule with the outcome and chains the next attempt.
 *
 * ROUTE-TARGETED FALLBACK (F5-3 slice 3 — implemented): a FALLBACK
 * re-dispatch binds the schedule's RECORDED target route through the
 * dispatch's `targetRouteAlias` extension — the phase-1 gates recheck the
 * target (still a configured alias + the local-only policy), the claim
 * binds it (its expected-binding validation checks the TARGET under its
 * own write transaction), the probe capability-verifies the target's OWN
 * alias, the transmission/apply revalidations and the role call target it
 * too. A same-route RETRY re-dispatches through the current resolved
 * reviewer route directly (the preflight revision recheck + the claim's
 * binding validation guarantee it is still the bound route). An
 * impermissible fallback target is the DISCRIMINATED typed refusal the
 * batch guard settles AND pauses actionably (D4) — the service NEVER
 * silently switches destination.
 *
 * Fail-closed rules (ADR 0008 + the F5-1 dispatch contract):
 * - a schedule whose run left `reviewing` settles `expired` (the run moved
 *   on — no pause: the operator/system already moved it); a drift WHILE
 *   the run still owns the outage (candidate changed, settings removed or
 *   drifted) settles `expired` AND pauses actionably with the reason (D3);
 * - a pre-transmission dispatch rejection (the single-active barrier)
 *   settles the claimed row `expired` and continues the batch (the
 *   blocking invocation owns the review; the uncertainty barrier is
 *   preserved — nothing was transmitted by the refused attempt);
 * - a non-retryable failure leaves the run in its existing F5-1/F5-2 state
 *   (the schedule is settled `expired`; no further attempt is chained);
 * - a durable-uncertainty / cancellation outcome (`not-applied`) settles
 *   the schedule `expired` — the F5-1 barrier + recovery own it, the
 *   scheduler never blind-replays an uncertain remote call;
 * - a concurrently CANCELLED schedule is preserved terminal (no settle,
 *   no chaining — the cancellation already succeeded).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getRun, transitionRun, type RunRecord } from '../runs/store.js';
import { getVerifiedReviewForInvocation, listProposals } from '../proposals/store.js';
import { loadProviderSettings, type ProviderSettings } from '../provider/settings.js';
import type { RoleCallDeps } from '../provider/client.js';
import type { ProbeDeps } from '../provider/probe.js';
import { WorkspaceError } from '../workspace/errors.js';
// Round-1 K3 (request 83fdd5e4): reuse the F4.1 workspace-reservation PID
// liveness predicate (`process.kill(pid, 0)`; ESRCH = dead, EPERM/indeterminate
// = alive-conservative). The database is a local file, so every schedule owner
// is on this machine and PID liveness is meaningful.
import { isProcessAlive } from '../workspace/reservations.js';
import {
  dispatchReviewerReview,
  type ReviewDispatchDeps,
  type ReviewDispatchInput,
  type ReviewDispatchResult,
} from './dispatch.js';
import type { ReviewerInvocationRecord } from './invocations.js';
import { getReviewerInvocation, getReviewCompletionSnapshot } from './invocations.js';
import { getDispatchBridgeClaim } from './dispatch-bridge.js';
import { getOutageChainRecord, recordOutageChainDisposition } from './outage-chain-records.js';
import {
  ReviewerInvocationBarrierError,
  ReviewerRetryBindingError,
  dispatchBridgeConflictError,
} from './errors.js';
import {
  claimRetrySchedule,
  getPendingRetrySchedule,
  getRetrySchedule,
  listDispatchedRetrySchedules,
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
  /**
   * Round-1 K3 (request 83fdd5e4): the owner-process liveness predicate the
   * recovery checkpoint uses (default: real PID liveness via the F4.1
   * reservation helper). A stranded `dispatched` row is reconciled ONLY when
   * its recorded owner is PROVABLY dead — a live owner (a second instance
   * mid-dispatch) keeps its row. Tests inject a fake to control the liveness
   * reconciliation sees (the F4.1 reservation pattern).
   */
  isProcessAlive?: (pid: number) => boolean;
  /**
   * Round-8 P2-3 (request 24b0e1c1), broadened by round-9 P2 (finding 2): the
   * schedule IDs the OWNING scheduler knows finished UN-successfully. The
   * attempt is tracked from the schedule CLAIM until it COMPLETES
   * successfully ({@link ProcessDueRetriesDeps.onAttemptCompleted} clears it);
   * if ANYTHING throws in between — a dispatch REJECTION (e.g. a finalization
   * transaction failure rolled back the completion after a fully observed
   * approval), a preflight settlement failure, or the settlement/chaining
   * failure — the id STAYS recorded. The row is then stranded `dispatched`
   * under the scheduler's own LIVE pid, so the K3 liveness check would skip it
   * on every pass until process exit. The recovery reconciles a stranded row in
   * this set REGARDLESS of the owner's liveness — the owning scheduler KNOWS
   * the attempt finished. Rows NOT in the set keep the K3 protection (a live
   * owner / a second instance mid-dispatch keeps its row).
   */
  knownFailedScheduleIds?: () => readonly number[];
  /**
   * Round-9 P2 (finding 2): the owning scheduler's hook — records a schedule
   * id whose attempt STARTED (the schedule was claimed). The id stays recorded
   * until {@link ProcessDueRetriesDeps.onAttemptCompleted} clears it; an
   * unsuccessful termination (any throw after the claim) leaves it recorded so
   * the next recovery pass reconciles the stranded row. Feeds
   * {@link ProcessDueRetriesDeps.knownFailedScheduleIds}.
   */
  onAttemptStarted?: (scheduleId: number) => void;
  /**
   * Round-9 P2 (finding 2): the owning scheduler's hook — CLEARS a schedule id
   * whose attempt COMPLETED successfully (the settlement/chaining committed).
   * A completed attempt's row is settled (never stranded), so it must leave
   * the known-failed set.
   */
  onAttemptCompleted?: (scheduleId: number) => void;
  /**
   * @deprecated Round-8 P2-3's settleAndChain-only failure hook — superseded by
   * round-9 P2's whole-attempt tracking ({@link
   * ProcessDueRetriesDeps.onAttemptStarted} / {@link
   * ProcessDueRetriesDeps.onAttemptCompleted}), which also covers dispatch
   * finalization + preflight settlement failures. Kept optional for any
   * external caller; the scheduler core no longer invokes it.
   */
  onLocalSettlementFailure?: (scheduleId: number) => void;
}

export interface ScheduleNextOutageAttemptDeps extends RetryScheduleDeps {
  /** The retry/fallback timing config (defaults: ADR 0008 [5,15,30]s + 60s). */
  outageConfig?: ReviewerOutageConfig;
}

/**
 * The failed attempt's BINDING context (round-1 P1): the F5-1 invocation
 * that failed retryably + the policy the chain must carry. The schedule
 * records the invocation's identity and its policy — never a reloaded
 * current candidate or route — so a retry/fallback can never silently
 * change destination or drop the local-only constraint.
 */
export interface OutageFailureBinding {
  /** The F5-1 invocation that failed (its recorded policy is binding). */
  invocation: ReviewerInvocationRecord;
  /** The 1-based attempt number that failed (the invocation's attempt). */
  failedAttemptNumber: number;
  /** The failure code recorded on the invocation. */
  failureCode: string;
  /** The dispatch's local-only constraint — carried through planning + dispatch. */
  localOnly: boolean;
  /**
   * The episode's retry-window anchor — the FIRST failure time (epoch ms;
   * F4 / migration v21). EVERY deadline in the chain is `windowStartMs +
   * the ADR 0008 offset` (absolute), so attempt duration never stretches
   * the window: the initial dispatcher passes the chain-time clock (the
   * same tick as the failure commit); `settleAndChain` inherits the
   * settled row's persisted anchor across attempts.
   */
  windowStartMs: number;
}

/** The outcome of chaining one retryable outage forward. */
export type OutageChainResult =
  | {
      action: 'scheduled';
      phase: 'retry' | 'fallback';
      attemptNumber: number;
      /**
       * The ADR 0008 offset from the episode's window start (the schedule's
       * absolute deadline is `windowStartMs + delayMs` — F4).
       */
      delayMs: number;
    }
  | { action: 'paused'; reason: string }
  | { action: 'skipped'; reason: string };

/** The per-schedule outcome of one `processDueRetries` pass. */
export type ProcessDueRetryOutcome =
  | { scheduleId: number; outcome: 'redispatched'; dispatch: ReviewDispatchResult }
  | { scheduleId: number; outcome: 'expired'; reason: string };

export interface ProcessDueRetriesResult {
  /** The due schedules considered this pass. */
  considered: number;
  outcomes: ProcessDueRetryOutcome[];
}

/**
 * The policy-ELIGIBLE reviewer alternatives, in configured order (round-1
 * P3): the availability count AND the fallback route selection consume the
 * SAME ordered list — an alternative that is no longer a configured model
 * alias is NOT eligible (settings drift), and the fallback never targets a
 * route the settings no longer offer.
 */
export function eligibleReviewerRoutes(settings: ProviderSettings): string[] {
  const configured = new Set(settings.models.map((model) => model.alias));
  return settings.reviewerAlternatives.filter((alias) => configured.has(alias));
}

/**
 * True for the EXPECTED typed conflicts the scheduler handles per row:
 * the store's 409 refusals (a claim on a non-`scheduled` row; a dispatch
 * claim against the single-active barrier). Anything else (storage errors)
 * is unexpected and must propagate — never misreported as a concurrency
 * expiry (round-1 P2-1).
 */
function isTypedConflict(error: unknown): boolean {
  return error instanceof WorkspaceError && error.statusCode === 409;
}

/**
 * Round-2 P2-a (request d1347051): the dispatch refusal codes that indicate
 * the settings / policy / candidate DRIFTED DURING the dispatch — the send
 * was refused before apply (the F5-1 settings/policy revalidation or the
 * final apply gate). The run still owns the outage (nothing was applied), so
 * these are an explicit terminal drift outcome for the retry: settle AND
 * pause atomically (the D3 actionable pause) — never a silent expire that
 * leaves a reviewing run with no issue and no pause.
 */
const DRIFT_DURING_DISPATCH_CODES = new Set([
  'settings_drifted',
  'policy_revoked',
  'stale_candidate',
]);

/**
 * F1 (slice-3 review): the terminal FALLBACK outcomes ADR 0008 requires
 * to END with the actionable pause — never a silent expire that leaves a
 * reviewing run with no issue and no pause. The fallback target is
 * impermissible (the endpoint does not offer it, or it fails its OWN
 * capability gate — `capability_denied`) or the fallback exhausts the
 * available route with a PERMANENT observed provider rejection
 * (`provider_error`). Cancellation, durable uncertainty and
 * review-result validation failures are NOT outage outcomes — they keep
 * their existing paths (the cancellation barrier / the F5-1 uncertainty
 * barrier / the review-result contract).
 */
const FALLBACK_TERMINAL_CODES = new Set(['capability_denied', 'provider_error']);

/**
 * CHAIN one retryable reviewer outage forward (the scheduling hook). After
 * a retryable infrastructure outage on the attempt numbered
 * `failed.failedAttemptNumber`, decide (pure `decideOutageSchedule`) the
 * next step and persist it — BOUND to the failed invocation's recorded
 * policy (round-1 P1):
 * - the schedule records the invocation id, its proposal identity, its
 *   recorded route (same-route retry) or the first eligible alternative
 *   (fallback, round-1 P3), its settings revision and its local-only
 *   constraint;
 * - a same-route RETRY or the FALLBACK schedule (durable, restart-safe,
 *   fake-clock testable — `nextAttemptAt` is the caller's clock + the
 *   decision's delay);
 * - or, on exhaustion, the ACTIONABLE PAUSE: a `reviewer_outage` flow issue
 *   (the operator's recovery surface) + the run pauses at the plan-approval
 *   resume surface with the exhaustion reason.
 *
 * A NON-retryable failure is a no-op here (the run keeps its existing
 * F5-1/F5-2 state — the dispatch already recorded the failure). The caller
 * passes the run's CURRENT state version (read at the failure point) for
 * the exhaustion pause.
 */
export function scheduleNextOutageAttempt(
  app: AppDatabase,
  failed: OutageFailureBinding,
  currentStateVersion: number,
  deps: ScheduleNextOutageAttemptDeps,
): OutageChainResult {
  const { invocation } = failed;
  if (!isRetryableOutageCode(failed.failureCode)) {
    return {
      action: 'skipped',
      reason: `failure '${failed.failureCode}' is not a retryable outage`,
    };
  }
  const settings = loadProviderSettings(app);
  if (settings === null) {
    // No provider settings: the outage cannot be retried or fallen back
    // from — pause actionably rather than silently dropping the outage.
    return pauseForOutageExhaustion(
      app,
      invocation.runId,
      currentStateVersion,
      'the provider settings are no longer configured — the reviewer outage cannot be retried',
      deps,
    );
  }
  // F2 (slice-3 review): the fallback must target an alternative that is
  // GENUINELY DIFFERENT from the failed invocation's recorded route — a
  // settings list that repeats the primary among its alternatives must
  // never re-dispatch the fallback onto the SAME failed primary (that
  // would waste the single fallback attempt and skip the distinct backup).
  // When no distinct alternative remains, the availability count drops to
  // the primary alone and the policy EXHAUSTS -> the actionable pause.
  const eligibleRoutes = eligibleReviewerRoutes(settings).filter(
    (alias) => alias !== invocation.routeAlias,
  );
  const eligibleRouteCount = 1 + eligibleRoutes.length;
  // F5 remediation slice 3 (finding 3, P2): the effective retry timing is
  // the OPERATOR-CONFIGURED document, resolved at the chain entry on EVERY
  // decision — the initial dispatch chain (the review route's stage-2
  // completer) AND the scheduler's restart/re-dispatch chaining
  // (settleAndChain) call THIS function with no injected config, so both
  // read the CURRENT stored settings (a settings save applies to the next
  // decision, with no restart needed). The injectable `deps.outageConfig`
  // stays the TEST seam and wins when present. An ABSENT stored field keeps
  // the shipped ADR 0008 defaults (normalizeOutageConfig(undefined)). A
  // stored value that cannot be decoded/validated (round-1 finding 3:
  // syntactically invalid JSON throws at the LOAD — the settings reader
  // surfaces it as the explicit decode marker instead; a malformed shape is
  // normalized at read) can only come from OUTSIDE the validated write
  // paths (external tampering) — it fails CLOSED as the actionable pause,
  // never a silent fallback to defaults and never a wedged chain.
  let config: ReviewerOutageConfig;
  if (deps.outageConfig !== undefined) {
    config = normalizeOutageConfig(deps.outageConfig);
  } else {
    if (settings.retryConfigDecodeError !== undefined) {
      return pauseForOutageExhaustion(
        app,
        invocation.runId,
        currentStateVersion,
        'the stored reviewer retry timing could not be decoded (' +
          settings.retryConfigDecodeError +
          ') — fix the provider settings retryConfig (the outage chain never falls back to the ' +
          'defaults on an undecodable stored config)',
        deps,
      );
    }
    config = normalizeOutageConfig(settings.retryConfig);
  }
  // F4 (slice-3 review): the deadlines are ABSOLUTE — measured from the
  // episode's persisted window start (the FIRST failure), never from the
  // current failure. Attempt duration never stretches the ADR 0008 window;
  // a LATE attempt keeps its absolute deadline (the scheduler processes an
  // already-due row on its next tick).
  const decision = decideOutageSchedule(
    config,
    failed.failedAttemptNumber,
    eligibleRouteCount,
    failed.windowStartMs,
  );
  if (decision.action === 'exhausted') {
    return pauseForOutageExhaustion(
      app,
      invocation.runId,
      currentStateVersion,
      decision.reason,
      deps,
    );
  }
  // Slice-3 review round-1 finding 2: guard the computed ABSOLUTE deadline.
  // The write gates bound every delay so `delay * 1000` is a safe integer,
  // but the window START can still push the sum past the safe-integer range
  // (a contrived whole-second config). An unschedulable deadline fails CLOSED
  // as the actionable pause — it is never persisted (the schedule store
  // requires a non-negative epoch-ms INTEGER) and never crashes the chain.
  if (!Number.isSafeInteger(decision.dueAtMs)) {
    return pauseForOutageExhaustion(
      app,
      invocation.runId,
      currentStateVersion,
      'the configured reviewer retry timing produces an unschedulable absolute deadline ' +
        '(the window start plus the configured offset is not a safe integer epoch-ms) — fix ' +
        'the provider settings retryConfig',
      deps,
    );
  }
  // The schedule's route (round-1 P1 + P3 + slice-3 review F2): a RETRY
  // stays on the FAILED INVOCATION's recorded route (the same-route retry
  // re-dispatches through it — the dispatch-time settings-revision recheck
  // guarantees the settings identity); the FALLBACK targets the FIRST
  // ELIGIBLE alternative DISTINCT from the failed route — the same ordered
  // list the availability count uses (P3/F2), so the selection can never
  // name a route the settings no longer offer, nor the failed primary. The
  // route fields + the settings revision + the local-only constraint are
  // recorded for the (route-targeted) re-dispatch + audit.
  let routeAlias: string;
  let routeModel: string;
  let routeClassification: string;
  let operatorConfirmedLocal: boolean;
  if (decision.routeIndex === 0) {
    routeAlias = invocation.routeAlias;
    routeModel = invocation.routeModel;
    routeClassification = invocation.routeClassification;
    operatorConfirmedLocal = invocation.operatorConfirmedLocal;
  } else {
    routeAlias = eligibleRoutes[decision.routeIndex - 1]!;
    const route = settings.models.find((model) => model.alias === routeAlias)!;
    routeModel = route.alias;
    routeClassification = route.classification;
    operatorConfirmedLocal = route.operatorConfirmedLocal;
  }
  scheduleRetry(
    app,
    {
      runId: invocation.runId,
      // The BINDING proposal identity: the failed invocation's — never a
      // reloaded current candidate (round-1 P1: an old attempt must never
      // seed a retry for a new proposal).
      proposalId: invocation.proposalId,
      proposalDigest: invocation.proposalDigest,
      planRevisionId: invocation.planRevisionId,
      role: invocation.role,
      failedInvocationId: invocation.id,
      attemptNumber: decision.attemptNumber,
      phase: decision.phase,
      routeAlias,
      routeModel,
      routeClassification,
      operatorConfirmedLocal,
      // The dispatch's local-only constraint rides the chain (round-1 P1).
      localOnly: failed.localOnly,
      // The invocation's CLAIM-time settings revision: a drift pauses
      // actionably at dispatch (round-1 P1/P2-2) — never a silent retry
      // onto changed settings.
      settingsRevision: invocation.settingsRevision,
      // F4: the ABSOLUTE deadline — window start + the ADR 0008 offset —
      // and the episode's window anchor, persisted for the chain's next
      // attempt (settleAndChain inherits it).
      nextAttemptAt: decision.dueAtMs,
      windowStartAt: failed.windowStartMs,
      failureCode: failed.failureCode,
    },
    deps,
  );
  return {
    action: 'scheduled',
    phase: decision.phase,
    attemptNumber: decision.attemptNumber,
    delayMs: decision.dueAtMs - failed.windowStartMs,
  };
}

export interface ReviewDispatchWithOutageChainDeps extends ReviewDispatchDeps {
  /** The retry/fallback timing config (defaults: ADR 0008 [5,15,30]s + 60s). */
  outageConfig?: ReviewerOutageConfig;
}

/**
 * F3 (slice-3 review): the episode's retry-window anchor is the invocation's
 * RECORDED terminal time — the ORIGINAL failure commit — so a chain
 * completed from an idempotency-ledger REPLAY anchors at the first failure,
 * never at the replay time (the ADR 0008 window is absolute from the FIRST
 * failure). The fallback (a missing/invalid timestamp) is the chain-time
 * clock — on the fresh path the skew is the dispatch's own commit (ms).
 */
function outageChainAnchorMs(invocation: ReviewerInvocationRecord, fallbackMs: number): number {
  if (invocation.terminalAt !== null) {
    const terminal = Date.parse(invocation.terminalAt);
    if (Number.isFinite(terminal)) {
      return terminal;
    }
  }
  return fallbackMs;
}

/**
 * F5-3 slice-3 review round 2 (finding G2) + round 3 (finding H1/H2): the
 * recorded-outcome recovery for a re-apply after a stale-claim reap (or a
 * released claim whose ledger row is gone while the bridge SURVIVES).
 *
 * The dispatch bridge associates the idempotency key with the invocation
 * claimed under it AND the ORIGINAL operation intent (hash + local-only)
 * — recorded atomically with the claim, so the bridge can outlive the
 * ledger row without losing the operation's identity.
 *
 * H1 validation: the recovering request must carry the ORIGINAL run +
 * intent — a changed run or intent CONFLICTS (typed 409) BEFORE any old
 * outcome data is returned or work scheduled: the original local-only
 * constraint is never replaced by a changed request's policy (which could
 * later send the proposal to a cloud fallback), and one run's key never
 * retrieves another run's invocation.
 *
 * H2 receipt: when dispatch finalization wrote the immutable receipt, the
 * EXACT original response is recovered (the same committed fields +
 * review identity — never a fabricated reduced object). The crash-edge
 * fallback (the server stopped between the invocation commit and the
 * receipt write) reconstructs the deliberate recovery representation from
 * the invocation record — exact for the retryable-failure case; reduced
 * for the terminal non-failure cases (documented limitation).
 *
 * A NON-terminal invocation (dispatched/cancelling/uncertain) is
 * barrier-owned: the F5-1 barrier + slice-4 recovery own the remote
 * outcome — never a blind replay. No association -> a fresh apply.
 */
export type RecordedDispatchOutcomeRecovery =
  | { kind: 'replayed'; result: ReviewDispatchResult; localOnly: boolean }
  | { kind: 'barrier-owned'; invocation: ReviewerInvocationRecord }
  | { kind: 'none' };

export function recoverRecordedDispatchOutcome(
  app: AppDatabase,
  idempotencyKey: string | undefined,
  context: { runId: number; intentHash: string },
): RecordedDispatchOutcomeRecovery {
  if (idempotencyKey === undefined) {
    return { kind: 'none' };
  }
  const claim = getDispatchBridgeClaim(app, idempotencyKey);
  if (claim === undefined) {
    return { kind: 'none' };
  }
  // H1: the recovering request must carry the ORIGINAL run + intent — the
  // bridge may outlive the ledger row, and a changed request CONFLICTS
  // before any old outcome data is returned or work scheduled.
  if (claim.runId !== context.runId) {
    throw dispatchBridgeConflictError(
      `the dispatch bridge for this idempotency key is bound to run ${String(claim.runId)}, not run ${String(context.runId)} — a changed request never recovers another run's recorded outcome`,
    );
  }
  if (claim.intentHash !== context.intentHash) {
    throw dispatchBridgeConflictError(
      'the dispatch bridge for this idempotency key is bound to a different operation intent — a changed request never recovers the original outcome or schedules work under the new policy',
    );
  }
  if (claim.outcomeJson !== null) {
    // H2: the immutable receipt — the ORIGINAL response (the exact
    // committed fields + review identity), preserved at dispatch
    // finalization.
    return {
      kind: 'replayed',
      result: JSON.parse(claim.outcomeJson) as ReviewDispatchResult,
      localOnly: claim.localOnly,
    };
  }
  // Crash-edge fallback (the server stopped between the invocation commit
  // and the receipt write): the deliberate recovery representation from
  // the invocation record.
  const invocation = getReviewerInvocation(app, claim.invocationId);
  switch (invocation.status) {
    case 'failed':
      return {
        kind: 'replayed',
        localOnly: claim.localOnly,
        result: {
          status: 'failed',
          applied: false,
          invocation,
          ...(invocation.failureCode === null ? {} : { failureCode: invocation.failureCode }),
          ...(invocation.failureReason === null ? {} : { failureReason: invocation.failureReason }),
        },
      };
    case 'completed': {
      // J1 (slice-3 review round 5): the review-time run snapshot is
      // persisted IN the review's completion transaction (atomic with the
      // review + run transition), so the recovery returns the review-time
      // snapshot + state version — never the run's later current row (a
      // later operator acceptance cannot leak in). The reduced
      // representation remains only for an invocation with no committed
      // review + snapshot (an operator-resolved / legacy edge that never
      // produced an original response).
      const review = getVerifiedReviewForInvocation(app, invocation.id);
      const snapshot = getReviewCompletionSnapshot(app, invocation.id);
      return {
        kind: 'replayed',
        localOnly: claim.localOnly,
        result:
          review === null
            ? { status: 'completed', applied: true, invocation }
            : {
                status: 'completed',
                applied: true,
                invocation,
                ...(snapshot === null ? {} : { run: snapshot as unknown as RunRecord }),
                outcome: review.outcome,
                reviewId: review.id,
              },
      };
    }
    case 'cancelled':
    case 'abandoned':
      return {
        kind: 'replayed',
        localOnly: claim.localOnly,
        result: { status: 'not-applied', applied: false, invocation },
      };
    default:
      // 'dispatched' | 'cancelling' | 'uncertain' — the F5-1 barrier owns
      // the remote outcome; never a blind replay.
      return { kind: 'barrier-owned', invocation };
  }
}

/**
 * F5-3 slice 3 (dispatch integration) + F3 (slice-3 review): the STAGE-2
 * retry-window completer — the idempotent half of the outage chain for the
 * INITIAL dispatch failure.
 *
 * When the dispatch records a RETRYABLE failure (provider_transient /
 * transmission / probe_error — the retryable infrastructure outages), the
 * retry window STARTS here: `scheduleNextOutageAttempt` persists attempt 2
 * (the first retry) bound to the failed invocation's recorded policy (round-
 * 1 P1), and the persisted schedule survives restart (slice 4's tick
 * consumes it). EVERY other outcome leaves the state untouched.
 *
 * F3: the review route runs this AFTER the idempotency ledger (the ledger's
 * apply is the DISPATCH only) — so a chaining-write failure can never
 * release the idempotency key: the committed dispatch outcome stays
 * associated with the key, and a same-key POST replays the stored outcome
 * and COMPLETES the missing schedule from it — WITHOUT another provider
 * call.
 *
 * G1 (slice-3 review round 2): stage-2 completion is tracked DURABLY by
 * the INITIAL invocation (the outage chain records: scheduled / paused /
 * superseded). A same-key replay of an already-handled outcome — the
 * schedule settled, expired or cancelled, or the chain paused — can never
 * start the outage again (a new attempt 2 for the same invocation would be
 * immediately due, because the retained terminalAt anchors the window at
 * the first failure). A previously SUPPRESSED outcome (another chain owned
 * the run) records its supersession, so it can never revive once the
 * owning chain has ended. Before completing a GENUINELY missing stage,
 * the run + the bound candidate must still OWN the failure.
 */
export function completeOutageChainFromOutcome(
  app: AppDatabase,
  runId: number,
  input: { localOnly?: boolean },
  result: ReviewDispatchResult,
  deps: ScheduleNextOutageAttemptDeps,
): void {
  if (
    result.status !== 'failed' ||
    result.failureCode === undefined ||
    !isRetryableOutageCode(result.failureCode)
  ) {
    return;
  }
  const invocation = result.invocation;
  // H3 (slice-3 review round 3): the ownership reads (disposition / run /
  // candidate / pending) AND the decision's write (the schedule/pause +
  // its record, or the supersession record) commit as ONE write
  // transaction (BEGIN IMMEDIATE — the writer lock serializes two
  // connections completing the same recorded outcome): two
  // same-outcome completions resolve with ONE schedule + ONE disposition
  // (the second replays cleanly off the committed record instead of
  // surfacing a conflict), and a run/candidate that changes before the
  // write can never produce a stale schedule from a superseded outcome.
  withWriteTransaction(app, () => {
    // G1: stage 2 already handled this failure — replay cleanly (no
    // second schedule, no second disposition, no surfaced conflict).
    if (getOutageChainRecord(app, invocation.id) !== undefined) {
      return;
    }
    const run = getRun(app, runId);
    if (run?.state !== 'reviewing') {
      recordOutageChainDisposition(
        app,
        {
          invocationId: invocation.id,
          runId,
          disposition: 'superseded',
          detail: `the run is no longer reviewing (state: ${run?.state ?? 'gone'}) — the outage is never restarted by a replay`,
        },
        deps,
      );
      return;
    }
    const proposals = listProposals(app, { runId });
    const currentCandidate = proposals[proposals.length - 1];
    if (
      currentCandidate?.id !== invocation.proposalId ||
      currentCandidate?.proposalDigest !== invocation.proposalDigest ||
      currentCandidate?.planRevisionId !== invocation.planRevisionId
    ) {
      recordOutageChainDisposition(
        app,
        {
          invocationId: invocation.id,
          runId,
          disposition: 'superseded',
          detail:
            "the bound candidate is no longer the run's current candidate — the failure is not restarted by a replay",
        },
        deps,
      );
      return;
    }
    if (getPendingRetrySchedule(app, runId, 'reviewer') !== undefined) {
      // An already-pending schedule keeps ownership of the chain — record
      // the SUPERSESSION durably, so a replay never revives the outcome
      // after the owning chain has ended (G1).
      recordOutageChainDisposition(
        app,
        {
          invocationId: invocation.id,
          runId,
          disposition: 'superseded',
          detail:
            'an already-pending retry schedule keeps ownership of the chain — the outcome is superseded, never revived',
        },
        deps,
      );
      return;
    }
    // Complete the genuinely missing stage — atomically with its record
    // (the SAME transaction: the schedule/pause + the chain record +
    // their events).
    const outcome = scheduleNextOutageAttempt(
      app,
      {
        invocation,
        // The INITIAL dispatch is attempt 1: its first retry is attempt 2
        // (the ADR 0008 window starts at the first failure).
        failedAttemptNumber: 1,
        failureCode: result.failureCode as string,
        localOnly: input.localOnly === true,
        // F3/F4: the episode's window anchor — the invocation's RECORDED
        // terminal time (the original failure commit), so a chain completed
        // from a ledger replay never stretches the window to the replay.
        windowStartMs: outageChainAnchorMs(invocation, (deps.now?.() ?? new Date()).getTime()),
      },
      run.stateVersion,
      deps,
    );
    recordOutageChainDisposition(
      app,
      {
        invocationId: invocation.id,
        runId,
        disposition:
          outcome.action === 'scheduled'
            ? 'scheduled'
            : outcome.action === 'paused'
              ? 'paused'
              : 'superseded',
        detail:
          outcome.action === 'scheduled'
            ? `attempt ${String(outcome.attemptNumber)} (${outcome.phase}) — absolute window deadline`
            : outcome.reason,
      },
      deps,
    );
  });
}

/**
 * F5-3 slice 3 (dispatch integration) + F3 (slice-3 review): the COMBINED
 * dispatch entry — the F5-1 dispatch PLUS the outage chaining for the
 * INITIAL dispatch — for direct (non-ledger) callers. The review route
 * composes the same two stages around its idempotency ledger: apply = the
 * dispatch only, then `completeOutageChainFromOutcome` AFTER the ledger
 * (a chaining-write failure must never release the idempotency key — the
 * committed outcome stays associated with the key and a same-key replay
 * completes the missing schedule without another provider call).
 *
 * When the initial dispatch records a RETRYABLE failure (provider_transient
 * / transmission / probe_error — the retryable infrastructure outages), the
 * retry window STARTS here: `scheduleNextOutageAttempt` persists attempt 2
 * (the first retry) bound to the failed invocation's recorded policy (round-
 * 1 P1), and the persisted schedule survives restart (slice 4's tick
 * consumes it). EVERY other outcome leaves the state untouched:
 * - `completed` (the review applied) / `not-applied` (durable uncertainty —
 *   the F5-1 barrier + recovery own it; the scheduler NEVER blind-replays an
 *   uncertain remote call) / a NON-retryable failure (the run keeps its
 *   F5-1/F5-2 state — a permanent rejection never consumes the retry
 *   budget);
 * - an ALREADY-pending schedule keeps ownership of the chain (the one-
 *   pending-per-(run,role) invariant — e.g. the operator re-dispatched
 *   manually while a retry was pending): the existing schedule rechecks the
 *   proposal identity + settings at its own dispatch, so a second schedule
 *   is never created. The store's in-transaction single-pending check is
 *   the backstop for a racing chain (a typed 409 then propagates — a
 *   visible failure, never a silent drop).
 *
 * The dispatch result is returned UNCHANGED (the route response contract);
 * the chaining outcome is durable state (the schedule + its events; on the
 * exhaustion path — unreachable for the initial dispatch, which is attempt
 * 1 — the `reviewer_outage` pause). The scheduler's re-dispatch path does
 * NOT use this wrapper: `processDueRetries` settles the schedule row and
 * chains atomically (`settleAndChain`) — double-chaining is impossible.
 */
export async function dispatchReviewerReviewWithOutageChain(
  app: AppDatabase,
  runId: number,
  input: ReviewDispatchInput,
  deps: ReviewDispatchWithOutageChainDeps,
): Promise<ReviewDispatchResult> {
  const result = await dispatchReviewerReview(app, runId, input, deps);
  // F3: the chaining is the idempotent STAGE-2 completer — the review
  // route composes the two stages around its idempotency ledger (the
  // ledger's apply is the DISPATCH only, so a chaining-write failure can
  // never release the key); direct callers get the combined entry.
  completeOutageChainFromOutcome(app, runId, input, result, {
    actor: deps.actor,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.outageConfig === undefined ? {} : { outageConfig: deps.outageConfig }),
  });
  return result;
}

/**
 * The ACTIONABLE PAUSE on outage exhaustion (or a drift that leaves the run
 * owning the outage): open the `reviewer_outage` flow issue (the operator's
 * recovery surface, resolved when the run reaches a terminal state or the
 * outage recovers) + pause the run at the plan-approval resume surface with
 * the reason. A run that is no longer `reviewing` (it left the review —
 * cancelled/paused/terminal) is NOT paused again (the flow issue still
 * records the outage).
 *
 * Round-1 P2-3: the issue, the event and the transition commit as ONE
 * transaction — a failed version check can never leave a partial outcome
 * (an issue/event without the pause).
 */
function pauseForOutageExhaustion(
  app: AppDatabase,
  runId: number,
  currentStateVersion: number,
  reason: string,
  deps: ScheduleNextOutageAttemptDeps,
): OutageChainResult {
  withWriteTransaction(app, () => {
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
  });
  return { action: 'paused', reason };
}

/**
 * The D3 actionable pause for a DRIFT that leaves the run owning the
 * outage (round-1 P2-2): the schedule's settlement and the operator-facing
 * pause are ONE transaction (round-1 P2-3) — a stale schedule never ends
 * the outage silently while the run sits in `reviewing` with no pending
 * schedule and no pause. The same settle+pause primitive serves the F1
 * terminal-fallback outcomes (slice-3 review): an impermissible or
 * exhausted fallback ends with the actionable pause, never a silent expire.
 */
function settleAndPauseForDrift(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  reason: string,
  deps: ProcessDueRetriesDeps,
): ProcessDueRetryOutcome {
  withWriteTransaction(app, () => {
    // Round-9 P2 (finding 1): HONOR an already-terminal schedule state — a
    // concurrent cancellation may have cancelled this row, and settling it
    // would throw a typed conflict (escaping the guard + aborting the batch).
    // If the row is no longer `dispatched` (terminal), PRESERVE it (no settle,
    // no pause) — the cancellation already succeeded.
    const current = getRetrySchedule(app, schedule.id);
    if (current?.status === 'dispatched') {
      settleRetrySchedule(app, schedule.id, 'expired', deps);
      const run = getRun(app, schedule.runId);
      pauseForOutageExhaustion(
        app,
        schedule.runId,
        run?.stateVersion ?? 0,
        `the reviewer outage could not continue — ${reason}`,
        deps,
      );
    }
  });
  return { scheduleId: schedule.id, outcome: 'expired', reason };
}

/**
 * The SCHEDULER CORE: process the DUE retry schedules (the fake clock
 * drives `nowMs`). For each due schedule: recheck the run state +
 * proposal identity + route policy, claim the schedule, re-dispatch the
 * reviewer through the existing F5-1 `dispatchReviewerReview` (a same-route
 * RETRY rides the current resolved reviewer route; a FALLBACK binds the
 * schedule's recorded target route via `targetRouteAlias`), settle the
 * schedule with the outcome and chain the next attempt.
 *
 * An impermissible fallback target (removed / local-only-denied) is the
 * DISCRIMINATED typed refusal the batch guard settles AND pauses
 * actionably — never a silent re-target, never a silent outage end.
 *
 * Round-1 P2-1: one schedule's pre-transmission dispatch rejection settles
 * that row and the BATCH CONTINUES — an expected typed conflict never
 * aborts the remaining rows; an unexpected (storage) error propagates.
 */
export async function processDueRetries(
  app: AppDatabase,
  nowMs: number,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetriesResult> {
  const due = listDueRetrySchedules(app, nowMs);
  const outcomes: ProcessDueRetryOutcome[] = [];
  for (const schedule of due) {
    outcomes.push(await processOneDueRetryGuarded(app, schedule, deps));
  }
  return { considered: due.length, outcomes };
}

/** The P2-c recovery checkpoint result (F5-3 slice 4). */
export interface RecoveryCheckpointResult {
  /** Stranded `dispatched` rows considered. */
  considered: number;
  /** Stranded rows reconciled (settled `expired` + the run paused). */
  reconciled: number;
}

/**
 * P2-c recovery checkpoint (F5-3 slice 4): reconcile STRANDED `dispatched`
 * schedule rows — rows claimed for dispatch (`scheduled` -> `dispatched`)
 * but never settled (the process died between `claimRetrySchedule` and
 * `settleAndChain`). The scheduler loads only `scheduled` rows, and the
 * active-schedule index blocks a replacement, so a stranded row would block
 * the run's retry chain forever.
 *
 * Each stranded row is reconciled to its exact retry invocation and the
 * settle/pause is safely completed WITHOUT another provider send —
 * conservatively under the F5-1 barrier:
 * - the row settles `expired` (the attempt was interrupted; it is NEVER
 *   re-dispatched — the service makes NO provider send here);
 * - the run pauses actionably (a `reviewer_outage` issue + the
 *   plan-approval resume surface) while it is still `reviewing` — a run
 *   that left reviewing needs no pause (the operator/system moved it);
 * - a barrier-held retry invocation (`dispatched`/`uncertain`) is LEFT to
 *   the F5-1 barrier — the documented abandonment/recovery path resolves
 *   it (the service never re-dispatches or force-settles it).
 *
 * The settlement, the pause and the reconciliation event commit as ONE
 * transaction. A prerequisite of the production tick: it runs at the
 * restart/recovery tick (`resumePersistedSchedules`) BEFORE the due
 * `scheduled` rows resume, so the active-schedule index never blocks a
 * replacement.
 */
export function reconcileStrandedDispatchedSchedules(
  app: AppDatabase,
  deps: ProcessDueRetriesDeps,
): RecoveryCheckpointResult {
  const stranded = listDispatchedRetrySchedules(app);
  let reconciled = 0;
  for (const schedule of stranded) {
    // Round-1 K3: reconcileOneStrandedSchedule returns false when the row is
    // SKIPPED — a LIVE or UNKNOWN owner (the second-instance scenario) — so
    // only the dead-owner rows count as reconciled.
    if (reconcileOneStrandedSchedule(app, schedule, deps)) {
      reconciled += 1;
    }
  }
  return { considered: stranded.length, reconciled };
}

function reconcileOneStrandedSchedule(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  deps: ProcessDueRetriesDeps,
): boolean {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  return withWriteTransaction(app, () => {
    // Round-1 K3 (request 83fdd5e4): re-read the row under the recovery
    // transaction + reconcile ONLY when its OWNER PROCESS is provably dead.
    // A LIVE owner (a second service instance mid-dispatch — the K3 scenario)
    // keeps its row; an UNKNOWN (NULL — legacy) owner is left alone
    // (conservative: never invalidate what cannot be proven orphaned). This
    // mirrors the F4.1 workspace-reservation ownership model (v9 `owner_pid`,
    // F4 review #9) — a second instance never expires a live retry.
    const current = getRetrySchedule(app, schedule.id);
    if (current?.status !== 'dispatched') {
      return false; // settled/cancelled concurrently — nothing to reconcile.
    }
    // Round-8 P2-3: a stranded row the OWNING scheduler knows finished
    // unsuccessfully (settlement/chaining threw after the dispatch committed)
    // is reconciled REGARDLESS of the owner's liveness — the scheduler KNOWS
    // the attempt ended, so the K3 liveness check (which would skip it forever
    // under its own live pid) must not strand it. Rows NOT in the set keep the
    // K3 protection below (a live owner / a second instance mid-dispatch).
    const knownFailed = deps.knownFailedScheduleIds?.().includes(current.id) ?? false;
    if (!knownFailed && (current.ownerPid === null || alive(current.ownerPid))) {
      return false; // live or unknown owner (and not a known-failed attempt) — leave it held.
    }
    // Round-1 K2 (request 83fdd5e4): reconcile the stranded row to its EXACT
    // retry invocation via the schedule->retry-invocation link — recorded
    // ATOMICALLY with that invocation's claim (migration v25). NEVER the run's
    // current non-terminal invocation: a different manual invocation could
    // occupy it (misattribution), and a retry that already committed a
    // TERMINAL outcome before the settlement failed would otherwise be missed
    // entirely ("no invocation was claimed"). The linked invocation — terminal
    // (terminal evidence) or non-terminal (unresolved barrier ownership) — is
    // LEFT to the F5-1 barrier / its committed outcome; never re-dispatched or
    // force-settled here (NO provider send). A missing link (the attempt never
    // claimed an invocation, or legacy ambiguous evidence) is recorded
    // conservatively — never guessed.
    const evidence = loadLinkedRetryInvocationEvidence(app, current);
    const linkedTerminal =
      evidence.kind === 'found' &&
      (evidence.invocation.status === 'completed' ||
        evidence.invocation.status === 'failed' ||
        evidence.invocation.status === 'cancelled' ||
        evidence.invocation.status === 'abandoned');
    const reason =
      'the retry attempt was interrupted by a restart before it settled — the stranded schedule row is reconciled conservatively ' +
      (evidence.kind === 'found'
        ? linkedTerminal
          ? `(the linked retry invocation ${evidence.invocation.id} (status ${evidence.invocation.status}) is terminal evidence — the attempt committed its outcome before the schedule row settled; no provider send)`
          : `(the linked retry invocation ${evidence.invocation.id} (status ${evidence.invocation.status}) stays under the F5-1 barrier — its remote outcome is unresolved; no provider send)`
        : evidence.kind === 'no-link'
          ? '(no retry-invocation link: the attempt was interrupted before it claimed an invocation — nothing was transmitted by this schedule)'
          : evidence.kind === 'dangling-absent'
            ? `(the linked retry invocation ${evidence.invocationId} is a KNOWN record absence (a dangling link) — transmission COULD NOT BE ESTABLISHED; the reconciliation is conservative)`
            : `(the linked retry invocation ${evidence.invocationId} could not be read (an unexpected storage failure) — transmission COULD NOT BE ESTABLISHED; the reconciliation is conservative)`) +
      '.';
    // Settle the stranded row `expired` (the store settles a dispatched
    // row) — the attempt is never re-dispatched (NO provider send).
    settleRetrySchedule(app, current.id, 'expired', deps);
    // Pause the run actionably while it is still `reviewing` (the outage is
    // unresolved; conservative — never silently continue, never a silent
    // outage end).
    const run = getRun(app, current.runId);
    if (run?.state === 'reviewing') {
      pauseForOutageExhaustion(app, current.runId, run.stateVersion, reason, deps);
    }
    // The reconciliation event (observability — F5-4 counts recoveries).
    appendEvent(
      app,
      {
        type: 'reviewer.retry.reconciled',
        actor: deps.actor,
        runId: current.runId,
        payload: {
          runId: current.runId,
          scheduleId: current.id,
          attemptNumber: current.attemptNumber,
          phase: current.phase,
          ...(evidence.kind === 'found'
            ? {
                retryInvocationId: evidence.invocation.id,
                retryInvocationStatus: evidence.invocation.status,
              }
            : evidence.kind === 'no-link'
              ? {}
              : { retryInvocationId: evidence.invocationId, retryInvocationStatus: null }),
          reason,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return true;
  });
}

/**
 * The EXACT retry invocation a stranded schedule row claimed (round-1 K2,
 * request 83fdd5e4) — via the schedule->retry-invocation link (recorded
 * atomically with the invocation's claim, migration v25) — as a DISCRIMINATED
 * state, so the recovery reason is never an unsupported audit claim (round-8
 * P3, request 24b0e1c1):
 * - `no-link` (the row carries no link — the attempt never claimed one, or
 *   legacy/ambiguous evidence): "nothing was transmitted" is SUPPORTED;
 * - `found`: the linked invocation loaded (terminal evidence / barrier);
 * - `dangling-absent` (the link points to a record that is a KNOWN absence —
 *   the typed 404 not-found; a dangling link): AMBIGUOUS — transmission could
 *   NOT be established;
 * - `dangling-unreadable` (the link points to a record that could NOT be read —
 *   an unexpected storage failure): AMBIGUOUS — transmission could NOT be
 *   established.
 * The two dangling cases are distinguished (known absence vs storage failure)
 * and NEVER conflated with the no-link case — the recovery never asserts
 * "nothing was transmitted" for a dangling link.
 */
type LinkedRetryInvocationEvidence =
  | { kind: 'no-link' }
  | { kind: 'found'; invocation: ReviewerInvocationRecord }
  | { kind: 'dangling-absent'; invocationId: string }
  | { kind: 'dangling-unreadable'; invocationId: string };

function loadLinkedRetryInvocationEvidence(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
): LinkedRetryInvocationEvidence {
  if (schedule.retryInvocationId === null) {
    return { kind: 'no-link' };
  }
  const invocationId = schedule.retryInvocationId;
  try {
    return { kind: 'found', invocation: getReviewerInvocation(app, invocationId) };
  } catch (error) {
    // A KNOWN record absence (the typed 404 not-found) is a dangling link;
    // ANY other error is an unexpected storage failure (unavailable /
    // unreadable). Both are ambiguous — distinguished for the audit reason
    // (round-8 P3), never conflated with the no-link case.
    if (error instanceof WorkspaceError && error.statusCode === 404) {
      return { kind: 'dangling-absent', invocationId };
    }
    return { kind: 'dangling-unreadable', invocationId };
  }
}

/** The restart/recovery tick result (F5-3 slice 4). */
export interface ResumePersistedSchedulesResult {
  /** The P2-c recovery checkpoint (stranded `dispatched` rows reconciled). */
  recovered: RecoveryCheckpointResult;
  /** The scheduler core pass over the due `scheduled` rows. */
  resumed: ProcessDueRetriesResult;
}

/**
 * The restart/recovery tick (F5-3 slice 4): resume the persisted retry
 * schedule after a restart — FIRST the P2-c recovery checkpoint (reconcile
 * stranded `dispatched` rows WITHOUT another provider send), THEN the due
 * `scheduled` rows (the scheduler core resumes them; the fake clock drives
 * `nowMs`). Persisted `scheduled` rows survive restarts; the stranded
 * `dispatched` rows are reconciled BEFORE the resume so the active-schedule
 * index never blocks a replacement. This is the production-tick entry: it
 * runs at server startup and is idempotent (a second run finds no stranded
 * rows and only processes what is due).
 */
export async function resumePersistedSchedules(
  app: AppDatabase,
  nowMs: number,
  deps: ProcessDueRetriesDeps,
): Promise<ResumePersistedSchedulesResult> {
  const recovered = reconcileStrandedDispatchedSchedules(app, deps);
  const resumed = await processDueRetries(app, nowMs, deps);
  return { recovered, resumed };
}

/** The default production scheduler pass interval (ms). */
export const DEFAULT_RETRY_SCHEDULER_INTERVAL_MS = 5_000;

export interface RetrySchedulerOptions {
  /** The database whose persisted retry schedules the scheduler drives. */
  app: AppDatabase;
  /** Clock (epoch ms) — injectable for tests (default `Date.now`). */
  now?: () => number;
  /** The interval between passes (ms; default DEFAULT_RETRY_SCHEDULER_INTERVAL_MS). */
  intervalMs?: number;
  /** The pass deps (actor, transport overrides, service identity). */
  deps: ProcessDueRetriesDeps;
  /** Called after each pass with the result (the caller logs the SUMMARY). */
  onPass?: (result: ResumePersistedSchedulesResult) => void;
  /** Called when a pass throws — the scheduler never crashes on a pass failure. */
  onError?: (err: unknown) => void;
}

export interface RetryScheduler {
  /** Start: the (awaited) startup pass + the periodic interval. */
  start(): Promise<void>;
  /**
   * Stop: clear the interval AND DRAIN the in-flight pass (round-8 P2-4) —
   * a pass that is mid-settlement completes before stop() returns, so the
   * owned-db close (which awaits stop()) never closes the database under a
   * live settlement. Idempotent.
   */
  stop(): Promise<void>;
  /** One SERIALIZED pass — the controllable wakeup (tests drive it directly). */
  tick(): Promise<void>;
}

/**
 * Round-1 K1: the LIFECYCLE-MANAGED production retry scheduler. Before K1 the
 * ONLY production caller of the scheduler ran a SINGLE pass at server startup
 * — a review that failed after startup, a row that became due shortly after
 * startup, and every follow-up chained during that startup pass all waited for
 * another restart. This scheduler runs the recovery + resume pass on an
 * interval for the server's whole life:
 *
 * - a startup pass (awaited by `start`, so the server-entry contract — the
 *   stranded/due rows are reconciled before the server is returned — is
 *   preserved) PLUS the periodic interval;
 * - SERIALIZED passes: a pass never overlaps another (a slow pass skips the
 *   next tick rather than stacking);
 * - SHUTDOWN handling: `stop()` clears the interval (wired to the server's
 *   onClose); the interval is `unref`'d so it never keeps the process alive;
 * - a controllable wakeup: `tick()` runs one pass directly (tests drive it
 *   with an injectable clock instead of waiting on a real timer);
 * - a pass failure is reported via `onError` (never crashes the scheduler —
 *   the next pass retries; the pass is idempotent).
 */
export function createRetryScheduler(opts: RetrySchedulerOptions): RetryScheduler {
  const now = opts.now ?? ((): number => Date.now());
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Round-8 P2-4: the in-flight pass's promise. stop() DRAINS it (awaits its
  // settlement) before returning, so the owned-db close (which awaits stop())
  // never closes the database while a pass is mid-settlement — durable work
  // is never stranded by an otherwise orderly shutdown.
  let inFlightPass: Promise<void> | undefined;
  // Round-8 P2-3 (request 24b0e1c1), broadened by round-9 P2 (finding 2): the
  // schedule IDs of THIS scheduler's own attempts tracked from the schedule
  // CLAIM until they COMPLETE. The recovery reconciles a stranded row in this
  // set regardless of the owner's liveness (the K3 check would skip it forever
  // under its own live pid). An attempt COMPLETING successfully clears its id;
  // an UNSUCCESSFUL termination (any throw after the claim — a dispatch
  // rejection, a preflight settlement failure, or the settlement/chaining
  // failure) leaves it recorded. Stale IDs are harmless — the row settles and
  // auto-increment IDs are never reused.
  const knownFailedScheduleIds = new Set<number>();
  const deps: ProcessDueRetriesDeps = {
    ...opts.deps,
    knownFailedScheduleIds: (): readonly number[] => [...knownFailedScheduleIds],
    onAttemptStarted: (scheduleId: number): void => {
      knownFailedScheduleIds.add(scheduleId);
    },
    onAttemptCompleted: (scheduleId: number): void => {
      knownFailedScheduleIds.delete(scheduleId);
    },
  };

  async function tick(): Promise<void> {
    // Serialize: a pass never overlaps another (a slow pass skips the tick).
    if (inFlightPass !== undefined || stopped) {
      return;
    }
    const pass = (async (): Promise<void> => {
      try {
        const result = await resumePersistedSchedules(opts.app, now(), deps);
        opts.onPass?.(result);
      } catch (err) {
        opts.onError?.(err);
      }
    })();
    inFlightPass = pass;
    try {
      await pass;
    } finally {
      inFlightPass = undefined;
    }
  }

  async function start(): Promise<void> {
    if (timer !== undefined) {
      return; // already started
    }
    stopped = false;
    await tick(); // the startup pass (awaited — the server-entry contract)
    if (!stopped && timer === undefined) {
      timer = setInterval(() => {
        void tick();
      }, opts.intervalMs ?? DEFAULT_RETRY_SCHEDULER_INTERVAL_MS);
      // The scheduler must never keep the process alive on shutdown.
      timer.unref?.();
    }
  }

  // Round-8 P2-4: stop() stops NEW ticks AND DRAINS the in-flight pass (if
  // any) before returning. The server's owned-db close hook awaits stop(), so
  // a pass that is mid-settlement (e.g. awaiting a provider response) settles
  // BEFORE the database closes. Idempotent.
  async function stop(): Promise<void> {
    stopped = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    if (inFlightPass !== undefined) {
      await inFlightPass;
    }
  }

  return { start, stop, tick };
}

/**
 * One due schedule with the round-1 P2-1 batch guard: an EXPECTED typed
 * conflict (the single-active barrier — e.g. a manual review invocation is
 * active/unresolved; nothing was transmitted by the refused attempt)
 * settles the claimed row `expired` (best effort) and the pass continues;
 * ANY other error propagates (visible failure — never swallowed).
 */
async function processOneDueRetryGuarded(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetryOutcome> {
  try {
    return await processOneDueRetry(app, schedule, deps);
  } catch (error) {
    // Round-3 P2 (request 97a8997d): the DISCRIMINATED expected claim-time
    // BINDING refusal (ReviewerRetryBindingError — the schedule's expected
    // settings revision / route / proposal no longer match the CURRENT state
    // read under the claim's own write transaction, i.e. the settings or the
    // candidate drifted between the preflight rechecks above and the atomic
    // claim). This is an ORDINARY, FULLY-CLASSIFIED pre-transmission policy
    // rejection during a live pass (NOT the single-active barrier): the run
    // still owns the outage, so handle it by atomically expiring the schedule
    // AND pausing actionably (the D3 reviewer_outage pause) — never let the
    // refusal escape the guard (which would strand the row `dispatched`,
    // leave the run reviewing with no issue/pause and skip the remaining due
    // rows). A concurrently CANCELLED row is preserved terminal (no settle,
    // no pause).
    if (error instanceof ReviewerRetryBindingError) {
      const current = getRetrySchedule(app, schedule.id);
      if (current?.status === 'cancelled') {
        return {
          scheduleId: schedule.id,
          outcome: 'expired',
          reason:
            'the schedule was cancelled concurrently — preserved terminal; the claim-time binding refusal is moot',
        };
      }
      return settleAndPauseForDrift(
        app,
        schedule,
        `the retry was refused at the claim — the settings/candidate drifted before transmission: ${error.message}`,
        deps,
      );
    }
    // Round-2 P2-b (request d1347051): handle ONLY the DISCRIMINATED
    // invocation-claim barrier refusal (ReviewerInvocationBarrierError — the
    // single-active barrier, PRE-transmission: nothing was sent by the
    // refused attempt). ANY other error propagates (a visible failure — never
    // swallowed, never misreported as a pre-transmission conflict): that
    // includes a 409 raised AFTER the provider response during local
    // finalization (not a pre-transmission refusal) and unexpected storage
    // errors.
    if (!(error instanceof ReviewerInvocationBarrierError)) {
      throw error;
    }
    const reason = error.message;
    try {
      settleRetrySchedule(app, schedule.id, 'expired', deps);
    } catch (settleError) {
      // A settle 409 = the row changed under us (a concurrent settlement /
      // cancellation) — expected; the barrier reason is the operative
      // outcome. ANY other settle error (storage / event-write) is
      // unexpected — propagate it (the row may remain dispatched; never mask
      // it with an expiry).
      if (!isTypedConflict(settleError)) {
        throw settleError;
      }
    }
    return {
      scheduleId: schedule.id,
      outcome: 'expired',
      reason: `pre-transmission dispatch conflict — the claimed attempt was not dispatched: ${reason}`,
    };
  }
}

async function processOneDueRetry(
  app: AppDatabase,
  schedule: RetryScheduleRecord,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetryOutcome> {
  // Claim the schedule FIRST (scheduled -> dispatched, atomic). The claim is
  // the single entry: a concurrent pass finds the row no longer 'scheduled'
  // and the claim is refused -> skip (never double-dispatch). Claiming first
  // also lets every recheck below settle the row through the store's
  // dispatched -> expired transition (the store settles only a dispatched row).
  // Round-1 P2-1: an EXPECTED typed claim conflict skips the row; an
  // unexpected storage error propagates (never misreported as concurrency).
  let claimed: RetryScheduleRecord;
  try {
    claimed = claimRetrySchedule(app, schedule.id, deps);
  } catch (error) {
    if (!isTypedConflict(error)) {
      throw error;
    }
    return {
      scheduleId: schedule.id,
      outcome: 'expired',
      reason: 'already claimed or cancelled by a concurrent pass',
    };
  }
  // Round-9 P2 (finding 2): track the ENTIRE attempt after the schedule claim.
  // The id is recorded as known-failed from the CLAIM; it is CLEARED only when
  // the attempt COMPLETES successfully. If ANYTHING throws in between — a
  // dispatch REJECTION (e.g. a finalization transaction failure rolled back the
  // completion after a fully observed approval), a preflight settlement failure,
  // or the settlement/chaining failure — the id STAYS recorded so the next
  // recovery pass reconciles the row stranded `dispatched` under the scheduler's
  // own live pid (the K3 liveness check would skip it forever otherwise). The
  // recovery reconciles ONLY attempts the owning pass has stopped: a completed
  // attempt's row is settled (the recovery's `dispatched` status check skips
  // it), and a settled row never re-enters the stranded set.
  deps.onAttemptStarted?.(claimed.id);
  const outcome = await runClaimedRetryAttempt(app, claimed, deps);
  deps.onAttemptCompleted?.(claimed.id);
  return outcome;
}

/**
 * The claimed attempt's body (round-9 P2, finding 2): everything AFTER the
 * schedule claim — the run-state recheck, the candidate + settings rechecks,
 * the F5-1 re-dispatch and the settlement/chaining. Split out of
 * `processOneDueRetry` so the WHOLE attempt is tracked as known-failed from the
 * claim until it completes (any throw here leaves the id recorded — see the
 * caller). The claim itself stays in the caller (a refused claim leaves no
 * claim behind, so it is never a known-failed attempt).
 */
async function runClaimedRetryAttempt(
  app: AppDatabase,
  claimed: RetryScheduleRecord,
  deps: ProcessDueRetriesDeps,
): Promise<ProcessDueRetryOutcome> {
  const { runId } = claimed;
  // Recheck the run state: the retry only proceeds while the run is still
  // `reviewing` (the proposal is still under review). A run that left the
  // review (cancelled/paused/terminal) is never re-dispatched — and needs
  // no pause (the operator/system already moved it).
  const run = getRun(app, runId);
  if (run?.state !== 'reviewing') {
    // Round-9 P2 (finding 1): HONOR an already-terminal schedule state — a
    // concurrent cancellation may have cancelled this row (cancelRetrySchedules)
    // before the settle, and settleRetrySchedule on a cancelled row throws a
    // typed conflict. An unwrapped throw escapes the per-row guard (aborting
    // the batch). A typed conflict = the row changed under us (cancelled /
    // settled concurrently) — its terminal state is PRESERVED (no settle). Any
    // other (storage) error propagates (visible, never masked).
    try {
      settleRetrySchedule(app, claimed.id, 'expired', deps);
    } catch (settleError) {
      if (!isTypedConflict(settleError)) {
        throw settleError;
      }
    }
    return { scheduleId: claimed.id, outcome: 'expired', reason: 'run left reviewing' };
  }
  // Recheck the proposal identity: the run's CURRENT candidate must still
  // be the bound proposal (id + digest + plan revision). A new candidate
  // assembled during the outage blocks the stale retry — and, the run still
  // owning the outage, pauses actionably with the reason (round-1 P2-2/D3).
  const proposals = listProposals(app, { runId });
  const candidate = proposals[proposals.length - 1];
  if (
    candidate?.id !== claimed.proposalId ||
    candidate?.proposalDigest !== claimed.proposalDigest ||
    candidate?.planRevisionId !== claimed.planRevisionId
  ) {
    return settleAndPauseForDrift(
      app,
      claimed,
      'the run candidate proposal moved on during the outage',
      deps,
    );
  }
  // Recheck the route policy: the retry only proceeds on settings the
  // CURRENT document still offers at the invocation's claim-time revision.
  // A removed setting or a drifted revision pauses actionably (round-1
  // P2-2/D3) — never a silent outage end, never a retry onto stale or
  // changed settings (the local-only policy is rechecked by the dispatch).
  const settings = loadProviderSettings(app);
  if (settings === null) {
    return settleAndPauseForDrift(
      app,
      claimed,
      'the provider settings were removed during the outage',
      deps,
    );
  }
  // Slice-3 review round-1 finding 3: an UNDECODABLE stored retry timing
  // (syntactically invalid JSON — external tampering) fails CLOSED here too:
  // the due-row path loads the settings document BEFORE reaching the chain
  // entry, so the decode marker must be handled at this preflight — the row
  // settles and the run pauses actionably, never a wedged retry and never a
  // silent fallback to the defaults. A recoverable settings update (a valid
  // PUT over the tampered column) restores the chain on the next pass.
  if (settings.retryConfigDecodeError !== undefined) {
    return settleAndPauseForDrift(
      app,
      claimed,
      'the stored reviewer retry timing could not be decoded (' +
        settings.retryConfigDecodeError +
        ') — fix the provider settings retryConfig (the retry chain never falls back to the ' +
        'defaults on an undecodable stored config)',
      deps,
    );
  }
  if (settings.revision !== claimed.settingsRevision) {
    return settleAndPauseForDrift(
      app,
      claimed,
      'the provider settings drifted during the outage',
      deps,
    );
  }
  // Re-dispatch the reviewer through the existing F5-1 dispatch (same-route
  // retry — the dispatch targets the current reviewer route, gates, probes,
  // calls + finalizes with the full fail-closed contract). The bound
  // local-only constraint rides the dispatch input (round-1 P1).
  //
  // Round-1 P2-1: a PRE-TRANSMISSION dispatch rejection (the typed 409
  // single-active barrier conflict — e.g. a manual review invocation is
  // active/unresolved) PROPAGATES to the per-row batch guard
  // (`processOneDueRetryGuarded`), which settles the claimed row `expired`
  // and continues the batch — the blocking invocation owns the review and
  // the F5-1 uncertainty barrier is preserved (nothing was transmitted by
  // the refused attempt). Any UNEXPECTED (storage) error propagates too
  // (the guard rethrows it — never misreported as a concurrency expiry).
  //
  // Round-2 P1 (request d1347051): the re-dispatch carries the schedule's
  // EXPECTED binding into the F5-1 invocation claim, which validates it
  // against the CURRENT settings/route/candidate under the claim's own write
  // transaction — a settings/candidate save that committed after the recheck
  // above cannot slip this retry onto a changed destination (the TOCTOU gap).
  const dispatch = await dispatchReviewerReview(
    app,
    runId,
    {
      ...(claimed.localOnly ? { localOnly: true } : {}),
      // F5-3 slice 3 (route-targeted fallback): a FALLBACK re-dispatch
      // binds the schedule's RECORDED target route (never the current
      // resolved reviewer route — a silent re-target). The dispatch's
      // phase-1 gates recheck the target (configured alias + local-only),
      // its claim binds it, its probe capability-verifies the target's
      // OWN alias, and its revalidation + role call target it; an
      // impermissible target is the DISCRIMINATED typed refusal the batch
      // guard settles AND pauses actionably (D4 — never a silent switch).
      // A same-route RETRY rides the current resolved reviewer route
      // (the preflight revision recheck + the claim's binding validation
      // guarantee it is still the bound route).
      ...(claimed.phase === 'fallback' ? { targetRouteAlias: claimed.routeAlias } : {}),
      expectedBinding: {
        settingsRevision: claimed.settingsRevision,
        routeAlias: claimed.routeAlias,
        proposalId: claimed.proposalId,
        proposalDigest: claimed.proposalDigest,
        planRevisionId: claimed.planRevisionId,
      },
      // Round-1 K2 (request 83fdd5e4): the schedule->retry-invocation link
      // rides the claim (recorded ATOMICALLY with it) — a stranded `dispatched`
      // row is reconciled to the EXACT retry invocation this attempt claimed,
      // never the run's current non-terminal invocation.
      retryScheduleId: claimed.id,
    },
    {
      actor: deps.actor,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.providerDeps === undefined ? {} : { providerDeps: deps.providerDeps }),
      ...(deps.probeDeps === undefined ? {} : { probeDeps: deps.probeDeps }),
      ...(deps.serviceInstance === undefined ? {} : { serviceInstance: deps.serviceInstance }),
      ...(deps.privateDataDir === undefined ? {} : { privateDataDir: deps.privateDataDir }),
    },
  );
  // Settle the schedule with the outcome + chain the next attempt. Round-9 P2
  // (finding 2): a settlement/chaining failure here PROPAGATES — the WHOLE
  // attempt is tracked as known-failed from the claim (the caller's
  // onAttemptStarted), so the id STAYS recorded (onAttemptCompleted is never
  // reached) and the next recovery pass reconciles the stranded row under the
  // scheduler's own live pid. The per-call failure hook is no longer needed.
  return settleAndChain(app, claimed, dispatch, deps);
}

/**
 * Settle a claimed retry schedule with the dispatch outcome and chain the
 * next outage step — round-1 P2-3: the local settlement, the chained
 * schedule or pause and their events commit as ONE transaction (an
 * interruption can never leave a reviewing run with neither a pending
 * schedule nor a pause, nor a partial exhaustion outcome):
 * - the row is CANCELLED concurrently (round-1 P2-4) -> preserved
 *   terminal; no settlement, no chaining (the cancellation already
 *   succeeded; never blind-replay);
 * - `completed` (the review was applied) -> `settled` (the outage ended);
 * - `failed` with a RETRYABLE code -> `settled` (the attempt was made) +
 *   chain the next attempt (retry/fallback/pause) BOUND to the failed
 *   re-dispatch's invocation record + the schedule's local-only constraint
 *   (round-1 P1 — never a reloaded current candidate);
 * - `failed` NON-retryably -> `expired` (the run keeps its existing
 *   F5-1/F5-2 state — no further outage attempt); EXCEPT a FALLBACK's
 *   terminal outcomes (F1: capability_denied / provider_error), which
 *   settle AND pause actionably — ADR 0008: an impermissible or exhausted
 *   fallback never ends the outage silently;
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
  return withWriteTransaction(app, () => {
    const current = getRetrySchedule(app, schedule.id);
    if (current?.status === 'cancelled') {
      // Round-1 P2-4: preserve the cancelled row terminal; the no-chaining
      // result resolves the pass (the cancellation already succeeded).
      return {
        scheduleId: schedule.id,
        outcome: 'expired' as const,
        reason: 'the schedule was cancelled concurrently — preserved terminal; no chaining',
      };
    }
    if (dispatch.status === 'completed') {
      settleRetrySchedule(app, schedule.id, 'settled', deps);
      return { scheduleId: schedule.id, outcome: 'redispatched' as const, dispatch };
    }
    if (
      dispatch.status === 'failed' &&
      dispatch.failureCode !== undefined &&
      isRetryableOutageCode(dispatch.failureCode)
    ) {
      // The attempt was made (it failed retryably): settle it, then chain the
      // next outage step. The attempt number advances (this retry was the
      // schedule's attempt). Round-1 P1: the chain binds the FAILED
      // RE-DISPATCH's invocation record (its proposal identity, route and
      // claim-time settings revision) + the schedule's bound local-only
      // constraint.
      settleRetrySchedule(app, schedule.id, 'settled', deps);
      const run = getRun(app, schedule.runId);
      scheduleNextOutageAttempt(
        app,
        {
          invocation: dispatch.invocation,
          failedAttemptNumber: schedule.attemptNumber,
          failureCode: dispatch.failureCode,
          localOnly: schedule.localOnly,
          // F4: the chain INHERITS the episode's window anchor from the
          // settled row — the deadlines stay absolute across attempts.
          windowStartMs: schedule.windowStartAt,
        },
        run?.stateVersion ?? 0,
        deps,
      );
      return { scheduleId: schedule.id, outcome: 'redispatched' as const, dispatch };
    }
    // Round-2 P2-a (request d1347051): drift detected DURING the dispatch —
    // the settings/policy revalidation or the final apply gate refused the
    // send with a drift outcome (settings_drifted / policy_revoked /
    // stale_candidate) — is an explicit terminal drift outcome for the
    // retry. The run still owns the outage (nothing was applied), so settle
    // AND pause atomically (the D3 actionable pause) — never a silent expire
    // that leaves a reviewing run with no issue and no pause.
    if (
      dispatch.status === 'failed' &&
      dispatch.failureCode !== undefined &&
      DRIFT_DURING_DISPATCH_CODES.has(dispatch.failureCode)
    ) {
      return settleAndPauseForDrift(
        app,
        schedule,
        `the re-dispatch was refused on settings/policy drift (${dispatch.failureCode}): ${
          dispatch.failureReason ?? 'the reviewer route/policy changed during the outage'
        }`,
        deps,
      );
    }
    // F1 (slice-3 review): a FALLBACK that the endpoint does not offer or
    // that fails its OWN capability gate (capability_denied), or that
    // exhausts the available route with a PERMANENT observed provider
    // rejection (provider_error), ENDS THE OUTAGE — ADR 0008 requires the
    // actionable pause when the fallback is impermissible or exhausted,
    // never a silent expire that leaves a reviewing run with no issue and
    // no pause. The pause carries the target-specific reason. Cancellation,
    // durable uncertainty and review-result validation failures are NOT
    // outage outcomes — they keep their existing paths (not-applied /
    // cancelled rows are preserved terminal above; the F5-1 uncertainty
    // barrier owns the rest).
    if (
      schedule.phase === 'fallback' &&
      dispatch.status === 'failed' &&
      dispatch.failureCode !== undefined &&
      FALLBACK_TERMINAL_CODES.has(dispatch.failureCode)
    ) {
      const ending =
        dispatch.failureCode === 'provider_error'
          ? 'exhausted the available route with a permanent provider rejection'
          : 'was impermissible — the target is not an available, capable reviewer route';
      return settleAndPauseForDrift(
        app,
        schedule,
        `the fallback to ${schedule.routeAlias} ${ending} ` +
          `(${dispatch.failureCode}): ${
            dispatch.failureReason ?? 'the endpoint did not permit the fallback target'
          }`,
        deps,
      );
    }
    // Non-retryable failure or not-applied: settle expired (no chaining).
    const reason =
      dispatch.status === 'not-applied'
        ? (dispatch.failureReason ??
          'the re-dispatch was not applied (cancellation / durable uncertainty)')
        : (dispatch.failureReason ??
          `the re-dispatch failed (${dispatch.failureCode ?? 'unknown'})`);
    settleRetrySchedule(app, schedule.id, 'expired', deps);
    return { scheduleId: schedule.id, outcome: 'expired' as const, reason };
  });
}
