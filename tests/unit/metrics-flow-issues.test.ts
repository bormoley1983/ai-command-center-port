/**
 * F5-4 slice 6 — flow-issues view (pure module).
 *
 * Covered: the view rows (run, type, opened time, status, resolution)
 * assembled from durable `flow_issue.opened`/`flow_issue.resolved`
 * events for the three concern categories — extended loops
 * (extended_review_cycle), reviewer outages (reviewer_outage) and
 * unresolved recovery (forward-compatible with F6's recovery events:
 * the view is type-agnostic and shows whatever evidence exists) —
 * plus resolution pairing, replay dedup, missing-evidence nulls
 * (never fabricated), orphan resolutions, deterministic ordering and
 * the empty input.
 */
import { describe, expect, it } from 'vitest';
import {
  buildFlowIssueView,
  type FlowIssueEventInput,
} from '../../src/server/metrics/flow-issues.js';

// Opened events carry a flowIssueId unless the test overrides it; resolved
// events carry one only when the test supplies it (exercising the
// fallback (run, type) pairing and the orphan paths).
function opened(
  eventId: string,
  runId: string,
  type: string,
  at: string,
  extra: Record<string, unknown> = {},
): FlowIssueEventInput {
  return {
    eventId,
    type: 'flow_issue.opened',
    runId,
    occurredAt: at,
    payload: { runId, flowIssueId: `fi-${eventId}`, type, status: 'open', ...extra },
  };
}
function resolved(
  eventId: string,
  runId: string,
  type: string,
  at: string,
  extra: Record<string, unknown> = {},
): FlowIssueEventInput {
  return {
    eventId,
    type: 'flow_issue.resolved',
    runId,
    occurredAt: at,
    payload: { runId, type, status: 'resolved', ...extra },
  };
}

const T1 = '2026-12-14T08:00:00.000Z';
const T2 = '2026-12-14T09:00:00.000Z';
const T3 = '2026-12-14T10:00:00.000Z';

describe('buildFlowIssueView — issue types', () => {
  it('an extended loop (extended_review_cycle) opened event becomes an OPEN row', () => {
    const rows = buildFlowIssueView(
      [opened('ev-1', 'run-1', 'extended_review_cycle', T1, { reason: 'third correction' })],
      T3,
    );
    expect(rows).toEqual([
      {
        runId: 'run-1',
        type: 'extended_review_cycle',
        issueId: 'fi-ev-1',
        openedAt: T1,
        status: 'open',
        resolvedAt: null,
        resolution: null,
        reason: 'third correction',
      },
    ]);
  });

  it('a reviewer outage (reviewer_outage) opened event becomes an OPEN row', () => {
    const rows = buildFlowIssueView(
      [opened('ev-2', 'run-1', 'reviewer_outage', T1, { reason: 'provider 503' })],
      T3,
    );
    expect(rows[0]).toMatchObject({
      type: 'reviewer_outage',
      status: 'open',
      reason: 'provider 503',
    });
  });

  it('an unresolved recovery (an F6-style future type) shows as OPEN — the view is type-agnostic and shows only existing evidence', () => {
    // F6 has not landed: no recovery events exist yet, so the view shows
    // nothing for recovery by default. When F6's recovery events DO exist
    // (any type vocabulary), they surface as rows like any other issue —
    // an OPEN one is an UNRESOLVED recovery.
    const rows = buildFlowIssueView(
      [
        opened('ev-3', 'run-2', 'recovery_interrupted', T1, {
          reason: 'dispatch recovery stalled',
        }),
      ],
      T3,
    );
    expect(rows).toEqual([
      {
        runId: 'run-2',
        type: 'recovery_interrupted',
        issueId: 'fi-ev-3',
        openedAt: T1,
        status: 'open',
        resolvedAt: null,
        resolution: null,
        reason: 'dispatch recovery stalled',
      },
    ]);
  });

  it('with no events at all the view is EMPTY (no fabricated recovery rows)', () => {
    expect(buildFlowIssueView([], T3)).toEqual([]);
  });
});

