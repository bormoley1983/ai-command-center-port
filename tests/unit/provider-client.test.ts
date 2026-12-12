/**
 * F3.4 provider client unit tests (callRole).
 *
 * The client is exercised against the deterministic fake over real
 * loopback HTTP (transport-level end-to-end) plus scripted stubs for
 * the response-shape failures the fake cannot produce. Covers:
 * explicit role selection, local-only denial BEFORE any HTTP request,
 * usage recorded/missing/invalid, provider failures as typed 502s
 * (unreachable/timeout/upstream auth/HTTP error/malformed/schema),
 * payload bounds and credential isolation.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { callRole, roleCallFailureKind } from '../../src/server/provider/client.js';
import { LITELLM_KEY_ENV_NAME, type ProviderSettings } from '../../src/server/provider/settings.js';
import type { ProviderError } from '../../src/server/provider/errors.js';

const liveFakes: LitellmFake[] = [];

async function fake(options: Parameters<typeof startLitellmFake>[0] = {}): Promise<LitellmFake> {
  const instance = await startLitellmFake(options);
  liveFakes.push(instance);
  return instance;
}

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
  delete process.env[LITELLM_KEY_ENV_NAME];
});

function settings(endpoint: string, overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    endpoint,
    defaultModel: 'fake-local',
    models: [
      { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
    ],
    roleOverrides: {},
    reviewerAlternatives: [],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

const MESSAGES = [{ role: 'user' as const, content: 'hello' }];

function expectCallError(
  promise: Promise<unknown>,
  statusCode: number,
  part?: string,
): Promise<Error> {
  return promise.then(
    () => {
      expect.unreachable('expected callRole to throw');
      throw new Error('unreachable');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      expect((error as ProviderError).statusCode).toBe(statusCode);
      if (part !== undefined) {
        expect((error as Error).message).toContain(part);
      }
      return error as Error;
    },
  );
}

describe('callRole happy paths', () => {
  it('calls the resolved alias and returns content + recorded usage', async () => {
    const endpoint = await fake();
    const result = await callRole(settings(endpoint.url), 'coordinator', { messages: MESSAGES });
    expect(result.role).toBe('coordinator');
    expect(result.alias).toBe('fake-local');
    expect(result.model).toBe('fake-local');
    expect(result.content).toBe('fake-ok');
    expect(result.finishReason).toBe('stop');
    expect(result.usageStatus).toBe('recorded');
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cost: null,
      currency: null,
    });
  });

  it('sends the per-role override and JSON mode when requested', async () => {
    const endpoint = await fake({ models: ['fake-local', 'cloud-fallback'] });
    const result = await callRole(
      settings(endpoint.url, { roleOverrides: { reviewer: 'cloud-fallback' } }),
      'reviewer',
      { messages: MESSAGES, jsonMode: true },
    );
    expect(result.alias).toBe('cloud-fallback');
    const recorded = endpoint.requests()[0];
    expect((recorded?.body as { response_format?: { type: string } }).response_format?.type).toBe(
      'json_object',
    );
    expect((recorded?.body as { model?: string }).model).toBe('cloud-fallback');
  });

  it('forwards sampling knobs (temperature/maxTokens) into the body', async () => {
    const endpoint = await fake();
    await callRole(settings(endpoint.url), 'coordinator', {
      messages: MESSAGES,
      temperature: 0.2,
      maxTokens: 64,
    });
    const recorded = endpoint.requests()[0]?.body as { temperature?: number; max_tokens?: number };
    expect(recorded.temperature).toBe(0.2);
    expect(recorded.max_tokens).toBe(64);
  });

  it('reports missing usage explicitly (never invents numbers)', async () => {
    const endpoint = await fake({ usageMode: 'missing' });
    const result = await callRole(settings(endpoint.url), 'worker', { messages: MESSAGES });
    expect(result.usageStatus).toBe('missing');
    expect(result.usage).toBeNull();
  });

  it('refuses to record invalid usage (cost/currency validation)', async () => {
    const invalidCost = await fake({ usageMode: 'invalid-cost' });
    const resultCost = await callRole(settings(invalidCost.url), 'worker', { messages: MESSAGES });
    expect(resultCost.usageStatus).toBe('invalid');
    expect(resultCost.usage).toBeNull();

    const invalidCurrency = await fake({ usageMode: 'invalid-currency' });
    const resultCurrency = await callRole(settings(invalidCurrency.url), 'worker', {
      messages: MESSAGES,
    });
    expect(resultCurrency.usageStatus).toBe('invalid');
  });
});

describe('callRole validation + local-only policy', () => {
  it('rejects an unknown role (typed 400) without any request', async () => {
    const endpoint = await fake();
    await expectCallError(
      callRole(settings(endpoint.url), 'bogus' as never, { messages: MESSAGES }),
      400,
      'role',
    );
    expect(endpoint.requests()).toHaveLength(0);
  });

  it('re-throws broken stored settings (resolved alias missing)', async () => {
    const endpoint = await fake();
    // defaultModel is not a configured alias: resolution fails closed
    // with the typed settings error (400), before any request.
    await expectCallError(
      callRole(settings(endpoint.url, { defaultModel: 'ghost' }), 'coordinator', {
        messages: MESSAGES,
      }),
      400,
      'not a configured alias',
    );
    expect(endpoint.requests()).toHaveLength(0);
  });

  it('rejects an empty message list (typed 400)', async () => {
    const endpoint = await fake();
    await expectCallError(callRole(settings(endpoint.url), 'coordinator', { messages: [] }), 400);
    expect(endpoint.requests()).toHaveLength(0);
  });

  it('denies local-only calls to non-local routes BEFORE any HTTP request (403)', async () => {
    const endpoint = await fake({ models: ['cloud-fallback'] });
    const cloudSettings = settings(endpoint.url, {
      defaultModel: 'cloud-fallback',
      models: [{ alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false }],
    });
    await expectCallError(
      callRole(cloudSettings, 'coordinator', { messages: MESSAGES, localOnly: true }),
      403,
      'Local-only',
    );
    // The denial happens before the endpoint is contacted.
    expect(endpoint.requests()).toHaveLength(0);
  });

  it('allows local-only calls to operator-confirmed local routes', async () => {
    const endpoint = await fake();
    const result = await callRole(settings(endpoint.url), 'coordinator', {
      messages: MESSAGES,
      localOnly: true,
    });
    expect(result.content).toBe('fake-ok');
    expect(endpoint.requests()).toHaveLength(1);
  });

  it('rejects an oversized payload (typed 400) without any request', async () => {
    const endpoint = await fake();
    const huge = 'x'.repeat(256 * 1024 + 16);
    await expectCallError(
      callRole(settings(endpoint.url), 'coordinator', {
        messages: [{ role: 'user', content: huge }],
      }),
      400,
      'bound',
    );
    expect(endpoint.requests()).toHaveLength(0);
  });
});

describe('callRole provider failures (typed 502s)', () => {
  it('maps an unreachable endpoint (connection refused)', async () => {
    const endpoint = await fake();
    const url = endpoint.url;
    await endpoint.close();
    await expectCallError(
      callRole(settings(url), 'coordinator', { messages: MESSAGES }),
      502,
      'unreachable',
    );
  });

  it('maps a timeout within the call budget', async () => {
    const endpoint = await fake({ latencyMs: 500 });
    await expectCallError(
      callRole(settings(endpoint.url), 'coordinator', { messages: MESSAGES }, { timeoutMs: 50 }),
      502,
      'timed out',
    );
  });

  it('maps an upstream auth failure WITHOUT leaking the credential', async () => {
    const expected = ['corr', 'ect', '-', 'k', 'e', 'y'].join('');
    const wrong = ['wron', 'g', '-', 'k', 'e', 'y'].join('');
    const endpoint = await fake({ requireApiKey: expected });
    const error = await expectCallError(
      callRole(settings(endpoint.url), 'coordinator', { messages: MESSAGES }, { apiKey: wrong }),
      502,
      '401',
    );
    expect(error.message).not.toContain(wrong);
    expect(error.message).not.toContain(expected);
  });

  it('maps an upstream 403 to the same provider-failure family', async () => {
    const fetchImpl = (async () =>
      new Response('forbidden', { status: 403 })) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      502,
      '403',
    );
  });

  it('maps an unreadable response body to a provider failure', async () => {
    // A response whose text() rejects: the client cannot read it.
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => {
          throw new Error('stream destroyed');
        },
      }) as unknown as Response) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      502,
      'could not be read',
    );
  });

  it('maps an over-bounds body WITHOUT a declared content-length', async () => {
    // No content-length header: the size check falls to the text bound.
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => 'x'.repeat(5 * 1024 * 1024),
      }) as unknown as Response) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      400,
      'bound',
    );
  });

  it('maps an HTTP error status', async () => {
    const fetchImpl = (async () =>
      new Response('boom', { status: 503 })) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      502,
      '503',
    );
  });

  it('maps a malformed (non-JSON) completion response', async () => {
    const fetchImpl = (async () =>
      new Response('not json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      502,
      'not valid JSON',
    );
  });

  it('maps a schema-invalid completion response', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ choices: 'nope' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      502,
      'schema validation',
    );
  });

  it('maps an over-bounds response (declared content-length)', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: 'x' }), {
        status: 200,
        headers: { 'content-length': String(8 * 1024 * 1024) },
      })) as unknown as typeof fetch;
    await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        { fetchImpl },
      ),
      400,
      'bound',
    );
  });
});

describe('callRole response shaping', () => {
  it('echoes the endpoint model and tolerates null content', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          model: 'custom-echo',
          choices: [{ message: { role: 'assistant', content: null } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const result = await callRole(
      settings('https://example.invalid'),
      'coordinator',
      { messages: MESSAGES },
      { fetchImpl },
    );
    expect(result.model).toBe('custom-echo');
    expect(result.content).toBe('');
    expect(result.finishReason).toBeNull();
    expect(result.usageStatus).toBe('missing');
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 2 (P1-B): the caller cancellation signal. The verified
// review dispatch registers a per-invocation AbortController and aborts it
// when the operator cancels an in-flight role call — the transport must
// honor the signal (fail closed as a provider failure; the dispatch records
// the not-applied outcome and settles the cancellation barrier).
// ---------------------------------------------------------------------------

describe('callRole cancellation signal (F5-1 review round 2, P1-B)', () => {
  it('aborts the request when the caller signal aborts mid-flight (typed provider failure)', async () => {
    const controller = new AbortController();
    const endpoint = await fake({ latencyMs: 200 });
    const promise = callRole(
      settings(endpoint.url),
      'worker',
      { messages: MESSAGES },
      { signal: controller.signal },
    );
    // Abort while the request is in flight (the cancellation barrier).
    controller.abort();
    await expectCallError(promise, 502, 'endpoint unreachable');
  });

  it('an already-aborted signal fails before any HTTP request leaves', async () => {
    const controller = new AbortController();
    controller.abort();
    const endpoint = await fake();
    await expectCallError(
      callRole(
        settings(endpoint.url),
        'worker',
        { messages: MESSAGES },
        { signal: controller.signal },
      ),
      502,
      'endpoint unreachable',
    );
    // No request reached the endpoint.
    expect(endpoint.requests()).toHaveLength(0);
  });

  it('a normal call is unaffected when no signal is provided', async () => {
    const endpoint = await fake();
    const result = await callRole(settings(endpoint.url), 'worker', { messages: MESSAGES });
    expect(result.content).toBe('fake-ok');
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 3 (REVIEW_FAILED, request e06c94ae, P1): the
// transport-failure classification. A fetch rejection (any kind) means NO
// response was observed — the remote provider may still be processing; the
// kind distinguishes a LOCAL abort/timeout from other fetch failures. Errors
// thrown AFTER an observed response (auth/HTTP/parse) carry NO kind: the
// remote settled.
// ---------------------------------------------------------------------------

describe('roleCallFailureKind (F5-1 review round 3, P1)', () => {
  it('classifies a caller-signal abort as local_abort', async () => {
    const controller = new AbortController();
    const endpoint = await fake({ latencyMs: 50 });
    const promise = callRole(
      settings(endpoint.url),
      'worker',
      { messages: MESSAGES },
      { signal: controller.signal },
    );
    controller.abort();
    const error = await expectCallError(promise, 502, 'endpoint unreachable');
    expect(roleCallFailureKind(error)).toBe('local_abort');
  });

  it('classifies a local timeout as local_timeout', async () => {
    const endpoint = await fake({ latencyMs: 500 });
    const error = await expectCallError(
      callRole(settings(endpoint.url), 'worker', { messages: MESSAGES }, { timeoutMs: 20 }),
      502,
      'timed out',
    );
    expect(roleCallFailureKind(error)).toBe('local_timeout');
  });

  it('classifies other fetch failures as request_failed', async () => {
    // Connection refused: a fetch rejection with no response — the kind is
    // request_failed (the dispatch records durable uncertainty; a local
    // settlement is never remote confirmation).
    const error = await expectCallError(
      callRole(settings('http://127.0.0.1:1'), 'worker', { messages: MESSAGES }),
      502,
      'endpoint unreachable',
    );
    expect(roleCallFailureKind(error)).toBe('request_failed');
  });

  it('errors thrown after an OBSERVED response carry NO kind (the remote settled)', async () => {
    // A 500 response: the request completed at the protocol level — the
    // remote settled; the failure is terminal, never uncertain.
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
        },
      ),
      502,
      'HTTP 500',
    );
    expect(roleCallFailureKind(error)).toBeUndefined();
  });

  it('a non-callRole error carries no kind', () => {
    expect(roleCallFailureKind(new Error('unrelated'))).toBeUndefined();
    expect(roleCallFailureKind('string')).toBeUndefined();
    expect(roleCallFailureKind(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 4 (REVIEW_FAILED, request 29b2df75, P1): an INTERRUPTED
// response BODY is never remote settlement. fetch resolves on response
// headers, not body completion: a body that fails mid-read (network/abort/
// timeout) or a declared-oversize body refused BEFORE consumption is
// 'response_incomplete' (the dispatch records durable uncertainty). A
// COMPLETELY observed terminal error response carries NO kind (the remote
// settled — terminal failure).
// ---------------------------------------------------------------------------

describe('roleCallFailureKind — incomplete response bodies (F5-1 review round 4, P1)', () => {
  it('classifies a DECLARED-oversize body (refused before consumption) as response_incomplete', async () => {
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            new Response('{"partial":', {
              status: 200,
              headers: { 'content-length': String(5 * 1024 * 1024) },
            })) as unknown as typeof fetch,
        },
      ),
      400,
      'exceeds the',
    );
    expect(roleCallFailureKind(error)).toBe('response_incomplete');
  });

  it('classifies a failed body read (headers observed, body never completed) as response_incomplete', async () => {
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            ({
              status: 200,
              ok: true,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => {
                throw new Error('body read failed');
              },
            }) as unknown as Response) as unknown as typeof fetch,
        },
      ),
      502,
      'could not be read',
    );
    expect(roleCallFailureKind(error)).toBe('response_incomplete');
  });

  it('a COMPLETELY observed terminal error response carries NO kind (the remote settled)', async () => {
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            new Response('upstream boom', { status: 500 })) as unknown as typeof fetch,
        },
      ),
      502,
      'HTTP 500',
    );
    expect(roleCallFailureKind(error)).toBeUndefined();
  });

  it('an auth failure (observed response) carries NO kind (the remote settled)', async () => {
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            new Response('denied', { status: 401 })) as unknown as typeof fetch,
        },
      ),
      502,
      'authentication failed',
    );
    expect(roleCallFailureKind(error)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 5 (REVIEW_FAILED, request 0e3cc190, P1): NON-SUCCESS
// statuses follow the SAME bounded, cancellation-aware body-consumption rule.
// fetch resolves on response headers: a proxy or provider can flush 401/403/
// 503 headers and keep processing or generating the response — headers alone
// are NEVER proof of completion. An error response whose body is NOT fully
// observed (a failed mid-read) or a declared-oversize error body refused
// BEFORE consumption is 'response_incomplete' (the dispatch records durable
// uncertainty). A COMPLETELY consumed error body stays a TERMINAL provider
// failure (no kind — the remote settled).
// ---------------------------------------------------------------------------

describe('roleCallFailureKind — non-2xx incomplete bodies (F5-1 review round 5, P1)', () => {
  it('classifies a failed body read on a NON-2xx response as response_incomplete', async () => {
    // A 503 whose body read fails (headers observed, body never completed):
    // the outcome is incomplete for ANY status — never an unclassified
    // terminal error on headers alone.
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            ({
              status: 503,
              ok: false,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => {
                throw new Error('body read failed');
              },
            }) as unknown as Response) as unknown as typeof fetch,
        },
      ),
      502,
      'could not be read',
    );
    expect(roleCallFailureKind(error)).toBe('response_incomplete');
  });

  it('classifies a failed auth-error body read (401) as response_incomplete', async () => {
    // A 401 whose body is held open / never completes: the client must NOT
    // emit the terminal auth error on headers alone.
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            ({
              status: 401,
              ok: false,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => {
                throw new Error('body read failed');
              },
            }) as unknown as Response) as unknown as typeof fetch,
        },
      ),
      502,
      'could not be read',
    );
    expect(roleCallFailureKind(error)).toBe('response_incomplete');
  });

  it('classifies a DECLARED-oversize NON-2xx body (refused BEFORE consumption) as response_incomplete', async () => {
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            new Response('upstream boom', {
              status: 503,
              headers: { 'content-length': String(8 * 1024 * 1024) },
            })) as unknown as typeof fetch,
        },
      ),
      400,
      'exceeds the',
    );
    expect(roleCallFailureKind(error)).toBe('response_incomplete');
  });

  it('a COMPLETE non-2xx error body carries NO kind (the remote settled — terminal)', async () => {
    // The round-4 rule preserved for non-2xx: a fully consumed error response
    // is a completed observation — the terminal auth/HTTP error, no kind.
    const error = await expectCallError(
      callRole(
        settings('https://example.invalid'),
        'coordinator',
        { messages: MESSAGES },
        {
          fetchImpl: (async () =>
            new Response('forbidden', { status: 403 })) as unknown as typeof fetch,
        },
      ),
      502,
      '403',
    );
    expect(roleCallFailureKind(error)).toBeUndefined();
  });
});
