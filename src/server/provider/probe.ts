/**
 * Provider probe (F3).
 *
 * Technical specification: "Probe reachability, authentication, model
 * availability and structured-output/tool-call capability before
 * permitting the dependent role. Report provider failure separately
 * from a worker or reviewer finding."
 *
 * The probe is a READ-ONLY diagnostic: it performs the endpoint's
 * public discovery calls (GET /v1/models, a minimal tool-calling and a
 * minimal JSON-mode completion request) and reports one check per
 * capability. Failures stay provider-side facts (check + detail); the
 * run/review layer records them separately from worker findings.
 *
 * Fail-closed: a role is permitted only when EVERY check reports
 * 'supported' and the role's alias is actually offered by the endpoint.
 * Local-only eligibility (operator-confirmed local alias) is reported
 * per role; the role-call layer (F3.4) enforces it for local-only
 * tasks via localOnlyDenialError.
 *
 * Transport rules mirror the settings rules: redirects are refused
 * (redirect: 'error'), requests are bounded by a timeout, and the
 * optional environment credential is sent as a Bearer token only when
 * present — its value never appears in any report field.
 */
import { z } from 'zod';
import {
  PROVIDER_ROLES,
  evaluateLocalOnlyRoute,
  litellmApiKeyFromEnv,
  resolveModelRouteForRole,
  type ProviderRole,
  type ProviderSettings,
  type RouteClassification,
} from './settings.js';

/** The probe checks, in evaluation order. */
export const PROBE_CHECK_IDS = [
  'reachability',
  'authentication',
  'model-availability',
  'tool-calling',
  'structured-output',
] as const;
export type ProbeCheckId = (typeof PROBE_CHECK_IDS)[number];

/**
 * Same status vocabulary as the workspace capability probes: a check
 * only disables a dependent role when it is not 'supported'
 * (fail-closed).
 */
export type ProbeCheckStatus = 'supported' | 'unsupported' | 'unproven';

export interface ProbeCheck {
  id: ProbeCheckId;
  status: ProbeCheckStatus;
  detail: string;
  /**
   * Round-2 P2-d (request d1347051): the DISCOVERY transport/HTTP
   * disposition for a reachability failure — 'transient' (connection
   * refused / timeout / a transient HTTP status: the infrastructure
   * outage the reviewer retry window exists for) vs 'permanent' (the
   * endpoint answered with a permanent HTTP rejection, e.g. 404/400 on
   * /v1/models — a retry must not chase it). Absent for successes and
   * for the non-reachability checks (authentication / model-availability
   * are permanent by nature and handled separately).
   */
  disposition?: 'transient' | 'permanent';
}

export interface ProbeRoleGate {
  role: ProviderRole;
  alias: string;
  classification: RouteClassification;
  /** The endpoint offers the role's alias. */
  aliasAvailable: boolean;
  /**
   * Local-only routing allowed (operator-confirmed local alias);
   * false for cloud/unknown/unconfirmed routes.
   */
  localOnlyAllowed: boolean;
  /** The role may run for a NON-local-only task: every check supported + alias offered. */
  permitted: boolean;
  /** Why the role is not permitted (absent when permitted). */
  denialReason?: string;
  /**
   * The role ALIAS's OWN capability probe results (F5-1 review P2-4).
   * The report's headline `checks` reflect the DEFAULT model; a role
   * override is gated on ITS OWN alias's probes — the persisted evidence
   * behind a role decision must be this alias's results, never the
   * default model's headline. Absent when capabilities were not probed
   * (e.g. the models stage failed or the alias failed resolution).
   */
  aliasCapabilities?: { toolCalling: ProbeCheck; structuredOutput: ProbeCheck };
}

