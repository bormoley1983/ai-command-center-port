/**
 * F5-3 retry policy — the typed config + the PURE scheduling decision
 * (ADR 0008 reviewer-outage section). No database, no clock: the decision
 * is a pure function of the failed attempt number + the eligible-route
 * count + the config.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_DELAYS_SECONDS,
  DEFAULT_FALLBACK_DELAY_SECONDS,
  DEFAULT_REVIEWER_OUTAGE_CONFIG,
  RETRYABLE_OUTAGE_CODES,
  isRetryableOutageCode,
  normalizeOutageConfig,
  decideOutageSchedule,
  type ReviewerOutageConfig,
} from '../../src/server/review/retry-policy.js';

describe('retry policy — config + classification', () => {
  it('ships the ADR 0008 defaults (retries 5/15/30s, fallback 60s)', () => {
    expect(DEFAULT_RETRY_DELAYS_SECONDS).toEqual([5, 15, 30]);
    expect(DEFAULT_FALLBACK_DELAY_SECONDS).toBe(60);
    expect(DEFAULT_REVIEWER_OUTAGE_CONFIG).toEqual({
      retryDelaysSeconds: [5, 15, 30],
      fallbackDelaySeconds: 60,
    });
  });

  it('classifies only the retryable infrastructure outages', () => {
    for (const code of RETRYABLE_OUTAGE_CODES) {
      expect(isRetryableOutageCode(code)).toBe(true);
    }
    // Terminal / non-outage codes are NEVER retried. Round-1 P2-5:
    // `provider_error` (fully observed 401/403 auth, other 4xx, invalid
    // JSON/envelope) is a PERMANENT rejection — the retryable set carries
    // only the transient observed failures (`provider_transient`).
    for (const code of [
      'stale',
      'stale_candidate',
      'capability_denied',
      'cancelled_during_call',
      'provider_settlement_uncertain',
      'provider_error',
      'settings_drifted',
      'policy_revoked',
      'invalid_output',
      'invalid_evidence',
      'proposal_content_tampered',
    ]) {
      expect(isRetryableOutageCode(code)).toBe(false);
    }
  });

  it('normalizeOutageConfig defaults when absent and validates an injected window', () => {
    expect(normalizeOutageConfig(undefined)).toEqual({
      retryDelaysSeconds: [5, 15, 30],
      fallbackDelaySeconds: 60,
    });
    const custom: ReviewerOutageConfig = { retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 10 };
    expect(normalizeOutageConfig(custom)).toEqual({
      retryDelaysSeconds: [1, 2],
      fallbackDelaySeconds: 10,
    });
    // The returned config is a copy (mutating the input does not leak).
    expect(normalizeOutageConfig(custom).retryDelaysSeconds).not.toBe(custom.retryDelaysSeconds);
  });

  it('rejects a malformed config window (fail closed)', () => {
    expect(() =>
      normalizeOutageConfig({ retryDelaysSeconds: [], fallbackDelaySeconds: 60 }),
    ).toThrow(/malformed/);
    expect(() =>
      normalizeOutageConfig({ retryDelaysSeconds: [5, -1], fallbackDelaySeconds: 60 }),
    ).toThrow(/malformed/);
    expect(() =>
      normalizeOutageConfig({ retryDelaysSeconds: [5], fallbackDelaySeconds: -1 }),
    ).toThrow(/malformed/);
    expect(() =>
      normalizeOutageConfig({ retryDelaysSeconds: [Number.NaN], fallbackDelaySeconds: 60 }),
    ).toThrow(/malformed/);
  });
});

describe('decideOutageSchedule — the retry window', () => {
  const config = DEFAULT_REVIEWER_OUTAGE_CONFIG;
  // F4 (slice-3 review): the deadlines are ABSOLUTE — measured from the
  // persisted window start (the episode's FIRST failure), never from the
  // current failure. ADR 0008: "retries at 5, 15 and 30 seconds after the
  // first failure, then fallback at 60 seconds".
  const WINDOW_START = 100_000;

  it('schedules a same-route retry after each failure within the window', () => {
    // Failure on attempt 1 -> retry attempt 2 due at window start + 5s.
    expect(decideOutageSchedule(config, 1, 2, WINDOW_START)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 2,
      dueAtMs: WINDOW_START + 5_000,
      routeIndex: 0,
    });
    // Failure on attempt 2 -> retry attempt 3 due at window start + 15s
    // (NOT +15s from THIS failure — the window is absolute).
    expect(decideOutageSchedule(config, 2, 2, WINDOW_START)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 3,
      dueAtMs: WINDOW_START + 15_000,
      routeIndex: 0,
    });
    // Failure on attempt 3 -> retry attempt 4 due at window start + 30s.
    expect(decideOutageSchedule(config, 3, 2, WINDOW_START)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 4,
      dueAtMs: WINDOW_START + 30_000,
      routeIndex: 0,
    });
  });

  it('schedules the fallback at the window-start + 60s deadline when an eligible route exists', () => {
    // Failure on attempt 4 (the retry window is exhausted) -> fallback
    // attempt 5 due at window start + 60s (the ADR 0008 fallback deadline,
    // anchored to the FIRST failure — F4's wording resolved against the
    // accepted ADR) to the next eligible route (index 1).
    expect(decideOutageSchedule(config, 4, 2, WINDOW_START)).toEqual({
      action: 'schedule',
      phase: 'fallback',
      attemptNumber: 5,
      dueAtMs: WINDOW_START + 60_000,
      routeIndex: 1,
    });
    // More eligible routes do not change the single-fallback decision.
    expect(decideOutageSchedule(config, 4, 5, WINDOW_START).action).toBe('schedule');
  });

  it('exhausts after the fallback fails', () => {
    const decision = decideOutageSchedule(config, 5, 2, WINDOW_START);
    if (decision.action !== 'exhausted') {
      throw new Error(`expected an exhausted decision, got ${decision.action}`);
    }
    expect(decision.reason).toContain('retry window');
    expect(decision.attemptsMade).toBe(5);
  });

  it('exhausts when no eligible fallback route exists', () => {
    // Only the primary route (1 eligible): after the retry window there is
    // no fallback route -> exhaustion.
    const decision = decideOutageSchedule(config, 4, 1, WINDOW_START);
    if (decision.action !== 'exhausted') {
      throw new Error(`expected an exhausted decision, got ${decision.action}`);
    }
    expect(decision.reason).toContain('no further eligible reviewer route');
    expect(decision.attemptsMade).toBe(4);
  });

  it('honours a custom retry window', () => {
    const custom: ReviewerOutageConfig = {
      retryDelaysSeconds: [1, 2, 3, 4],
      fallbackDelaySeconds: 30,
    };
    // The window is longer: a failure on attempt 4 still retries (attempt 5).
    expect(decideOutageSchedule(custom, 4, 2, WINDOW_START)).toMatchObject({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 5,
      dueAtMs: WINDOW_START + 4_000,
    });
    // Failure on attempt 5 (the custom window is exhausted) -> fallback at
    // window start + 30s.
    expect(decideOutageSchedule(custom, 5, 2, WINDOW_START)).toMatchObject({
      action: 'schedule',
      phase: 'fallback',
      attemptNumber: 6,
      dueAtMs: WINDOW_START + 30_000,
      routeIndex: 1,
    });
    // Failure on attempt 6 -> exhausted.
    expect(decideOutageSchedule(custom, 6, 2, WINDOW_START).action).toBe('exhausted');
  });

  it('drives the schedule from the window start — absolute deadlines survive attempt duration (F4)', () => {
    // The SAME failed attempt with a LATER window start shifts the deadline
    // by exactly the delta (the anchor drives the schedule, not the clock
    // at the failure).
    expect(decideOutageSchedule(config, 3, 2, 100_000)).toMatchObject({ dueAtMs: 130_000 });
    expect(decideOutageSchedule(config, 3, 2, 500_000)).toMatchObject({ dueAtMs: 530_000 });
    // DEADLINE semantics for a LATE attempt: attempt 3's deadline
    // (window start + 30s = 130s) had ALREADY passed when the attempt
    // failed at 135s (a slow attempt) — the decision keeps the absolute
    // deadline (never re-anchors to the late failure); the scheduler
    // processes the already-due row on its next tick.
    expect(decideOutageSchedule(config, 3, 2, 100_000)).toMatchObject({ dueAtMs: 130_000 });
    const late = decideOutageSchedule(config, 4, 2, 100_000);
    if (late.action !== 'schedule') {
      throw new Error(`expected a scheduled decision, got ${late.action}`);
    }
    // The fallback deadline is also absolute: window start + 60s even when
    // the attempt-4 failure happened at 140s (deadline at 160s — 20s ahead).
    expect(late.dueAtMs).toBe(160_000);
  });
});
