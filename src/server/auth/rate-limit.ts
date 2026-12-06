/**
 * Login rate limiting (F1, technical specification "accounts and
 * credentials": "Rate-limit account and origin attempts. Start with 5
 * failures per minute per account and a host-wide limit with generic
 * auth[entication errors]").
 *
 * In-memory sliding windows — the app is a single local instance, so no
 * shared store is warranted. Two dimensions:
 * - per attempted username: 5 failures / minute (the spec's starting
 *   point). A successful sign-in clears that account's window (the caller
 *   proved ownership of the credential).
 * - host-wide: 20 failures / minute across ALL usernames, so rotating
 *   usernames does not bypass the per-account window.
 *
 * `check` is called BEFORE credential verification; `recordFailure` after
 * a rejected attempt; `recordSuccess` after a valid one. The clock is
 * injectable so window behavior is deterministic in tests (no sleeps).
 *
 * RESERVATIONS (F1 review finding 2): the route checks the limit BEFORE
 * the asynchronous scrypt verification and records failures AFTER it, so
 * without a reservation N concurrent attempts all pass the check while
 * none has been recorded yet — the limits do not bound concurrent
 * hashing. `reserve` holds capacity for the duration of a verification
 * (pending counts toward both windows) and `release` returns it when the
 * verification finishes; recording is unchanged.
 *
 * The 429 response carries Retry-After at the route layer; the error
 * message stays generic (no account-existence signal).
 */

/** A held rate-limit capacity token for one in-flight verification. */
export interface LoginReservation {
  /**
   * Return the held capacity. Call exactly once (the route does so in a
   * `finally`); repeat calls are no-ops.
   */
  release(): void;
}

export type LoginReservationResult =
  { ok: true; reservation: LoginReservation } | { ok: false; retryAfterSec: number };

export interface RateLimitOptions {
  /** Failures per account window before blocking (default 5). */
  perAccountMax?: number;
  /** Per-account window length in ms (default 60000). */
  perAccountWindowMs?: number;
  /** Failures host-wide before blocking (default 20). */
  hostWideMax?: number;
  /** Host-wide window length in ms (default 60000). */
  hostWideWindowMs?: number;
  /** Injectable clock, epoch ms (default Date.now). */
  now?: () => number;
}

export interface LoginLimitState {
  allowed: boolean;
  /** Whole seconds until the oldest blocking failure leaves the window. */
  retryAfterSec: number;
}

interface Window {
  /** Failure timestamps, ascending, pruned to the window. */
  hits: number[];
}

export class LoginRateLimiter {
  private readonly perAccountMax: number;
  private readonly perAccountWindowMs: number;
  private readonly hostWideMax: number;
  private readonly hostWideWindowMs: number;
  private readonly now: () => number;

  private readonly accounts = new Map<string, Window>();
  private readonly host: Window = { hits: [] };
  /** In-flight reservations per account (capacity held during verification). */
  private readonly pendingAccounts = new Map<string, number>();
  /** In-flight reservations host-wide. */
  private hostPending = 0;

  constructor(options: RateLimitOptions = {}) {
    this.perAccountMax = options.perAccountMax ?? 5;
    this.perAccountWindowMs = options.perAccountWindowMs ?? 60000;
    this.hostWideMax = options.hostWideMax ?? 20;
    this.hostWideWindowMs = options.hostWideWindowMs ?? 60000;
    this.now = options.now ?? ((): number => Date.now());
  }

  private prune(window: Window, windowMs: number): void {
    const cutoff = this.now() - windowMs;
    while (window.hits.length > 0 && window.hits[0]! <= cutoff) {
      window.hits.shift();
    }
  }

