/**
 * Adaptive event polling (F2 board; upstream patterns K1/A1/A5 from
 * docs/ui-design/ui-spike-decisions.md).
 *
 * - CURSOR-BASED (A1): polls GET /api/v1/events?after={cursor}, advances
 *   the cursor by `nextCursor`, and keeps it across disconnects — a
 *   reconnecting client resumes exactly where it left off (the server's
 *   empty-page contract guarantees the cursor never moves backwards).
 *   The cursor advances ONLY after the consumer applied the events
 *   successfully (onEvents resolved): a failed apply (e.g. the view
 *   refresh failed) keeps the cursor so the SAME events are re-delivered
 *   on the next poll — a failed refresh can never strand the board on
 *   stale data under a "Live" indicator (F2 review finding 3).
 * - SINGLE FLIGHT (F2 review finding 4): only ONE poll request is in
 *   flight. A visibility or active-state change during a poll does not
 *   start a second request — two concurrent polls could read the same
 *   cursor and a late response could move the cursor backwards. Interval
 *   changes are applied when the in-flight tick finishes.
 * - ADAPTIVE INTERVALS (K1/A5): 1s while runs/mutations are active
 *   (spec: "start at 1 s during active/waiting runs"), 3s idle, and a
 *   further backoff (5s) while the tab is HIDDEN or the poll is
 *   disconnected. A `visibilitychange` back to visible reschedules an
 *   immediate poll (upstream K1 behaviour).
 * - STATUS (K8): reports 'connected'/'disconnected' for the connection
 *   indicator; a failed poll keeps the cursor and backs off.
 *
 * The fetch function is injected (dependency injection, not module
 * mocking) so the whole loop is testable with fake timers.
 */
import { useEffect, useRef } from 'react';
import type { EventPage, EventRecord } from './board-api.js';

/** Spec value: 1 s during active/waiting runs. */
export const ACTIVE_POLL_MS = 1000;
/** Idle interval (upstream used 3000 ms idle; kept). */
export const IDLE_POLL_MS = 3000;
/** Backoff while the tab is hidden or the connection is down. */
export const HIDDEN_POLL_MS = 5000;
/** Events per poll (server caps at 1000). */
export const DEFAULT_POLL_LIMIT = 100;

export type PollingStatus = 'connected' | 'disconnected';

export interface EventPollingOptions {
  /** Fetch the next event page after the given cursor. */
  poll: (afterSeq: number, limit: number) => Promise<EventPage>;
  /** True while runs or mutations are active (fast polling). */
  isActive: () => boolean;
  /**
   * A value that CHANGES whenever the active/idle state flips (e.g. the
   * count of running attempts + a busy flag). Intervals are otherwise
   * decided at schedule time — without this signal a run starting
   * mid-interval would wait out the idle interval before fast polling
   * begins (K1: "fast interval while runs are active"). While a poll is
   * in flight the change is applied at the end of the tick (single
   * flight, F2 review finding 4).
   */
  activeSignal?: number;
  /**
   * Called with each NON-EMPTY batch of new events (views refetch). May
   * return a promise: when it REJECTS (the apply failed — e.g. the view
   * refresh failed), the cursor is NOT advanced and the same events are
   * re-delivered at the active interval on the next poll (F2 review
   * finding 3).
   */
  onEvents: (events: EventRecord[]) => void | Promise<void>;
  /** Connection status for the K8 indicator. */
  onStatus: (status: PollingStatus) => void;
  /** Events per poll (default DEFAULT_POLL_LIMIT). */
  limit?: number;
}

export function useEventPolling(options: EventPollingOptions): void {
  // The loop runs once; callbacks/intervals are read through a ref so
  // the Board can pass fresh closures without restarting the loop.
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  // The scheduler is exposed so the activeSignal effect can reschedule
  // the pending tick with the new interval when active state flips.
  // Null (not a no-op function) before the main effect assigns it —
  // a default arrow would never be called and would fail the
  // per-module function gate.
  const scheduleRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor = 0;
    let disconnected = false;
    // Single flight (F2 review finding 4): while a poll is in flight,
    // reschedule requests (visibility / active-state changes) do not
    // start a second request — they are applied when the tick ends.
    let inFlight = false;
    let reschedulePending = false;
    // An apply failure (onEvents rejection): re-deliver the same page
    // at the active interval instead of waiting out the idle interval.
    let retrySoon = false;

    const nextDelay = (): number => {
      if (document.hidden || disconnected) {
        return HIDDEN_POLL_MS;
      }
      return optionsRef.current.isActive() ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    };

    const schedule = (delay: number): void => {
      if (cancelled) {
        return;
      }
      if (inFlight) {
        // Never overlap polls: apply at the end of the in-flight tick.
        reschedulePending = true;
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        void tick();
      }, delay);
    };

    // Re-derive the interval from the CURRENT state (active/idle,
    // hidden, disconnected) and reschedule the pending tick.
    const reschedule = (): void => {
      schedule(nextDelay());
    };

    scheduleRef.current = reschedule;

    const tick = async (): Promise<void> => {
      if (cancelled || inFlight) {
        return;
      }
      inFlight = true;
      try {
        const page: EventPage = await optionsRef.current.poll(
          cursor,
          optionsRef.current.limit ?? DEFAULT_POLL_LIMIT,
        );
        if (cancelled) {
          return;
        }
        // Apply the events BEFORE advancing the cursor: a failed apply
        // keeps the cursor so the same events are re-delivered (F2
        // review finding 3).
        if (page.events.length > 0) {
          try {
            await optionsRef.current.onEvents(page.events);
          } catch {
            if (cancelled) {
              return;
            }
            // The connection is fine; the APPLY failed — re-deliver the
            // same page soon (the cursor stays put).
            retrySoon = true;
            return;
          }
        }
        cursor = page.nextCursor;
        disconnected = false;
        optionsRef.current.onStatus('connected');
        schedule(nextDelay());
      } catch {
        if (cancelled) {
          return;
        }
        // Disconnected: keep the cursor (reconnect resumes), back off,
        // and report the status for the K8 indicator.
        disconnected = true;
        optionsRef.current.onStatus('disconnected');
        schedule(HIDDEN_POLL_MS);
      } finally {
        inFlight = false;
        // Apply any interval change that arrived during the flight
        // (F2 review finding 4) — skipped once cancelled (no reschedule
        // after unmount). No `return` here: that would trip
        // no-unsafe-finally (a return in finally swallows control flow).
        if (!cancelled) {
          if (retrySoon) {
            retrySoon = false;
            reschedulePending = false;
            schedule(ACTIVE_POLL_MS);
          } else if (reschedulePending) {
            reschedulePending = false;
            reschedule();
          }
        }
      }
    };

    // K1: returning to the visible tab polls immediately instead of
    // waiting out a hidden-tab backoff.
    const onVisibility = (): void => {
      if (!document.hidden) {
        schedule(0);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    void tick();

    return (): void => {
      cancelled = true;
      scheduleRef.current = null;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Active-state flips reschedule the pending tick with the new interval
  // (K1). Runs on mount too — while the first tick is in flight the
  // change is applied at its end (single flight); otherwise it is a
  // harmless re-derivation of the same interval.
  useEffect(() => {
    scheduleRef.current?.();
  }, [options.activeSignal]);
}
