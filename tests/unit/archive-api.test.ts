/** @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  archiveCard,
  previewArchive,
  restoreCard,
  runAutoArchive,
  searchArchive,
} from '../../src/client/board-api.js';
vi.stubGlobal('fetch', vi.fn());
const fetchMock = vi.mocked(fetch);
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
});
describe('archive client api', () => {
  it('searches with project and cursor params', async () => {
    await searchArchive('hello world', 3, 'cur-1');
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('q=hello+world');
    expect(url).toContain('projectId=3');
    expect(url).toContain('cursor=cur-1');
  });
  it('searches without optional params', async () => {
    await searchArchive('hello');
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/v1/archive/search?q=hello');
  });
  it('archives and restores with idempotency headers', async () => {
    await archiveCard('key-1', 9, 3);
    await restoreCard('key-2', 9, { expectedRevision: 3, archiveRevision: 3, proposedArea: 'x' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const init = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe('key-2');
  });
});

describe('archive client api auto-run', () => {
  it('posts auto-run and previews without days', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await runAutoArchive('key-9', 4);
    await previewArchive(4);
    expect(calls[0]).toMatchObject({ url: '/api/v1/projects/4/archive-auto-run', method: 'POST' });
    expect(calls[1]).toMatchObject({ url: '/api/v1/projects/4/archive-preview' });
  });
});