export interface ProbeReport {
  endpoint: string;
  probedAt: string;
  checks: ProbeCheck[];
  roles: ProbeRoleGate[];
  /** True when every role gate is permitted (the headline verdict). */
  allRolesPermitted: boolean;
  /**
   * F5-3 slice 3 (route-targeted fallback): the capability evidence for
   * the EXTRA aliases the caller named (`probeProvider` options) — each
   * probed ITSELF (the gap-8 rule: an alias that may serve the reviewer
   * never inherits the default model's results), with the endpoint's
   * availability. Empty when no extra aliases were requested. The
   * route-targeted dispatch gates the target on `aliasAvailable` AND
   * both capabilities being supported.
   */
  extraAliasGates: ProbeExtraAliasGate[];
}

/** One extra alias's availability + OWN capability evidence (F5-3 slice 3). */
export interface ProbeExtraAliasGate {
  alias: string;
  /** The endpoint offers the alias (false when the models stage failed). */
  aliasAvailable: boolean;
  /**
   * The alias's OWN capability probe results. Absent when capabilities
   * were not probed (the models stage failed — the report's headline
   * checks already record why).
   */
  capabilities?: { toolCalling: ProbeCheck; structuredOutput: ProbeCheck };
}

export interface ProbeDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Per-request timeout in ms (default PROBE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** API key override (default: the environment credential). */
  apiKey?: string;
  /** fetch implementation override (tests). */
  fetchImpl?: typeof fetch;
}

/** Bounded probe requests: a hung endpoint must not wedge the route. */
export const PROBE_TIMEOUT_MS = 10_000;

const modelsListSchema = z.object({
  data: z.array(z.object({ id: z.string() }).passthrough()),
});

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ role: z.string(), content: z.unknown() }).passthrough(),
      }),
    )
    .min(1),
});

/** True when the completion content is a string holding a JSON object. */
function isJsonObjectString(content: unknown): boolean {
  if (typeof content !== 'string') {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function joinUrl(endpoint: string, path: string): string {
  return `${endpoint.replace(/\/+$/, '')}${path}`;
}

/**
 * Round-2 P2-d (request d1347051): the discovery HTTP statuses that are a
 * TRANSIENT infrastructure outage (the retry window exists for them) — the
 * same vocabulary as the role-call classification (408 / 429 / 5xx). Every
 * other non-OK discovery status (e.g. 404 / 400 on /v1/models) is a
 * PERMANENT rejection a retry must not chase.
 */
function isTransientDiscoveryStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Best-effort error message extraction (never includes credentials). */
async function errorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    const message = body?.error?.message;
    if (typeof message === 'string' && message !== '') {
      return `HTTP ${String(response.status)}: ${message}`;
    }
  } catch {
    // Unparseable error body — the status alone is the detail.
  }
  return `HTTP ${String(response.status)}`;
}

interface ProbeTransport {
  /** The models response, or the failure that stopped it. */
  models:
    | { ok: true; aliases: string[] }
    | {
        ok: false;
        /**
         * True when an HTTP response WAS received (reachability proved
         * itself even though a later check failed — a 401 or an invalid
         * body means the endpoint answered); false when nothing came
         * back (unreachable/timeout).
         */
        reached: boolean;
        check: ProbeCheckId;
        detail: string;
        /** Round-2 P2-d: the discovery disposition (transient vs permanent
         *  HTTP) — carried for the reachability check so the dispatch can
         *  classify a discovery failure's retryability. Absent for the
         *  authentication / model-availability checks. */
        disposition?: 'transient' | 'permanent';
      };
}

/**
 * GET /v1/models: reachability + authentication + schema validation.
 * Maps the transport outcomes onto the checks.
 */
