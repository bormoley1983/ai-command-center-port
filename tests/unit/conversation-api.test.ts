/*
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  appendHistory,
  discardDraft,
  enqueueMessage,
  fetchDraft,
  fetchHistory,
  fetchQueuedMessages,
  saveDraft,
  withdrawQueuedMessage,
} from '../../src/client/conversation-api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('conversation-api', () => {
  it('enqueues without optional purpose/attachmentIds and surfaces statusText fallback', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ message: { id: 1 } }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({}),
      });
    vi.stubGlobal('fetch', fetchMock);
    await expect(enqueueMessage(1, 2, 'hi', 'intent-1')).resolves.toEqual({ message: { id: 1 } });
    const sent = JSON.parse(
      ((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit).body as string,
    );
    expect(sent).not.toHaveProperty('purpose');
    expect(sent).not.toHaveProperty('attachmentIds');
    await expect(enqueueMessage(1, 2, 'hi', 'intent-2')).rejects.toThrow('Bad Request');
  });

  it('fetches history with and without a cursor', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ entries: [], hasMore: false, nextBeforeSeq: null }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchHistory(1, 2);
    await fetchHistory(1, 2, 10, 5);
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      '/api/v1/cards/2/history?projectId=1&limit=50',
    );
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[1]?.[0]).toBe(
      '/api/v1/cards/2/history?projectId=1&limit=10&beforeSeq=5',
    );
  });

  it('exercises history append, draft CRUD and queue fetch/withdraw', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })),
    );
    await appendHistory(1, 2, 'user', 'hi', 'intent-a');
    await fetchDraft(1, 2, 'follow-up');
    await saveDraft(1, 2, 'follow-up', 'body', 3);
    await discardDraft(1, 2, 'follow-up');
    await fetchQueuedMessages(1, 2);
    await withdrawQueuedMessage(1, 2, 7);
    await enqueueMessage(1, 2, 'with purpose', 'intent-b', 'follow-up', 3, [1, 2]);
    await enqueueMessage(1, 2, 'empty ids', 'intent-c', undefined, undefined, []);
    const calls = vi.mocked(globalThis.fetch).mock.calls as [string, RequestInit?][];
    expect(calls[0]?.[0]).toBe('/api/v1/cards/2/history');
    expect(calls[1]?.[0]).toContain('/drafts/follow-up');
    expect(calls[2]?.[1]?.method).toBe('PUT');
    expect(calls[3]?.[1]?.method).toBe('DELETE');
    expect(calls[5]?.[1]?.method).toBe('POST');
    const withPurpose = JSON.parse(calls[6]?.[1]?.body as string);
    expect(withPurpose).toMatchObject({ purpose: 'follow-up', attachmentIds: [1, 2] });
    const emptyIds = JSON.parse(calls[7]?.[1]?.body as string);
    expect(emptyIds).not.toHaveProperty('attachmentIds');
  });
});
