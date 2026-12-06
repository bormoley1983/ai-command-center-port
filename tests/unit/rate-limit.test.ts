/**
 * F1 login rate-limiter tests (tests/unit/rate-limit.test.ts).
 *
 * Sliding-window behavior with an injected clock — deterministic on every
 * platform (no sleeps, no CI timing bounds).
 */
import { describe, it, expect } from 'vitest';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';

/** Clock the tests advance explicitly. */
function fakeClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: (): number => current,
    advance: (ms: number): void => {
      current += ms;
    },
  };
}

describe('LoginRateLimiter: per-account window', () => {
  it('blocks the 6th failure in a minute for the same account (spec: 5/min)', () => {
    const clock = fakeClock();
    const limiter = new LoginRateLimiter({ now: clock.now });

    for (let i = 0; i < 5; i += 1) {
      expect(limiter.check('owner').allowed).toBe(true);
      limiter.recordFailure('owner');
    }
    const blocked = limiter.check('owner');
    expect(blocked.allowed).toBe(false);
    // Failure at t=0, window 60s: ~60s remain at t=0.
    expect(blocked.retryAfterSec).toBe(60);
  });

  it('does not let other usernames consume the per-account window', () => {
    const limiter = new LoginRateLimiter({ now: fakeClock().now });
    for (let i = 0; i < 5; i += 1) {
      limiter.recordFailure('victim');
    }
    expect(limiter.check('owner').allowed).toBe(true);
    expect(limiter.check('victim').allowed).toBe(false);
  });

  it('slides the window: failures expire after the window length', () => {
    const clock = fakeClock();
    const limiter = new LoginRateLimiter({ now: clock.now });
    for (let i = 0; i < 5; i += 1) {
      limiter.recordFailure('owner');
    }
    expect(limiter.check('owner').allowed).toBe(false);

    clock.advance(60_001);
    expect(limiter.check('owner').allowed).toBe(true);
  });

  it('computes retryAfterSec from the oldest blocking failure', () => {
    const clock = fakeClock();
    const limiter = new LoginRateLimiter({ now: clock.now });
    for (let i = 0; i < 5; i += 1) {
      limiter.recordFailure('owner');
    }
    clock.advance(30_000);
    const blocked = limiter.check('owner');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(30);
  });

  it('a successful sign-in clears the account failure window', () => {
    const limiter = new LoginRateLimiter({ now: fakeClock().now });
    for (let i = 0; i < 4; i += 1) {
      limiter.recordFailure('owner');
    }
    limiter.recordSuccess('owner');
    // Five more failures fit: the window restarted from zero (without the
    // clear, iteration 3 would already be blocked by the 4 pre-success
    // failures).
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.check('owner').allowed).toBe(true);
      limiter.recordFailure('owner');
    }
    expect(limiter.check('owner').allowed).toBe(false);
  });

  it('honors custom per-account options', () => {
    const clock = fakeClock();
    const limiter = new LoginRateLimiter({
      perAccountMax: 2,
      perAccountWindowMs: 1000,
      now: clock.now,
    });
    limiter.recordFailure('owner');
    limiter.recordFailure('owner');
    expect(limiter.check('owner').allowed).toBe(false);
    clock.advance(1001);
    expect(limiter.check('owner').allowed).toBe(true);
  });
});

describe('LoginRateLimiter: host-wide window', () => {
  it('blocks once the host-wide failure budget is exhausted (username rotation cannot bypass)', () => {
    const limiter = new LoginRateLimiter({ hostWideMax: 3, now: fakeClock().now });
    limiter.recordFailure('user1');
    limiter.recordFailure('user2');
    limiter.recordFailure('user3');
    expect(limiter.check('owner').allowed).toBe(false);
    expect(limiter.check('user1').allowed).toBe(false);
  });

  it('a success does not clear the host-wide window', () => {
    const limiter = new LoginRateLimiter({ hostWideMax: 2, now: fakeClock().now });
    limiter.recordFailure('user1');
    limiter.recordFailure('user2');
    limiter.recordSuccess('user1');
    expect(limiter.check('user9').allowed).toBe(false);
  });

  it('the host-wide window slides too', () => {
    const clock = fakeClock();
    const limiter = new LoginRateLimiter({ hostWideMax: 2, now: clock.now });
    limiter.recordFailure('user1');
    limiter.recordFailure('user2');
    expect(limiter.check('owner').allowed).toBe(false);
    clock.advance(60_001);
    expect(limiter.check('owner').allowed).toBe(true);
  });
});
