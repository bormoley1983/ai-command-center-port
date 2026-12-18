/**
 * F5-4 metrics — deduplicated event counting (ADR 0009 rule 7).
 *
 * Cycles, handoffs and retries are counted from DEDUPLICATED events by
 * `event_id`, NEVER from invocation/schedule row counts — a replayed or
 * duplicated event can never inflate a count (the F5-0 baseline §6.3 dedup
 * rule). Pure computation over event records; reading the stream is the
 * projection layer's job, not this module's.
 *
 * Counted categories (the event mapping, documented so it is never a silent
 * guess):
 * - `reviewCycles` — every recorded review (`review.recorded`): one review
 *   cycle per recorded review round.
 * - `workerHandoffs` — the `changes_requested` subset of recorded reviews:
 *   each sends the full findings back to the worker for a fix cycle (the
 *   F5-2 correction handoff), so a handoff IS a cycle that handed work back.
 * - `retries` — every scheduled reviewer retry attempt
 *   (`reviewer.retry.scheduled`): the F5-3 retry window's persisted attempts.
 */

/**
 * The minimal event shape the counters consume (the projection layer maps an
 * `EventRecord` onto it). `payload` is the parsed event payload; only
 * `review.recorded`'s `outcome` is read here.
 */
export interface CountableEvent {
  /** The dedup identity (the events table's unique UUID). */
  eventId: string;
  /** The event type (e.g. `review.recorded`). */
  type: string;
  /** The parsed payload (shape varies by type). */
  payload?: unknown;
}

/** The deduplicated cycle / handoff / retry counts for a scope. */
export interface DeduplicatedEventCounts {
  /** Recorded review rounds (`review.recorded`). */
  reviewCycles: number;
  /** `changes_requested` reviews handed back to the worker (a subset). */
  workerHandoffs: number;
  /** Scheduled reviewer retry attempts (`reviewer.retry.scheduled`). */
  retries: number;
}

/**
 * Deduplicate events by `event_id` — the FIRST occurrence of each id wins
 * (the event stream's `seq` order is authoritative), later duplicates are
 * dropped. The counts never see a replayed event.
 */
export function deduplicateByEventId(events: readonly CountableEvent[]): CountableEvent[] {
  const seen = new Set<string>();
  const result: CountableEvent[] = [];
  for (const event of events) {
    if (seen.has(event.eventId)) {
      continue;
    }
    seen.add(event.eventId);
    result.push(event);
  }
  return result;
}

function reviewOutcome(event: CountableEvent): string | undefined {
  const payload = event.payload;
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  const outcome = (payload as { outcome?: unknown }).outcome;
  return typeof outcome === 'string' ? outcome : undefined;
}

/**
 * Count the deduplicated cycle / handoff / retry metrics over an event list.
 * Each event is counted at most once (deduplicated by `event_id` first), so a
 * replay or a duplicate can never inflate a total.
 */
export function countDeduplicatedEvents(
  events: readonly CountableEvent[],
): DeduplicatedEventCounts {
  let reviewCycles = 0;
  let workerHandoffs = 0;
  let retries = 0;
  for (const event of deduplicateByEventId(events)) {
    if (event.type === 'review.recorded') {
      reviewCycles += 1;
      if (reviewOutcome(event) === 'changes_requested') {
        workerHandoffs += 1;
      }
    } else if (event.type === 'reviewer.retry.scheduled') {
      retries += 1;
    }
  }
  return { reviewCycles, workerHandoffs, retries };
}
