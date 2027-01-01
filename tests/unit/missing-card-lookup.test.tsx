/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { restoreCard, searchArchive } from '../../src/client/board-api.js';
import { MissingCardLookup } from '../../src/client/MissingCardLookup.js';

vi.mock('../../src/client/board-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/board-api.js')>();
  return { ...actual, searchArchive: vi.fn(), restoreCard: vi.fn() };
});
const mockedSearch = vi.mocked(searchArchive);
const mockedRestore = vi.mocked(restoreCard);
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 10));
  });
}
function click(text: string): void {
  [...container.querySelectorAll('button')].find((b) => b.textContent === text)!.click();
}
function setValue(el: HTMLInputElement, v: string): void {
  const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  s.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const HIT = {
  cardId: 7,
  projectId: 1,
  title: 'Old work',
  details: '',
  area: 'default',
  status: 'done',
  revision: 4,
  archivedAt: '2026-12-15T00:00:00.000Z',
  archiveRevision: 4,
  attemptCount: 1,
  lastActor: 'owner',
  matchedIn: 'title' as const,
  snippet: 'Old work',
  turnSeq: null,
};
const OTHER = { ...HIT, cardId: 99, title: 'Unrelated' };
describe('MissingCardLookup (S12)', () => {
  it('searches server archive scoped to project and only offers exact cardId hit', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [OTHER, HIT], nextCursor: null, total: 2 } });
    const onRestored = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored,
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old work');
    click('Search archive');
    await flush();
    expect(mockedSearch).toHaveBeenCalledWith('Old work', 1, undefined);
    expect(container.textContent).toContain('Old work');
    expect(container.textContent).not.toContain('Unrelated');
    expect(container.querySelector('[data-testid="missing-card-lookup"]')).not.toBeNull();
  });
  it('restores with revision binding + idempotency key and calls onRestored', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    const onRestored = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored,
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    expect(mockedRestore).toHaveBeenCalledTimes(1);
    const [key, id, input] = mockedRestore.mock.calls[0]!;
    expect(typeof key).toBe('string');
    expect(id).toBe(7);
    expect(input).toEqual({ expectedRevision: 4, archiveRevision: 4, proposedArea: 'default' });
    expect(onRestored).toHaveBeenCalledWith(7, 1);
  });
  it('failed restore keeps lookup and shows error (no auto-apply / no onRestored)', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedRestore.mockRejectedValue(new Error('Stale revision'));
    const onRestored = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored,
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    expect(container.textContent).toContain('Stale revision');
    expect(container.textContent).toContain('Search again');
    expect(onRestored).not.toHaveBeenCalled();
  });
  it('guards double-restore while restoring and handles non-Error restore failure', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    let resolveRestore!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedRestore.mockReturnValue(
      new Promise((res) => {
        resolveRestore = res;
      }),
    );
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    // Button is now disabled while restoring; a second activation is a no-op.
    const restoreBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Restoring…',
    )!;
    expect(restoreBtn.disabled).toBe(true);
    await act(async () => {
      restoreBtn.click();
    });
    await flush();
    expect(mockedRestore).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRestore({ restored: {}, duplicate: false });
    });
    mockedRestore.mockRejectedValue('boom');
    // Re-search to re-enable, then fail with a non-Error rejection.
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    expect(container.textContent).toContain('Restore failed');
  });
  it('handles non-Error search rejection', async () => {
    mockedSearch.mockRejectedValue('down');
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    expect(container.textContent).toContain('Archive lookup failed');
  });
  it('ignores a restore superseded by a newer search', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    let rejectRestore!: (e: Error) => void;
    mockedRestore.mockReturnValue(
      new Promise((_, rej) => {
        rejectRestore = rej;
      }),
    );
    const onRestored = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored,
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    // A newer search supersedes the in-flight restore.
    click('Search archive');
    await flush();
    await act(async () => {
      rejectRestore(new Error('Stale revision'));
    });
    await flush();
    expect(container.textContent).toContain('Old work');
    expect(container.textContent).not.toContain('Search again');
    expect(onRestored).not.toHaveBeenCalled();
  });
  it('does not call onRestored when unmounted mid-restore', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    let resolveRestore!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedRestore.mockReturnValue(
      new Promise((res) => {
        resolveRestore = res;
      }),
    );
    const onRestored = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored,
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    act(() => root.unmount());
    await act(async () => {
      resolveRestore({ restored: {}, duplicate: false });
    });
    expect(onRestored).not.toHaveBeenCalled();
  });
  it('disables search while a restore is in flight', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    let resolveRestore!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedRestore.mockReturnValue(
      new Promise((res) => {
        resolveRestore = res;
      }),
    );
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    const searchBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Search archive',
    )!;
    expect(searchBtn.disabled).toBe(true);
    await act(async () => {
      resolveRestore({ restored: {}, duplicate: false });
    });
    await flush();
  });
  it('follows pagination to a second-page hit', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [OTHER], nextCursor: 'c1', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 2 } });
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    expect(mockedSearch).toHaveBeenNthCalledWith(2, 'Old', 1, 'c1');
    expect(container.textContent).toContain('Old work');
  });
  it('ignores a superseded deferred search', async () => {
    let resolveFirst!: (v: {
      search: { hits: (typeof HIT)[]; nextCursor: string | null; total: number };
    }) => void;
    mockedSearch
      .mockReturnValueOnce(
        new Promise((res) => {
          resolveFirst = res;
        }),
      )
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'First');
    click('Search archive');
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    expect(container.textContent).toContain('Old work');
    await act(async () => {
      resolveFirst({ search: { hits: [OTHER], nextCursor: null, total: 1 } });
    });
    await flush();
    expect(container.textContent).toContain('Old work');
    expect(container.textContent).not.toContain('Unrelated');
  });
  it('conflict on restore invalidates hit (one mutation, no stale retry)', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedRestore.mockRejectedValue(new Error('Stale revision'));
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    click('Restore');
    await flush();
    expect(mockedRestore).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Stale revision');
    expect(container.textContent).toContain('Search again');
    expect(container.querySelectorAll('button')).not.toContainEqual(
      expect.objectContaining({ textContent: 'Restore' }),
    );
  });
  it('rejects empty query and reports search failure, dismiss works', async () => {
    const onDismiss = vi.fn();
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss,
        }),
      );
    });
    click('Search archive');
    await flush();
    expect(container.textContent).toContain('Enter a title');
    expect(mockedSearch).not.toHaveBeenCalled();
    mockedSearch.mockRejectedValue(new Error('Network down'));
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    expect(container.textContent).toContain('Network down');
    click('Dismiss');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
  it('shows no-archive-match when server returns only other cards', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [OTHER], nextCursor: null, total: 1 } });
    await act(async () => {
      root.render(
        createElement(MissingCardLookup, {
          cardId: 7,
          projectId: 1,
          onRestored: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    setValue(container.querySelector('input')!, 'Old');
    click('Search archive');
    await flush();
    expect(container.textContent).toContain('not in the archive');
  });
});
