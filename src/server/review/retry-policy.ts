/**
 * Reviewer outage retry policy (F5-3) — the typed, injectable retry/fallback
 * configuration + the PURE scheduling decision (ADR 0008 reviewer-outage
 * section + plan F5-3).
 *
 * ADR 0008: "the proposed defaults for reviewer outage are retries at 5, 15
 * and 30 seconds after the first failure, followed by a fallback attempt at
 * 60 seconds only to a configured, eligible reviewer. Use a configurable
 * retry window, keep one active invocation per role, and cancel on user
 * request." The values are the SHIPPED defaults, recorded as spec-proposed.
 *
 * This module is PURE (no database, no clock reads): given the attempt
 * history + the config, it decides the NEXT schedule (a same-route retry or
 * a fallback to the next route) or EXHAUSTION (the actionable pause). The
 * scheduler core (`processDueRetries`) and the dispatch failure hook call
 * it; the fake-clock acceptance tests drive it deterministically.
 *
 * RETRYABLE-vs-TERMINAL classification (task record D3 + round-1 P2-5):
 * ONLY the retryable INFRASTRUCTURE outages are retried —
 * `provider_transient` (fully observed 408/429/5xx), the transmission-
 * class codes and `probe_error` (pre-transmission). `provider_error`
 * (fully observed 401/403 auth, other 4xx, invalid JSON/envelope) is a
 * PERMANENT rejection — never retried. NEVER `stale`, `stale_candidate`,
 * `capability_denied`, `cancelled_during_call`, `provider_settlement_uncertain`
 * (durable uncertainty pauses with its evidence — never a blind replay), or
 * a gate rejection (`settings_drifted` / `policy_revoked` /
 * `proposal_content_*` / `invalid_output` / `invalid_evidence`).
 */

/** The ADR 0008 shipped retry delays (seconds), in order, after the first failure. */
export const DEFAULT_RETRY_DELAYS_SECONDS = [5, 15, 30] as const;
/** The ADR 0008 shipped fallback delay (seconds). */
export const DEFAULT_FALLBACK_DELAY_SECONDS = 60;

/**
 * The retryable infrastructure-outage failure codes (F5-1 classification
 * + round-1 P2-5 refinement). A failure with any OTHER code is terminal
 * for the outage path (never retried, never fallen back from) — it leaves
 * the run in its existing F5-1/F5-2 state.
 *
 * Round-1 P2-5 (request 4243d52a): `provider_error` MOVED OUT of this
 * set — F5-1 records it for EVERY fully observed response failure
 * (401/403 auth, other 4xx, invalid JSON/envelope), which are PERMANENT
 * rejections a retry must not chase. Only the transient observed
 * failures (408/429/5xx) carry `provider_transient` (dispatched by the
 * client's observed-response disposition marker); `transmission` stays
 * reserved for transmission-class codes; `probe_error` is the pre-
 * transmission capability-probe failure (safe to retry — nothing was
 * sent). Durable uncertainty (`provider_settlement_uncertain`) and the
 * non-retryable vocabulary (stale/capability/cancelled/gate codes) are
 * NEVER retried — see the classification above.
 */
export const RETRYABLE_OUTAGE_CODES = [
  'provider_transient',
  'transmission',
  'probe_error',
] as const;
export type RetryableOutageCode = (typeof RETRYABLE_OUTAGE_CODES)[number];

/** True when the failure code is a retryable infrastructure outage. */
export function isRetryableOutageCode(code: string): boolean {
  return (RETRYABLE_OUTAGE_CODES as readonly string[]).includes(code);
}

/** The retry/fallback timing configuration (service-wide; injectable). */
export interface ReviewerOutageConfig {
  /** The retry delays in SECONDS, in order (shipped default [5, 15, 30]). */
  readonly retryDelaysSeconds: readonly number[];
  /** The fallback delay in SECONDS (shipped default 60). */
  readonly fallbackDelaySeconds: number;
}

/** The ADR 0008 shipped defaults. */
export const DEFAULT_REVIEWER_OUTAGE_CONFIG: ReviewerOutageConfig = {
  retryDelaysSeconds: DEFAULT_RETRY_DELAYS_SECONDS,
  fallbackDelaySeconds: DEFAULT_FALLBACK_DELAY_SECONDS,
};

/**
 * Validate an injected config (fail closed on a malformed window).
 *
 * Slice-3 review round-1 finding 2: the supported precision is WHOLE
 * seconds and every value is bounded so `value * 1000` is a SAFE INTEGER —
 * a fractional second would produce a fractional epoch-ms deadline and a
 * huge value overflows to Infinity; both would pass a bare finite check and
 * then fail the schedule store's integer requirement (or worse, persist an
 * unusable deadline). The computed absolute deadline
 * (`windowStartMs + value * 1000`) is additionally guarded at the chain
 * entry (`scheduleNextOutageAttempt`) so the window start cannot push the
 * sum past the safe-integer range.
 */