async function probeModels(
  settings: ProviderSettings,
  deps: ProbeDeps,
  signal: AbortSignal,
): Promise<ProbeTransport['models']> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiKey = deps.apiKey ?? litellmApiKeyFromEnv();
  let response: Response;
  try {
    response = await fetchImpl(joinUrl(settings.endpoint, '/v1/models'), {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      redirect: 'error',
      signal,
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reached: false,
      check: 'reachability',
      // Round-2 P2-d: no response at all (connection refused / timeout) is
      // the TRANSIENT infrastructure outage the retry window exists for.
      disposition: 'transient',
      detail: timedOut
        ? 'endpoint timed out (no response within the probe budget)'
        : `endpoint unreachable: ${message}`,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      reached: true,
      check: 'authentication',
      detail: `authentication failed — ${await errorDetail(response)}`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      reached: true,
      check: 'reachability',
      // Round-2 P2-d: the endpoint ANSWERED, so the disposition is the
      // HTTP status's — a transient status (408/429/5xx) is retryable, a
      // permanent rejection (e.g. 404/400) is not.
      disposition: isTransientDiscoveryStatus(response.status) ? 'transient' : 'permanent',
      detail: `unexpected status — ${await errorDetail(response)}`,
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      reached: true,
      check: 'model-availability',
      detail: 'models response is not valid JSON',
    };
  }
  const parsed = modelsListSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      reached: true,
      check: 'model-availability',
      detail: 'models response failed schema validation',
    };
  }
  return { ok: true, aliases: parsed.data.data.map((entry) => entry.id) };
}

