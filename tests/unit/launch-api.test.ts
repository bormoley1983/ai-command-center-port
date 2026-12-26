/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardApiError } from '../../src/client/board-api.js';
import {
  errorMessage,
  getLaunchMode,
  getLaunchSettingsSummary,
} from '../../src/client/launch-api.js';

afterEach(() => {
  vi.unstubAllGlobals();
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
