/**
 * F3.2 provider probe + deterministic fake + usage unit tests.
 *
 * The fake is a REAL loopback HTTP server, so these are end-to-end at
 * the transport level while staying deterministic. M0-03's fake
 * scenarios are covered directly: unavailable, wrong key, bad schema,
 * missing capabilities, local-only eligibility, usage reported /
 * missing / invalid.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { probeProvider, PROBE_CHECK_IDS } from '../../src/server/provider/probe.js';
import { parseInvocationUsage, type UsageParseResult } from '../../src/server/provider/usage.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import {
  providerNotConfiguredError,
  localOnlyDenialError,
} from '../../src/server/provider/errors.js';
import type { ProviderSettings } from '../../src/server/provider/settings.js';
import type { ProbeCheck, ProbeReport, ProbeRoleGate } from '../../src/server/provider/probe.js';

const liveFakes: LitellmFake[] = [];

async function fake(options: Parameters<typeof startLitellmFake>[0] = {}): Promise<LitellmFake> {
  const instance = await startLitellmFake(options);
  liveFakes.push(instance);
  return instance;
}

afterAll(async () => {
  for (const instance of liveFakes) {
    await instance.close();
  }
});

afterEach(() => {
  delete process.env[LITELLM_KEY_ENV_NAME];
});

function settings(endpoint: string, overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    endpoint,
    defaultModel: 'fake-local',
    models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
    roleOverrides: {},
    reviewerAlternatives: [],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

function checkOf(report: ProbeReport, id: string): ProbeCheck | undefined {
  return report.checks.find((check) => check.id === id);
}

function gateOf(report: ProbeReport, role: string): ProbeRoleGate | undefined {
  return report.roles.find((gate) => gate.role === role);
}

describe('deterministic fake + probe: happy path', () => {
  it('probes every check supported and permits every role', async () => {
    const endpoint = await fake();
    const report = await probeProvider(settings(endpoint.url));

    expect(report.endpoint).toBe(endpoint.url);
    expect(report.checks.map((check) => check.id)).toEqual([...PROBE_CHECK_IDS]);
    for (const check of report.checks) {
      expect(check.status, check.id).toBe('supported');
    }
    expect(report.allRolesPermitted).toBe(true);
    expect(report.roles).toHaveLength(3);
    for (const gate of report.roles) {
      expect(gate.permitted).toBe(true);
      expect(gate.aliasAvailable).toBe(true);
      expect(gate.localOnlyAllowed).toBe(true);
      expect(gate.denialReason).toBeUndefined();
    }
    // The probe made the discovery + two capability requests.
    expect(endpoint.requests()).toHaveLength(3);
  });

  it('stamps probedAt from the injected clock', async () => {
    const endpoint = await fake();
    const report = await probeProvider(settings(endpoint.url), {
      now: () => new Date('2026-12-06T12:34:56.000Z'),
    });
    expect(report.probedAt).toBe('2026-12-06T12:34:56.000Z');
  });
});

describe('M0-03 fake scenarios', () => {
  it('unavailable: a closed endpoint fails reachability (fail closed)', async () => {
    const endpoint = await fake();
    const url = endpoint.url;
    await endpoint.close();

    const report = await probeProvider(settings(url));
    expect(report.checks).toHaveLength(5);
    expect(checkOf(report, 'reachability')?.status).toBe('unproven');
    expect(checkOf(report, 'reachability')?.detail).toContain('unreachable');
    for (const id of PROBE_CHECK_IDS) {
      if (id !== 'reachability') {
        expect(checkOf(report, id)?.status, id).toBe('unproven');
      }
    }
    expect(report.allRolesPermitted).toBe(false);
    for (const gate of report.roles) {
      expect(gate.permitted).toBe(false);
    }
  });

  it('wrong key: authentication fails and stays actionable', async () => {
    const expected = ['correct', '-', 'k', 'e', 'y'].join('');
    const endpoint = await fake({ requireApiKey: expected });

    const wrong = await probeProvider(settings(endpoint.url), {
      apiKey: ['wrong', '-', 'key'].join(''),
    });
    expect(checkOf(wrong, 'reachability')?.status).toBe('supported');
    const auth = checkOf(wrong, 'authentication');
    expect(auth?.status).toBe('unproven');
    expect(auth?.detail).toContain('authentication failed');
    expect(auth?.detail).toContain('401');
    expect(wrong.allRolesPermitted).toBe(false);

    const right = await probeProvider(settings(endpoint.url), { apiKey: expected });
    expect(checkOf(right, 'authentication')?.status).toBe('supported');
    expect(right.allRolesPermitted).toBe(true);
  });

  it('bad schema: an invalid models body fails schema validation', async () => {
    const endpoint = await fake({ badSchema: true });
    const report = await probeProvider(settings(endpoint.url));

    expect(checkOf(report, 'reachability')?.status).toBe('supported');
    expect(checkOf(report, 'authentication')?.status).toBe('supported');
    const availability = checkOf(report, 'model-availability');
    expect(availability?.status).toBe('unproven');
    expect(availability?.detail).toContain('schema validation');
    expect(report.allRolesPermitted).toBe(false);
  });

  it('missing capabilities: tool-calling/JSON-mode are rejected by the endpoint', async () => {
    const endpoint = await fake({ missingCapabilities: true });
    const report = await probeProvider(settings(endpoint.url));

    expect(checkOf(report, 'reachability')?.status).toBe('supported');
    expect(checkOf(report, 'model-availability')?.status).toBe('supported');
    expect(checkOf(report, 'tool-calling')?.status).toBe('unsupported');
    expect(checkOf(report, 'structured-output')?.status).toBe('unsupported');
    expect(report.allRolesPermitted).toBe(false);
    const gate = gateOf(report, 'coordinator');
    expect(gate?.permitted).toBe(false);
    expect(gate?.denialReason).toContain('provider check');
  });

  it('default model not offered: availability fails and roles deny on the alias', async () => {
    const endpoint = await fake({ models: ['some-other-model'] });
    const report = await probeProvider(settings(endpoint.url));

    const availability = checkOf(report, 'model-availability');
    expect(availability?.status).toBe('unsupported');
    expect(availability?.detail).toContain('not offered');
    expect(checkOf(report, 'tool-calling')?.status).toBe('unproven');
    const gate = gateOf(report, 'coordinator');
    expect(gate?.permitted).toBe(false);
    expect(gate?.denialReason).toContain('not offered by the endpoint');
  });

  it('timeout: a slow endpoint fails reachability within the probe budget', async () => {
    const endpoint = await fake({ latencyMs: 500 });
    const report = await probeProvider(settings(endpoint.url), { timeoutMs: 50 });
    const reachability = checkOf(report, 'reachability');
    expect(reachability?.status).toBe('unproven');
    expect(reachability?.detail).toContain('timed out');
  });
});

describe('role gates + local-only eligibility', () => {
  it('marks a cloud reviewer route: permitted normally, denied for local-only', async () => {
    const endpoint = await fake({ models: ['fake-local', 'cloud-fallback'] });
    const report = await probeProvider(
      settings(endpoint.url, {
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
        ],
        roleOverrides: { reviewer: 'cloud-fallback' },
      }),
    );

    const coordinator = gateOf(report, 'coordinator');
    expect(coordinator?.localOnlyAllowed).toBe(true);
    expect(coordinator?.permitted).toBe(true);

    const reviewer = gateOf(report, 'reviewer');
    expect(reviewer?.alias).toBe('cloud-fallback');
    expect(reviewer?.classification).toBe('cloud');
    expect(reviewer?.localOnlyAllowed).toBe(false);
    // A non-local-only task may still use the reviewer route...
    expect(reviewer?.permitted).toBe(true);
    // ...but the report makes the local-only denial actionable.
    expect(reviewer?.denialReason).toBeUndefined();
  });

  it('fails closed when stored settings disagree with the consistency rules', async () => {
    const endpoint = await fake();
    const report = await probeProvider(settings(endpoint.url, { defaultModel: 'ghost' }));
    const gate = gateOf(report, 'coordinator');
    expect(gate?.alias).toBe('unknown');
    expect(gate?.permitted).toBe(false);
    expect(gate?.denialReason).toContain('not a configured alias');
    // The endpoint checks themselves still ran (the endpoint is fine).
    expect(checkOf(report, 'reachability')?.status).toBe('supported');
  });

  it('never leaks the credential into the report', async () => {
    const expected = ['s', 'e', 'c', 'r', 'e', 't', '-', 'v', 'a', 'l'].join('');
    const endpoint = await fake({ requireApiKey: expected });
    const report = await probeProvider(settings(endpoint.url), { apiKey: expected });
    expect(JSON.stringify(report)).not.toContain(expected);
  });
});

describe('probe transport failures (stubbed fetch)', () => {
  function stubFetch(response: Response | (() => Promise<Response>)): typeof fetch {
    return (async () =>
      typeof response === 'function' ? await response() : response) as typeof fetch;
  }

  it('maps a 500 to an unproven reachability failure', async () => {
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: stubFetch(new Response('boom', { status: 500 })),
    });
    expect(checkOf(report, 'reachability')?.status).toBe('unproven');
    expect(checkOf(report, 'reachability')?.detail).toContain('500');
  });

  it('maps an unparseable models body to a schema failure', async () => {
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: stubFetch(
        new Response('not json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    });
    expect(checkOf(report, 'model-availability')?.detail).toContain('not valid JSON');
  });

  it('maps capability-request failures onto their checks', async () => {
    // models OK, then the capability requests fail in different ways.
    const responses = [
      new Response(JSON.stringify({ data: [{ id: 'fake-local' }] }), { status: 200 }),
      new Response('boom', { status: 503 }),
      new Response(JSON.stringify({ choices: 'nope' }), { status: 200 }),
    ];
    let index = 0;
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: (async (): Promise<Response> => {
        const next = responses[Math.min(index, responses.length - 1)]!;
        index += 1;
        return next;
      }) as unknown as typeof fetch,
    });
    expect(checkOf(report, 'tool-calling')?.status).toBe('unproven');
    expect(checkOf(report, 'tool-calling')?.detail).toContain('503');
    expect(checkOf(report, 'structured-output')?.status).toBe('unproven');
    expect(checkOf(report, 'structured-output')?.detail).toContain('schema validation');
    expect(report.allRolesPermitted).toBe(false);
  });
});

describe('structured-output + role-override probing (F3 review P2)', () => {
  /** A fetch stub that routes on the request URL + completion body. */
  function routedFetch(
    models: string[],
    completionFor: (model: unknown, wantsJson: boolean) => Response,
  ): typeof fetch {
    return (async (input: unknown, init?: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
          status: 200,
        });
      }
      const raw = (init as { body?: string } | undefined)?.body;
      const parsed = (raw === undefined ? {} : JSON.parse(raw)) as Record<string, unknown>;
      const wantsJson =
        (parsed.response_format as { type?: string } | undefined)?.type === 'json_object';
      const wantsTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      const response = completionFor(parsed.model, wantsJson);
      if (!wantsTools || response.status !== 200) {
        return response;
      }
      // Tool-calling requests get a real tool call, not plain text.
      const body = (await response.clone().json()) as {
        choices: Array<{ message: Record<string, unknown> }>;
      };
      body.choices[0].message.tool_calls = [
        { id: 'call-1', type: 'function', function: { name: 'probe_tool', arguments: '{}' } },
      ];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
  }

  const completion = (content: string): Response =>
    new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
      status: 200,
    });

  it('marks structured-output unsupported when the model answers plain text in JSON mode', async () => {
    // The endpoint ignores response_format and returns PLAIN TEXT for the
    // JSON-mode request. The probe must NOT report structured-output as
    // supported (that would fail the role gate open).
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: routedFetch(['fake-local'], (_model, wantsJson) =>
        wantsJson ? completion('I am plain text, not JSON') : completion('ok'),
      ),
    });
    expect(checkOf(report, 'tool-calling')?.status).toBe('supported');
    expect(checkOf(report, 'structured-output')?.status).toBe('unsupported');
    expect(checkOf(report, 'structured-output')?.detail).toContain('plain text');
    expect(report.allRolesPermitted).toBe(false);
    for (const gate of report.roles) {
      expect(gate.permitted).toBe(false);
    }
  });

  it('pins the capability-probe token budget for reasoning models', async () => {
    // A reasoning model spends tokens on reasoning_content before any
    // tool call or JSON content appears; at max_tokens: 1 it can never
    // prove capability. The probes must send a generous budget, and a
    // model that only answers within that budget must be reported
    // supported — while a plain-text answer must still fail.
    const seen: Record<string, number | undefined> = {};
    const budgetFetch = (async (input: unknown, init?: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fake-local' }] }), { status: 200 });
      }
      const parsed = JSON.parse((init as { body?: string } | undefined)?.body ?? '{}') as Record<
        string,
        unknown
      >;
      const wantsJson =
        (parsed.response_format as { type?: string } | undefined)?.type === 'json_object';
      seen[wantsJson ? 'json' : 'tool'] = parsed.max_tokens as number | undefined;
      if (wantsJson) {
        return completion(
          typeof parsed.max_tokens === 'number' && parsed.max_tokens >= 256
            ? '{"ok": true}'
            : 'I am plain text, not JSON',
        );
      }
      // Tool-calling request: the fake must return a real tool call,
      // not plain text, for the probe to report it supported.
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'probe_tool', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: budgetFetch,
    });
    expect(seen.json).toBe(256);
    expect(seen.tool).toBe(256);
    expect(checkOf(report, 'structured-output')?.status).toBe('supported');
    expect(checkOf(report, 'tool-calling')?.status).toBe('supported');
  });

  it('does not report tool calling supported for malformed or unrelated tool calls', async () => {
    const fetchWithToolCalls = (toolCalls: unknown): typeof fetch =>
      (async (input: unknown): Promise<Response> => {
        if (String(input).endsWith('/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'fake-local' }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: null, tool_calls: toolCalls } }],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;
    for (const toolCalls of [
      [null],
      [{ type: 'function', function: { name: 'unrelated_tool', arguments: '{}' } }],
      [{ type: 'function' }],
      // Right function name, but missing call id.
      [{ type: 'function', function: { name: 'probe_tool', arguments: '{}' } }],
      // Right function name, but arguments are not a JSON object.
      [
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'probe_tool', arguments: 'not-json' },
        },
      ],
    ]) {
      const report = await probeProvider(settings('https://example.invalid'), {
        fetchImpl: fetchWithToolCalls(toolCalls),
      });
      expect(checkOf(report, 'tool-calling')?.status).toBe('unproven');
    }
  });

  it('probes a role override model itself and denies it on its OWN capabilities', async () => {
    // The default model is capable; the reviewer override ('weak-model')
    // ignores JSON mode. The override must be probed ITSELF (not inherit
    // the default's results) and denied on its own failure.
    const report = await probeProvider(
      settings('https://example.invalid', {
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'weak-model', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: { reviewer: 'weak-model' },
      }),
      {
        fetchImpl: routedFetch(['fake-local', 'weak-model'], (model, wantsJson) =>
          model === 'weak-model' && wantsJson
            ? completion('plain text from the weak model')
            : completion(wantsJson ? '{"ok":true}' : 'ok'),
        ),
      },
    );
    // Default-model roles are permitted...
    expect(gateOf(report, 'coordinator')?.permitted).toBe(true);
    expect(gateOf(report, 'worker')?.permitted).toBe(true);
    // ...the override role is denied on ITS OWN probe (it was probed
    // itself, not inherited from the default model).
    const reviewer = gateOf(report, 'reviewer');
    expect(reviewer?.alias).toBe('weak-model');
    expect(reviewer?.permitted).toBe(false);
    expect(reviewer?.denialReason).toContain('provider check');
    expect(report.allRolesPermitted).toBe(false);
  });

  it('exposes the ALIAS-OWN capability evidence on each role gate (F5-1 review P2-4)', async () => {
    // The persisted evidence behind a role decision must be the role
    // ALIAS's own probe results — the report's headline checks reflect
    // the DEFAULT model and never substantiate an override.
    const report = await probeProvider(
      settings('https://example.invalid', {
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'weak-model', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: { reviewer: 'weak-model' },
      }),
      {
        fetchImpl: routedFetch(['fake-local', 'weak-model'], (model, wantsJson) =>
          model === 'weak-model' && wantsJson
            ? completion('plain text from the weak model')
            : completion(wantsJson ? '{"ok":true}' : 'ok'),
        ),
      },
    );
    // The default-model gates carry the DEFAULT alias's own results...
    const coordinator = gateOf(report, 'coordinator');
    expect(coordinator?.aliasCapabilities?.toolCalling.status).toBe('supported');
    expect(coordinator?.aliasCapabilities?.structuredOutput.status).toBe('supported');
    // ...the reviewer gate carries the OVERRIDE alias's own results —
    // structured-output unsupported (it ignores JSON mode), which is
    // exactly why the gate denies.
    const reviewer = gateOf(report, 'reviewer');
    expect(reviewer?.aliasCapabilities?.toolCalling.status).toBe('supported');
    expect(reviewer?.aliasCapabilities?.structuredOutput.status).toBe('unsupported');
    expect(reviewer?.aliasCapabilities?.structuredOutput.detail).toContain('plain text');
  });

  it('the headline checks stay the DEFAULT model even when an override is permitted', async () => {
    // Mirror scenario: the DEFAULT model fails the capability probes but
    // the reviewer override is capable — the reviewer gate permits on its
    // OWN evidence while the headline checks report the default's failure.
    const report = await probeProvider(
      settings('https://example.invalid', {
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'strong-reviewer', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: { reviewer: 'strong-reviewer' },
      }),
      {
        fetchImpl: routedFetch(['fake-local', 'strong-reviewer'], (model, wantsJson) =>
          model === 'fake-local'
            ? completion('plain text from the weak default')
            : completion(wantsJson ? '{"ok":true}' : 'ok'),
        ),
      },
    );
    // Headline capability checks = the DEFAULT model: its tool probe
    // passes but its JSON-mode probe fails (plain text) — the headline
    // never claims the override's capabilities.
    expect(checkOf(report, 'tool-calling')?.status).toBe('supported');
    expect(checkOf(report, 'structured-output')?.status).toBe('unsupported');
    // The reviewer gate is permitted on the OVERRIDE's own evidence...
    const reviewer = gateOf(report, 'reviewer');
    expect(reviewer?.permitted).toBe(true);
    expect(reviewer?.aliasCapabilities?.toolCalling.status).toBe('supported');
    expect(reviewer?.aliasCapabilities?.structuredOutput.status).toBe('supported');
    // ...and the default-model roles deny on their own.
    expect(gateOf(report, 'coordinator')?.permitted).toBe(false);
  });

  it('aliasCapabilities is absent when capabilities were not probed', async () => {
    // The models stage fails: no capability results exist for ANY alias.
    const report = await probeProvider(settings('https://example.invalid'), {
      fetchImpl: routedFetch([], () => completion('never reached')),
    });
    for (const gate of report.roles) {
      expect(gate.aliasCapabilities).toBeUndefined();
    }
  });
});

