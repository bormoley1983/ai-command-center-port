/**
 * F5-4 slice 3 — deduplicated event counting (ADR 0009 rule 7).
 *
 * Covered: dedup by event_id (a replay never inflates a count), the three
 * counted categories (review cycles, worker handoffs = the
 * changes_requested subset, reviewer retries), mixed event sources, an
 * interrupted chain, and the defensive payload / empty-input paths.
 */
import { describe, expect, it } from 'vitest';
import {
  countDeduplicatedEvents,
  deduplicateByEventId,
  type CountableEvent,
} from '../../src/server/metrics/event-counts.js';

function review(eventId: string, outcome: string): CountableEvent {
  return { eventId, type: 'review.recorded', payload: { outcome } };
}
function retry(eventId: string): CountableEvent {
  return { eventId, type: 'reviewer.retry.scheduled', payload: { attemptNumber: 2 } };
}
function other(eventId: string, type = 'run.transitioned'): CountableEvent {
  return { eventId, type, payload: {} };
}

describe('deduplicateByEventId', () => {
  it('keeps the FIRST occurrence of each event_id and drops later duplicates', () => {
    const events: CountableEvent[] = [
      review('e1', 'approved'),
      review('e2', 'changes_requested'),
      review('e1', 'approved'), // replay — dropped
      retry('e3'),
      review('e2', 'changes_requested'), // replay — dropped
    ];
    const deduped = deduplicateByEventId(events);
    expect(deduped).toHaveLength(3);
    expect(deduped.map((e) => e.eventId)).toEqual(['e1', 'e2', 'e3']);
  });

  it('an empty list deduplicates to empty', () => {
    expect(deduplicateByEventId([])).toHaveLength(0);
  });

  it('distinct event_ids are all kept', () => {
    const events = [review('a', 'approved'), review('b', 'approved'), retry('c')];
    expect(deduplicateByEventId(events)).toHaveLength(3);
  });
});

describe('countDeduplicatedEvents', () => {
  it('counts review cycles, worker handoffs and retries', () => {
    const events: CountableEvent[] = [
      review('e1', 'approved'),
      review('e2', 'changes_requested'), // a handoff
      review('e3', 'changes_requested'), // a handoff
      review('e4', 'rejected'),
      retry('e5'),
      retry('e6'),
      retry('e7'),
    ];
    expect(countDeduplicatedEvents(events)).toEqual({
      reviewCycles: 4,
      workerHandoffs: 2,
      retries: 3,
    });
  });

  it('a REPLAYED event never inflates a count (dedup by event_id)', () => {
    const events: CountableEvent[] = [
      review('e1', 'changes_requested'),
      retry('e2'),
      // Replays of the SAME event_ids (a redelivery / a duplicate append).
      review('e1', 'changes_requested'),
      retry('e2'),
      review('e1', 'changes_requested'),
    ];
    // Without dedup this would be 3 cycles / 3 handoffs / 2 retries.
    expect(countDeduplicatedEvents(events)).toEqual({
      reviewCycles: 1,
      workerHandoffs: 1,
      retries: 1,
    });
  });

  it('counts events from MULTIPLE sources (run transitions ignored, reviews + retries counted)', () => {
    const events: CountableEvent[] = [
      other('t1', 'run.created'),
      review('e1', 'approved'),
      other('t2', 'run.transitioned'),
      retry('e2'),
      other('t3', 'flow_issue.opened'),
      review('e3', 'changes_requested'),
    ];
    expect(countDeduplicatedEvents(events)).toEqual({
      reviewCycles: 2,
      workerHandoffs: 1,
      retries: 1,
    });
  });

  it('an INTERRUPTED chain (a retry scheduled but never settled) still counts the scheduled attempt', () => {
    // The retry window was interrupted: the attempt was scheduled (the event
    // exists) but never settled — the scheduled count is evidence of the
    // attempt, not of its completion.
    const events: CountableEvent[] = [
      review('e1', 'changes_requested'),
      retry('e2'),
      other('e3', 'reviewer.retry.dispatched'),
      // No reviewer.retry.settled — the chain was interrupted.
    ];
    expect(countDeduplicatedEvents(events)).toEqual({
      reviewCycles: 1,
      workerHandoffs: 1,
      retries: 1,
    });
  });

  it('a review.recorded with a missing/malformed payload counts as a cycle but NOT a handoff', () => {
    const events: CountableEvent[] = [
      { eventId: 'e1', type: 'review.recorded', payload: undefined },
      { eventId: 'e2', type: 'review.recorded', payload: 'not-an-object' },
      { eventId: 'e3', type: 'review.recorded', payload: { outcome: 42 } },
      { eventId: 'e4', type: 'review.recorded', payload: null },
      review('e5', 'changes_requested'),
    ];
    expect(countDeduplicatedEvents(events)).toEqual({
      reviewCycles: 5,
      workerHandoffs: 1,
      retries: 0,
    });
  });

  it('no events → all counts zero', () => {
    expect(countDeduplicatedEvents([])).toEqual({
      reviewCycles: 0,
      workerHandoffs: 0,
      retries: 0,
    });
  });
});