describe('buildFlowIssueView — resolution', () => {
  it('a resolved event closes the matching open row via the (run, type) fallback when it carries no flowIssueId', () => {
    const rows = buildFlowIssueView(
      [
        opened('ev-4', 'run-1', 'extended_review_cycle', T1, { reason: 'r' }),
        resolved('ev-5', 'run-1', 'extended_review_cycle', T2, { resolution: 'run accepted' }),
      ],
      T3,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'resolved',
      resolvedAt: T2,
      resolution: 'run accepted',
      openedAt: T1,
    });
  });

  it('pairing matches by flowIssueId when both events carry it', () => {
    const ev1: FlowIssueEventInput = {
      eventId: 'e1',
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', flowIssueId: 'fi-77', type: 'reviewer_outage', status: 'open' },
    };
    const ev2: FlowIssueEventInput = {
      eventId: 'e2',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T2,
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-77',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'outage ended',
      },
    };
    const rows = buildFlowIssueView([ev1, ev2], T3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      issueId: 'fi-77',
      status: 'resolved',
      resolution: 'outage ended',
    });
  });

  it('an orphan resolution (resolved without opened evidence) still shows — resolvedAt/resolution are the only evidence', () => {
    const rows = buildFlowIssueView(
      [resolved('ev-6', 'run-3', 'reviewer_outage', T2, { resolution: 'legacy resolution' })],
      T3,
    );
    expect(rows).toEqual([
      {
        runId: 'run-3',
        type: 'reviewer_outage',
        issueId: null,
        openedAt: null,
        status: 'resolved',
        resolvedAt: T2,
        resolution: 'legacy resolution',
        reason: null,
      },
    ]);
  });

  it('a resolved event WITHOUT resolution text yields null resolution (never fabricated)', () => {
    const rows = buildFlowIssueView(
      [
        opened('ev-7', 'run-1', 'reviewer_outage', T1),
        {
          eventId: 'ev-8',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          payload: {
            runId: 'run-1',
            flowIssueId: 'fi-ev-8',
            type: 'reviewer_outage',
            status: 'resolved',
          },
        },
      ],
      T3,
    );
    expect(rows[0]).toMatchObject({ status: 'resolved', resolution: null });
  });

  it('missing payload fields surface as nulls (evidence-only rows)', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-9',
          type: 'flow_issue.opened',
          runId: 'run-4',
          occurredAt: T1,
          payload: { type: 'extended_review_cycle' }, // no flowIssueId, no reason
        },
      ],
      T3,
    );
    expect(rows[0]).toMatchObject({ issueId: null, reason: null, status: 'open' });
  });

  it('a malformed payload is ignored defensively (no row, no crash)', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-10',
          type: 'flow_issue.opened',
          runId: 'run-5',
          occurredAt: T1,
          payload: 'not-an-object',
        },
        { eventId: 'ev-11', type: 'flow_issue.opened', runId: 'run-5', occurredAt: T1 },
      ],
      T3,
    );
    expect(rows).toEqual([]);
  });
});

