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
 * The 429 response carries Retry-After at the route layer; the error
 * message stays generic (no account-existence signal).
 */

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
   * reports whichever window is binding.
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
