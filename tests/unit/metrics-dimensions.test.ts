import { describe, expect, it } from 'vitest';
import {
  bucketByDay,
  bucketByHour,
  buildDimensions,
  localParts,
  topTasks,
  tokensByModel,
  validateTimeZone,
  workTime,
} from '../../src/server/metrics/dimensions.js';
import type { ProjectedRunInput, TaskMetrics } from '../../src/server/metrics/projection.js';

const NOW = '2026-03-09T12:00:00.000Z';

function task(overrides: Partial<TaskMetrics> = {}): TaskMetrics {
  return {
    runId: '1',
    projectId: 'p1',
    createdAt: '2026-03-08T15:00:00.000Z', // 10:00 EST (UTC-5)
    time: { elapsedMs: 3600000, activeMs: 1800000, partial: false },
    counts: { reviewCycles: 0, workerHandoffs: 0, retries: 0 },
    costs: { currencies: [], knownCount: 0, unknownCount: 0 },
    tokens: {
      prompt: { total: 100, knownCount: 1, unknownCount: 0 },
      completion: { total: 20, knownCount: 1, unknownCount: 0 },
      total: { total: 120, knownCount: 1, unknownCount: 0 },
    },
    ...overrides,
  } as TaskMetrics;
}

function run(overrides: Partial<ProjectedRunInput> = {}): ProjectedRunInput {
  return {
    runId: '1',
    projectId: 'p1',
    createdAt: '2026-03-08T15:00:00.000Z',
    transitions: [],
    events: [],
    invocations: [
      {
        invocationId: 'inv-1',
        model: 'model-a',
        agent: 'worker',
        service: 'svc-1',
        startedAt: '2026-03-08T15:00:00.000Z',
        endedAt: '2026-03-08T15:30:00.000Z',
        usage: {
          status: 'reported',
          cost: null,
          currency: null,
          promptTokens: 100,
          completionTokens: 20,
          totalTokens: 120,
          cacheReadTokens: 30,
          cacheWriteTokens: 5,
        },
      },
      {
        invocationId: 'inv-2',
        model: 'model-b',
        agent: 'reviewer',
        service: 'svc-1',
        startedAt: '2026-03-08T15:00:00.000Z',
        endedAt: '2026-03-08T15:20:00.000Z',
        usage: {
          status: 'reported',
          cost: null,
          currency: null,
          promptTokens: 50,
          completionTokens: null,
          totalTokens: null,
        },
      },
      // replay of inv-1 must not double-count
      {
        invocationId: 'inv-1',
        model: 'model-a',
        agent: 'worker',
        service: 'svc-1',
        startedAt: '2026-03-08T15:00:00.000Z',
        endedAt: '2026-03-08T15:30:00.000Z',
        usage: {
          status: 'reported',
          cost: null,
          currency: null,
          promptTokens: 100,
          completionTokens: 20,
          totalTokens: 120,
          cacheReadTokens: 30,
          cacheWriteTokens: 5,
        },
      },
    ],
    ...overrides,
  } as ProjectedRunInput;
}

