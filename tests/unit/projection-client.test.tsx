/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fetchAttention, fetchDesk, searchAttention } from '../../src/client/projection-api.js';
import { AttentionPanel } from '../../src/client/AttentionPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ok = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as Response;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('projection client api', () => {
  it('builds query URLs and posts guarded search body', async () => {
    fetchMock.mockResolvedValue(ok({ items: [], next: null, asOfSeq: 1 }));
    await fetchDesk(7, { area: 'core', limit: 10, pageToken: 't' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/desk?projectId=7&area=core&pageToken=t&limit=10',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    await fetchAttention();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/attention', expect.anything());
    await fetchDesk(7, { assignee: 'w', state: 'waiting' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/desk?projectId=7&assignee=w&state=waiting',
      expect.anything(),
    );
    await fetchAttention({ projectId: 7, reason: 'answer', pageToken: 'p', limit: 5 });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/attention?projectId=7&reason=answer&pageToken=p&limit=5',
      expect.anything(),
    );
    await searchAttention('secret', { projectId: 7 });
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe('/api/v1/attention/search');
    expect(JSON.parse(String(init.body))).toEqual({ q: 'secret', projectId: 7 });
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) } as Response);
    await expect(fetchDesk(1)).rejects.toThrow('unauthorized');
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as Response);
    await expect(fetchAttention()).rejects.toThrow('API returned 500');
  });
  it('renders attention and navigates by stable identity', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(
      ok({
        asOfSeq: 3,
        counts: { pending: 1, unread: 0, cards: 1 },
        items: [
          {
            requestId: 'question-9',
            reason: 'answer',
            summary: 'Pick one?',
            cardId: 42,
            runId: 11,
          },
        ],
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const onNavigate = vi.fn();
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate }));
    });
    expect(container.textContent).toContain('Pick one?');
    const button = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Pick one?'),
    )!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 42 }),
      expect.objectContaining({ projectId: null }),
    );
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
  it('renders empty state and ignores stale snapshots', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 5,
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValue(
        ok({
          asOfSeq: 5,
          items: [{ requestId: 'q2', reason: 'answer', summary: 'Second?', cardId: 2, runId: 2 }],
        }),
      );
    const c1 = document.createElement('div');
    document.body.appendChild(c1);
    const r1: Root = createRoot(c1);
    await act(async () => {
      r1.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    // Equal-watermark polls preserve already-loaded pages; only a strictly
    // newer snapshot replaces the list.
    expect(c1.textContent).toContain('First?');
    expect(c1.textContent).not.toContain('Second?');
    await act(async () => {
      r1.unmount();
    });
    c1.remove();
    fetchMock.mockResolvedValueOnce(
      ok({ asOfSeq: 5, counts: { pending: 0, unread: 0, cards: 0 }, items: [] }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    expect(container.textContent).toContain('No pending attention.');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
  it('shows error state when fetch fails', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new Error('down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    expect(container.textContent).toContain('Attention unavailable');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention panel paging and error preservation', () => {
  it('loads next page, dedupes, and preserves confirmed data on poll error', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'One?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: null,
          items: [
            { requestId: 'q1', reason: 'answer', summary: 'One?', cardId: 1, runId: 1 },
            { requestId: 'q2', reason: 'answer', summary: 'Two?', cardId: 2, runId: 2 },
          ],
        }),
      )
      .mockRejectedValue(new Error('down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    expect(container.textContent).toContain('Load more');
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('Two?');
    expect(container.querySelectorAll('li').length).toBe(2);
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('Two?'); // preserved on error
    expect(container.textContent).toContain('decisions suspended');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
  it('keeps error state with no confirmed data', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new Error('down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    expect(container.textContent).toContain('Attention unavailable');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention panel load-more error', () => {
  it('preserves items when load-more fails', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'One?', cardId: 1, runId: 1 }],
        }),
      )
      .mockRejectedValue(new Error('down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('One?');
    expect(container.textContent).toContain('decisions suspended');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention panel stale snapshot', () => {
  it('ignores an older snapshot after a newer one', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 5,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: null,
          items: [{ requestId: 'q1', reason: 'answer', summary: 'New?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValue(
        ok({
          asOfSeq: 4,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: null,
          items: [{ requestId: 'q9', reason: 'answer', summary: 'Old?', cardId: 9, runId: 9 }],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('New?');
    expect(container.textContent).not.toContain('Old?');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention panel origin capture', () => {
  it('passes the supplied origin through on navigate', async () => {
    fetchMock.mockResolvedValue(
      ok({
        asOfSeq: 1,
        counts: { pending: 1, unread: 0, cards: 1 },
        next: null,
        items: [
          {
            requestId: 'q1',
            reason: 'answer',
            summary: 'Origin?',
            cardId: 2,
            runId: 3,
            projectId: 7,
            revision: 4,
          },
        ],
      }),
    );
    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttentionPanel, {
          onNavigate,
          originProvider: () => ({
            projectId: 7,
            view: 'card',
            cardId: 9,
            runId: 8,
            focusTestId: 'board-heading',
          }),
        }),
      );
    });
    const btn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Origin?'),
    )!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ cardId: 2, runId: 3 }), {
      projectId: 7,
      view: 'card',
      cardId: 9,
      runId: 8,
      focusTestId: 'board-heading',
    });
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention mark viewed', () => {
  it('marks a review result viewed and refreshes counts', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 0,
          counts: { pending: 1, unread: 1, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(ok({ ok: true }))
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 1,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const btn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Mark viewed'),
    )!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('unread 0');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention mark viewed stale snapshot', () => {
  it('ignores a Mark viewed refresh from a different watermark', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 0,
          counts: { pending: 1, unread: 1, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(ok({ ok: true }))
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 2,
          viewedRev: 1,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const btn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Mark viewed'),
    )!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('unread 1');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention loadMore guards', () => {
  it('replaces the snapshot when a continuation belongs to a different watermark', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 10,
          viewedRev: 0,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 9,
          viewedRev: 0,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't3',
          items: [{ requestId: 'qX', reason: 'answer', summary: 'Stale?', cardId: 9, runId: 9 }],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more attention'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Late lower-sequence continuation: confirmed page at 10 survives.
    expect(container.textContent).not.toContain('Stale?');
    expect(container.textContent).toContain('First?');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention mark viewed error', () => {
  it('keeps confirmed data and suspends decisions when marking fails', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 0,
          counts: { pending: 1, unread: 1, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const btn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Mark viewed'),
    )!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('review pending');
    expect(container.textContent).toContain('decisions suspended');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention loadMore dedupe', () => {
  it('does not append duplicate requestIds', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 0,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 1,
          viewedRev: 0,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't3',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more attention'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent.match(/First\?/g)).toHaveLength(1);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention poll accepts receipt-only changes', () => {
  it('refreshes unread counts when only viewedRev changes at the same watermark', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 5,
          viewedRev: 0,
          counts: { pending: 1, unread: 1, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      )
      .mockResolvedValue(
        ok({
          asOfSeq: 5,
          viewedRev: 1,
          counts: { pending: 1, unread: 0, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
            },
          ],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('unread 0');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention poll failure', () => {
  it('shows the unavailable error but keeps last confirmed data on a failed poll', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 5,
          viewedRev: 0,
          counts: { pending: 1, unread: 1, cards: 1 },
          next: null,
          items: [
            {
              requestId: 'review-1-2',
              reason: 'review',
              summary: 'review pending',
              cardId: 1,
              runId: 1,
              revision: 2,
              resultRef: 'run-1-2',
              cycleCap: true,
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('network down'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('review pending');
    expect(container.textContent).toContain('Attention unavailable');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('equal success after a failed poll clears the error without reinstalling rows', async () => {
    vi.useFakeTimers();
    const snapshot = {
      asOfSeq: 5,
      viewedRev: 0,
      counts: { pending: 1, unread: 1, cards: 1 },
      next: null,
      items: [
        {
          requestId: 'review-1-2',
          reason: 'review',
          summary: 'review pending',
          cardId: 1,
          runId: 1,
          revision: 2,
          resultRef: 'run-1-2',
        },
      ],
    };
    fetchMock
      .mockResolvedValueOnce(ok(snapshot))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(ok(snapshot));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('Attention unavailable');
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).not.toContain('Attention unavailable');
    expect(container.textContent).toContain('Last checked');
    expect(container.querySelector('[data-testid="attention-reconnected"]')).not.toBeNull();
    expect(container.textContent).toContain('review pending');
    expect((container.querySelector('button') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
it('installs a newer snapshot after a failed poll and announces the change', async () => {
  vi.useFakeTimers();
  const first = {
    asOfSeq: 5,
    viewedRev: 0,
    counts: { pending: 1, unread: 1, cards: 1 },
    next: null,
    items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
  };
  const second = {
    asOfSeq: 6,
    viewedRev: 0,
    counts: { pending: 2, unread: 1, cards: 1 },
    next: null,
    items: [
      { requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 },
      { requestId: 'q2', reason: 'answer', summary: 'Second?', cardId: 2, runId: 2 },
    ],
  };
  fetchMock
    .mockResolvedValueOnce(ok(first))
    .mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce(ok(second));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.textContent).toContain('Attention unavailable');
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.textContent).not.toContain('Attention unavailable');
  expect(container.textContent).toContain('Second?');
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 2',
  );
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it('announces the net pending change once on recovery from 5 to 3', async () => {
  vi.useFakeTimers();
  const first = {
    asOfSeq: 5,
    viewedRev: 0,
    counts: { pending: 5, unread: 1, cards: 5 },
    next: null,
    items: [],
  };
  const second = {
    asOfSeq: 6,
    viewedRev: 0,
    counts: { pending: 3, unread: 1, cards: 3 },
    next: null,
    items: [],
  };
  fetchMock
    .mockResolvedValueOnce(ok(first))
    .mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce(ok(second))
    .mockResolvedValueOnce(ok(second));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.textContent).toContain('Attention unavailable');
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 3 (was 5)',
  );
  // Repeated healthy poll: the recovery notice is cleared (silence).
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')).toBeNull();
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it('announces each successive equal recovery, not only the first', async () => {
  vi.useFakeTimers();
  const snap = {
    asOfSeq: 5,
    viewedRev: 0,
    counts: { pending: 3, unread: 1, cards: 3 },
    next: null,
    items: [],
  };
  fetchMock
    .mockResolvedValueOnce(ok(snap))
    .mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce(ok(snap))
    .mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce(ok(snap))
    .mockResolvedValueOnce(ok(snap));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.textContent).toContain('Attention unavailable');
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 3',
  );
  // Second outage, same counts: a fresh announcement must appear.
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.textContent).toContain('Attention unavailable');
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelectorAll('[data-testid="attention-reconnected"]').length).toBe(1);
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 3 (was 3)',
  );
  // Healthy repeat: silence.
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')).toBeNull();
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it('announces a changed count after a failed Mark viewed', async () => {
  vi.useFakeTimers();
  const item = {
    requestId: 'r1',
    revision: 1,
    priority: 1,
    reason: 'awaiting_answer',
    projectId: 1,
    cardId: 11,
    runId: 7,
    actionRef: 'question-3',
    resultRef: 'result-1',
    enqueuedAt: '2026-06-01T12:00:00.000Z',
    enqueueSeq: 1,
    summary: 'Need answer?',
    allowedActions: ['open'],
    blockedReason: null,
  };
  const snap = (pending: number, items: unknown[]): Record<string, unknown> => ({
    asOfSeq: 5,
    viewedRev: 0,
    counts: { pending, unread: pending, cards: 1 },
    next: null,
    items,
  });
  fetchMock
    .mockResolvedValueOnce(ok(snap(3, [item]))) // initial
    .mockRejectedValueOnce(new Error('network down')) // poll fails
    .mockResolvedValueOnce(ok(snap(3, [item]))) // recovery, equal
    .mockRejectedValueOnce(new Error('viewed failed')) // Mark viewed POST fails
    .mockResolvedValueOnce(ok(snap(2, [item]))); // next poll: pending changed
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 3',
  );
  const viewedBtn = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'Mark viewed',
  )!;
  await act(async () => {
    viewedBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(container.textContent).toContain('Attention unavailable');
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toContain(
    'pending 2 (was 3)',
  );
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it('announces recovery without a previous count when the first poll failed', async () => {
  vi.useFakeTimers();
  fetchMock.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(
    ok({
      asOfSeq: 1,
      viewedRev: 0,
      counts: { pending: 2, unread: 0, cards: 1 },
      next: null,
      items: [],
    }),
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
  });
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(container.querySelector('[data-testid="attention-reconnected"]')?.textContent).toBe(
    'Reconnected — pending 2',
  );
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('attention loadMore viewedRev', () => {
  it('replaces on a viewedRev mismatch instead of appending', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 10,
          viewedRev: 0,
          counts: { pending: 2, unread: 1, cards: 1 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 10,
          viewedRev: 1,
          counts: { pending: 2, unread: 0, cards: 1 },
          next: null,
          items: [{ requestId: 'q2', reason: 'answer', summary: 'Second?', cardId: 2, runId: 2 }],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more attention'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('Second?');
    expect(container.textContent).not.toContain('First?');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe('attention loadMore restart', () => {
  it('replaces the list on an empty restarted first page', async () => {
    fetchMock
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 10,
          viewedRev: 0,
          counts: { pending: 2, unread: 0, cards: 2 },
          next: 't2',
          items: [{ requestId: 'q1', reason: 'answer', summary: 'First?', cardId: 1, runId: 1 }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          asOfSeq: 10,
          viewedRev: 0,
          counts: { pending: 0, unread: 0, cards: 0 },
          next: null,
          items: [],
        }),
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(createElement(AttentionPanel, { onNavigate: vi.fn() }));
    });
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more attention'),
    )!;
    await act(async () => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('No pending attention');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