describe('parseInvocationUsage', () => {
  it('treats a missing usage object as "not provided"', () => {
    expect(parseInvocationUsage(undefined)).toEqual({ ok: true, usage: null });
    expect(parseInvocationUsage(null)).toEqual({ ok: true, usage: null });
  });

  it('normalizes a valid usage object', () => {
    const result = parseInvocationUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      cost: 0.002,
      currency: 'USD',
      extra_provider_field: 'ignored',
    });
    expect(result).toEqual({
      ok: true,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cost: 0.002,
        currency: 'USD',
      },
    });
  });

  it('accepts a partial usage object (no total/cost/currency)', () => {
    const result = parseInvocationUsage({ prompt_tokens: 3, completion_tokens: 2 });
    expect(result).toEqual({
      ok: true,
      usage: {
        promptTokens: 3,
        completionTokens: 2,
        totalTokens: null,
        cost: null,
        currency: null,
      },
    });
  });

  it('refuses invalid numbers, currency and inconsistent totals', () => {
    expect(parseInvocationUsage({ prompt_tokens: -1, completion_tokens: 1 }).ok).toBe(false);
    expect(parseInvocationUsage({ prompt_tokens: 1.5, completion_tokens: 1 }).ok).toBe(false);
    expect(parseInvocationUsage({ prompt_tokens: 1, completion_tokens: 1, cost: -0.5 }).ok).toBe(
      false,
    );
    expect(
      parseInvocationUsage({
        prompt_tokens: 1,
        completion_tokens: 1,
        cost: Number.POSITIVE_INFINITY,
      }).ok,
    ).toBe(false);
    const badCurrency = parseInvocationUsage({
      prompt_tokens: 1,
      completion_tokens: 1,
      currency: 'DOLLARS',
    });
    expect(badCurrency.ok).toBe(false);
    const badTotal = parseInvocationUsage({
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 99,
    });
    expect(badTotal.ok).toBe(false);
    if (!badTotal.ok) {
      expect(badTotal.reason).toContain('does not match');
    }
  });
});

