/**
 * Client API: proceedRun + requestWorkerStep use deterministic
 * idempotency keys bound to the release, so retries replay instead of
 * re-invoking. @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { proceedRun, requestWorkerStep } from '../../src/client/runs-api.js';

describe('runs-api proceed / worker step', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('binds both calls to the release with deterministic keys', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }),
    );
    await proceedRun(1, 7, 3);
    await requestWorkerStep(1, 7);
    expect(calls[0]?.url).toBe('/api/v1/runs/1/proceed');
    expect((calls[0]?.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'proceed-1-7-3',
    );
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      releaseId: 7,
      expectedRunVersion: 3,
    });
    expect(calls[1]?.url).toBe('/api/v1/runs/1/worker/commands/approval');
    expect((calls[1]?.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'worker-step-1-7',
    );
  });
});
