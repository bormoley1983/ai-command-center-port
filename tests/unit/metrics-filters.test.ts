/**
 * F5-4 slice 7 — metrics filters (pure module).
 *
 * Covered: the project/time/model/outcome filters over the projection
 * inputs (each filter alone and combined), the evidence-only rules (a
 * run without outcome evidence never matches an outcome filter; the
 * model filter narrows INVOCATIONS, never dropping the run's time/event
 * evidence), the flow-issue row filters (project via the run->project
 * map, time window over the row's opening-or-resolution evidence),
 * invalid-bound refusal, and the empty input.
 */
import { describe, expect, it } from 'vitest';
import type {
  ProjectedInvocation,
  ProjectedRunInput,
} from '../../src/server/metrics/projection.js';
import type { FlowIssueViewRow } from '../../src/server/metrics/flow-issues.js';
import {
  MetricsFilterError,
  applyMetricsFilters,
  filterFlowIssueRows,
  parseFlowIssueFilters,
  parseMetricsFilters,
} from '../../src/server/metrics/filters.js';

const T0 = '2026-12-14T00:00:00.000Z';
const T1 = '2026-12-14T06:00:00.000Z';
const T2 = '2026-12-14T12:00:00.000Z';

function run(partial: Partial<ProjectedRunInput> & { runId: string }): ProjectedRunInput {
  return {
    projectId: 'proj-1',
    createdAt: T1,
    transitions: [],
    events: [],
    invocations: [],
    ...partial,
  };
}

function inv(id: string, model: string | null | undefined): ProjectedInvocation {
  return {
    invocationId: id,
    usage: {
      status: 'reported' as const,
      cost: 1,
      currency: 'USD',
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    },
    ...(model === undefined ? {} : { model }),
  };
}

describe('parseMetricsFilters — query validation (typed 400 on malformed)', () => {
  it('an empty/absent query yields NO filters (the unfiltered projection)', () => {
    expect(parseMetricsFilters({})).toEqual({});
    expect(parseMetricsFilters(undefined)).toEqual({});
  });

  it('valid known parameters parse', () => {
    expect(
      parseMetricsFilters({
        projectId: 'proj-1',
        from: T1,
        to: T2,
        model: 'gpt-x',
        outcome: 'accepted',
      }),
    ).toEqual({ projectId: 'proj-1', from: T1, to: T2, model: 'gpt-x', outcome: 'accepted' });
  });

  it('an unparseable from/to bound is refused (typed 400), never silently ignored', () => {
    expect(() => parseMetricsFilters({ from: 'not-a-date' })).toThrow(MetricsFilterError);
    expect(() => parseMetricsFilters({ to: 'yesterday-ish' })).toThrow(/to/);
  });

  it('an empty-string value is refused (a filter must carry evidence)', () => {
    expect(() => parseMetricsFilters({ projectId: '' })).toThrow(MetricsFilterError);
    expect(() => parseMetricsFilters({ model: '' })).toThrow(/model/);
  });

  it('an ARRAY value (repeated query key) is refused', () => {
    expect(() => parseMetricsFilters({ projectId: ['a', 'b'] })).toThrow(MetricsFilterError);
  });

  it('an UNKNOWN query parameter is refused (strict contract — no silent typos)', () => {
    expect(() => parseMetricsFilters({ projectId: 'p', colour: 'blue' })).toThrow(/colour/);
  });

  it('a non-object query (array/string) is refused', () => {
    expect(() => parseMetricsFilters([])).toThrow(MetricsFilterError);
    expect(() => parseMetricsFilters('projectId=1')).toThrow(MetricsFilterError);
  });
});

describe('parseFlowIssueFilters — same strict contract', () => {
  it('an empty/absent query yields NO filters', () => {
    expect(parseFlowIssueFilters({})).toEqual({});
    expect(parseFlowIssueFilters(undefined)).toEqual({});
  });

  it('valid parameters parse', () => {
    expect(parseFlowIssueFilters({ projectId: 'p', from: T1, to: T2 })).toEqual({
      projectId: 'p',
      from: T1,
      to: T2,
    });
  });

  it('unknown parameters, array values, empty values and unparseable bounds are refused', () => {
    expect(() => parseFlowIssueFilters({ colour: 'blue' })).toThrow(/colour/);
    expect(() => parseFlowIssueFilters({ projectId: ['a', 'b'] })).toThrow(MetricsFilterError);
    expect(() => parseFlowIssueFilters({ projectId: '' })).toThrow(/projectId/);
    expect(() => parseFlowIssueFilters({ from: 'soon' })).toThrow(/from/);
    expect(() => parseFlowIssueFilters([])).toThrow(MetricsFilterError);
  });
});

