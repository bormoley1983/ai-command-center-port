/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { searchArchive, restoreCard } from '../../src/client/board-api.js';
import { ArchivePanel } from '../../src/client/ArchivePanel.js';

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
  vi.clearAllMocks();
});
describe('ArchivePanel', () => {
  it('searches and restores an archived hit', async () => {
    mockedSearch.mockResolvedValue({
      search: {
        hits: [
          {
            cardId: 7,
            projectId: 1,
            title: 'Old',
            details: '',
            area: 'default',
            status: 'done',
            revision: 3,
            archivedAt: '2026-12-15T00:00:00.000Z',
            archiveRevision: 3,
            attemptCount: 1,
            lastActor: 'owner',
            matchedIn: 'conversation',
            snippet: 'zebra-42',
            turnSeq: 2,
          },
        ],
        nextCursor: null,
        total: 1,
      },
    });
    mockedRestore.mockResolvedValue({ restored: {}, duplicate: false });
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const input = container.querySelector('input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'zebra-42');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const buttons = [...container.querySelectorAll('button')];
    await act(async () => buttons.find((b) => b.textContent === 'Search archive')!.click());
    expect(container.textContent).toContain('zebra-42');
    await act(async () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Restore')!.click(),
    );
    expect(mockedRestore).toHaveBeenCalledWith(expect.any(String), 7, {
      expectedRevision: 3,
      archiveRevision: 3,
    });
  });
});

describe('ArchivePanel errors', () => {
  it('shows search and restore errors', async () => {
    mockedSearch.mockRejectedValue(new Error('search exploded'));
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    const input = container.querySelector('input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'x');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Search archive')!
        .click(),
    );
    expect(container.textContent).toContain('search exploded');
    mockedSearch.mockResolvedValue({
      search: {
        hits: [
          {
            cardId: 1,
            projectId: 1,
            title: 'T',
            details: '',
            area: 'default',
            status: 'done',
            revision: 1,
            archivedAt: '2026-12-15T00:00:00.000Z',
            archiveRevision: 1,
            attemptCount: 0,
            lastActor: null,
            matchedIn: 'title',
            snippet: 'T',
            turnSeq: null,
          },
        ],
        nextCursor: null,
        total: 1,
      },
    });
    mockedRestore.mockRejectedValue(new Error('restore exploded'));
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Search archive')!
        .click(),
    );
    await act(async () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Restore')!.click(),
    );
    expect(container.textContent).toContain('restore exploded');
  });
});

describe('ArchivePanel non-Error failures', () => {
  it('falls back to generic messages for non-Error rejections', async () => {
    mockedSearch.mockRejectedValue('boom');
    await act(async () => root.render(createElement(ArchivePanel, { projectId: 1 })));
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Search archive')!
        .click(),
    );
    expect(container.textContent).toContain('Archive search failed');
  });
});