export function normalizeOutageConfig(
  config: ReviewerOutageConfig | undefined,
): ReviewerOutageConfig {
  if (config === undefined) {
    return DEFAULT_REVIEWER_OUTAGE_CONFIG;
  }
  const delays = config.retryDelaysSeconds;
  const validDelay = (d: number): boolean =>
    Number.isFinite(d) && d >= 0 && Number.isInteger(d) && Number.isSafeInteger(d * 1000);
  if (
    !Array.isArray(delays) ||
    delays.length === 0 ||
    delays.some((d) => !validDelay(d)) ||
    !validDelay(config.fallbackDelaySeconds)
  ) {
    throw new Error(
      'the reviewer outage config is malformed: retryDelaysSeconds must be a non-empty list of ' +
        'non-negative WHOLE seconds (each value times 1000 a safe integer) and ' +
        'fallbackDelaySeconds a non-negative whole second with the same bound — ' +
        'the supported precision is whole seconds so every computed epoch-ms deadline stays a safe integer',
    );
  }
  return {
    retryDelaysSeconds: [...delays],
    fallbackDelaySeconds: config.fallbackDelaySeconds,
  };
}

/** The outcome of the pure scheduling decision. */
export type OutageScheduleDecision =
  | {
      action: 'schedule';
      phase: 'retry' | 'fallback';
      /** The 1-based attempt number this schedule represents. */
      attemptNumber: number;
      /**
       * The ABSOLUTE epoch-ms deadline of the next attempt — the window
       * start (the episode's FIRST failure, persisted across attempts) +
       * the ADR 0008 offset (F4: the deadlines are measured from the first
       * failure, never from the current one; a LATE attempt keeps its
       * absolute deadline — the scheduler processes an already-due row on
       * its next tick).
       */
      dueAtMs: number;
      /** The route index into the ordered eligible alternatives (0 = the primary). */
      routeIndex: number;
    }
  | {
      action: 'exhausted';
      /** The reason carried into the actionable pause. */
      reason: string;
      /** The total attempts made (retries + fallbacks) before exhaustion. */
      attemptsMade: number;
    };

/**
 * The PURE scheduling decision after a RETRYABLE outage on the attempt
 * numbered `failedAttemptNumber` (1-based: the FIRST dispatch is attempt 1;
 * its first retry is attempt 2, …). `eligibleRouteCount` is the number of
 * policy-eligible routes the caller resolved (1 = the primary route only;
 * >1 = eligible alternatives exist after it). `windowStartMs` is the
 * episode's persisted FIRST-failure time (the retry-window anchor — F4:
 * every deadline is absolute, measured from it, so attempt duration never
 * stretches the ADR 0008 window).
 *
 * Decision (ADR 0008: "retries at 5, 15 and 30 seconds after the first
 * failure, then fallback at 60 seconds"): the retry window is
 * `retryDelaysSeconds` — after a failure on attempt k (k <= len(delays)),
 * a same-route RETRY of attempt k+1 is due at `windowStartMs +
 * delays[k-1]`. Once the retry window is exhausted, a single FALLBACK
 * attempt is due at `windowStartMs + fallbackDelaySeconds` to the next
 * eligible route (index 1) when one exists; a failure on the fallback (or
 * no eligible alternative) EXHAUSTS -> the actionable pause. The fallback
 * deadline is anchored to the FIRST failure like the retries — the task
 * record's earlier "last failure + 60s" wording is resolved against the
 * accepted ADR's single window (slice-3 review F4).
 *
 * Example (defaults, 2 eligible routes): attempts 1-4 run on the primary
 * (1 dispatch + 3 retries due at first-failure +5/+15/+30s); attempt 5 is
 * the fallback to the first alternative, due at first-failure +60s; a
 * failure there exhausts. With 1 eligible route: attempts 1-4 on the
 * primary, then exhaustion (no fallback route).
 */
export function decideOutageSchedule(
  config: ReviewerOutageConfig,
  failedAttemptNumber: number,
  eligibleRouteCount: number,
  windowStartMs: number,
): OutageScheduleDecision {
  const normalized = normalizeOutageConfig(config);
  const delays = normalized.retryDelaysSeconds;
  // The retry window: a failure on attempt k (1-based, k <= len(delays))
  // makes the retry of attempt k+1 due at window start + delays[k-1].
  if (failedAttemptNumber <= delays.length) {
    return {
      action: 'schedule',
      phase: 'retry',
      attemptNumber: failedAttemptNumber + 1,
      dueAtMs: windowStartMs + delays[failedAttemptNumber - 1]! * 1000,
      routeIndex: 0,
    };
  }
  // The retry window is exhausted. A single fallback to the next eligible
  // route (index 1) when one exists; otherwise exhaustion.
  if (eligibleRouteCount <= 1) {
    return {
      action: 'exhausted',
      reason:
        `the reviewer outage persisted through the retry window ` +
        `(${String(delays.length)} retries) and no further eligible reviewer route is configured`,
      attemptsMade: failedAttemptNumber,
    };
  }
  // The fallback attempt number: the first attempt AFTER the retry window
  // (attempts 1..len(delays)+1 are the dispatch + retries; the fallback is
  // attempt len(delays)+2). A failure on the fallback exhausts. The
  // fallback DEADLINE is absolute: window start + the fallback delay.
  const fallbackAttemptNumber = delays.length + 2;
  if (failedAttemptNumber >= fallbackAttemptNumber) {
    return {
      action: 'exhausted',
      reason:
        `the reviewer outage persisted through the retry window ` +
        `(${String(delays.length)} retries) and the fallback to the next eligible reviewer route`,
      attemptsMade: failedAttemptNumber,
    };
  }
  return {
    action: 'schedule',
    phase: 'fallback',
    attemptNumber: fallbackAttemptNumber,
    dueAtMs: windowStartMs + normalized.fallbackDelaySeconds * 1000,
    routeIndex: 1,
  };
}