describe('applyMetricsFilters — project filter', () => {
  const runs = [
    run({ runId: 'r1', projectId: 'proj-1' }),
    run({ runId: 'r2', projectId: 'proj-2' }),
  ];

  it("selects only the run's project", () => {
    const out = applyMetricsFilters(runs, { projectId: 'proj-2' });
    expect(out.map((r) => r.runId)).toEqual(['r2']);
  });

  it('no filter -> all runs (identity semantics)', () => {
    expect(applyMetricsFilters(runs, {})).toHaveLength(2);
  });
});

describe('applyMetricsFilters — time filter (closed window over createdAt)', () => {
  const runs = [
    run({ runId: 'early', createdAt: T0 }),
    run({ runId: 'middle', createdAt: T1 }),
    run({ runId: 'late', createdAt: T2 }),
  ];

  it('from selects the run created at-or-after the bound (inclusive)', () => {
    expect(applyMetricsFilters(runs, { from: T1 }).map((r) => r.runId)).toEqual(['middle', 'late']);
  });

  it('to is EXCLUSIVE (half-open [from, to))', () => {
    expect(applyMetricsFilters(runs, { to: T1 }).map((r) => r.runId)).toEqual(['early']);
    expect(applyMetricsFilters(runs, { from: T0, to: T1 }).map((r) => r.runId)).toEqual(['early']);
  });

  it('agent/service narrow invocations, runId selects one run, bad timeZone is refused', async () => {
    const { parseMetricsFilters } = await import('../../src/server/metrics/filters.js');
    const withInv = runs.map((r) => ({
      ...r,
      invocations: [
        {
          invocationId: 'i1',
          model: 'm',
          agent: 'worker',
          service: 'svc-1',
          usage: {
            status: 'missing',
            cost: null,
            currency: null,
            promptTokens: null,
            completionTokens: null,
            totalTokens: null,
          } as never,
        },
      ],
    }));
    const narrowed = applyMetricsFilters(withInv, { agent: 'reviewer' });
    expect(narrowed[0]!.invocations).toEqual([]);
    expect(applyMetricsFilters(withInv, { runId: 'middle' }).map((r) => r.runId)).toEqual([
      'middle',
    ]);
    expect(parseMetricsFilters({ timeZone: 'America/New_York' })).toEqual({
      timeZone: 'America/New_York',
    });
    expect(() => parseMetricsFilters({ timeZone: 'Nope/Zone' })).toThrow(MetricsFilterError);
  });

  it('a window matching nothing yields empty (never all)', () => {
    expect(applyMetricsFilters(runs, { from: T2, to: T0 })).toEqual([]);
  });

  it('a run WITHOUT parseable creation evidence never matches a window', () => {
    const junk = [
      run({ runId: 'junk', createdAt: 'not-a-date' }),
      run({ runId: 'ok', createdAt: T1 }),
    ];
    expect(applyMetricsFilters(junk, { from: T0 }).map((r) => r.runId)).toEqual(['ok']);
  });
});

describe('applyMetricsFilters — outcome filter (evidence-only)', () => {
  const runs = [
    run({ runId: 'accepted-run', outcome: 'accepted' }),
    run({ runId: 'failed-run', outcome: 'failed' }),
    run({ runId: 'open-run', outcome: null }),
    run({ runId: 'no-evidence' }),
  ];

  it('matches the outcome exactly', () => {
    expect(applyMetricsFilters(runs, { outcome: 'accepted' }).map((r) => r.runId)).toEqual([
      'accepted-run',
    ]);
  });

  it('a run WITHOUT outcome evidence never matches (never fabricated)', () => {
    expect(applyMetricsFilters(runs, { outcome: 'failed' }).map((r) => r.runId)).toEqual([
      'failed-run',
    ]);
    // Neither the null-outcome nor the missing-evidence run matches ANY outcome filter.
    for (const outcome of ['accepted', 'failed', 'open', 'cancelled']) {
      const ids = applyMetricsFilters(runs, { outcome }).map((r) => r.runId);
      expect(ids).not.toContain('open-run');
      expect(ids).not.toContain('no-evidence');
    }
  });
});

