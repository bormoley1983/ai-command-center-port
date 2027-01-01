/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  archiveCard,
  getArchiveSettings,
  getCard,
  previewArchive,
  previewRetentionSurfaces,
  searchArchive,
  restoreCard,
  updateArchiveSettings,
} from '../../src/client/board-api.js';
import { ArchivePanel } from '../../src/client/ArchivePanel.js';

vi.mock('../../src/client/board-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/board-api.js')>();
  return {
    ...actual,
    getArchiveSettings: vi.fn(),
    updateArchiveSettings: vi.fn(),
    previewArchive: vi.fn(),
    previewRetentionSurfaces: vi.fn(),
    archiveCard: vi.fn(),
    searchArchive: vi.fn(),
    restoreCard: vi.fn(),
    getCard: vi.fn(),
  };
});

const mockedSettings = vi.mocked(getArchiveSettings);
const mockedUpdate = vi.mocked(updateArchiveSettings);
const mockedPreview = vi.mocked(previewArchive);
const mockedSurfaces = vi.mocked(previewRetentionSurfaces);
const mockedArchive = vi.mocked(archiveCard);
const mockedSearch = vi.mocked(searchArchive);
const mockedRestore = vi.mocked(restoreCard);
const mockedGetCard = vi.mocked(getCard);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mockedSettings.mockResolvedValue({
    settings: { projectId: 1, autoArchiveEnabled: false, autoAfterDays: 30, revision: 1 },
  });
  mockedSurfaces.mockResolvedValue({ preview: { held: [] } } as never);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

function setInput(selector: string, value: string): void {
  const input = container.querySelector(selector) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 10));
  });
}
function clickByText(text: string): void {
  [...container.querySelectorAll('button')].find((b) => b.textContent === text)!.click();
}
const HIT = {
  cardId: 7,
  projectId: 1,
  title: 'Old',
  details: '',
  area: 'default',
  status: 'done',
  revision: 4,
  archivedAt: '2026-12-15T00:00:00.000Z',
  archiveRevision: 4,
  attemptCount: 1,
  lastActor: 'owner',
  matchedIn: 'conversation' as const,
  snippet: 'zebra-42',
  turnSeq: 2,
};

describe('ArchivePanel', () => {
  it('searches, pages, opens detail and restores with proposed area', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'cur-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [], nextCursor: null, total: 2 } });
    mockedGetCard.mockResolvedValue({
      card: HIT,
      attempts: [{ id: 9, cardId: 7, status: 'succeeded' }],
    } as never);
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    setInput('input', 'zebra-42');
    await act(async () => clickByText('Search archive'));
    expect(container.textContent).toContain('zebra-42');
    await act(async () => clickByText('Open'));
    expect(container.textContent).toContain('Attempt 9');
    await act(async () => clickByText('Restore'));
    expect(mockedRestore).toHaveBeenCalledWith(expect.any(String), 7, {
      expectedRevision: 4,
      archiveRevision: 4,
      proposedArea: 'default',
    });
  });

  it('manually archives, toggles settings and previews', async () => {
    mockedArchive.mockResolvedValue({ archived: {}, duplicate: false });
    mockedUpdate.mockResolvedValue({
      settings: { projectId: 1, autoArchiveEnabled: true, autoAfterDays: 30, revision: 2 },
      duplicate: false,
    });
    mockedPreview.mockResolvedValue({
      preview: {
        projectId: 1,
        days: 30,
        items: [
          { cardId: 1, title: 't', updatedAt: '2026-11-01T00:00:00.000Z', reason: 'done and old' },
        ],
      },
    });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const inputs = container.querySelectorAll('input');
    setInput('input', '12');
    (
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set as (
        v: string,
      ) => void
    ).call(inputs[1], '3');
    inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
    await act(async () => clickByText('Archive card'));
    expect(mockedArchive).toHaveBeenCalledWith(expect.any(String), 12, 3);
    await act(async () => clickByText('Enable auto-archive'));
    expect(mockedUpdate).toHaveBeenCalledWith(
      expect.any(String),
      1,
      expect.objectContaining({ autoArchiveEnabled: true }),
    );
    await act(async () => clickByText('Preview auto-archive'));
    expect(container.textContent).toContain('1 eligible for auto-archive');
  });

  it('shows search and restore errors', async () => {
    mockedSearch.mockRejectedValue(new Error('search exploded'));
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await flush();
    expect(container.textContent).toContain('search exploded');
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedRestore.mockRejectedValue(new Error('restore exploded'));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await flush();
    expect(container.textContent).toContain('restore exploded');
  });

  it('falls back to generic messages for non-Error rejections', async () => {
    mockedSearch.mockRejectedValue('boom');
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    expect(container.textContent).toContain('Archive search failed');
  });
});