/** One capability completion request (tool-calling or JSON mode). */
async function probeCapability(
  settings: ProviderSettings,
  deps: ProbeDeps,
  signal: AbortSignal,
  alias: string,
  payload: Record<string, unknown>,
  options: { requireJsonContent?: boolean } = {},
): Promise<ProbeCheck> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiKey = deps.apiKey ?? litellmApiKeyFromEnv();
  let response: Response;
  try {
    response = await fetchImpl(joinUrl(settings.endpoint, '/v1/chat/completions'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      redirect: 'error',
      signal,
      body: JSON.stringify({ model: alias, ...payload }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: 'tool-calling', status: 'unproven', detail: `request failed: ${message}` };
  }
  if (response.status === 400) {
    // The endpoint explicitly rejected the capability request.
    return {
      id: 'tool-calling',
      status: 'unsupported',
      detail: `endpoint rejected the capability request — ${await errorDetail(response)}`,
    };
  }
  if (!response.ok) {
    return {
      id: 'tool-calling',
      status: 'unproven',
      detail: `unexpected status — ${await errorDetail(response)}`,
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      id: 'tool-calling',
      status: 'unproven',
      detail: 'completion response is not valid JSON',
    };
  }
  if (!completionSchema.safeParse(body).success) {
    return {
      id: 'tool-calling',
      status: 'unproven',
      detail: 'completion response failed schema validation',
    };
  }
  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    // Request acceptance alone does not prove tool calling: the
    // response must actually carry a tool call.
    const message = (body as { choices: Array<{ message?: { tool_calls?: unknown } }> }).choices[0]
      ?.message;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const isProbeCall = (call: unknown): boolean => {
      if (typeof call !== 'object' || call === null) {
        return false;
      }
      const candidate = call as {
        id?: unknown;
        type?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      if (
        typeof candidate.id !== 'string' ||
        candidate.id.length === 0 ||
        candidate.type !== 'function' ||
        candidate.function?.name !== 'probe_tool' ||
        typeof candidate.function.arguments !== 'string'
      ) {
        return false;
      }
      try {
        const parsed: unknown = JSON.parse(candidate.function.arguments);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    if (!calls.some(isProbeCall)) {
      return {
        id: 'tool-calling',
        status: 'unproven',
        detail: 'endpoint accepted the request but returned no valid probe_tool call',
      };
    }
  }
  if (
    options.requireJsonContent === true &&
    !isJsonObjectString(
      (body as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message
        ?.content,
    )
  ) {
    // F3 review P2 (gap 8): structured output must actually be honored.
    // A model that ignores response_format and answers with plain text
    // does NOT support structured output — reporting it 'supported'
    // would fail the role gate open.
    return {
      id: 'tool-calling',
      status: 'unsupported',
      detail: 'model returned plain text instead of the requested JSON object',
    };
  }
  return { id: 'tool-calling', status: 'supported', detail: 'capability request accepted' };
}

/**
 * The distinct model aliases the probe must capability-test: the
 * default model plus every alias the role overrides resolve to (F3
 * review P2, gap 8 — each override model is probed itself, never
 * inheriting the default model's results). Aliases that fail route
 * resolution are skipped; the role gate reports the problem.
 */
function collectRoleAliases(settings: ProviderSettings): string[] {
  const aliases = new Set<string>([settings.defaultModel]);
  for (const role of PROVIDER_ROLES) {
    try {
      aliases.add(resolveModelRouteForRole(settings, role).alias);
    } catch {
      // Resolution problem — the role gate reports it; nothing to probe.
    }
  }
  return [...aliases];
}

/**
 * Probe the configured endpoint. Read-only: no state is written, and
 * the report is safe to render (no credential values, no request
 * bodies). Local-only eligibility is reported per role; enforcement
 * for local-only tasks lives in the role-call layer.
 *
 * F5-3 slice 3 (route-targeted fallback): `options.extraAliases` names
 * additional aliases to capability-probe THEMSELVES (the gap-8 rule —
 * a fallback target never inherits the default model's results) and
 * report in `extraAliasGates` with the endpoint's availability. An
 * alias already probed as a role alias is not probed twice. When
 * discovery SUCCEEDS but a headline check fails (typically a missing
 * default), the target aliases are STILL probed themselves — the
 * default's failure must never suppress the target's own evidence
 * (slice-3 review F0).
 */
export async function probeProvider(
  settings: ProviderSettings,
  deps: ProbeDeps = {},
  options: { extraAliases?: string[] } = {},
): Promise<ProbeReport> {
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const checks: ProbeCheck[] = [];

  // 1. Reachability + authentication + models list.
  const modelsResult = await probeModels(settings, deps, AbortSignal.timeout(timeoutMs));
  if (!modelsResult.ok) {
    const failedId = modelsResult.check;
    // An HTTP response DID arrive (and the failure is not reachability
    // itself): reachability proved supported; authentication proved
    // supported too unless IT is the failed check (a 2xx means the
    // credentials were accepted).
    if (modelsResult.reached && failedId !== 'reachability') {
      checks.push({
        id: 'reachability',
        status: 'supported',
        detail: 'endpoint answered the discovery request',
      });
      if (failedId !== 'authentication') {
        checks.push({
          id: 'authentication',
          status: 'supported',
          detail: 'credentials accepted (or none required)',
        });
      }
    }
    checks.push({
      id: failedId,
      status: 'unproven',
      detail: modelsResult.detail,
      // Round-2 P2-d: carry the discovery disposition (transient vs
      // permanent) for the reachability failure so the dispatch classifies
      // its retryability (a permanent /v1/models 404/400 must not consume
      // the retry budget).
      ...(modelsResult.disposition === undefined ? {} : { disposition: modelsResult.disposition }),
    });
    // Dependent checks cannot run: report them unproven (fail closed).
    for (const id of PROBE_CHECK_IDS) {
      if (id !== failedId && !checks.some((check) => check.id === id)) {
        checks.push({
          id,
          status: 'unproven',
          detail: 'not probed — an earlier check failed',
        });
      }
    }
  } else {
    checks.push({
      id: 'reachability',
      status: 'supported',
      detail: 'endpoint answered the discovery request',
    });
    checks.push({
      id: 'authentication',
      status: 'supported',
      detail:
        deps.apiKey !== undefined || litellmApiKeyFromEnv() !== undefined
          ? 'credentials accepted'
          : 'endpoint requires no credentials (or none configured)',
    });
    const defaultOffered = modelsResult.aliases.includes(settings.defaultModel);
    checks.push({
      id: 'model-availability',
      status: defaultOffered ? 'supported' : 'unsupported',
      detail: defaultOffered
        ? `default model ${settings.defaultModel} is offered`
        : `default model ${settings.defaultModel} is not offered by the endpoint`,
    });
  }

  // 2. Capability probes (tool-calling + structured output) — only
  // when the endpoint is reachable and authenticated. EACH distinct
  // alias any role resolves to is probed ITSELF (F3 review P2, gap 8):
  // a role override model must not inherit the default model's
  // capability results — an unprobed override would fail the role gate
  // open.
  const capabilityReady = checks.every((check) => check.status === 'supported');
  const capabilityByAlias = new Map<
    string,
    { toolCalling: ProbeCheck; structuredOutput: ProbeCheck }
  >();
  // F5-3 slice 3: the capability-probed alias set is the union of the
  // role aliases and the caller's extra aliases (a fallback target is
  // probed ITSELF); an alias already covered is never probed twice.
  const capabilityProbeAliases = new Set<string>(collectRoleAliases(settings));
  const extraAliases = [...new Set(options.extraAliases ?? [])];
  for (const extra of extraAliases) {
    capabilityProbeAliases.add(extra);
  }
  if (capabilityReady) {
    for (const alias of capabilityProbeAliases) {
      const toolCheck = await probeCapability(
        settings,
        deps,
        AbortSignal.timeout(timeoutMs),
        alias,
        {
          messages: [{ role: 'user', content: 'Call the probe_tool function now.' }],
          tools: [
            { type: 'function', function: { name: 'probe_tool', parameters: { type: 'object' } } },
          ],
          tool_choice: 'required',
          // Reasoning models spend tokens on reasoning_content before
          // emitting any tool call; max_tokens: 1 can never prove
          // capability. A modest budget still keeps probes cheap.
          max_tokens: 256,
        },
        { requireJsonContent: false },
      );
      const jsonCheck = await probeCapability(
        settings,
        deps,
        AbortSignal.timeout(timeoutMs),
        alias,
        {
          messages: [{ role: 'user', content: 'Return a JSON object.' }],
          response_format: { type: 'json_object' },
          // Reasoning models need headroom before JSON content
          // appears; max_tokens: 1 always failed the JSON check.
          max_tokens: 256,
        },
        { requireJsonContent: true },
      );
      capabilityByAlias.set(alias, {
        toolCalling: { ...toolCheck, id: 'tool-calling' },
        structuredOutput: { ...jsonCheck, id: 'structured-output' },
      });
    }
    // The report's headline capability checks reflect the DEFAULT model.
    const defaultCaps = capabilityByAlias.get(settings.defaultModel);
    if (defaultCaps !== undefined) {
      checks.push(defaultCaps.toolCalling, defaultCaps.structuredOutput);
    }
  } else if (modelsResult.ok) {
    // F0 (slice-3 review): the models stage SUCCEEDED — the endpoint is
    // reachable, authenticated, and discovery listed models — but a
    // headline check failed (typically: the DEFAULT model is not offered
    // by the endpoint). The default's OWN headline capability checks stay
    // unproven (its failed availability is recorded above) — but the
    // caller's TARGET aliases (options.extraAliases — fallback targets)
    // must still be capability-probed THEMSELVES: the target's OWN
    // availability (in the discovery list) + the target's OWN capability
    // probes. A missing default must never suppress the target's evidence
    // — an available fallback has to be able to recover it.
    for (const extra of extraAliases) {
      const toolCheck = await probeCapability(
        settings,
        deps,
        AbortSignal.timeout(timeoutMs),
        extra,
        {
          messages: [{ role: 'user', content: 'Call the probe_tool function now.' }],
          tools: [
            { type: 'function', function: { name: 'probe_tool', parameters: { type: 'object' } } },
          ],
          tool_choice: 'required',
          // Reasoning models spend tokens on reasoning_content before
          // emitting any tool call; max_tokens: 1 can never prove
          // capability. A modest budget still keeps probes cheap.
          max_tokens: 256,
        },
        { requireJsonContent: false },
      );
      const jsonCheck = await probeCapability(
        settings,
        deps,
        AbortSignal.timeout(timeoutMs),
        extra,
        {
          messages: [{ role: 'user', content: 'Return a JSON object.' }],
          response_format: { type: 'json_object' },
          // Reasoning models need headroom before JSON content
          // appears; max_tokens: 1 always failed the JSON check.
          max_tokens: 256,
        },
        { requireJsonContent: true },
      );
      capabilityByAlias.set(extra, {
        toolCalling: { ...toolCheck, id: 'tool-calling' },
        structuredOutput: { ...jsonCheck, id: 'structured-output' },
      });
    }
    for (const id of ['tool-calling', 'structured-output'] as const) {
      if (!checks.some((check) => check.id === id)) {
        checks.push({ id, status: 'unproven', detail: 'not probed — an earlier check failed' });
      }
    }
  } else {
    // The models stage already FAILED (unreachable / unauthenticated /
    // discovery failed): capability requests cannot mean anything — report
    // them unproven so the report always carries every check (skipping ids
    // an earlier branch already filled in).
    for (const id of ['tool-calling', 'structured-output'] as const) {
      if (!checks.some((check) => check.id === id)) {
        checks.push({ id, status: 'unproven', detail: 'not probed — an earlier check failed' });
      }
    }
  }

  // 3. Role gates — each gated on its OWN alias's capability results.
  const offeredAliases = modelsResult.ok ? modelsResult.aliases : [];
  const roles: ProbeRoleGate[] = PROVIDER_ROLES.map((role) => {
    let alias: string;
    let classification: RouteClassification;
    let localOnlyAllowed: boolean;
    let resolutionProblem: string | null = null;
    try {
      const route = resolveModelRouteForRole(settings, role);
      alias = route.alias;
      classification = route.classification;
      localOnlyAllowed = evaluateLocalOnlyRoute(settings, role).allowed;
    } catch (error) {
      alias = 'unknown';
      classification = 'unknown';
      localOnlyAllowed = false;
      resolutionProblem = error instanceof Error ? error.message : String(error);
    }
    const aliasAvailable = offeredAliases.includes(alias);
    // F3 review P2 (gap 8): the role is permitted only when ITS OWN
    // alias's capability probes succeeded — a role override model is
    // never permitted on the default model's results.
    const aliasCaps = capabilityByAlias.get(alias);
    const capabilitiesSupported =
      aliasCaps?.toolCalling.status === 'supported' &&
      aliasCaps?.structuredOutput.status === 'supported';
    const permitted = capabilitiesSupported && aliasAvailable && resolutionProblem === null;
    const denialReason =
      permitted === false
        ? (resolutionProblem ??
          (aliasAvailable === false
            ? `alias ${alias} is not offered by the endpoint`
            : 'a provider check did not succeed'))
        : undefined;
    return {
      role,
      alias,
      classification,
      aliasAvailable,
      localOnlyAllowed,
      permitted,
      ...(denialReason === undefined ? {} : { denialReason }),
      ...(aliasCaps === undefined
        ? {}
        : {
            aliasCapabilities: {
              toolCalling: aliasCaps.toolCalling,
              structuredOutput: aliasCaps.structuredOutput,
            },
          }),
    };
  });

  // F5-3 slice 3: the extra aliases' OWN availability + capability
  // evidence (capabilities absent when the models stage FAILED — the
  // headline checks already record why; the alias is unavailable. When
  // discovery SUCCEEDED but the default is missing, the target aliases
  // are still probed THEMSELVES — slice-3 review F0).
  const extraAliasGates: ProbeExtraAliasGate[] = extraAliases.map((alias) => {
    const caps = capabilityByAlias.get(alias);
    return {
      alias,
      aliasAvailable: offeredAliases.includes(alias),
      ...(caps === undefined
        ? {}
        : {
            capabilities: {
              toolCalling: caps.toolCalling,
              structuredOutput: caps.structuredOutput,
            },
          }),
    };
  });

  return {
    endpoint: settings.endpoint,
    probedAt: (deps.now?.() ?? new Date()).toISOString(),
    checks,
    roles,
    allRolesPermitted: roles.every((gate) => gate.permitted),
    extraAliasGates,
  };
}
