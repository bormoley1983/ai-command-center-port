/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearQueueAction,
  recheckRunAction,
  removeQueueItemsAction,
  stopRunAction,
} from '../../src/client/operations-api.js';

beforeEach(() => {
  document.cookie = 'acc_csrf=test%20csrf';
  vi.stubGlobal('crypto', { randomUUID: () => 'uuid-1' });
});
afterEach(() => vi.unstubAllGlobals());

describe('coordinator action client API', () => {
  it('sends CSRF, idempotency and body, unwraps data', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        data: { outcome: 'stopping', runId: 1, reservationId: 2, ownerPid: 3 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(stopRunAction(1, { expectedReservationId: 2 })).resolves.toMatchObject({
      outcome: 'stopping',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/operations/runs/1/stop',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-csrf-token': 'test csrf',
          'idempotency-key': 'uuid-1',
        }),
      }),
    );
  });
  it('covers recheck, remove, clear and error path', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: { outcome: 'still-running', runId: 1, reservationId: 2, ownerPid: 3 },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: { items: [], removedCount: 0 } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: { items: [], removedCount: 0 } }),
        })
        .mockResolvedValueOnce({ ok: false, status: 409 }),
    );
    await expect(recheckRunAction(1)).resolves.toMatchObject({ outcome: 'still-running' });
    await expect(removeQueueItemsAction([7])).resolves.toMatchObject({ removedCount: 0 });
    await expect(clearQueueAction()).resolves.toMatchObject({ removedCount: 0 });
    await expect(clearQueueAction()).rejects.toThrow('409');
  });
});
