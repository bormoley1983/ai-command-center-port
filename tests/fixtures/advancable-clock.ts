/**
 * Advancable fake clock (F5-0 §7 — the F5-3 fixture, shared with F5-2/F5-4).
 *
 * Deterministic scheduling tests advance time EXPLICITLY instead of waiting
 * on real timers (or a single fixed-date closure): `now()` is the injectable
 * `now?: () => Date` closure the stores / scheduler / routes already accept,
 * and `advance(ms)` / `setTime(ms)` move the fake time forward so a test can
 * drive a retry window tick by tick (advance to a deadline -> call
 * `processDueRetries` -> the attempt whose deadline passed fires).
 *
 * The clock is monotonic from its start and carries no real-time coupling —
 * two clocks advanced identically observe identical times (deterministic).
 */
export interface AdvancableClock {
  /** The injectable `now?: () => Date` closure (the current fake time). */
  now: () => Date;
  /** The current fake time in epoch milliseconds. */
  nowMs: () => number;
  /** Move the clock forward by `ms`; returns the new fake time. */
  advance: (ms: number) => Date;
  /** Jump the clock to an absolute epoch-ms time; returns the new time. */
  setTime: (ms: number) => Date;
}

/**
 * Create an advancable fake clock. `startMs` defaults to the Unix epoch;
 * tests usually start at a fixed, human-readable instant.
 */
export function createAdvancableClock(startMs: number = 0): AdvancableClock {
  let current = startMs;
  return {
    now: (): Date => new Date(current),
    nowMs: (): number => current,
    advance: (ms: number): Date => {
      current += ms;
      return new Date(current);
    },
    setTime: (ms: number): Date => {
      current = ms;
      return new Date(current);
    },
  };
}