describe('ArchivePanel paging and validation', () => {
  it('pages forward and back and rejects a non-numeric manual archive', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'cur-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [], nextCursor: null, total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'cur-2', total: 2 } });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await flush();
    await act(async () => clickByText('Next page'));
    await flush();
    await act(async () => clickByText('Previous page'));
    await flush();
    expect(mockedSearch).toHaveBeenCalledTimes(3);
    await act(async () => clickByText('Archive card'));
    await flush();
    expect(container.textContent).toContain('Enter a card id');
  });
});

describe('ArchivePanel settings and detail failures', () => {
  it('surfaces toggle, preview and detail failures', async () => {
    mockedUpdate.mockRejectedValue(new Error('toggle exploded'));
    mockedPreview.mockRejectedValue(new Error('preview exploded'));
    mockedGetCard.mockRejectedValue(new Error('detail exploded'));
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Enable auto-archive'));
    await flush();
    expect(container.textContent).toContain('toggle exploded');
    await act(async () => clickByText('Preview auto-archive'));
    await flush();
    expect(container.textContent).toContain('preview exploded');
    await act(async () => clickByText('Search archive'));
    await flush();
    await act(async () => clickByText('Open'));
    await flush();
    expect(container.textContent).toContain('Attempts: 0');
  });
});

describe('ArchivePanel manual archive failure', () => {
  it('shows manual archive errors and non-Error settings failures', async () => {
    mockedArchive.mockRejectedValue(new Error('archive exploded'));
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const inputs = container.querySelectorAll('input');
    const set = (el: HTMLInputElement, v: string): void => {
      (
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set as (
          v: string,
        ) => void
      ).call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(inputs[0], '5');
    set(inputs[1], '2');
    await act(async () => clickByText('Archive card'));
    await flush();
    expect(container.textContent).toContain('archive exploded');
    mockedUpdate.mockRejectedValue('nope');
    await act(async () => clickByText('Enable auto-archive'));
    await flush();
    expect(container.textContent).toContain('Settings update failed');
  });
});

describe('ArchivePanel rendering branches', () => {
  it('renders null days, null turnSeq, types into search and proposed-area inputs, disables auto-archive', async () => {
    mockedSettings.mockResolvedValue({
      settings: { projectId: 1, autoArchiveEnabled: false, autoAfterDays: null, revision: 3 },
    });
    mockedUpdate.mockResolvedValue({
      settings: { projectId: 1, autoArchiveEnabled: true, autoAfterDays: 30, revision: 4 },
      duplicate: false,
    });
    mockedSearch.mockResolvedValue({
      search: { hits: [{ ...HIT, turnSeq: null }], nextCursor: null, total: 1 },
    });
    mockedGetCard.mockResolvedValue({ card: HIT as never, attempts: [] });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Enable auto-archive'));
    await flush();
    expect(mockedUpdate).toHaveBeenCalledWith(expect.any(String), 1, {
      autoArchiveEnabled: true,
      autoAfterDays: 30,
      expectedRevision: 3,
    });
    const searchInput = container.querySelectorAll('input')[2]!;
    const set = (el: HTMLInputElement, v: string): void => {
      (
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set as (
          v: string,
        ) => void
      ).call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(searchInput, 'hello');
    await act(async () => clickByText('Search archive'));
    await flush();
    await act(async () => clickByText('Open'));
    await flush();
    const areaInput = container.querySelectorAll('input')[3]!;
    set(areaInput, 'triage');
    await act(async () => clickByText('Disable auto-archive'));
    await flush();
  });

  it('survives a settings load rejection', async () => {
    mockedSettings.mockRejectedValue(new Error('settings down'));
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await flush();
    expect(container.textContent).toContain('Archive');
  });
});

describe('ArchivePanel restore non-Error', () => {
  it('shows generic restore failure', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT as never, attempts: [] });
    mockedRestore.mockRejectedValue('weird');
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await flush();
    await act(async () => clickByText('Open'));
    await flush();
    await act(async () => clickByText('Restore'));
    await flush();
    expect(container.textContent).toContain('Restore failed');
  });
});