describe('dimensions', () => {
  it('validates time zones', () => {
    expect(validateTimeZone('America/New_York')).toBe(true);
    expect(validateTimeZone('UTC')).toBe(true);
    expect(validateTimeZone('Not/AZone')).toBe(false);
    expect(validateTimeZone('')).toBe(false);
  });

  it('separates DST repeated hours by offset', () => {
    // 2026-11-01 fall-back in America/New_York: 05:30Z is 01:30 EDT (-04:00),
    // 06:30Z is 01:30 EST (-05:00).
    expect(localParts(Date.parse('2026-11-01T05:30:00.000Z'), 'America/New_York')).toMatchObject({
      date: '2026-11-01',
      hour: 1,
      offset: '-04:00',
    });
    expect(localParts(Date.parse('2026-11-01T06:30:00.000Z'), 'America/New_York')).toMatchObject({
      date: '2026-11-01',
      hour: 1,
      offset: '-05:00',
    });
  });

  it('buckets tasks by local day with UTC bounds', () => {
    const days = bucketByDay([task()], 'America/New_York');
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({
      date: '2026-03-08',
      offset: '-05:00', // offset at local midnight (EST)
      runCount: 1,
      elapsedMs: 3600000,
    });
    expect(days[0]!.startUtc).toBe('2026-03-08T05:00:00.000Z'); // midnight was still EST
    expect(days[0]!.endUtc).toBe('2026-03-09T04:00:00.000Z');
  });

  it('buckets by hour, keeping DST hours distinct', () => {
    const hours = bucketByHour(
      [
        task({ runId: 'a', createdAt: '2026-11-01T05:30:00.000Z' }),
        task({ runId: 'b', createdAt: '2026-11-01T06:30:00.000Z' }),
      ],
      'America/New_York',
    );
    // Intervals clipped per UTC hour: both repeated 01:00 hours appear,
    // plus the 02:00 hour reached by task b (06:30�07:30Z).
    expect(hours.map((h) => [h.date, h.hour, h.offset, h.elapsedMs])).toEqual([
      ['2026-11-01', 1, '-04:00', 1800000],
      ['2026-11-01', 1, '-05:00', 3600000],
      ['2026-11-01', 2, '-05:00', 1800000],
    ]);
  });

  it('ranks top tasks by elapsed or reported tokens', () => {
    const tasks = [
      task({ runId: 'slow', time: { elapsedMs: 5000, activeMs: 1, partial: false } }),
      task({ runId: 'fast', time: { elapsedMs: 1000, activeMs: 1, partial: false } }),
      task({
        runId: 'chatty',
        time: { elapsedMs: 2000, activeMs: 1, partial: false },
        tokens: {
          prompt: { total: null, knownCount: 0, unknownCount: 1 },
          completion: { total: null, knownCount: 0, unknownCount: 1 },
          total: { total: 999, knownCount: 1, unknownCount: 0 },
        },
      }),
    ];
    expect(topTasks(tasks, 'elapsed').map((t) => t.runId)).toEqual(['slow', 'chatty', 'fast']);
    expect(topTasks(tasks, 'tokens').map((t) => t.runId)).toEqual(['chatty', 'fast', 'slow']); // 120-token tie broken by runId
  });

  it('separates elapsed, active and aggregate worker time', () => {
    const wt = workTime([run()], NOW);
    expect(wt.elapsedMs).toBeNull(); // workTime from runs has no elapsed evidence; tasks carry it
    expect(wt.aggregateWorkerMs).toBe(1800000 + 1200000); // distinct invocations only
    expect(wt.invocationCount).toBe(2);
  });

  it('shows cache statistics only when recorded, per model', () => {
    const byModel = tokensByModel([run()]);
    const a = byModel.find((m) => m.model === 'model-a')!;
    const b = byModel.find((m) => m.model === 'model-b')!;
    expect(a.cache).toEqual({
      read: { total: 30, knownCount: 1, unknownCount: 0 },
      write: { total: 5, knownCount: 1, unknownCount: 0 },
    });
    expect(b.cache).toBeNull();
    expect(b.tokens.total).toMatchObject({ total: null, knownCount: 0, unknownCount: 1 });
  });

  it('builds agent/service dimensions with unattributed bucket', () => {
    const dims = buildDimensions(
      [
        run(),
        run({
          runId: '2',
          invocations: [
            {
              invocationId: 'x',
              usage: {
                status: 'missing',
                cost: null,
                currency: null,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              },
            } as never,
          ],
        }),
      ],
      [task(), task({ runId: '2' })],
      'America/New_York',
      NOW,
    );
    expect(dims.byAgent.find((d) => d.key === 'worker')).toMatchObject({ invocationCount: 1 });
    expect(dims.byAgent.find((d) => d.key === 'unknown')).toMatchObject({ invocationCount: 1 });
    expect(dims.byService.find((d) => d.key === 'svc-1')).toMatchObject({ invocationCount: 2 });
    expect(dims.timeZone).toBe('America/New_York');
    expect(dims.days).toHaveLength(1);
  });
});

