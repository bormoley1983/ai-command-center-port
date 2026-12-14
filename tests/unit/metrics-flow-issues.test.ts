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
            // The producer emits the SAME flowIssueId on both events for
            // one issue (flow_issues.id) — exact pairing.
            flowIssueId: 'fi-ev-7',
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

describe('buildFlowIssueView — durable identity (producer emits INTEGER flowIssueId)', () => {
  it('a numeric flowIssueId (as the store emits) is normalized and enables EXACT pairing', () => {
    // flow-issues.id is INTEGER; both producer events carry the same numeric id.
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-40',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: {
            runId: 'run-1',
            flowIssueId: 7,
            type: 'reviewer_outage',
            status: 'open',
            reason: 'provider 503',
          },
        },
        {
          eventId: 'ev-41',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          payload: {
            runId: 'run-1',
            flowIssueId: 7,
            type: 'reviewer_outage',
            status: 'resolved',
            resolution: 'outage ended',
          },
        },
      ],
      T3,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      issueId: '7',
      status: 'resolved',
      resolution: 'outage ended',
      reason: 'provider 503',
    });
  });

  it('a non-integer numeric id is null (defensive); a string id is preserved', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'e1',
          type: 'flow_issue.opened',
          runId: 'r',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 1.5 },
        },
        {
          eventId: 'e2',
          type: 'flow_issue.opened',
          runId: 'r',
          occurredAt: T1,
          payload: { type: 'reviewer_outage', flowIssueId: 'str-id' },
        },
      ],
      T3,
    );
    expect(rows.map((r) => r.issueId)).toEqual([null, 'str-id']);
  });

  it('a KNOWN mismatched id never closes a DIFFERENT known open issue — the resolution stays an orphan', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-42',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { runId: 'run-1', flowIssueId: 10, type: 'reviewer_outage', status: 'open' },
        },
        {
          eventId: 'ev-43',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          // Issue 9's opening event is ABSENT; its resolution must not be
          // attributed to the open issue 10.
          payload: {
            runId: 'run-1',
            flowIssueId: 9,
            type: 'reviewer_outage',
            status: 'resolved',
            resolution: 'for issue 9',
          },
        },
      ],
      T3,
    );
    expect(rows).toHaveLength(2);
    const open = rows.find((r) => r.status === 'open')!;
    const orphan = rows.find((r) => r.status === 'resolved')!;
    expect(open).toMatchObject({ issueId: '10', status: 'open', resolution: null });
    expect(orphan).toMatchObject({ issueId: '9', openedAt: null, resolution: 'for issue 9' });
  });

  it('the identity-adoption path still works when the open event carried no id', () => {
    const rows = buildFlowIssueView(
      [
        {
          eventId: 'ev-44',
          type: 'flow_issue.opened',
          runId: 'run-1',
          occurredAt: T1,
          payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
        },
        {
          eventId: 'ev-45',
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
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issueId: 'fi-99', status: 'resolved', resolution: 'ok' });
  });
});