describe('applyMetricsFilters — model filter (narrows invocations, keeps runs)', () => {
  const runs = [
    run({
      runId: 'r1',
      invocations: [inv('i1', 'model-a'), inv('i2', 'model-b'), inv('i3', null)],
    }),
    run({ runId: 'r2', invocations: [] }),
  ];

  it('keeps only the matching invocations', () => {
    const out = applyMetricsFilters(runs, { model: 'model-a' });
    expect(out[0]!.invocations.map((i) => i.invocationId)).toEqual(['i1']);
  });

  it('NEVER drops the run (time/events are not invocation evidence) — r2 stays with zero invocations', () => {
    const out = applyMetricsFilters(runs, { model: 'model-a' });
    expect(out.map((r) => r.runId)).toEqual(['r1', 'r2']);
    expect(out[1]!.invocations).toEqual([]);
  });

  it('an invocation without model evidence never matches', () => {
    const out = applyMetricsFilters(runs, { model: 'model-a' });
    expect(out[0]!.invocations.map((i) => i.invocationId)).not.toContain('i3');
  });

  it('combines with the other filters', () => {
    const all = [
      run({
        runId: 'r1',
        projectId: 'p1',
        createdAt: T1,
        outcome: 'accepted',
        invocations: [inv('i1', 'model-a')],
      }),
      run({
        runId: 'r2',
        projectId: 'p2',
        createdAt: T1,
        outcome: 'accepted',
        invocations: [inv('i2', 'model-a')],
      }),
    ];
    const out = applyMetricsFilters(all, {
      projectId: 'p1',
      outcome: 'accepted',
      model: 'model-a',
    });
    expect(out.map((r) => r.runId)).toEqual(['r1']);
  });
});

describe('filterFlowIssueRows — project + time filters', () => {
  const rows: FlowIssueViewRow[] = [
    {
      runId: 'r1',
      type: 'reviewer_outage',
      issueId: 'fi-1',
      openedAt: T0,
      status: 'open',
      resolvedAt: null,
      resolution: null,
      reason: null,
    },
    {
      runId: 'r2',
      type: 'extended_review_cycle',
      issueId: 'fi-2',
      openedAt: T2,
      status: 'resolved',
      resolvedAt: T2,
      resolution: 'done',
      reason: null,
    },
    {
      runId: 'r3',
      type: 'reviewer_outage',
      issueId: null,
      openedAt: null,
      status: 'resolved',
      resolvedAt: T1,
      resolution: 'legacy',
      reason: null,
    },
  ];
  const runProject = new Map([
    ['r1', 'proj-1'],
    ['r2', 'proj-2'],
  ]); // r3's run is NOT in the map (unattributable).

  it('the project filter keeps rows whose run belongs to the project', () => {
    expect(
      filterFlowIssueRows(rows, { projectId: 'proj-1' }, runProject).map((r) => r.runId),
    ).toEqual(['r1']);
    expect(
      filterFlowIssueRows(rows, { projectId: 'proj-2' }, runProject).map((r) => r.runId),
    ).toEqual(['r2']);
  });

  it('a row whose run is NOT in the map never matches a project filter (evidence-only)', () => {
    expect(
      filterFlowIssueRows(rows, { projectId: 'proj-1' }, runProject).map((r) => r.runId),
    ).not.toContain('r3');
  });

  it('the time window uses the opening-or-resolution evidence (half-open)', () => {
    expect(filterFlowIssueRows(rows, { from: T1 }, runProject).map((r) => r.issueId)).toEqual([
      'fi-2',
      null,
    ]);
    // `to` is exclusive: the row opened exactly at T1 is outside [.., T1).
    expect(filterFlowIssueRows(rows, { to: T1 }, runProject).map((r) => r.issueId)).toEqual([
      'fi-1',
    ]);
  });

  it('no filters -> all rows', () => {
    expect(filterFlowIssueRows(rows, {}, runProject)).toHaveLength(3);
  });

  it('an unparseable bound is refused (typed 400), never silently ignored', () => {
    expect(() => filterFlowIssueRows(rows, { from: 'garbage' }, runProject)).toThrow(
      MetricsFilterError,
    );
  });

  it('a row WITHOUT any timestamp evidence never matches a time filter', () => {
    const noTimestamp = { ...rows[0]!, openedAt: null, resolvedAt: null };
    expect(filterFlowIssueRows([noTimestamp], { from: T0 }, runProject)).toEqual([]);
    // ...but it IS shown when no time filter is set (evidence-only display).
    expect(filterFlowIssueRows([noTimestamp], {}, runProject)).toHaveLength(1);
  });
});
