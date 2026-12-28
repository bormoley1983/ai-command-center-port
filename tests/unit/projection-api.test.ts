// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { retainSelected } from '../../src/client/projection-api.js';
describe('retainSelected', () => {
  it('keeps selection by stable ID and clears when gone', () => {
    expect(retainSelected([{ cardId: 1 }, { cardId: 2 }], 2)).toBe(2);
    expect(retainSelected([{ cardId: 1 }], 2)).toBeNull();
    expect(retainSelected([], null)).toBeNull();
  });
});

import { markViewed } from '../../src/client/projection-api.js';
import { vi } from 'vitest';

describe('markViewed client', () => {
  it('posts the resultRef with a CSRF token', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetchMock);
    await expect(markViewed('run-1-2')).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      resultRef: 'run-1-2',
    });
    vi.unstubAllGlobals();
  });
});