describe('ArchivePanel non-Error manual and preview', () => {
  it('shows generic manual and preview failures', async () => {
    mockedArchive.mockRejectedValue(42);
    mockedPreview.mockRejectedValue(42);
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const inputs = container.querySelectorAll('input');
    const set = (el: HTMLInputElement, v: string): void => {
      (
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set as (
          v: string,
        ) => void
      ).call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(inputs[0], '5');
    set(inputs[1], '2');
    await act(async () => clickByText('Archive card'));
    await flush();
    expect(container.textContent).toContain('Archive failed');
    await act(async () => clickByText('Preview auto-archive'));
    await flush();
    expect(container.textContent).toContain('Preview failed');
  });
});

describe('ArchivePanel S16 return-to-result and hold route', () => {
  it('returns to the same result page after restore, re-running the current page search and moving focus to results', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'cur-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 1 } })
      .mockResolvedValueOnce({ search: { hits: [], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    setInput('[data-testid="archive-search-input"]', 'zebra-42');
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Next page'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await flush();
    // Same page (cursor cur-2) re-queried after restore, not reset to page 1.
    expect(mockedSearch).toHaveBeenLastCalledWith('zebra-42', 1, 'cur-2');
    expect(
      container.querySelector('[data-testid="archive-results"]')?.contains(document.activeElement),
    ).toBe(true);
  });

  it('explains a retention hold on restore and routes to the hold instead of a generic error', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockRejectedValue(
      new Error('Project 1 has an active retention hold; restore is blocked.'),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await flush();
    expect(container.textContent).toContain('retention hold');
    const link = container.querySelector(
      '[data-testid="archive-hold-link"]',
    ) as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toContain('retention');
    expect(link?.textContent).toMatch(/hold/i);
  });
});

describe('ArchivePanel S16 remediation', () => {
  it('restore refresh uses the submitted query/cursor pair, not an unsubmitted draft edit', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'cur-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 2 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    setInput('[data-testid="archive-search-input"]', 'zebra-42');
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Next page'));
    await act(async () => clickByText('Open'));
    setInput('[data-testid="archive-search-input"]', 'unsubmitted-draft');
    await act(async () => clickByText('Restore'));
    await flush();
    expect(mockedSearch).toHaveBeenLastCalledWith('zebra-42', 1, 'cur-2');
  });

  it('hold notice names the held surface and clears on a fresh search', async () => {
    mockedSurfaces.mockResolvedValue({
      preview: { projectId: 1, held: ['conversation_entries'], affected: {}, excluded: [] },
    });
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockRejectedValue(
      new Error('Project 1 has an active retention hold; restore is blocked.'),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(container.textContent).toContain('conversation_entries');
    await act(async () => clickByText('Search archive'));
    await flush();
    expect(container.querySelector('[data-testid="archive-hold-notice"]')).toBeNull();
  });
});

describe('ArchivePanel S16 remediation edge cases', () => {
  it('removes the restored hit when the result-page refresh fails after restore', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 1 } })
      .mockRejectedValueOnce(new Error('refresh exploded'));
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await flush();
    expect(container.textContent).toContain('Restored, but refreshing the result page failed');
    expect(container.querySelector('button')?.textContent).not.toBe('Open');
  });

  it('keeps the hold notice when the surfaces preview fails and the link is clicked', async () => {
    mockedSurfaces.mockRejectedValue(new Error('surfaces down'));
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockRejectedValue(
      new Error('Project 1 has an active retention hold; restore is blocked.'),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    await act(async () => clickByText('Restore'));
    await flush();
    expect(container.textContent).toContain('This record is protected');
    (container.querySelector('[data-testid="archive-hold-link"]') as HTMLAnchorElement).click();
  });
});

