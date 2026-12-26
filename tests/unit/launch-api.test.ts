/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardApiError } from '../../src/client/board-api.js';
import {
  continueTaskLaunch,
  errorMessage,
  getLaunchMode,
  getLaunchSettingsSummary,
  recoverTaskLaunch,
} from '../../src/client/launch-api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('recovery and continuation requests', () => {
  it('send the key in the body with CSRF, never in the URL', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          receiptId: 'r-1',
          projectId: 3,
          cardId: 1,
          runId: 2,
          mode: 'manual',
          modeRevision: 1,
          placementOnly: false,
          planningIntentId: 5,
          settingsSummary: {},
          frozenRequest: {},
          createdAt: '2026-12-26T10:00:00.000Z',
        },
        planningIntentState: 'pending',
        planningIntentUncertain: false,
        dispatch: null,
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    document.cookie = 'acc_csrf=tok-123';
    await recoverTaskLaunch(3, 'secret-key');
    await continueTaskLaunch(3, 'secret-key');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const [url, init] = call as unknown as [string, RequestInit];
      expect(url).not.toContain('secret-key');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'tok-123' });
      expect(JSON.parse(String(init.body))).toEqual({ key: 'secret-key' });
    }
  });
});

describe('launch-api error mapping', () => {
  it('errorMessage prefers Error messages and falls back otherwise', () => {
    expect(errorMessage(new Error('x'), 'fallback')).toBe('x');
    expect(errorMessage('nope', 'fallback')).toBe('fallback');
    expect(errorMessage(undefined, 'fallback')).toBe('fallback');
  });
  it('network failure becomes a retryable BoardApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    await expect(getLaunchMode(1)).rejects.toMatchObject({ retryable: true });
  });

  it('non-ok response maps the envelope code/message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({ ok: false, error: { code: 'launch-error', message: 'stale' } }),
      })),
    );
    await expect(getLaunchMode(1)).rejects.toEqual(expect.any(BoardApiError));
    await expect(getLaunchSettingsSummary(1)).rejects.toMatchObject({
      status: 409,
      code: 'launch-error',
    });
  });

  it('unparseable error body falls back to the generic message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('no body');
        },
      })),
    );
    await expect(getLaunchMode(1)).rejects.toMatchObject({ status: 500, retryable: true });
  });
});
