/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AttentionPanel } from '../../src/client/AttentionPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ok = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as Response;
let fetchMock: ReturnType<typeof vi.fn>;
const items = [
  {
    requestId: 'approval-1',
    revision: 1,
    priority: 1,
    reason: 'approval',
    projectId: 1,
    cardId: 1,
    runId: 1,
    actionRef: 'approval-1',
    resultRef: null,
    enqueuedAt: '',
    enqueueSeq: 1,
    summary: 'Approve deploy?',
    allowedActions: [],
    blockedReason: null,
    lane: 'Review',
  },
  {
    requestId: 'question-2',
    revision: 1,
    priority: 2,
    reason: 'answer',
    projectId: 2,
    cardId: 2,
    runId: 2,
    actionRef: 'question-2',
    resultRef: 'result-2',
    enqueuedAt: '',
    enqueueSeq: 2,
    summary: 'Which model?',
    allowedActions: [],
    blockedReason: null,
    lane: 'Inbox',
  },
  {
    requestId: 'recovery-3',
    revision: 1,
    priority: 0,
    reason: 'recovery',
    projectId: 1,
    cardId: 3,
    runId: 3,
    actionRef: 'recovery-3',
    resultRef: null,
    enqueuedAt: '',
    enqueueSeq: 3,
    summary: 'Recover run',
    allowedActions: [],
    blockedReason: null,
    lane: 'Active',
  },
];
const body = {
  asOfSeq: 1,
  scope: 'attention' as const,
  viewedRev: 0,
  counts: { pending: 3, unread: 1, cards: 3 },
  items,
  next: null,
};
async function mount(
  onNavigate: ReturnType<typeof vi.fn> = vi.fn(),
): Promise<{ container: HTMLElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: onNavigate as never }));
  });
  return { container, root };
}
function click(el: Element | null): void {
  act(() => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('S11 filters', () => {
  it('filters Decisions, Questions, Unread and Recovery', async () => {
    fetchMock.mockResolvedValue(ok(body));
    const { container, root } = await mount();
    click(container.querySelector('[data-testid="attention-filter-approval"]'));
    expect(container.textContent).toContain('Approve deploy?');
    expect(container.textContent).not.toContain('Which model?');
    click(container.querySelector('[data-testid="attention-filter-answer"]'));
    expect(container.textContent).toContain('Which model?');
    expect(container.textContent).not.toContain('Approve deploy?');
    click(container.querySelector('[data-testid="attention-filter-unread"]'));
    expect(container.textContent).toContain('Which model?');
    expect(container.textContent).not.toContain('Recover run');
    click(container.querySelector('[data-testid="attention-filter-recovery"]'));
    expect(container.textContent).toContain('Recover run');
    expect(container.textContent).not.toContain('Which model?');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

it('Mark viewed removes the item from Unread (keyed by resultRef)', async () => {
  fetchMock.mockResolvedValue(ok(body));
  const { container, root } = await mount();
  click(container.querySelector('[data-testid="attention-filter-unread"]'));
  expect(container.textContent).toContain('Which model?');
  const buttons = [...container.querySelectorAll('button')].filter(
    (b) => b.textContent === 'Mark viewed',
  );
  await act(async () => {
    buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain('Which model?');
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('S11 Next waiting', () => {
  it('offers Next waiting after an explicit navigate and navigates to the next item', async () => {
    fetchMock.mockResolvedValue(ok(body));
    const onNavigate = vi.fn();
    const { container, root } = await mount(onNavigate);
    expect(container.querySelector('[data-testid="attention-next-waiting"]')).toBeNull();
    click(container.querySelector('[data-testid="attention-approval-1"]'));
    const next = container.querySelector('[data-testid="attention-next-waiting"]');
    expect(next).not.toBeNull();
    click(next);
    expect(onNavigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: 'question-2' }),
      expect.anything(),
    );
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('offers Next waiting after Mark viewed', async () => {
    fetchMock.mockResolvedValue(ok(body));
    const { container, root } = await mount();
    const buttons = [...container.querySelectorAll('button')].filter(
      (b) => b.textContent === 'Mark viewed',
    );
    await act(async () => {
      buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="attention-next-waiting"]')).not.toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