describe('ArchivePanel S16 second remediation', () => {
  it('resets the page stack for a fresh search and Previous uses the new query pair', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'a-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'b-2', total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 2 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'b-2', total: 2 } });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    setInput('[data-testid="archive-search-input"]', 'query-a');
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Next page'));
    setInput('[data-testid="archive-search-input"]', 'query-b');
    await act(async () => clickByText('Search archive'));
    // Fresh search committed: Previous must be disabled (no A pages in stack).
    expect(
      (
        [...container.querySelectorAll('button')].find(
          (b) => b.textContent === 'Previous page',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () => clickByText('Next page'));
    await act(async () => clickByText('Previous page'));
    await flush();
    expect(mockedSearch).toHaveBeenLastCalledWith('query-b', 1, undefined);
  });

  it('a late restore rejection after opening another hit does not attach error or hold notice', async () => {
    let rejectRestore!: (e: Error) => void;
    mockedSearch.mockResolvedValue({
      search: { hits: [HIT, { ...HIT, cardId: 8, title: 'Other' }], nextCursor: null, total: 2 },
    });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise((_, rej) => {
          rejectRestore = rej;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    const openButtons = [...container.querySelectorAll('button')].filter(
      (b) => b.textContent === 'Open',
    );
    await act(async () => openButtons[0].click());
    const restorePromise = act(async () => clickByText('Restore'));
    await act(async () => openButtons[1].click());
    await act(async () => {
      rejectRestore(new Error('Project 1 has an active retention hold; restore is blocked.'));
    });
    await restorePromise;
    await flush();
    expect(container.querySelector('[data-testid="archive-hold-notice"]')).toBeNull();
    expect(container.textContent).not.toContain('retention hold');
  });
});

describe('ArchivePanel S16 third remediation', () => {
  it('walks 1->2->3->2->1 and failed fetches do not mutate history', async () => {
    mockedSearch
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'c2', total: 3 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'c3', total: 3 } })
      .mockRejectedValueOnce(new Error('page 3 flaked'))
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'c3', total: 3 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'c2', total: 3 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: 'c3', total: 3 } })
      .mockResolvedValueOnce({ search: { hits: [HIT], nextCursor: null, total: 3 } });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Next page'));
    await act(async () => clickByText('Next page')); // rejected
    await flush();
    await act(async () => clickByText('Next page')); // page 3 again
    await act(async () => clickByText('Previous page')); // -> c2
    expect(mockedSearch).toHaveBeenLastCalledWith('', 1, 'c2');
    await act(async () => clickByText('Previous page')); // -> page 1
    expect(mockedSearch).toHaveBeenLastCalledWith('', 1, undefined);
  });

  it('a successful search while detail is open clears the selection', async () => {
    mockedSearch.mockResolvedValue({ search: { hits: [HIT], nextCursor: null, total: 1 } });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    await act(async () => clickByText('Open'));
    expect(container.textContent).toContain('Restore into area');
    await act(async () => clickByText('Search archive'));
    await flush();
    expect(container.textContent).not.toContain('Restore into area');
  });

  it('a late restore success after changing selection does not close the newer selection', async () => {
    let resolveRestore!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedSearch.mockResolvedValue({
      search: { hits: [HIT, { ...HIT, cardId: 9, title: 'Other' }], nextCursor: null, total: 2 },
    });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise((res) => {
          resolveRestore = res;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    const opens = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Open');
    await act(async () => opens[0].click());
    const restoring = act(async () => clickByText('Restore'));
    await act(async () => opens[1].click());
    await act(async () => {
      resolveRestore({ restored: {}, duplicate: false });
    });
    await restoring;
    await flush();
    expect(container.textContent).toContain('Restore into area');
    expect(container.textContent).not.toContain('Restored card 7');
    expect(container.querySelectorAll('[data-testid="archive-results"] button').length).toBe(1);
  });
});