  private retryAfter(window: Window, windowMs: number): number {
    const oldest = window.hits[0];
    if (oldest === undefined) {
      return 0;
    }
    const remainingMs = oldest + windowMs - this.now();
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  /**
   * Whether a new attempt for `username` may proceed. Blocked when the
   * account window is full OR the host-wide window is full; retryAfterSec
   * reports whichever window is binding. This is the RECORDED-window
   * query; admission of a new attempt goes through reserve(), which also
   * counts in-flight reservations.
   */
  check(username: string): LoginLimitState {
    this.prune(this.host, this.hostWideWindowMs);
    if (this.host.hits.length >= this.hostWideMax) {
      return { allowed: false, retryAfterSec: this.retryAfter(this.host, this.hostWideWindowMs) };
    }
    const account = this.accounts.get(username);
    if (account !== undefined) {
      this.prune(account, this.perAccountWindowMs);
      if (account.hits.length >= this.perAccountMax) {
        return { allowed: false, retryAfterSec: this.retryAfter(account, this.perAccountWindowMs) };
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /**
   * Reserve capacity for an in-flight verification (F1 review finding
   * 2). Blocked when recorded hits PLUS pending reservations reach
   * either limit — so concurrent attempts cannot slip past the limit
   * while earlier ones are still hashing. The returned reservation must
   * be released exactly once when the verification finishes (the route
   * does so in a `finally`); releasing does NOT record anything —
   * recordFailure/recordSuccess still own the windows.
   */
  reserve(username: string): LoginReservationResult {
    this.prune(this.host, this.hostWideWindowMs);
    const account = this.accounts.get(username);
    if (account !== undefined) {
      this.prune(account, this.perAccountWindowMs);
    }
    const accountHits = account?.hits.length ?? 0;
    const accountPending = this.pendingAccounts.get(username) ?? 0;
    const accountBinding = accountHits + accountPending >= this.perAccountMax;
    const hostBinding = this.host.hits.length + this.hostPending >= this.hostWideMax;
    if (accountBinding || hostBinding) {
      // Report the LONGER of the binding windows: with both recorded
      // windows full, the account wait can be shorter than the
      // host-wide one (different window lengths, or the account window
      // cleared by a success while the host window still holds older
      // hits) — the client must wait for the limit that binds longest
      // (P3 follow-up). A pending-only account block has no recorded
      // hits yet (the account window entry does not exist in the map
      // until the first failure is recorded), so it contributes 0 and
      // the 1-second floor below applies (capacity returns when the
      // in-flight verifications finish).
      const accountSec =
        accountBinding && account !== undefined
          ? this.retryAfter(account, this.perAccountWindowMs)
          : 0;
      const hostSec = hostBinding ? this.retryAfter(this.host, this.hostWideWindowMs) : 0;
      return { ok: false, retryAfterSec: Math.max(accountSec, hostSec, 1) };
    }
    this.hostPending += 1;
    this.pendingAccounts.set(username, accountPending + 1);
    let released = false;
    return {
      ok: true,
      reservation: {
        // Arrow: `this` stays the limiter (an object-literal method
        // would bind `this` to the reservation itself).
        release: (): void => {
          if (released) {
            return; // exactly-once guard
          }
          released = true;
          this.releasePending(username);
        },
      },
    };
  }

  /** Return one held reservation (host-wide + the account's count). */
  private releasePending(username: string): void {
    this.hostPending = Math.max(0, this.hostPending - 1);
    const pending = (this.pendingAccounts.get(username) ?? 1) - 1;
    if (pending <= 0) {
      // Drop empty entries: random usernames must not grow the map
      // without bound over a long-running service.
      this.pendingAccounts.delete(username);
    } else {
      this.pendingAccounts.set(username, pending);
    }
  }

  /** Record a failed attempt for `username` (both dimensions). */
  recordFailure(username: string): void {
    const stamp = this.now();
    this.prune(this.host, this.hostWideWindowMs);
    this.host.hits.push(stamp);
    let account = this.accounts.get(username);
    if (account === undefined) {
      account = { hits: [] };
      this.accounts.set(username, account);
    }
    this.prune(account, this.perAccountWindowMs);
    account.hits.push(stamp);
  }

  /** A successful sign-in clears the account's failure window. */
  recordSuccess(username: string): void {
    this.accounts.delete(username);
  }
}
