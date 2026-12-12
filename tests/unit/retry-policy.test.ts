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

  it('schedules a same-route retry after each failure within the window', () => {
    // Failure on attempt 1 -> retry attempt 2 after 5s (routeIndex 0).
    expect(decideOutageSchedule(config, 1, 2)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 2,
      delayMs: 5_000,
      routeIndex: 0,
    });
    // Failure on attempt 2 -> retry attempt 3 after 15s.
    expect(decideOutageSchedule(config, 2, 2)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 3,
      delayMs: 15_000,
      routeIndex: 0,
    });
    // Failure on attempt 3 -> retry attempt 4 after 30s.
    expect(decideOutageSchedule(config, 3, 2)).toEqual({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 4,
      delayMs: 30_000,
      routeIndex: 0,
    });
  });

  it('schedules the fallback after the retry window when an eligible route exists', () => {
    // Failure on attempt 4 (the window is exhausted) -> fallback attempt 5
    // after 60s to the next eligible route (index 1).
    expect(decideOutageSchedule(config, 4, 2)).toEqual({
      action: 'schedule',
      phase: 'fallback',
      attemptNumber: 5,
      delayMs: 60_000,
      routeIndex: 1,
    });
    // More eligible routes do not change the single-fallback decision.
    expect(decideOutageSchedule(config, 4, 5).action).toBe('schedule');
  });

  it('exhausts after the fallback fails', () => {
    const decision = decideOutageSchedule(config, 5, 2);
    if (decision.action !== 'exhausted') {
      throw new Error(`expected an exhausted decision, got ${decision.action}`);
    }
    expect(decision.reason).toContain('retry window');
    expect(decision.attemptsMade).toBe(5);
  });

  it('exhausts when no eligible fallback route exists', () => {
    // Only the primary route (1 eligible): after the retry window there is
    // no fallback route -> exhaustion.
    const decision = decideOutageSchedule(config, 4, 1);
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
    expect(decideOutageSchedule(custom, 4, 2)).toMatchObject({
      action: 'schedule',
      phase: 'retry',
      attemptNumber: 5,
      delayMs: 4_000,
    });
    // Failure on attempt 5 (the custom window is exhausted) -> fallback at 30s.
    expect(decideOutageSchedule(custom, 5, 2)).toMatchObject({
      action: 'schedule',
      phase: 'fallback',
      attemptNumber: 6,
      delayMs: 30_000,
      routeIndex: 1,
    });
    // Failure on attempt 6 -> exhausted.
    expect(decideOutageSchedule(custom, 6, 2).action).toBe('exhausted');
  });
});