describe('dimensions — edge branches', () => {
  it('skips unparseable creation instants and validates empty zone', () => {
    expect(validateTimeZone('')).toBe(false);
    const bad = task({ createdAt: 'not-a-date' });
    expect(bucketByDay([bad], 'UTC')).toEqual([]);
    expect(bucketByHour([bad], 'UTC')).toEqual([]);
  });
  it('cache shown from write-only evidence; empty-string agent is unattributed', () => {
    const runs = [
      run({
        invocations: [
          {
            invocationId: 'w',
            model: 'm',
            agent: '',
            usage: {
              status: 'reported',
              cost: null,
              currency: null,
              promptTokens: 10,
              completionTokens: 1,
              totalTokens: 11,
              cacheWriteTokens: 4,
            },
          } as never,
        ],
      }),
    ];
    expect(tokensByModel(runs)[0]!.cache).toEqual({
      read: { total: null, knownCount: 0, unknownCount: 1 },
      write: { total: 4, knownCount: 1, unknownCount: 0 },
    });
    expect(buildDimensions(runs, [], 'UTC', NOW).byAgent[0]!.key).toBe('unknown');
  });
  it('workTime counts open invocations as unknown duration', () => {
    expect(
      workTime(
        [
          run({
            invocations: [
              {
                invocationId: 'open',
                usage: {
                  status: 'missing',
                  cost: null,
                  currency: null,
                  promptTokens: null,
                  completionTokens: null,
                  totalTokens: null,
                },
                startedAt: '2026-12-14T00:00:00.000Z',
                endedAt: null,
              } as never,
            ],
          }),
        ],
        NOW,
      ),
    ).toMatchObject({ aggregateWorkerMs: 0, unknownDurationCount: 1 });
  });
});

describe('dimensions — remaining branches', () => {
  it('cache from read-only evidence; reversed invocation interval is unknown', () => {
    const runs = [
      run({
        invocations: [
          {
            invocationId: 'r',
            usage: {
              status: 'reported',
              cost: null,
              currency: null,
              promptTokens: 5,
              completionTokens: 1,
              totalTokens: 6,
              cacheReadTokens: 2,
            },
          } as never,
          {
            invocationId: 'rev',
            startedAt: '2026-12-14T02:00:00.000Z',
            endedAt: '2026-12-14T01:00:00.000Z',
            usage: {
              status: 'missing',
              cost: null,
              currency: null,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
            },
          } as never,
        ],
      }),
    ];
    expect(tokensByModel(runs)[0]!.cache).toEqual({
      read: { total: 2, knownCount: 1, unknownCount: 1 },
      write: { total: null, knownCount: 0, unknownCount: 2 },
    });
    expect(workTime(runs, NOW).unknownDurationCount).toBe(2); // both lack a valid start/end pair
  });
});

