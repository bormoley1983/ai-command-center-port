/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  appendHistory,
  ConversationApiError,
  discardDraft,
  fetchDraft,
  fetchHistory,
  saveDraft,
} from '../../src/client/conversation-api.js';

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        entries: [],
        hasMore: false,
        nextBeforeSeq: null,
        draft: null,
        discarded: true,
      }),
    })),
  );
});

describe('conversation-api', () => {
  it('builds history, draft and append requests', async () => {
    await fetchHistory(1, 2, 10, 5);
    await appendHistory(1, 2, 'user', 'hi', 'intent-1');
    await fetchDraft(1, 2, 'follow-up');
    await saveDraft(1, 2, 'follow-up', 'x', 1);
    await discardDraft(1, 2, 'follow-up');
    const calls = vi.mocked(fetch).mock.calls;
    expect(String(calls[0]?.[0])).toContain('beforeSeq=5');
    expect(String(calls[1]?.[0])).toContain('/cards/2/history');
    expect((calls[1]?.[1]?.headers as Record<string, string>)['idempotency-key']).toBe('intent-1');
    expect(String(calls[2]?.[0])).toContain('/drafts/follow-up');
    expect(calls[3]?.[1]?.method).toBe('PUT');
    expect(calls[4]?.[1]?.method).toBe('DELETE');
  });

  it('maps HTTP and network failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 409,
        statusText: 'ERR',
        json: async () => ({ message: 'nope' }),
      })),
    );
    await expect(fetchHistory(1, 2)).rejects.toMatchObject({ status: 409 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('down');
      }),
    );
    await expect(fetchDraft(1, 2, 'follow-up')).rejects.toBeInstanceOf(ConversationApiError);
  });
});
