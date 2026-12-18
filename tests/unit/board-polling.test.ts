/**
 * Event-polling hook tests (F2; K1/A1/A5): fake timers drive the
 * adaptive intervals, an injected poll function controls the responses,
 * and document.hidden is faked with restore (the cross-platform parity
 * rule — never gate behaviour on the host).
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ACTIVE_POLL_MS,
  HIDDEN_POLL_MS,
  IDLE_POLL_MS,
  useEventPolling,
  type EventPollingOptions,
} from '../../src/client/board-polling.js';
import type { EventPage, EventRecord } from '../../src/client/board-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
let latestOptions: EventPollingOptions | undefined;

function PollHarness(): JSX.Element {
  useEventPolling(latestOptions!);
  return createElement('span', { 'data-testid': 'harness' });
}

function render(options: EventPollingOptions): void {
  latestOptions = options;
  root = createRoot(container);
  act(() => {
    root?.render(createElement(PollHarness));
  });
}

/** Re-render the SAME root with new options (the activeSignal effect
 *  fires when the signal value changes). */
function rerender(options: EventPollingOptions): void {
  latestOptions = options;
  act(() => {
    root?.render(createElement(PollHarness));
  });
}

/** Let the in-flight mount tick finish (poll resolution + continuations). */
async function settleTick(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function page(events: EventRecord[], nextCursor: number): EventPage {
  return { events, nextCursor };
}

function event(seq: number): EventRecord {
  return {
    seq,
    eventId: `evt-${String(seq)}`,
    type: 'card.created',
    version: 1,
    occurredAt: '2026-06-01T12:00:00.000Z',
    actor: 'tester',
    payload: {},
  };
}

/** Fake document.hidden with guaranteed restore. */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  vi.useFakeTimers();
  setHidden(false);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
  vi.useRealTimers();
  setHidden(false);
});