describe('dimensions � interval clipping (review remediation)', () => {
  it('splits a run crossing local midnight across both days (25-hour DST day)', () => {
    const tasks = [
      task({
        createdAt: '2026-11-01T03:30:00.000Z',
        time: { elapsedMs: 3600000, activeMs: 0, partial: false },
      }),
    ];
    const days = bucketByDay(tasks, 'America/New_York');
    expect(days.map((d) => [d.date, d.elapsedMs])).toEqual([
      ['2026-10-31', 1800000],
      ['2026-11-01', 1800000],
    ]);
    const fallBack = bucketByDay(
      [
        task({
          createdAt: '2026-11-01T04:00:00.000Z',
          time: { elapsedMs: 25 * 3600000, activeMs: 0, partial: false },
        }),
      ],
      'America/New_York',
    );
    expect(fallBack).toHaveLength(1);
    expect(fallBack[0]!.endUtc).toBe('2026-11-02T05:00:00.000Z'); // 25 hours, not 24
    expect(fallBack[0]!.elapsedMs).toBe(25 * 3600000);
  });
  it('clips active intervals independently of elapsed', () => {
    const tasks = [
      task({
        createdAt: '2026-03-08T04:30:00.000Z',
        time: {
          elapsedMs: 3600000,
          activeMs: 1800000,
          partial: false,
          elapsedInterval: {
            startedAt: '2026-03-08T04:30:00.000Z',
            endedAt: '2026-03-08T05:30:00.000Z',
          },
          activeIntervals: [
            { startedAt: '2026-03-08T04:45:00.000Z', endedAt: '2026-03-08T05:15:00.000Z' },
          ],
        },
      }),
    ];
    const days = bucketByDay(tasks, 'America/New_York');
    expect(days.map((d) => [d.date, d.elapsedMs, d.activeMs])).toEqual([
      ['2026-03-07', 1800000, 900000],
      ['2026-03-08', 1800000, 900000],
    ]);
  });
});

describe('dimensions — branch coverage', () => {
  it('hour buckets sort across dates and handle invalid interval evidence', () => {
    const tasks = [
      task({
        runId: 'late',
        createdAt: '2026-03-09T10:00:00.000Z',
        time: { elapsedMs: 60000, activeMs: 0, partial: false },
      }),
      task({
        runId: 'early',
        createdAt: '2026-03-08T10:00:00.000Z',
        time: { elapsedMs: 60000, activeMs: 0, partial: false },
      }),
      task({
        runId: 'bad',
        createdAt: '2026-03-08T10:00:00.000Z',
        time: {
          elapsedMs: 60000,
          activeMs: 0,
          partial: false,
          elapsedInterval: {
            startedAt: '2026-03-08T10:00:00.000Z',
            endedAt: '2026-03-08T09:00:00.000Z',
          },
          activeIntervals: [{ startedAt: 'x', endedAt: 'y' }],
        },
      }),
    ];
    expect(bucketByHour(tasks, 'UTC').map((h) => h.date)).toEqual(['2026-03-08', '2026-03-09']); // same-hour tasks merge into one bucket
    expect(bucketByDay(tasks, 'UTC').map((d) => d.date)).toEqual(['2026-03-08', '2026-03-09']);
    expect(
      tokensByModel([
        run({
          invocations: [
            {
              invocationId: 'z',
              model: 'z-model',
              usage: {
                status: 'missing',
                cost: null,
                currency: null,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              },
            } as never,
            {
              invocationId: 'a',
              model: 'a-model',
              usage: {
                status: 'missing',
                cost: null,
                currency: null,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              },
            } as never,
          ],
        }),
      ]).map((m) => m.model),
    ).toEqual(['a-model', 'z-model']);
  });
});

describe('dimensions — local hour boundaries and UTC+14', () => {
  it('splits on local hour boundaries in Asia/Kolkata (half-hour zone)', () => {
    const hours = bucketByHour(
      [
        task({
          createdAt: '2026-03-08T04:20:00.000Z',
          time: { elapsedMs: 1200000, activeMs: 0, partial: false },
        }),
      ],
      'Asia/Kolkata',
    );
    expect(hours.map((h) => [h.hour, h.elapsedMs])).toEqual([
      [9, 600000],
      [10, 600000],
    ]);
  });
  it('produces a complete day in Pacific/Kiritimati (UTC+14)', () => {
    const days = bucketByDay(
      [
        task({
          createdAt: '2026-01-01T10:00:00.000Z',
          time: { elapsedMs: 3600000, activeMs: 0, partial: false },
        }),
      ],
      'Pacific/Kiritimati',
    );
    expect(days[0]).toMatchObject({
      date: '2026-01-02',
      offset: '+14:00',
      startUtc: '2026-01-01T10:00:00.000Z',
      endUtc: '2026-01-02T10:00:00.000Z',
      elapsedMs: 3600000,
    });
  });
});