describe('fake usage scenarios feed the parser (M0-03 usage evidence)', () => {
  async function usageFromFake(
    mode: 'reported' | 'missing' | 'invalid-cost' | 'invalid-currency',
  ): Promise<UsageParseResult> {
    const endpoint = await fake({ usageMode: mode });
    const response = await fetch(`${endpoint.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fake-local', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { usage?: unknown };
    return parseInvocationUsage(body.usage);
  }

  it('reported / missing / invalid-cost / invalid-currency', async () => {
    expect(await usageFromFake('reported')).toMatchObject({
      ok: true,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(await usageFromFake('missing')).toEqual({ ok: true, usage: null });
    expect((await usageFromFake('invalid-cost')).ok).toBe(false);
    expect((await usageFromFake('invalid-currency')).ok).toBe(false);
  });
});

describe('fake request handling', () => {
  it('rejects a malformed body and unknown routes', async () => {
    const endpoint = await fake();
    const malformed = await fetch(`${endpoint.url}/v1/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-json',
    });
    // A POST to /v1/models is an unknown route — but the body is read
    // first; invalid JSON answers 400 before routing.
    expect(malformed.status).toBe(400);

    const unknown = await fetch(`${endpoint.url}/v1/nope`);
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toContain(
      'no route',
    );
  });

  it('records authorization headers for assertions', async () => {
    const expected = ['r', 'e', 'c', '-', 'k', 'e', 'y'].join('');
    const endpoint = await fake({ requireApiKey: expected });
    const ok = await fetch(`${endpoint.url}/v1/models`, {
      headers: { authorization: `Bearer ${expected}` },
    });
    expect(ok.status).toBe(200);
    const denied = await fetch(`${endpoint.url}/v1/models`, {
      headers: { authorization: 'Bearer wrong' },
    });
    expect(denied.status).toBe(401);
    const recorded = endpoint.requests();
    expect(recorded).toHaveLength(2);
    expect(recorded[0]?.authorization).toBe(`Bearer ${expected}`);
    expect(recorded[1]?.authorization).toBe('Bearer wrong');
  });

  it('honors responseText, a zero latency and the default model fallback', async () => {
    const endpoint = await fake({ latencyMs: 0, responseText: 'custom-ok' });
    const response = await fetch(`${endpoint.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(body.choices[0]?.message.content).toBe('custom-ok');
    // No model field in the request: the fake falls back to its first
    // served alias.
    expect(body.model).toBe('fake-local');
  });

  it('close is idempotent', async () => {
    const endpoint = await fake();
    await endpoint.close();
    await endpoint.close();
  });
});

describe('provider error factories (F3.2 additions)', () => {
  it('providerNotConfiguredError is a typed 409', () => {
    const error = providerNotConfiguredError();
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain('not configured');
  });

  it('localOnlyDenialError stays a typed 403', () => {
    expect(localOnlyDenialError('a', 'b').statusCode).toBe(403);
  });
});

// --- F5-3 slice 3: route-targeted fallback capability evidence --------------
// The fallback re-dispatch capability-verifies the TARGET alternative's OWN
// alias (never inheriting the default model's results — the gap-8 rule):
// probeProvider takes optional extraAliases to probe and reports their
// own availability + capability evidence.
describe('probeProvider extraAliases (F5-3 slice 3 route-targeted fallback)', () => {
  const multiSettings = (endpoint: string): ProviderSettings =>
    settings(endpoint, {
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
      ],
      reviewerAlternatives: ['fake-alt'],
    });

  function completionModels(report_: LitellmFake): string[] {
    return report_
      .requests()
      .filter((r) => r.url === '/v1/chat/completions')
      .map((r) => ((r.body ?? {}) as { model?: string }).model ?? '');
  }

  it('probes the extra alias ITSELF and reports its availability + capabilities', async () => {
    const f = await fake({ models: ['fake-local', 'fake-alt'] });
    const report = await probeProvider(multiSettings(f.url), {}, { extraAliases: ['fake-alt'] });
    const gate = report.extraAliasGates.find((g) => g.alias === 'fake-alt');
    expect(gate).toBeDefined();
    expect(gate?.aliasAvailable).toBe(true);
    expect(gate?.capabilities?.toolCalling.status).toBe('supported');
    expect(gate?.capabilities?.structuredOutput.status).toBe('supported');
    // The endpoint capability-probed the extra alias ITSELF (tool-calling
    // + JSON mode) — never inheriting the default model's results.
    expect(completionModels(f).filter((m) => m === 'fake-alt')).toHaveLength(2);
  });

  it('reports aliasAvailable=false for an extra alias the endpoint does not offer', async () => {
    const f = await fake({ models: ['fake-local'] });
    const report = await probeProvider(multiSettings(f.url), {}, { extraAliases: ['fake-alt'] });
    const gate = report.extraAliasGates.find((g) => g.alias === 'fake-alt');
    expect(gate?.aliasAvailable).toBe(false);
  });

  it('does not capability-probe an extra alias already probed as a role alias (dedup)', async () => {
    const f = await fake({ models: ['fake-local', 'fake-alt'] });
    await probeProvider(multiSettings(f.url), {}, { extraAliases: ['fake-local'] });
    // 'fake-local' is the default model: probed ONCE (2 capability
    // requests), never a second time just because it was named extra.
    expect(completionModels(f).filter((m) => m === 'fake-local')).toHaveLength(2);
  });

  it('reports the extra gates (unavailable, no capabilities) when the models stage failed', async () => {
    const f = await fake();
    await f.close(); // the unavailable scenario
    const report = await probeProvider(multiSettings(f.url), {}, { extraAliases: ['fake-alt'] });
    expect(report.extraAliasGates).toHaveLength(1);
    const gate = report.extraAliasGates[0]!;
    expect(gate.alias).toBe('fake-alt');
    expect(gate.aliasAvailable).toBe(false);
    expect(gate.capabilities).toBeUndefined();
  });

  it('reports an empty extraAliasGates when no extra aliases were requested', async () => {
    const f = await fake({ models: ['fake-local'] });
    const report = await probeProvider(multiSettings(f.url));
    expect(report.extraAliasGates).toEqual([]);
  });
});
