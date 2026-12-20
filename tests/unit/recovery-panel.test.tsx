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
import {
  BoardApiError,
  getRecoveryView,
  type RecoveryViewRecord,
} from '../../src/client/board-api.js';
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
          classification: 'uncertain',
          disposition: 'paused',
          processOwnership: 'unknown',
          safeNextSteps: ['PAUSE: one or more paths are uncertain. Do NOT replay.'],
          blocksConflictingWork: true,
          hasUnresolvedEvidence: true,
          paths: [
            {
              relPath: 'src/a.ts',
              recordedState: 'pending',
              classification: 'uncertain',
              evidence: 'current digest matches neither recorded image',
            },
          ],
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
    expect(container.textContent).toContain('PAUSED — operator resolution required');
    expect(container.textContent).toContain('child-process ownership: unknown');
    expect(container.textContent).toContain('unresolved evidence preserved');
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

  it('ignores a stale response when a newer request resolves first', async () => {
    let resolveFirst!: (view: RecoveryViewRecord) => void;
    let resolveSecond!: (view: RecoveryViewRecord) => void;
    mockedGet
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
      );
    render();
    const button = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      button.click();
    });
    // Newer request resolves first with one operation.
    await act(async () => {
      resolveSecond({
        operations: [
          {
            operationId: 'op-new',
            kind: 'file_apply',
            runId: 9,
            projectId: 7,
            status: 'intent',
            reconciliationStatus: null,
            classification: 'intent-only',
            disposition: 'resumable',
            processOwnership: 'unknown',
            safeNextSteps: [],
            blocksConflictingWork: false,
            hasUnresolvedEvidence: false,
            paths: [],
          },
        ],
        heldReservations: 0,
        pendingApprovals: 0,
        generatedAt: '2026-12-19T20:01:00.000Z',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Generated at 2026-12-19T20:01:00.000Z');
    // Stale first response resolves later and must not overwrite.
    await act(async () => {
      resolveFirst({
        operations: [],
        heldReservations: 0,
        pendingApprovals: 0,
        generatedAt: '2026-12-19T19:00:00.000Z',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Generated at 2026-12-19T20:01:00.000Z');
  });

  it('refetches when refreshSignal changes (event / reconnect)', async () => {
    mockedGet.mockResolvedValue({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    render();
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(1);
    act(() => {
      root.render(createElement(RecoveryPanel, { projectId: 7, refreshSignal: 1 }));
    });
    await flush();
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it('exposes a keyboard-focusable Refresh control (native button)', async () => {
    mockedGet.mockResolvedValue({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    render();
    await flush();
    const button = container.querySelector('button') as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it('opens the run through onSelectRun instead of a dead-end /runs URL', async () => {
    mockedGet.mockResolvedValue({
      operations: [
        {
          operationId: 'op-1',
          kind: 'file_apply',
          runId: 42,
          projectId: 7,
          status: 'started',
          reconciliationStatus: null,
          classification: 'preimage-verified',
          disposition: 'resumable',
          processOwnership: 'absent',
          safeNextSteps: [],
          blocksConflictingWork: false,
          hasUnresolvedEvidence: false,
          paths: [],
        },
      ],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: '2026-12-19T20:00:00.000Z',
    });
    const onSelectRun = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(createElement(RecoveryPanel, { projectId: 7, onSelectRun }));
    });
    await flush();
    expect(container.querySelector('a[href="/runs/42"]')).toBeNull();
    const button = container.querySelector(
      '[data-testid="recovery-open-run"]',
    ) as HTMLButtonElement;
    button.focus();
    expect(document.activeElement).toBe(button);
    await act(async () => {
      button.click();
    });
    expect(onSelectRun).toHaveBeenCalledWith(42);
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
