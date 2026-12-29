/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getActiveRuns } from '../../src/client/operations-api.js';
import { CoordinatorPanel } from '../../src/client/CoordinatorPanel.js';

vi.mock('../../src/client/operations-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/operations-api.js')>();
  return { ...actual, getActiveRuns: vi.fn() };
});
const mockedGet = vi.mocked(getActiveRuns);
let container: HTMLDivElement;
let root: Root;
function render(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(createElement(CoordinatorPanel));
  });
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('CoordinatorPanel', () => {
  it('shows loading before the view resolves', () => {
    mockedGet.mockImplementation(() => new Promise<never>(() => {}));
    render();
    expect(container.querySelector('[data-testid="coordinator-loading"]')).not.toBeNull();
  });
  it('renders active rows and switches to recovery tab', async () => {
    mockedGet.mockResolvedValue({
      active: [
        {
          runId: 1,
          cardId: 1,
          projectId: 1,
          goal: 'goal',
          state: 'executing',
          reservationId: 2,
          reservationState: 'held',
          ownerCertainty: 'unknown',
          resources: [],
          countedBudget: 4,
          queuePosition: null,
          lastObservedAt: '2026-12-29T08:00:00.000Z',
          stale: false,
          blockingReason: null,
        },
      ],
      waiting: [],
      recovery: [
        {
          runId: 1,
          projectId: 1,
          reservationId: 2,
          operationId: null,
          ownerCertainty: 'unknown',
          reason: 'reservation held with unknown owner',
          budgetCounted: 4,
          recoveryReachable: true,
        },
      ],
      generatedAt: '2026-12-29T08:00:00.000Z',
    });
    render();
    await flush();
    expect(container.querySelector('[data-testid="coordinator-active-1"]')?.textContent).toContain(
      'unknown',
    );
    const tab = container.querySelector(
      '[data-testid="coordinator-tab-recovery"]',
    ) as HTMLButtonElement;
    await act(async () => {
      tab.click();
    });
    expect(
      container.querySelector('[data-testid="coordinator-recovery-row"]')?.textContent,
    ).toContain('recovery reachable');
  });

  it('renders rich active fields (reservation, budget, queue, stale, blocking)', async () => {
    mockedGet.mockResolvedValue({
      active: [
        {
          runId: 2,
          cardId: 1,
          projectId: 1,
          goal: 'g',
          state: 'paused',
          reservationId: 3,
          reservationState: 'held',
          ownerCertainty: 'known-dead',
          resources: ['v'],
          countedBudget: 5,
          queuePosition: 2,
          lastObservedAt: '2026-12-29T08:00:00.000Z',
          stale: true,
          blockingReason: 'waiting on path',
        },
      ],
      waiting: [],
      recovery: [],
      generatedAt: 't',
    });
    render();
    await flush();
    const text = container.querySelector('[data-testid="coordinator-active-2"]')?.textContent ?? '';
    for (const fragment of [
      'reservation 3 held',
      'budget 5',
      'queue 2',
      'stale',
      'blocked: waiting on path',
      'last observed',
    ]) {
      expect(text).toContain(fragment);
    }
  });

  it('renders waiting tab and refresh refetches', async () => {
    mockedGet.mockResolvedValue({
      active: [],
      waiting: [
        {
          ledgerId: 5,
          accountId: 1,
          schedulerId: 'sched-b',
          runId: 9,
          amount: 3,
          queuePosition: 1,
          lastObservedAt: 't',
        },
      ],
      recovery: [],
      generatedAt: 't',
    });
    render();
    await flush();
    const tab = container.querySelector(
      '[data-testid="coordinator-tab-waiting"]',
    ) as HTMLButtonElement;
    await act(async () => {
      tab.click();
    });
    expect(container.querySelector('[data-testid="coordinator-waiting-5"]')?.textContent).toContain(
      'sched-b',
    );
    const refresh = container.querySelector(
      '[data-testid="coordinator-refresh"]',
    ) as HTMLButtonElement;
    await act(async () => {
      refresh.click();
      await Promise.resolve();
    });
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it('renders null fields and a non-Error rejection', async () => {
    mockedGet.mockResolvedValue({
      active: [
        {
          runId: 3,
          cardId: 1,
          projectId: 1,
          goal: 'g',
          state: 'planning',
          reservationId: null,
          reservationState: null,
          ownerCertainty: 'unknown',
          resources: [],
          countedBudget: 0,
          queuePosition: null,
          lastObservedAt: 't',
          stale: false,
          blockingReason: null,
        },
      ],
      waiting: [
        {
          ledgerId: 1,
          accountId: 1,
          schedulerId: 's',
          runId: null,
          amount: 1,
          queuePosition: 1,
          lastObservedAt: 't',
        },
      ],
      recovery: [
        {
          runId: null,
          projectId: null,
          reservationId: null,
          operationId: null,
          ownerCertainty: 'unknown',
          reason: 'r',
          budgetCounted: 0,
          recoveryReachable: false,
        },
      ],
      generatedAt: 't',
    });
    render();
    await flush();
    expect(container.querySelector('[data-testid="coordinator-active-3"]')?.textContent).toContain(
      'reservation none',
    );
    const waitingTab = container.querySelector(
      '[data-testid="coordinator-tab-waiting"]',
    ) as HTMLButtonElement;
    await act(async () => {
      waitingTab.click();
    });
    expect(container.querySelector('[data-testid="coordinator-waiting-1"]')?.textContent).toContain(
      'run none',
    );
    const recoveryTab = container.querySelector(
      '[data-testid="coordinator-tab-recovery"]',
    ) as HTMLButtonElement;
    await act(async () => {
      recoveryTab.click();
    });
    expect(
      container.querySelector('[data-testid="coordinator-recovery-row"]')?.textContent,
    ).toContain('false');
    mockedGet.mockRejectedValue('string failure');
    const refresh = container.querySelector(
      '[data-testid="coordinator-refresh"]',
    ) as HTMLButtonElement;
    await act(async () => {
      refresh.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-error"]')?.textContent).toContain(
      'failed to load',
    );
  });

  it('shows error state', async () => {
    mockedGet.mockRejectedValue(new Error('boom'));
    render();
    await flush();
    expect(container.querySelector('[data-testid="coordinator-error"]')?.textContent).toContain(
      'boom',
    );
  });
});
