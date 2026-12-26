/**
 * P01 provider client contract (red-first): URL/header/body for the
 * existing provider routes, probe statelessness, typed errors.
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_COOKIE_NAME } from '../../src/shared/auth-contract.js';
import { BoardApiError } from '../../src/client/board-api.js';
import {
  getProviderAvailability,
  getProviderSettings,
  probeProvider,
  saveProviderSettings,
} from '../../src/client/provider-api.js';

let calls: Array<{ url: string; init: RequestInit | undefined }>;
function stubFetch(resp: Response | (() => Promise<Response>)): void {
  calls = [];
  vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return typeof resp === 'function' ? await resp() : resp;
  }) as unknown as typeof fetch);
}
const ok = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: async () => payload }) as Response;
const err = (status: number, payload: unknown): Response =>
  ({ ok: false, status, json: async () => payload }) as Response;
afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = `${CSRF_COOKIE_NAME}=; Max-Age=0; path=/`;
});
const input = {
  endpoint: 'http://127.0.0.1:4000',
  defaultModel: 'local-a',
  models: [{ alias: 'local-a', classification: 'local' as const, operatorConfirmedLocal: true }],
  roleOverrides: {},
  reviewerAlternatives: [],
  expectedRevision: 3,
};

describe('provider-api', () => {
  it('GET settings', async () => {
    stubFetch(ok({ settings: null, hasApiKey: false }));
    await expect(getProviderSettings()).resolves.toEqual({ settings: null, hasApiKey: false });
    expect(calls[0].url).toBe('/api/v1/provider/settings');
    expect(calls[0].init?.method).toBe('GET');
  });
  it('PUT save sends CSRF + idempotency key and body', async () => {
    document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-value; path=/`;
    stubFetch(ok({ settings: { ...input, revision: 4, updatedAt: 't' }, duplicate: false }));
    await saveProviderSettings('key-1', input);
    const c = calls[0];
    expect(c.url).toBe('/api/v1/provider/settings');
    expect(c.init?.method).toBe('PUT');
    expect((c.init?.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-token-value');
    expect((c.init?.headers as Record<string, string>)['idempotency-key']).toBe('key-1');
    expect(JSON.parse(String(c.init?.body))).toEqual(input);
  });
  it('POST probe is CSRF-gated but carries NO idempotency key', async () => {
    document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-value; path=/`;
    stubFetch(
      ok({
        allRolesPermitted: true,
        roles: [],
        checks: [],
        endpoint: 'x',
        probedAt: 't',
        extraAliasGates: [],
      }),
    );
    await probeProvider();
    expect(calls[0].url).toBe('/api/v1/provider/probe');
    expect(calls[0].init?.method).toBe('POST');
    expect((calls[0].init?.headers as Record<string, string>)['x-csrf-token']).toBe(
      'csrf-token-value',
    );
    expect('idempotency-key' in (calls[0].init?.headers as Record<string, string>)).toBe(false);
  });
  it('GET availability', async () => {
    stubFetch(ok({ providers: {}, litellm: { available: false } }));
    await getProviderAvailability();
    expect(calls[0].url).toBe('/api/v1/provider/availability');
  });
  it('maps 409 envelope to BoardApiError', async () => {
    stubFetch(err(409, { code: 'stale_revision', message: 'stale', retryable: false }));
    await expect(getProviderSettings()).rejects.toMatchObject({
      name: 'BoardApiError',
      status: 409,
      code: 'stale_revision',
    } satisfies Partial<BoardApiError>);
  });
  it('maps network failure to retryable unreachable', async () => {
    vi.stubGlobal('fetch', (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch);
    await expect(getProviderSettings()).rejects.toMatchObject({ status: 0, retryable: true });
  });
});
