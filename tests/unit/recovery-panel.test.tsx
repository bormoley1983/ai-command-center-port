/**
 * F6-5 — recovery panel component tests (jsdom).
 *
 * The panel is read-only: it shows operations with per-path evidence,
 * held reservations and pending approvals, announces errors, and
 * offers only a Refresh button — never a force-success/overwrite
 * action.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BoardApiError, getRecoveryView } from '../../src/client/board-api.js';
import { RecoveryPanel } from '../../src/client/RecoveryPanel.js';

vi.mock('../../src/client/board-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/board-api.js')>();
  return { ...actual, getRecoveryView: vi.fn() };
});

const mockedGet = vi.mocked(getRecoveryView);
let container: HTMLDivElement;
let root: Root;

function render(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(createElement(RecoveryPanel, { projectId: 7 }));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RecoveryPanel', () => {
  it('renders operations with per-path evidence and counts', async () => {
    mockedGet.mockResolvedValue({
      operations: [
        {
          operationId: 'op-1',
          kind: 'file_apply',
          runId: 3,
          projectId: 7,
          status: 'started',
          reconciliationStatus: 'uncertain',
          paths: [{ relPath: 'src/a.ts', recordedState: 'pending' }],
        },
      ],
      heldReservations: 1,
      pendingApprovals: 2,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    render();
    await flush();
    expect(container.textContent).toContain('1 held reservation(s), 2 pending approval(s)');
    expect(container.textContent).toContain('uncertain');
    expect(container.textContent).toContain('src/a.ts: pending');
    expect(container.textContent).not.toContain('Force');
  });

  it('shows an empty state when nothing needs attention', async () => {
    mockedGet.mockResolvedValue({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    render();
    await flush();
    expect(container.textContent).toContain(
      'No in-flight or reconciled operations need attention.',
    );
  });

  it('announces load failures without offering mutating actions', async () => {
    mockedGet.mockRejectedValue(new BoardApiError(0, 'unreachable', 'down', undefined, true));
    render();
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unreachable');
    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Refresh recovery status']);
  });

  it('refetches when Refresh is activated', async () => {
    mockedGet.mockResolvedValue({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    render();
    await flush();
    const button = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      button.click();
    });
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });
});