describe('useEventPolling', () => {
  it('polls immediately on mount and reports connected', async () => {
    const poll = vi.fn(async () => page([event(1)], 1));
    const onEvents = vi.fn();
    const onStatus = vi.fn();
    render({ poll, isActive: () => false, onEvents, onStatus });

    // The mount tick calls poll synchronously; the status/events fire
    // when its promise resolves.
    expect(poll).toHaveBeenCalledWith(0, 100);
    await settleTick();
    expect(onStatus).toHaveBeenCalledWith('connected');
    expect(onEvents).toHaveBeenCalledTimes(1);
    expect(onEvents.mock.calls[0]![0]).toEqual([event(1)]);
  });

  it('advances the cursor across pages', async () => {
    const poll = vi
      .fn<() => Promise<EventPage>>()
      .mockResolvedValueOnce(page([event(1), event(2)], 2))
      .mockResolvedValueOnce(page([event(3)], 3));
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus: vi.fn() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(poll).toHaveBeenCalledTimes(2);
    expect(poll).toHaveBeenLastCalledWith(2, 100);
  });

  it('does not call onEvents for empty pages but still advances', async () => {
    const poll = vi.fn(async () => page([], 7));
    const onEvents = vi.fn();
    render({ poll, isActive: () => false, onEvents, onStatus: vi.fn() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(onEvents).not.toHaveBeenCalled();
    expect(poll).toHaveBeenLastCalledWith(7, 100);
  });

  it('polls at 1s while active and 3s while idle (K1/A5)', async () => {
    const poll = vi.fn(async () => page([], 0));
    const base = { poll, onEvents: vi.fn(), onStatus: vi.fn() };
    render({ ...base, isActive: () => true, activeSignal: 1 });
    await settleTick();
    expect(poll).toHaveBeenCalledTimes(1);

    // Active: the next poll comes after 1s, not 3s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS - 1);
    });
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    // Idle again: the interval widens back to 3s.
    rerender({ ...base, isActive: () => false, activeSignal: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - 1);
    });
    expect(poll).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(3);
    expect(ACTIVE_POLL_MS).toBe(1000);
  });

  it('moves a pending idle tick up to 1s when a run starts mid-interval (K1)', async () => {
    const poll = vi.fn(async () => page([], 0));
    const base = { poll, onEvents: vi.fn(), onStatus: vi.fn() };
    render({ ...base, isActive: () => false, activeSignal: 0 });
    await settleTick();
    // Idle: the next tick is scheduled 3s out. A run starting now must
    // not wait out the idle interval — the signal reschedules it to 1s.
    rerender({ ...base, isActive: () => true, activeSignal: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    });
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('backs off while the tab is hidden and resumes immediately when visible (K1)', async () => {
    const poll = vi.fn(async () => page([], 0));
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus: vi.fn() });
    setHidden(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // First tick runs on mount; the NEXT schedule uses the hidden backoff.
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS - 1);
    });
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    // Returning to visible reschedules an immediate poll.
    setHidden(false);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('reports disconnected, keeps the cursor and backs off on poll failure', async () => {
    const poll = vi
      .fn<() => Promise<EventPage>>()
      .mockResolvedValueOnce(page([event(1)], 1))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(page([event(2)], 2));
    const onStatus = vi.fn();
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(onStatus).toHaveBeenCalledWith('disconnected');

    // The retry uses the HIDDEN backoff and the SAME cursor (reconnect
    // resumes where it left off).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS);
    });
    expect(poll).toHaveBeenLastCalledWith(1, 100);
    expect(onStatus).toHaveBeenLastCalledWith('connected');
  });

  it('honours a custom page limit', async () => {
    const poll = vi.fn(async () => page([], 0));
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus: vi.fn(), limit: 25 });
    expect(poll).toHaveBeenCalledWith(0, 25);
  });

  it('stops polling after unmount and removes the visibility listener', async () => {
    const poll = vi.fn(async () => page([], 0));
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus: vi.fn() });
    expect(poll).toHaveBeenCalledTimes(1);

    act(() => {
      root?.unmount();
    });
    root = undefined;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('ignores a poll that resolves after unmount (cancelled guards)', async () => {
    let resolvePoll: ((value: EventPage) => void) | undefined;
    const poll = vi.fn(
      () =>
        new Promise<EventPage>((resolve) => {
          resolvePoll = resolve;
        }),
    );
    const onEvents = vi.fn();
    const onStatus = vi.fn();
    render({ poll, isActive: () => false, onEvents, onStatus });

    // The mount tick is in flight; unmount, THEN resolve it. The
    // cancelled guard must discard the result (no status, no events,
    // no reschedule).
    act(() => {
      root?.unmount();
    });
    root = undefined;
    resolvePoll?.(page([event(1)], 1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onStatus).not.toHaveBeenCalled();
    expect(onEvents).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('ignores a poll that rejects after unmount (cancelled catch guard)', async () => {
    let rejectPoll: ((error: Error) => void) | undefined;
    const poll = vi.fn(
      () =>
        new Promise<EventPage>((_resolve, reject) => {
          rejectPoll = reject;
        }),
    );
    const onStatus = vi.fn();
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus });

    act(() => {
      root?.unmount();
    });
    root = undefined;
    rejectPoll?.(new Error('late failure'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The catch guard discards the rejection: no disconnected status.
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('holds the cursor and re-delivers when onEvents rejects (F2 review finding 3)', async () => {
    // A failed APPLY (e.g. the view refresh failed) must not strand the
    // board: the cursor stays put and the SAME page is re-delivered at
    // the active interval until the apply succeeds.
    const onEvents = vi
      .fn<(events: EventRecord[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValue(undefined);
    const poll = vi
      .fn<() => Promise<EventPage>>()
      .mockResolvedValueOnce(page([event(1)], 1)) // mount tick: apply fails
      .mockResolvedValueOnce(page([event(1)], 1)) // retry: same cursor, same page
      .mockResolvedValueOnce(page([event(2)], 2)); // after success: advances
    render({ poll, isActive: () => false, onEvents, onStatus: vi.fn() });

    // The mount tick's apply failed; the cursor stayed at 0.
    await settleTick();
    expect(onEvents).toHaveBeenCalledTimes(1);

    // Retry at the ACTIVE interval — same cursor, same events.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    });
    expect(poll).toHaveBeenCalledTimes(2);
    expect(poll).toHaveBeenLastCalledWith(0, 100);
    expect(onEvents).toHaveBeenCalledTimes(2);

    // The apply succeeded: the cursor advanced and the next page flows.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(poll).toHaveBeenLastCalledWith(1, 100);
    expect(onEvents).toHaveBeenCalledTimes(3);
  });

  it('does not retry an event application that fails after unmount', async () => {
    let rejectApplication = (_error: Error): void => {};
    const onEvents = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectApplication = reject;
        }),
    );
    const poll = vi.fn(async () => page([event(1)], 1));
    const onStatus = vi.fn();
    render({ poll, isActive: () => false, onEvents, onStatus });
    await settleTick();
    expect(onEvents).toHaveBeenCalledTimes(1);

    act(() => root?.unmount());
    root = undefined;
    await act(async () => {
      rejectApplication(new Error('refresh failed after unmount'));
      await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS);
    });

    expect(poll).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('keeps a single poll in flight (F2 review finding 4)', async () => {
    // Two concurrent polls could read the same cursor and a late
    // response could move the cursor backwards — only one request is
    // allowed in flight; a visibility change during it applies at the
    // end of the tick.
    let resolvePoll: ((value: EventPage) => void) | undefined;
    const poll = vi.fn(
      () =>
        new Promise<EventPage>((resolve) => {
          resolvePoll = resolve;
        }),
    );
    render({ poll, isActive: () => false, onEvents: vi.fn(), onStatus: vi.fn() });

    // The mount tick is in flight (poll pending).
    expect(poll).toHaveBeenCalledTimes(1);

    // A visibility change during the flight must NOT start a second poll.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(poll).toHaveBeenCalledTimes(1);

    // Resolve the in-flight poll: the pending reschedule applies at the
    // end of the tick — exactly ONE follow-up poll, never two.
    resolvePoll?.(page([], 0));
    await settleTick();
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('applies an active-state flip made during a poll at the end of the tick (F2 review finding 4)', async () => {
    let resolvePoll: ((value: EventPage) => void) | undefined;
    const poll = vi.fn(
      () =>
        new Promise<EventPage>((resolve) => {
          resolvePoll = resolve;
        }),
    );
    const base = { poll, onEvents: vi.fn(), onStatus: vi.fn() };
    render({ ...base, isActive: () => false, activeSignal: 0 });
    expect(poll).toHaveBeenCalledTimes(1);

    // The active-state flip arrives while the poll is in flight: no
    // second request starts now...
    rerender({ ...base, isActive: () => true, activeSignal: 1 });
    expect(poll).toHaveBeenCalledTimes(1);

    // ...but once the tick ends, the NEXT schedule uses the active
    // interval (1s), not the idle one.
    resolvePoll?.(page([], 0));
    await settleTick();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    });
    expect(poll).toHaveBeenCalledTimes(2);
  });
});