describe('buildFlowIssueView — determinism and replays', () => {
  it('replayed events (same event_id) never duplicate or alter rows', () => {
    const ev = opened('ev-12', 'run-1', 'extended_review_cycle', T1, { reason: 'r' });
    const rows = buildFlowIssueView([ev, ev, ev], T3);
    expect(rows).toHaveLength(1);
    // A replayed RESOLUTION must not overwrite the first resolution evidence.
    const res = resolved('ev-13', 'run-1', 'extended_review_cycle', T2, { resolution: 'first' });
    const replay = resolved('ev-13', 'run-1', 'extended_review_cycle', T3, {
      resolution: 'second',
    });
    const rows2 = buildFlowIssueView([ev, res, replay], T3);
    expect(rows2[0]).toMatchObject({ resolution: 'first', resolvedAt: T2 });
  });

  it('a REVERSE-ordered input sorts identically (the comparator sees both directions)', () => {
    const a = opened('ev-31', 'run-1', 'extended_review_cycle', T1);
    const b = opened('ev-32', 'run-2', 'reviewer_outage', T1);
    const c = opened('ev-33', 'run-1', 'reviewer_outage', T2);
    const forward = buildFlowIssueView([a, b, c], T3);
    const reversed = buildFlowIssueView([c, b, a], T3);
    expect(reversed).toEqual(forward);
    expect(forward.map((r) => [r.runId, r.type])).toEqual([
      ['run-1', 'extended_review_cycle'],
      ['run-2', 'reviewer_outage'],
      ['run-1', 'reviewer_outage'],
    ]);
  });

  it('rows are deterministically ordered regardless of input order', () => {
    const a = opened('ev-14', 'run-1', 'extended_review_cycle', T1);
    const b = opened('ev-15', 'run-2', 'reviewer_outage', T1);
    const c = opened('ev-16', 'run-1', 'reviewer_outage', T2);
    const forward = buildFlowIssueView([a, b, c], T3);
    const shuffled = buildFlowIssueView([c, a, b], T3);
    expect(shuffled).toEqual(forward);
    // Ordering: openedAt, then runId, then type, then issueId.
    expect(forward.map((r) => [r.runId, r.type])).toEqual([
      ['run-1', 'extended_review_cycle'],
      ['run-2', 'reviewer_outage'],
      ['run-1', 'reviewer_outage'],
    ]);
  });

  it('multiple issues on one run and across runs are all shown', () => {
    const rows = buildFlowIssueView(
      [
        opened('ev-17', 'run-1', 'extended_review_cycle', T1),
        opened('ev-18', 'run-1', 'reviewer_outage', T1),
        resolved('ev-19', 'run-1', 'extended_review_cycle', T2, { resolution: 'done' }),
        opened('ev-20', 'run-2', 'reviewer_outage', T2),
      ],
      T3,
    );
    // ev-19 resolves the ev-17 open row (fallback pairing) -> 3 rows.
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.status === 'open')).toHaveLength(2);
    expect(rows.filter((r) => r.status === 'resolved')).toHaveLength(1);
  });

  it('events dated after the as-of `now` are not yet evidence and are ignored', () => {
    const rows = buildFlowIssueView(
      [
        opened('ev-23', 'run-1', 'reviewer_outage', '2026-12-14T11:00:00.000Z'),
        opened('ev-24', 'run-1', 'extended_review_cycle', T1),
      ],
      T2, // as-of 10:00 — the 11:00 outage is in the future
    );
    expect(rows.map((r) => r.type)).toEqual(['extended_review_cycle']);
  });

  it('an object payload WITHOUT a string type is ignored (type is mandatory evidence)', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-25',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { reason: 'no type' },
        },
        {
          eventId: 'ev-26',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 42 },
        },
      ],
      T3,
    );
    expect(rows).toEqual([]);
  });

  it('a resolved event adopts the issue identity when the open event carried none', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-27',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' }, // no flowIssueId
        },
        {
          eventId: 'ev-28',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          payload: {
            runId: 'run-1',
            flowIssueId: 'fi-99',
            type: 'reviewer_outage',
            status: 'resolved',
            resolution: 'ok',
          },
        },
      ],
      T3,
    );
    expect(rows[0]).toMatchObject({ issueId: 'fi-99', status: 'resolved', resolution: 'ok' });
  });

  it('the sort tie-breaks deterministically: type, then issueId, then equality', () => {
    // Same openedAt, same run, DIFFERENT types -> type tie-break.
    const sameTime = buildFlowIssueView(
      [
        opened('ev-29', 'run-1', 'reviewer_outage', T1),
        opened('ev-30', 'run-1', 'extended_review_cycle', T1),
      ],
      T3,
    );
    expect(sameTime.map((r) => r.type)).toEqual(['extended_review_cycle', 'reviewer_outage']);
    // Same openedAt, same run, same type, DIFFERENT issueIds -> issueId tie-break
    // (both input orders produce the identical deterministic order).
    const byId = buildFlowIssueView(
      [
        {
          eventId: 'e-a',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 'fi-b' },
        },
        {
          eventId: 'e-b',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 'fi-a' },
        },
      ],
      T3,
    );
    const byIdShuffled = buildFlowIssueView(
      [
        {
          eventId: 'e-b',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 'fi-a' },
        },
        {
          eventId: 'e-a',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 'fi-b' },
        },
      ],
      T3,
    );
    expect(byId.map((r) => r.issueId)).toEqual(['fi-a', 'fi-b']);
    expect(byIdShuffled).toEqual(byId);
    // Fully equal sort keys (same run/type/openedAt, no issueIds) -> stable equality.
    const equalKeys = buildFlowIssueView(
      [
        {
          eventId: 'e-c',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage' },
        },
        {
          eventId: 'e-d',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { type: 'reviewer_outage' },
        },
      ],
      T3,
    );
    expect(equalKeys.map((r) => r.issueId)).toEqual([null, null]);
  });

  it('unrelated event types are ignored', () => {
    const rows = buildFlowIssueView(
      [
        { eventId: 'ev-21', type: 'review.recorded', runId: 'run-1', occurredAt: T1, payload: {} },
        opened('ev-22', 'run-1', 'reviewer_outage', T1),
      ],
      T3,
    );
    expect(rows).toHaveLength(1);
  });
});
