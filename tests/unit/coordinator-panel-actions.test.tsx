/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  getActiveRuns,
  stopRunAction,
  recheckRunAction,
  removeQueueItemsAction,
  clearQueueAction,
} from '../../src/client/operations-api.js';
import { CoordinatorPanel } from '../../src/client/CoordinatorPanel.js';
vi.mock('../../src/client/operations-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/operations-api.js')>();
  return {
    ...actual,
    getActiveRuns: vi.fn(),
    stopRunAction: vi.fn(),
    recheckRunAction: vi.fn(),
    removeQueueItemsAction: vi.fn(),
    clearQueueAction: vi.fn(),
  };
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
beforeEach(() => {
  vi.clearAllMocks();
  mockedGet.mockResolvedValue({
    active: [
      {
        runId: 1,
        cardId: 1,
        projectId: 1,
        goal: 'g',
        state: 'executing',
        reservationId: 2,
        reservationState: 'held',
        ownerCertainty: 'known-alive',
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
        ledgerId: 5,
        accountId: 1,
        schedulerId: 's',
        runId: 1,
        amount: 1,
        queuePosition: 1,
        lastObservedAt: 't',
      },
    ],
    recovery: [],
    generatedAt: 't',
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
describe('CoordinatorPanel actions', () => {
  it('stop, recheck, remove and clear announce outcomes', async () => {
    vi.mocked(stopRunAction).mockResolvedValue({
      outcome: 'stopping',
      runId: 1,
      reservationId: 2,
      ownerPid: 3,
    });
    vi.mocked(recheckRunAction).mockResolvedValue({
      outcome: 'terminated',
      runId: 1,
      reservationId: 2,
      ownerPid: 3,
    });
    vi.mocked(removeQueueItemsAction).mockResolvedValue({
      items: [{ ledgerId: 5, outcome: 'removed' }],
      removedCount: 1,
    });
    vi.mocked(clearQueueAction).mockResolvedValue({ items: [], removedCount: 0 });
    render();
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="coordinator-stop-1"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-outcome"]')?.textContent).toContain(
      'Stop: stopping',
    );
    await act(async () => {
      (
        container.querySelector('[data-testid="coordinator-recheck-1"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-outcome"]')?.textContent).toContain(
      'Recheck: terminated',
    );
    const tab = container.querySelector(
      '[data-testid="coordinator-tab-waiting"]',
    ) as HTMLButtonElement;
    await act(async () => {
      tab.click();
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="coordinator-remove-5"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-outcome"]')?.textContent).toContain(
      'Remove: removed 1',
    );
    await act(async () => {
      (
        container.querySelector('[data-testid="coordinator-clear-queue"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-outcome"]')?.textContent).toContain(
      'Clear queue: removed 0',
    );
  });
  it('action failure is announced and does not crash', async () => {
    vi.mocked(stopRunAction).mockRejectedValue(new Error('409 stale'));
    render();
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="coordinator-stop-1"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="coordinator-outcome"]')?.textContent).toContain(
      'Stop failed',
    );
  });
});