describe('dimensions — Lord Howe half-hour DST transitions', () => {
  it('splits fall-back on the offset change (two hour-1 buckets, 10 min each)', () => {
    const hours = bucketByHour(
      [
        task({
          createdAt: '2026-04-04T14:50:00.000Z',
          time: { elapsedMs: 1200000, activeMs: 0, partial: false },
        }),
      ],
      'Australia/Lord_Howe',
    );
    expect(hours.map((h) => [h.hour, h.offset, h.elapsedMs])).toEqual([
      [1, '+11:00', 600000],
      [1, '+10:30', 600000],
    ]);
  });
  it('splits spring-forward on the offset change', () => {
    const hours = bucketByHour(
      [
        task({
          createdAt: '2026-10-03T15:20:00.000Z',
          time: { elapsedMs: 1200000, activeMs: 0, partial: false },
        }),
      ],
      'Australia/Lord_Howe',
    );
    expect(hours.map((h) => [h.hour, h.offset, h.elapsedMs])).toEqual([
      [1, '+10:30', 600000],
      [2, '+11:00', 600000],
    ]);
  });
});

describe('dimensions — window receipt attribution in breakdowns', () => {
  const receiptRun = run({
    runId: 'r1',
    createdAt: '2026-03-08T06:00:00.000Z',
    invocations: [
      {
        invocationId: 'inv-b',
        model: 'model-a',
        agent: 'worker',
        service: 'svc-1',
        startedAt: '2026-03-08T06:50:00.000Z',
        endedAt: '2026-03-08T07:10:00.000Z',
        usage: {
          status: 'reported',
          cost: 1,
          currency: 'USD',
          promptTokens: 120,
          completionTokens: 0,
          totalTokens: 120,
          recordedAt: '2026-03-08T07:00:00.000Z',
        },
      } as never,
    ],
  });
  const receiptTask = task({
    runId: 'r1',
    createdAt: '2026-03-08T06:00:00.000Z',
    time: { elapsedMs: 3600000, activeMs: 0, partial: false },
  });
  it('attributes a boundary receipt only to the window starting at it', () => {
    const first = buildDimensions([receiptRun], [receiptTask], 'UTC', NOW, {
      from: '2026-03-08T06:00:00.000Z',
      to: '2026-03-08T07:00:00.000Z',
    });
    const second = buildDimensions([receiptRun], [receiptTask], 'UTC', NOW, {
      from: '2026-03-08T07:00:00.000Z',
      to: '2026-03-08T08:00:00.000Z',
    });
    expect(first.byModel).toEqual([]);
    expect(first.byAgent).toEqual([]);
    expect(first.byService).toEqual([]);
    expect(second.byModel[0]?.tokens.total.total).toBe(120);
    expect(second.byAgent[0]?.tokenTotal).toBe(120);
    expect(second.byService[0]?.tokenTotal).toBe(120);
    // Worker duration clips independently of receipt attribution.
    expect(first.workTime.aggregateWorkerMs).toBe(600000);
    expect(second.workTime.aggregateWorkerMs).toBe(600000);
  });
});

describe('dimensions — wall-clock hour stepping across month rollover', () => {
  it('rolls 23:00 into 00:00 of the next month', () => {
    const hours = bucketByHour(
      [
        task({
          createdAt: '2026-12-31T23:30:00.000Z',
          time: { elapsedMs: 3600000, activeMs: 0, partial: false },
        }),
      ],
      'UTC',
    );
    expect(hours.map((h) => [h.date, h.hour, h.elapsedMs])).toEqual([
      ['2026-12-31', 23, 1800000],
      ['2027-01-01', 0, 1800000],
    ]);
  });
});