describe('ArchivePanel superseded restore refresh', () => {
  it('a late restore refresh does not replace newer search results or selection', async () => {
    const searchResolvers: Array<(v: unknown) => void> = [];
    let restoreResolve!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedSearch.mockImplementation(
      (q: string) =>
        new Promise((res) => {
          if (q === 'fresh-b') {
            res({
              search: {
                hits: [{ ...HIT, cardId: 42, title: 'B hit' }],
                nextCursor: null,
                total: 1,
              },
            });
          } else {
            searchResolvers.push(res as (v: unknown) => void);
          }
        }),
    );
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise((res) => {
          restoreResolve = res;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const searching = act(async () => clickByText('Search archive'));
    await act(async () => {
      searchResolvers[0]({ search: { hits: [HIT], nextCursor: 'page-2', total: 2 } });
    });
    await searching;
    await act(async () => clickByText('Open'));
    const restoring = act(async () => clickByText('Restore'));
    await act(async () => {
      restoreResolve({ restored: {}, duplicate: false });
    });
    // Fresh search B starts before the restore refresh resolves.
    setInput('[data-testid="archive-search-input"]', 'fresh-b');
    await act(async () => clickByText('Search archive'));
    await flush();
    await act(async () => {
      searchResolvers[1]({ search: { hits: [], nextCursor: null, total: 0 } });
    });
    await restoring;
    await flush();
    expect(container.textContent).toContain('B hit');
    expect(container.textContent).not.toContain('Restored, but refreshing');
  });
});

describe('ArchivePanel restore refresh invalidated by direct Open', () => {
  async function setupDeferredRestore(): Promise<{
    opens: HTMLButtonElement[];
    restoring: Promise<void>;
    searchResolvers: Array<(v: unknown) => void>;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  }> {
    let restoreResolve!: (v: { restored: unknown; duplicate: boolean }) => void;
    let restoreReject!: (e: Error) => void;
    const searchResolvers: Array<(v: unknown) => void> = [];
    mockedSearch.mockImplementation(
      () =>
        new Promise((res) => {
          searchResolvers.push(res as (v: unknown) => void);
        }),
    );
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise<{ restored: unknown; duplicate: boolean }>((res, rej) => {
          restoreResolve = res;
          restoreReject = rej;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const searching = act(async () => clickByText('Search archive'));
    await act(async () => {
      searchResolvers[0]({
        search: { hits: [HIT, { ...HIT, cardId: 42, title: 'B hit' }], nextCursor: null, total: 2 },
      });
    });
    await searching;
    const opens = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Open');
    await act(async () => opens[0].click());
    const restoring = act(async () => clickByText('Restore'));
    return {
      opens,
      restoring,
      searchResolvers,
      resolve: (v: unknown): void => restoreResolve(v as never),
      reject: (e: Error): void => restoreReject(e),
    };
  }

  it('direct Open of B survives a late restore refresh success and A stays absent', async () => {
    const { opens, restoring, searchResolvers, resolve } = await setupDeferredRestore();
    await act(async () => {
      resolve({ restored: {}, duplicate: false });
    });
    await act(async () => opens[1].click());
    await flush();
    expect(container.textContent).toContain('Restore into area');
    await act(async () => {
      searchResolvers[1]({
        search: { hits: [HIT, { ...HIT, cardId: 42, title: 'B hit' }], nextCursor: null, total: 2 },
      });
    });
    await restoring;
    await flush();
    expect(container.textContent).toContain('Restore into area');
    expect(container.textContent).not.toContain('Old — conversation');
  });

  it('direct Open of B survives a late restore refresh rejection', async () => {
    const { opens, restoring, reject } = await setupDeferredRestore();
    await act(async () => {
      reject(new Error('refresh exploded'));
    });
    await act(async () => opens[1].click());
    await restoring;
    await flush();
    expect(container.textContent).toContain('Restore into area');
    expect(container.textContent).not.toContain('refresh exploded');
    expect(container.textContent).not.toContain('Restored, but refreshing');
  });
});

describe('ArchivePanel late refresh rejection after direct Open', () => {
  it('rejecting the pending restore refresh after opening B keeps B, focus, and no stale alert', async () => {
    const searchRejects: Array<(e: Error) => void> = [];
    let searchCalls = 0;
    let restoreResolve!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedSearch.mockImplementation(() => {
      searchCalls += 1;
      if (searchCalls === 1) {
        return Promise.resolve({
          search: {
            hits: [HIT, { ...HIT, cardId: 42, title: 'B hit' }],
            nextCursor: null,
            total: 2,
          },
        });
      }
      return new Promise((_res, rej) => {
        searchRejects.push(rej);
      });
    });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise((res) => {
          restoreResolve = res;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    const opens = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Open');
    await act(async () => opens[0].click());
    const restoring = act(async () => clickByText('Restore'));
    await act(async () => {
      restoreResolve({ restored: {}, duplicate: false });
    });
    await flush();
    expect(searchCalls).toBe(2); // restore refresh is pending
    await act(async () => opens[1].click());
    await flush();
    const areaInput = container.querySelector('input[value="default"]') as HTMLInputElement;
    expect(areaInput).not.toBeNull();
    act(() => areaInput.focus());
    expect(document.activeElement).toBe(areaInput);
    await act(async () => {
      searchRejects[0](new Error('refresh exploded'));
    });
    await restoring;
    await flush();
    expect(container.textContent).toContain('Restore into area');
    expect(document.activeElement).toBe(areaInput);
    expect(container.textContent).not.toContain('Old — conversation');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('ArchivePanel reopen-A during restore', () => {
  it('reopening A while its restore is in flight leaves no row or Restore control after commit', async () => {
    let resolveRestore!: (v: { restored: unknown; duplicate: boolean }) => void;
    mockedSearch.mockResolvedValue({
      search: { hits: [HIT, { ...HIT, cardId: 9, title: 'Other' }], nextCursor: null, total: 2 },
    });
    mockedGetCard.mockResolvedValue({ card: HIT, attempts: [] } as never);
    mockedRestore.mockImplementation(
      () =>
        new Promise((res) => {
          resolveRestore = res;
        }),
    );
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () => clickByText('Search archive'));
    expect(container.querySelectorAll('[data-testid="archive-results"] button').length).toBe(2);
    const opens = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Open');
    await act(async () => opens[0].click());
    const restoring = act(async () => clickByText('Restore'));
    await act(async () => opens[0].click()); // reopen A while restore in flight
    await act(async () => {
      resolveRestore({ restored: {}, duplicate: false });
    });
    await restoring;
    await flush();
    expect(container.querySelectorAll('[data-testid="archive-results"] button').length).toBe(1);
    expect(container.querySelector('[aria-label="Archive detail"]')).toBeNull();
    expect(container.textContent).not.toContain('Restore into area');
  });
});
