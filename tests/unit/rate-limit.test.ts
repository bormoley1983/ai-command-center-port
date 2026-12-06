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

describe('LoginRateLimiter: reservations (concurrent attempts)', () => {
  // F1 review finding 2: the route checks the limit BEFORE the async
  // scrypt verification and records failures AFTER — without a
  // reservation, N concurrent attempts all pass the check while none
  // has been recorded yet. Reservations make pending verifications
  // consume capacity.
  it('holds capacity while a verification is in flight (nothing recorded yet)', () => {
    const limiter = new LoginRateLimiter({ perAccountMax: 2, hostWideMax: 10 });
    const first = limiter.reserve('owner');
    const second = limiter.reserve('owner');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    // Both in flight: the third attempt is blocked even though
    // recordFailure was never called.
    const third = limiter.reserve('owner');
    if (third.ok) {
      throw new Error('expected the third reservation to be blocked');
    }
    expect(third.retryAfterSec).toBeGreaterThan(0);
  });

  it('releasing returns the capacity', () => {
    const limiter = new LoginRateLimiter({ perAccountMax: 1, hostWideMax: 10 });
    const held = limiter.reserve('owner');
    expect(held.ok).toBe(true);
    expect(limiter.reserve('owner').ok).toBe(false);
    if (held.ok) {
      held.reservation.release();
    }
    expect(limiter.reserve('owner').ok).toBe(true);
  });

  it('release is exactly-once and records nothing', () => {
    const limiter = new LoginRateLimiter({ perAccountMax: 2, hostWideMax: 10 });
    const held = limiter.reserve('owner');
    if (!held.ok) {
      throw new Error('expected a reservation');
    }
    held.reservation.release();
    held.reservation.release(); // no-op
    // No failures were recorded: the recorded window is still empty...
    expect(limiter.check('owner').allowed).toBe(true);
    // ...and the pending count returned to zero (a fresh reserve fits).
    expect(limiter.reserve('owner').ok).toBe(true);
  });

  it('bounds host-wide concurrency across rotating usernames', () => {
    const limiter = new LoginRateLimiter({ perAccountMax: 10, hostWideMax: 2 });
    expect(limiter.reserve('user1').ok).toBe(true);
    expect(limiter.reserve('user2').ok).toBe(true);
    expect(limiter.reserve('user3').ok).toBe(false);
  });

  it('counts pending against the recorded window (hits + pending >= max)', () => {
    const limiter = new LoginRateLimiter({ perAccountMax: 2, hostWideMax: 10 });
    limiter.recordFailure('owner');
    // One recorded hit + one pending reservation reaches the max.
    expect(limiter.reserve('owner').ok).toBe(true);
    expect(limiter.reserve('owner').ok).toBe(false);
  });

  it('reports the longer wait when both recorded windows are full', () => {
    // P3 follow-up: the account window can expire sooner than the
    // host-wide one (shorter window length here). The Retry-After must
    // not send the client back before the limit that binds longest
    // lifts — the host-wide window still holds the older failure.
    let now = 0;
    const limiter = new LoginRateLimiter({
      perAccountMax: 1,
      hostWideMax: 1,
      perAccountWindowMs: 30_000,
      hostWideWindowMs: 120_000,
      now: (): number => now,
    });
    limiter.recordFailure('owner'); // t=0: both windows full
    now = 10_000; // t=10s: account wait 20s, host wait 110s
    const blocked = limiter.reserve('owner');
    if (blocked.ok) {
      throw new Error('expected the attempt to be blocked');
    }
    expect(blocked.retryAfterSec).toBe(110);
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
