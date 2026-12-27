/**
 * Client API: proceedRun + requestWorkerStep use deterministic
 * idempotency keys bound to the release, so retries replay instead of
 * re-invoking. @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { proceedRun, requestWorkerStep, resumeWorkerStep } from '../../src/client/runs-api.js';

describe('runs-api proceed / worker step', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('binds both calls to the release with deterministic keys', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        const body = url.endsWith('/worker/commands/approval')
          ? { ok: true, duplicate: false, requested: false }
          : { ok: true, duplicate: false };
        return new Response(JSON.stringify(body), { status: 200 });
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
    // Command-free path: no approval requested -> assemble proposal.
    expect(calls[2]?.url).toBe('/api/v1/runs/1/worker/proposal');
    expect((calls[2]?.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'worker-proposal-1-7',
    );
  });

  it('resumeWorkerStep binds the server-issued step identity and approval count', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }),
    );
    await resumeWorkerStep(1, 7, 'resume-step-1-7-2', 2);
    await resumeWorkerStep(1, 7);
    expect(calls[0]?.url).toBe('/api/v1/runs/1/worker/resume-step');
    expect((calls[0]?.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'worker-resume-1-7-2',
    );
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      releaseId: 7,
      stepId: 'resume-step-1-7-2',
      approvalCount: 2,
    });
    expect((calls[1]?.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'worker-resume-1-7-0',
    );
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      releaseId: 7,
      stepId: undefined,
      approvalCount: undefined,
    });
  });

  it('stops at command approval when one is requested (consent preserved)', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(JSON.stringify({ ok: true, duplicate: false, requested: true }), {
          status: 200,
        });
      }),
    );
    await requestWorkerStep(2, 9);
    expect(calls).toEqual(['/api/v1/runs/2/worker/commands/approval']);
  });
});