describe('buildFlowIssueView — fallback precedence (a resolution never closes a LATER-opened issue)', () => {
  it('the no-id fallback is bounded: an older resolution stays an ORPHAN, the later issue stays OPEN (both input orders)', () => {
    // Identity-less resolution at T1 with NO opening evidence; a
    // reviewer_outage opening at T2 on the same run. The resolution
    // could not have closed the later issue — fallback must not attach
    // it: orphan resolution + still-open issue, in BOTH input orders.
    const res = resolved('ev-70', 'run-1', 'reviewer_outage', T1, { resolution: 'legacy' });
    const open = opened('ev-71', 'run-1', 'reviewer_outage', T2);
    const forward = buildFlowIssueView([res, open], T3);
    const reversed = buildFlowIssueView([open, res], T3);
    expect(forward).toEqual(reversed);
    expect(forward).toHaveLength(2);
    const orphan = forward.find((r) => r.status === 'resolved')!;
    const stillOpen = forward.find((r) => r.status === 'open')!;
    expect(orphan).toMatchObject({ openedAt: null, resolution: 'legacy' });
    expect(stillOpen).toMatchObject({ openedAt: T2, status: 'open', resolution: null });
  });

  it('a KNOWN-id resolution with no exact match never closes a LATER identity-less open (both input orders)', () => {
    const res: FlowIssueEventInput = {
      eventId: 'ev-72',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1,
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-x',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'for fi-x',
      },
    };
    // A TRULY identity-less open (no flowIssueId in the payload), LATER.
    const open: FlowIssueEventInput = {
      eventId: 'ev-73',
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T2,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
    };
    const forward = buildFlowIssueView([res, open], T3);
    const reversed = buildFlowIssueView([open, res], T3);
    expect(forward).toEqual(reversed);
    expect(forward).toHaveLength(2);
    const orphan = forward.find((r) => r.status === 'resolved')!;
    const stillOpen = forward.find((r) => r.status === 'open')!;
    expect(orphan).toMatchObject({ issueId: 'fi-x', openedAt: null, resolution: 'for fi-x' });
    expect(stillOpen).toMatchObject({ status: 'open', openedAt: T2 });
  });

  it('a timestamp tie WITHOUT sequence evidence refuses fallback (UUID eventId order is not chronology)', () => {
    // Same millisecond: resolution eventId 'z' sorts AFTER opening
    // eventId 'a' — the old eventId tie-break treated 'a' as preceding
    // and fabricated precedence. Without durable seq evidence a tie is
    // refused: orphan resolution + still-open issue, both input orders.
    const res: FlowIssueEventInput = {
      eventId: 'z',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1,
      payload: {
        runId: 'run-1',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'legacy',
      },
    };
    const open: FlowIssueEventInput = {
      eventId: 'a',
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
    };
    const forward = buildFlowIssueView([res, open], T3);
    const reversed = buildFlowIssueView([open, res], T3);
    expect(forward).toEqual(reversed);
    expect(forward).toHaveLength(2);
    expect(forward.find((r) => r.status === 'resolved')).toMatchObject({ openedAt: null });
    expect(forward.find((r) => r.status === 'open')).toMatchObject({ openedAt: T1 });
  });

  it('durable seq is authoritative for tied timestamps: a LATER seq never closes an EARLIER resolution', () => {
    // Same millisecond; the events table's seq says the opening (11)
    // came AFTER the resolution (10) — fallback must refuse even though
    // eventId 'a' < 'z'.
    const res: FlowIssueEventInput = {
      eventId: 'z',
      seq: 10,
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1,
      payload: {
        runId: 'run-1',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'legacy',
      },
    };
    const open: FlowIssueEventInput = {
      eventId: 'a',
      seq: 11,
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
    };
    const forward = buildFlowIssueView([res, open], T3);
    const reversed = buildFlowIssueView([open, res], T3);
    expect(forward).toEqual(reversed);
    expect(forward).toHaveLength(2);
    expect(forward.find((r) => r.status === 'resolved')).toMatchObject({ openedAt: null });
    expect(forward.find((r) => r.status === 'open')).toMatchObject({ openedAt: T1 });
  });

  it('durable seq ENABLES same-millisecond fallback when the opening genuinely precedes (both branches)', () => {
    // no-id branch: open seq 10 PRECEDES resolution seq 11 (same ms) ->
    // the unambiguous identity-less fallback adopts it.
    const openEarly: FlowIssueEventInput = {
      eventId: 'a',
      seq: 10,
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
    };
    const resLater: FlowIssueEventInput = {
      eventId: 'z',
      seq: 11,
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'resolved', resolution: 'ok' },
    };
    const rows = buildFlowIssueView([resLater, openEarly], T3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'resolved', resolution: 'ok' });
    // known-id branch: same seq evidence adopts a known-id resolution.
    const resKnown: FlowIssueEventInput = {
      eventId: 'z2',
      seq: 11,
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1,
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-seq',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'ok2',
      },
    };
    const rows2 = buildFlowIssueView([resKnown, openEarly], T3);
    expect(rows2).toHaveLength(1);
    expect(rows2[0]).toMatchObject({ status: 'resolved', issueId: 'fi-seq' });
  });

  it('the precedence rule keeps legitimate pairing: earlier opens still close (identity adoption + earliest-open)', () => {
    // Identity-less open at T1 PRECEDES the known-id resolution at T2 ->
    // the unambiguous identity-less fallback still adopts it.
    const openEarly: FlowIssueEventInput = {
      eventId: 'ev-74',
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1,
      payload: { runId: 'run-1', type: 'reviewer_outage', status: 'open' },
    };
    const resKnown: FlowIssueEventInput = {
      eventId: 'ev-75',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T2,
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-early',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'ok',
      },
    };
    const rows = buildFlowIssueView([resKnown, openEarly], T3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'resolved', issueId: 'fi-early', resolution: 'ok' });
  });
});

