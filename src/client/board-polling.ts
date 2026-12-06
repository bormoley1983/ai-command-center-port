/**
 * Adaptive event polling (F2 board; upstream patterns K1/A1/A5 from
 * docs/ui-spike-decisions.md).
 *
 * - CURSOR-BASED (A1): polls GET /api/v1/events?after={cursor}, advances
 *   the cursor by `nextCursor`, and keeps it across disconnects — a
 *   reconnecting client resumes exactly where it left off (the server's
 *   empty-page contract guarantees the cursor never moves backwards).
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
   * begins (K1: "fast interval while runs are active").
   */
  activeSignal?: number;
  /** Called with each NON-EMPTY batch of new events (views refetch). */
  onEvents: (events: EventRecord[]) => void;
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
      if (cancelled) {
        return;
      }
      try {
        const page: EventPage = await optionsRef.current.poll(
          cursor,
          optionsRef.current.limit ?? DEFAULT_POLL_LIMIT,
        );
        if (cancelled) {
          return;
        }
        cursor = page.nextCursor;
        disconnected = false;
        optionsRef.current.onStatus('connected');
        if (page.events.length > 0) {
          optionsRef.current.onEvents(page.events);
        }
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
  // (K1). Runs on mount too — a harmless re-derivation of the same
  // interval (the in-flight first tick reschedules itself afterwards).
  useEffect(() => {
    scheduleRef.current?.();
  }, [options.activeSignal]);
}
