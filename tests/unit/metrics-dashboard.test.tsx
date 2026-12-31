/**
 * F5-4 slice 8 — metrics dashboard component tests (jsdom) + the
 * metrics-api fetch wrappers.
 *
 * The M0-10 rendering contract: null aggregates render UNKNOWN (never
 * zero-as-fact) with known/unknown counts; PARTIAL durations carry the
 * badge; missing text evidence (resolution/reason/opened) renders
 * UNKNOWN; explicit loading/error/empty states.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fetchFlowIssues, fetchMetricsProjection } from '../../src/client/metrics-api.js';
import { MetricsDashboard } from '../../src/client/MetricsDashboard.js';

vi.mock('../../src/client/metrics-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/metrics-api.js')>();
  return {
    ...actual,
    fetchMetricsProjection: vi.fn(),
    fetchFlowIssues: vi.fn(),
  };
});

const mockedProjection = vi.mocked(fetchMetricsProjection);
const mockedIssues = vi.mocked(fetchFlowIssues);

const TOKEN_FIELD_UNKNOWN = { total: null, knownCount: 0, unknownCount: 2 };
const TOKEN_FIELD_KNOWN = { total: 150, knownCount: 2, unknownCount: 1 };

function taskFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: '7',
    projectId: '3',
    time: { elapsedMs: 3_600_000, activeMs: 1_800_000, partial: true },
    counts: { reviewCycles: 2, workerHandoffs: 1, retries: 1 },
    costs: {
      currencies: [
        { currency: 'USD', total: null, knownCount: 0, unknownCount: 1 },
        { currency: 'EUR', total: 0.5, knownCount: 1, unknownCount: 0 },
      ],
      knownCount: 1,
      unknownCount: 1,
    },
    tokens: {
      prompt: TOKEN_FIELD_UNKNOWN,
      completion: TOKEN_FIELD_KNOWN,
      total: TOKEN_FIELD_UNKNOWN,
    },
    ...overrides,
  };
}

function scopeFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: '3',
    runCount: 1,
    elapsedMs: 3_600_000,
    activeMs: 1_800_000,
    partialRunCount: 1,
    counts: { reviewCycles: 2, workerHandoffs: 1, retries: 1 },
    costs: taskFixture().costs,
    tokens: {
      prompt: TOKEN_FIELD_UNKNOWN,
      completion: TOKEN_FIELD_KNOWN,
      total: TOKEN_FIELD_UNKNOWN,
    },
    ...overrides,
  };
}

function projectionFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tasks: [taskFixture()],
    projects: [scopeFixture()],
    global: scopeFixture({ projectId: undefined }),
    ...overrides,
  };
}

function issueFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: '7',
    type: 'reviewer_outage',
    issueId: '11',
    openedAt: '2026-12-14T10:00:00.000Z',
    status: 'resolved',
    resolvedAt: '2026-12-14T11:00:00.000Z',
    resolution: 'recovered',
    reason: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState({}, '', '/');
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function textOf(testId: string): string {
  const el = container.querySelector(`[data-testid="${testId}"]`);
  return el === null ? '' : (el.textContent ?? '');
}

function countOf(testId: string): number {
  return container.querySelectorAll(`[data-testid="${testId}"]`).length;
}

describe('MetricsDashboard — UNKNOWN is never zero-as-fact', () => {
  it('a null cost total renders UNKNOWN with counts; a known bucket renders its total', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    // The USD bucket has total null -> UNKNOWN (never 0); EUR is known.
    const buckets = container.querySelectorAll('[data-testid="metrics-cost-bucket"]');
    expect(buckets.length).toBeGreaterThanOrEqual(2);
    expect(textOf('metrics-costs')).toContain('USD: UNKNOWN');
    expect(textOf('metrics-costs')).toContain('EUR: 0.5');
    expect(textOf('metrics-costs')).toContain('(0 known / 1 unknown)');
    // Tokens: null totals render UNKNOWN.
    expect(textOf('metrics-tokens')).toContain('prompt: UNKNOWN');
    expect(textOf('metrics-tokens')).toContain('completion: 150');
    // No numeric zero masquerades as a null aggregate.
    expect(container.textContent).not.toMatch(/USD:\s*0\b/);
  });

  it('a scope with no cost records at all renders the explicit no-records state', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [],
        projects: [],
        global: scopeFixture({
          costs: { currencies: [], knownCount: 0, unknownCount: 0 },
          runCount: 0,
          partialRunCount: 0,
        }),
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(textOf('metrics-costs')).toContain('no cost records');
  });
});

describe('MetricsDashboard — PARTIAL is identified, never implied complete', () => {
  it('a partial task carries the PARTIAL badge; the scope shows its partial run count', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-partial')).toBeGreaterThanOrEqual(2); // task badge + scope count(s)
    expect(textOf('metrics-global')).toContain('1 PARTIAL');
    expect(textOf('metrics-time')).toContain('elapsed 60m 0s / active 30m 0s');
  });

  it('a complete scope shows no PARTIAL badge', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [taskFixture({ time: { elapsedMs: 60_000, activeMs: 60_000, partial: false } })],
        projects: [scopeFixture({ partialRunCount: 0 })],
        global: scopeFixture({ projectId: undefined, partialRunCount: 0 }),
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-partial')).toBe(0);
  });
});

describe('MetricsDashboard — flow issues show only evidence', () => {
  it('a resolved issue shows its resolution; an OPEN issue shows OPEN and no invented resolution', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({
      issues: [
        issueFixture(),
        issueFixture({ issueId: null, status: 'open', resolvedAt: null, resolution: null }),
        issueFixture({ issueId: '12', status: 'resolved', resolution: null }),
      ],
    } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const rows = container.querySelectorAll('[data-testid="metrics-flow-issue"]');
    expect(rows).toHaveLength(3);
    expect(textOf('metrics-issue-resolution')).toContain('recovered');
    expect(container.textContent).toContain('OPEN');
    // The resolved-without-text issue renders UNKNOWN, never an invented value.
    const unknownResolutions = Array.from(rows).filter((row) =>
      (row.querySelector('[data-testid="metrics-issue-resolution"]')?.textContent ?? '').includes(
        'UNKNOWN',
      ),
    );
    expect(unknownResolutions).toHaveLength(1);
  });

  it('an empty issue stream renders the explicit no-issues state', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-flow-issues-empty')).toBe(1);
  });
});

describe('MetricsDashboard — M0-10 filters (round-1 P2)', () => {
  function fillFilter(testId: string, value: string): void {
    const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!;
    act(() => {
      // React controlled inputs: set the value through the native setter.
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function click(testId: string): void {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
    act(() => button.click());
  }

  it('Apply drives BOTH endpoints: project/time go to projection AND flow-issues; model/outcome to projection only', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    fillFilter('metrics-filter-project', '3');
    fillFilter('metrics-filter-from', '2026-12-14T00:00:00.000Z');
    fillFilter('metrics-filter-model', 'model-x');
    fillFilter('metrics-filter-outcome', 'accepted');
    click('metrics-filters-apply');
    await flush();
    expect(mockedProjection).toHaveBeenLastCalledWith({
      projectId: '3',
      from: '2026-12-14T00:00:00.000Z',
      model: 'model-x',
      outcome: 'accepted',
    });
    expect(mockedIssues).toHaveBeenLastCalledWith({
      projectId: '3',
      from: '2026-12-14T00:00:00.000Z',
    });
  });

  it('Clear resets the query (both endpoints called with empty filters)', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    fillFilter('metrics-filter-project', '3');
    click('metrics-filters-apply');
    await flush();
    click('metrics-filters-clear');
    await flush();
    expect(mockedProjection).toHaveBeenLastCalledWith({});
    expect(mockedIssues).toHaveBeenLastCalledWith({});
  });

  it('Clearing an empty filtered result never shows the empty-workspace message while the refresh is pending (round-3 P3)', async () => {
    // Deferred third response: the Clear-triggered refetch stays
    // UNRESOLVED for the assertion window.
    let resolveThird: ((value: unknown) => void) | undefined;
    const thirdPromise = new Promise((resolve) => {
      resolveThird = resolve;
    });
    const emptyFixture = projectionFixture({
      tasks: [],
      projects: [],
      global: scopeFixture({ projectId: undefined, runCount: 0, partialRunCount: 0 }),
    });
    mockedProjection
      .mockResolvedValueOnce(projectionFixture() as never) // initial unfiltered: nonempty
      .mockResolvedValueOnce(emptyFixture as never) // filtered: empty
      .mockReturnValueOnce(thirdPromise as never); // after Clear: pending
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    // Start: a run row is visible (the nonempty unfiltered result).
    expect(countOf('metrics-task-row')).toBeGreaterThanOrEqual(1);
    // Apply a filter whose response is empty.
    fillFilter('metrics-filter-project', '999');
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-filtered-empty')).toBe(1);
    // Clear — the replacement response stays unresolved.
    click('metrics-filters-clear');
    await flush();
    // The stale empty-workspace message must NEVER render while the
    // refresh is pending (the results stay tied to their query).
    expect(countOf('metrics-empty')).toBe(0);
    expect(countOf('metrics-loading')).toBe(1);
    // Resolve: the run row returns.
    act(() => {
      resolveThird?.(projectionFixture() as never);
    });
    await flush();
    expect(countOf('metrics-task-row')).toBeGreaterThanOrEqual(1);
    expect(countOf('metrics-loading')).toBe(0);
  });

  it('Clear on an unfiltered dashboard does not leave Metrics loading (round-4 P2)', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-loading')).toBe(0);
    // Clear with an unchanged (empty) query: no refetch, no stuck loading.
    click('metrics-filters-clear');
    await flush();
    expect(countOf('metrics-loading')).toBe(0);
    expect(countOf('metrics-task-row')).toBeGreaterThanOrEqual(1);
  });

  it('Apply twice without edits does not leave Metrics loading (round-4 P2)', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    fillFilter('metrics-filter-project', '3');
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-loading')).toBe(0);
    // Repeat Apply with the same (unchanged) query values.
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-loading')).toBe(0);
    expect(countOf('metrics-task-row')).toBeGreaterThanOrEqual(1);
  });

  it('a repeated rejected query retries (the error state still re-fetches)', async () => {
    mockedProjection.mockRejectedValue(new Error('bad request') as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    fillFilter('metrics-filter-from', 'not-a-date');
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-error')).toBe(1);
    // Re-apply the SAME rejected query: it retries and succeeds now.
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-error')).toBe(0);
    expect(countOf('metrics-task-row')).toBeGreaterThanOrEqual(1);
  });

  it('a filtered EMPTY result is distinguished from an empty workspace', async () => {
    const emptyProjection = projectionFixture({
      tasks: [],
      projects: [],
      global: scopeFixture({ projectId: undefined, runCount: 0, partialRunCount: 0 }),
    });
    mockedProjection.mockResolvedValue(emptyProjection as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    // No filters: the empty-workspace state.
    expect(countOf('metrics-empty')).toBe(1);
    expect(countOf('metrics-filtered-empty')).toBe(0);
    // Apply a filter that matches nothing: the FILTERED-empty state.
    fillFilter('metrics-filter-project', '999');
    click('metrics-filters-apply');
    await flush();
    expect(countOf('metrics-filtered-empty')).toBe(1);
    expect(countOf('metrics-empty')).toBe(0);
  });
});

describe('MetricsDashboard — a rejected filter keeps the form (round-2 P2)', () => {
  it('after a rejected request the form stays available; clearing recovers the view', async () => {
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    // Apply a filter the server rejects (an invalid from bound -> 400).
    mockedProjection.mockRejectedValue(new Error('bad request') as never);
    const fromInput = container.querySelector<HTMLInputElement>(
      '[data-testid="metrics-filter-from"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(fromInput, 'not-a-date');
      fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const applyButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="metrics-filters-apply"]',
    )!;
    act(() => applyButton.click());
    await flush();
    expect(countOf('metrics-error')).toBe(1);
    // The form is STILL there — the user can correct or clear without
    // leaving and reopening the view.
    expect(countOf('metrics-filters')).toBe(1);
    expect(countOf('metrics-filters-clear')).toBe(1);
    // Clear the rejected query: the refetch succeeds and the alert clears.
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    const clearButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="metrics-filters-clear"]',
    )!;
    act(() => clearButton.click());
    await flush();
    expect(countOf('metrics-error')).toBe(0);
    expect(countOf('metrics-dashboard')).toBe(1);
  });
});

describe('MetricsDashboard — duration formatting distinguishes measured zero', () => {
  it('subsecond positive durations render <1s; a measured zero renders 0s; unavailable renders UNKNOWN', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [
          taskFixture({
            runId: '1',
            time: { elapsedMs: 250, activeMs: 999, partial: false },
          }),
        ],
        projects: [],
        global: scopeFixture({
          projectId: undefined,
          elapsedMs: 0,
          activeMs: 0,
          partialRunCount: 0,
        }),
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const taskTime = container.querySelector(
      '[data-testid="metrics-task-row"] [data-testid="metrics-time"]',
    )!;
    expect(taskTime.textContent).toContain('elapsed <1s / active <1s');
    expect(textOf('metrics-global')).toContain('elapsed 0s / active 0s');
  });
});

describe('MetricsDashboard — remaining evidence branches', () => {
  it('empty currencies WITH unknown records render UNKNOWN (not "no records")', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [
          taskFixture({
            costs: { currencies: [], knownCount: 0, unknownCount: 1 },
          }),
        ],
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const taskCosts = container.querySelector(
      '[data-testid="metrics-task-row"] [data-testid="metrics-costs"]',
    )!;
    expect(taskCosts.textContent).toContain('UNKNOWN (0 known / 1 unknown)');
  });

  it('known buckets with no unknowns render no "+unknown overall" suffix', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [
          taskFixture({
            costs: {
              currencies: [{ currency: 'USD', total: 2, knownCount: 3, unknownCount: 0 }],
              knownCount: 3,
              unknownCount: 0,
            },
          }),
        ],
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const taskCosts = container.querySelector(
      '[data-testid="metrics-task-row"] [data-testid="metrics-costs"]',
    )!;
    expect(taskCosts.textContent).toContain('USD: 2 (3 known / 0 unknown)');
    expect(taskCosts.textContent).not.toContain('unknown overall');
  });

  it('an orphan issue row (no opened evidence) renders UNKNOWN opened time', async () => {
    mockedProjection.mockResolvedValue(projectionFixture() as never);
    mockedIssues.mockResolvedValue({
      issues: [issueFixture({ openedAt: null, status: 'resolved', resolution: 'legacy' })],
    } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const row = container.querySelector('[data-testid="metrics-flow-issue"]')!;
    expect(row.textContent).toContain('UNKNOWN');
  });

  it('a non-finite duration renders UNKNOWN (never a fabricated number)', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [taskFixture({ time: { elapsedMs: Infinity, activeMs: NaN, partial: false } })],
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    const taskTime = container.querySelector(
      '[data-testid="metrics-task-row"] [data-testid="metrics-time"]',
    )!;
    expect(taskTime.textContent).toContain('elapsed UNKNOWN / active UNKNOWN');
  });
});

describe('MetricsDashboard — states', () => {
  it('loading is explicit while the requests are pending', async () => {
    mockedProjection.mockReturnValue(new Promise(() => undefined) as never);
    mockedIssues.mockReturnValue(new Promise(() => undefined) as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-loading')).toBe(1);
  });

  it('a failed request renders the alert (never a blank that reads as zero)', async () => {
    mockedProjection.mockRejectedValue(new Error('boom') as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-error')).toBe(1);
    expect(textOf('metrics-error')).toContain('boom');
  });

  it('a non-Error rejection still renders the generic alert', async () => {
    mockedProjection.mockRejectedValue('string failure' as never);
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-error')).toBe(1);
    expect(textOf('metrics-error')).toContain('metrics request failed');
  });

  it('the empty projection renders the explicit empty state', async () => {
    mockedProjection.mockResolvedValue(
      projectionFixture({
        tasks: [],
        projects: [],
        global: scopeFixture({ projectId: undefined, runCount: 0, partialRunCount: 0 }),
      }) as never,
    );
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-empty')).toBe(1);
  });
});

describe('MetricsDashboard — D6b dimensions', () => {
  it('renders dimensions, drill-down, cache, and History links; no-data dimensions are explicit', async () => {
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    mockedProjection.mockResolvedValue(
      projectionFixture({
        dimensions: {
          timeZone: 'America/New_York',
          days: [
            {
              date: '2026-03-08',
              offset: '-04:00',
              runIds: ['7'],
              runCount: 1,
              elapsedMs: 3600000,
              activeMs: 1800000,
              startUtc: '2026-03-08T05:00:00.000Z',
              endUtc: '2026-03-09T04:00:00.000Z',
            },
          ],
          hours: [],
          byAgent: [
            {
              key: 'worker',
              invocationCount: 1,
              runCount: 1,
              tokenTotal: 120,
              knownTokenCount: 1,
              unknownTokenCount: 0,
            },
          ],
          byService: [],
          byModel: [
            {
              model: 'm',
              tokens: {
                prompt: TOKEN_FIELD_KNOWN,
                completion: TOKEN_FIELD_KNOWN,
                total: TOKEN_FIELD_KNOWN,
              },
              cache: {
                read: { total: 30, knownCount: 1, unknownCount: 0 },
                write: { total: null, knownCount: 0, unknownCount: 1 },
              },
            },
          ],
          workTime: {
            elapsedMs: 3600000,
            activeMs: 1800000,
            aggregateWorkerMs: 1000,
            invocationCount: 1,
            unknownDurationCount: 0,
            partialRunCount: 1,
          },
          topByElapsed: [taskFixture()],
          topByTokens: [taskFixture()],
        },
      }) as never,
    );
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-work-time')).toBe(1);
    expect(countOf('metrics-by-agent')).toBe(1);
    expect(countOf('metrics-cache')).toBe(1);
    expect(container.querySelector('[data-testid="metrics-cache"]')?.textContent).toMatch(
      /cache read 30 .* unknown.* write UNKNOWN/,
    );
    expect(countOf('metrics-day-drill')).toBe(1);
    expect(countOf('metrics-history-link')).toBeGreaterThanOrEqual(1);
    act(() => {
      container
        .querySelector('[data-testid="metrics-top-tokens"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(countOf('metrics-top-tasks')).toBe(1);
  });
});

describe('MetricsDashboard — D6b dimensions empty states', () => {
  it('renders explicit no-data dimension states', async () => {
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    mockedProjection.mockResolvedValue(
      projectionFixture({
        dimensions: {
          timeZone: 'UTC',
          days: [],
          hours: [],
          byAgent: [],
          byService: [],
          byModel: [],
          workTime: {
            elapsedMs: 0,
            activeMs: 0,
            aggregateWorkerMs: 0,
            invocationCount: 0,
            unknownDurationCount: 0,
            partialRunCount: 0,
          },
          topByElapsed: [],
          topByTokens: [],
        },
      }) as never,
    );
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    expect(countOf('metrics-by-agent-empty')).toBe(1);
    expect(countOf('metrics-by-service-empty')).toBe(1);
    expect(countOf('metrics-days-empty')).toBe(1);
    expect(countOf('metrics-hours-empty')).toBe(1);
    expect(countOf('metrics-models-empty')).toBe(1);
    expect(countOf('metrics-top-empty')).toBe(1);
  });
});

describe('MetricsDashboard — D6b drill-down and new filters', () => {
  function fill(testId: string, value: string): void {
    const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(
        input,
        value,
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  it('day drill-down uses applied filters, not pending edits', async () => {
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    mockedProjection.mockResolvedValue(
      projectionFixture({
        dimensions: {
          timeZone: 'UTC',
          days: [
            {
              date: '2026-03-08',
              offset: '+00:00',
              runIds: ['1'],
              runCount: 1,
              elapsedMs: 3600000,
              activeMs: 0,
              startUtc: '2026-03-08T00:00:00.000Z',
              endUtc: '2026-03-09T00:00:00.000Z',
            },
          ],
          hours: [],
          byAgent: [],
          byService: [],
          byModel: [],
          workTime: {
            elapsedMs: 0,
            activeMs: 0,
            aggregateWorkerMs: 0,
            invocationCount: 0,
            unknownDurationCount: 0,
            partialRunCount: 0,
          },
          topByElapsed: [],
          topByTokens: [],
        },
      }) as never,
    );
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    fill('metrics-filter-agent', 'worker');
    fill('metrics-filter-service', 'svc-9');
    fill('metrics-filter-time-zone', 'Asia/Kolkata');
    fill('metrics-filter-run-id', 'run-pending');
    act(() => {
      container
        .querySelector('[data-testid="metrics-day-drill"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const lastCall = mockedProjection.mock.calls.at(-1)![0] as Record<string, string>;
    expect(lastCall.from).toBe('2026-03-08T00:00:00.000Z');
    expect(lastCall.to).toBe('2026-03-09T00:00:00.000Z');
    expect(lastCall.agent).toBeUndefined();
    expect(lastCall.service).toBeUndefined();
    expect(lastCall.runId).toBeUndefined();
    expect(lastCall.timeZone).toBeUndefined(); // applied zone was empty; pending Kolkata must not leak
  });

  it('day drill-down re-queries with the bucket UTC bounds; new filters reach the API', async () => {
    mockedIssues.mockResolvedValue({ issues: [] } as never);
    mockedProjection.mockResolvedValue(
      projectionFixture({
        dimensions: {
          timeZone: 'America/New_York',
          days: [
            {
              date: '2026-03-08',
              offset: '-04:00',
              runIds: ['7'],
              runCount: 1,
              elapsedMs: 1,
              activeMs: 1,
              startUtc: '2026-03-08T05:00:00.000Z',
              endUtc: '2026-03-09T04:00:00.000Z',
            },
          ],
          hours: [],
          byAgent: [],
          byService: [],
          byModel: [],
          workTime: {
            elapsedMs: 0,
            activeMs: 0,
            aggregateWorkerMs: 0,
            invocationCount: 0,
            unknownDurationCount: 0,
            partialRunCount: 0,
          },
          topByElapsed: [],
          topByTokens: [],
        },
      }) as never,
    );
    act(() => root.render(createElement(MetricsDashboard)));
    await flush();
    act(() => {
      container
        .querySelector('[data-testid="metrics-day-drill"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const lastArgs = vi.mocked(fetchMetricsProjection).mock.calls.at(-1)?.[0] as Record<
      string,
      string
    >;
    expect(lastArgs.from).toBe('2026-03-08T05:00:00.000Z');
    expect(lastArgs.to).toBe('2026-03-09T04:00:00.000Z');
    fill('metrics-filter-agent', 'worker');
    fill('metrics-filter-service', 'svc-9');
    fill('metrics-filter-time-zone', 'America/New_York');
    fill('metrics-filter-run-id', '7');
    act(() => {
      container
        .querySelector('[data-testid="metrics-filters-apply"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(vi.mocked(fetchMetricsProjection).mock.calls.at(-1)?.[0]).toMatchObject({
      agent: 'worker',
      service: 'svc-9',
      timeZone: 'America/New_York',
      runId: '7',
    });
  });
});