describe('buildFlowIssueView — arrival-order-independent pairing', () => {
  it('[open, resolve] and [resolve, open] yield the SAME single resolved row', () => {
    const open = opened('ev-50', 'run-1', 'reviewer_outage', T1);
    // The resolution carries the open row's identity (producer semantics).
    const resWithId: FlowIssueEventInput = {
      eventId: 'ev-51',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T2,
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-ev-50',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'done',
      },
    };
    const forward = buildFlowIssueView([open, resWithId], T3);
    const reversed = buildFlowIssueView([resWithId, open], T3);
    expect(forward).toHaveLength(1);
    expect(forward[0]).toMatchObject({
      status: 'resolved',
      resolution: 'done',
      issueId: 'fi-ev-50',
    });
    expect(reversed).toEqual(forward);
  });

  it('TIED timestamps pair deterministically regardless of arrival order', () => {
    const open: FlowIssueEventInput = {
      eventId: 'ev-b',
      type: 'flow_issue.opened',
      runId: 'run-1',
      occurredAt: T1, // same timestamp
      payload: { runId: 'run-1', flowIssueId: 'fi-tie', type: 'reviewer_outage', status: 'open' },
    };
    const res: FlowIssueEventInput = {
      eventId: 'ev-a',
      type: 'flow_issue.resolved',
      runId: 'run-1',
      occurredAt: T1, // same timestamp; canonical (occurredAt, eventId) order is deterministic
      payload: {
        runId: 'run-1',
        flowIssueId: 'fi-tie',
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: 'tie',
      },
    };
    const ab = buildFlowIssueView([open, res], T3);
    const ba = buildFlowIssueView([res, open], T3);
    expect(ab).toHaveLength(1);
    expect(ab[0]).toMatchObject({ status: 'resolved', resolution: 'tie' });
    expect(ba).toEqual(ab);
  });

  it('the no-id fallback resolves deterministically: canonical processing picks the EARLIEST open row', () => {
    const open1 = opened('ev-52', 'run-1', 'reviewer_outage', T1);
    const open2 = opened('ev-53', 'run-1', 'reviewer_outage', T2);
    const res = resolved('ev-54', 'run-1', 'reviewer_outage', T2, { resolution: 'legacy' });
    // Two open rows exist (an anomaly the store's unique-open invariant
    // prevents) — the null-id resolution must still resolve the same way
    // whatever the arrival order.
    const forward = buildFlowIssueView([open1, open2, res], T3);
    const reversed = buildFlowIssueView([res, open2, open1], T3);
    expect(forward).toEqual(reversed);
    const resolvedRow = forward.find((r) => r.status === 'resolved')!;
    expect(resolvedRow).toMatchObject({ issueId: 'fi-ev-52', resolution: 'legacy' });
    expect(forward.filter((r) => r.status === 'open')).toHaveLength(1);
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

  it('a malformed RESOLVED payload is ignored too (both passes defend)', () => {
    const rows = buildFlowIssueView(
      [
        opened('ev-34', 'run-1', 'reviewer_outage', T1),
        {
          eventId: 'ev-35',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          payload: null,
        },
        {
          eventId: 'ev-36',
          type: 'flow_issue.resolved',
          runId: 'run-1',
          occurredAt: T2,
          payload: { type: 7 },
        },
      ],
      T3,
    );
    // The open row survives untouched; the malformed resolutions create
    // no rows.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', issueId: 'fi-ev-34' });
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

  it('the output comparator settles BOTH directions of every tie-break', () => {
    // Same sortKey + same run, types DESCENDING in input order -> the
    // comparator's `a.type > b.type` arm; the reversed input settles the
    // other arm. Identical output either way.
    const zeta = opened('ev-37', 'run-1', 'zeta', T1);
    const alpha = opened('ev-38', 'run-1', 'alpha', T1);
    const desc = buildFlowIssueView([zeta, alpha], T3);
    const asc = buildFlowIssueView([alpha, zeta], T3);
    expect(desc.map((r) => r.type)).toEqual(['alpha', 'zeta']);
    expect(asc).toEqual(desc);
    // Same sortKey, runIds DESCENDING in input order -> the `a.runId >
    // b.runId` arm.
    const r2 = opened('ev-39', 'run-2', 'reviewer_outage', T1);
    const r1 = opened('ev-46', 'run-1', 'reviewer_outage', T1);
    const descRuns = buildFlowIssueView([r2, r1], T3);
    const ascRuns = buildFlowIssueView([r1, r2], T3);
    expect(descRuns.map((r) => r.runId)).toEqual(['run-1', 'run-2']);
    expect(ascRuns).toEqual(descRuns);
    // A DESCENDING pair as the whole input settles the sortKey `a > b`
    // arm of the output comparator.
    const late = opened('ev-47', 'run-1', 'reviewer_outage', T2);
    const early = opened('ev-48', 'run-1', 'extended_review_cycle', T1);
    const descPair = buildFlowIssueView([late, early], T3);
    expect(descPair.map((r) => r.openedAt)).toEqual([T1, T2]);
    expect(buildFlowIssueView([early, late], T3)).toEqual(descPair);
    // An ORPHAN resolution dated BEFORE an opened event: rows are built
    // pass-by-pass (opens, then orphans), so the output comparator is
    // what settles the orphan's position — it sorts by its creating
    // event's timestamp regardless of arrival order.
    const orphanEarly = resolved('ev-60', 'run-1', 'reviewer_outage', T1, { resolution: 'legacy' });
    const openLate = opened('ev-61', 'run-1', 'extended_review_cycle', T2);
    const orphanFirst = buildFlowIssueView([openLate, orphanEarly], T3);
    const orphanLast = buildFlowIssueView([orphanEarly, openLate], T3);
    expect(orphanFirst.map((r) => r.openedAt)).toEqual([null, T2]);
    expect(orphanLast).toEqual(orphanFirst);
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
