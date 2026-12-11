/**
 * Provider client (F3) — the role-call transport.
 *
 * Technical specification: "Support one default model, optional per-role
 * overrides and an ordered list of permitted reviewer alternatives at
 * that endpoint. Probe reachability, authentication, model availability
 * and structured-output/tool-call capability before permitting the
 * dependent role. Report provider failure separately from a worker or
 * reviewer finding. Consume usage per invocation when provided and
 * validate provider cost and currency before recording them."
 *
 * Contract:
 * - EXPLICIT role selection: the caller names the role; an unknown role
 *   is a typed 400 (no implicit fallbacks).
 * - The model route resolves through the settings (per-role override ??
 *   default) and fails closed when stored settings disagree with the
 *   consistency rules.
 * - Local-only tasks: `request.localOnly` requires an operator-confirmed
 *   local alias; the denial (typed 403) happens BEFORE any HTTP request.
 * - Transport rules mirror the probe: redirects refused, requests
 *   bounded by a timeout, the optional environment credential sent as a
 *   Bearer token only when present (never in errors or results).
 * - Provider failures are typed 502s (transport/auth/schema/parse) —
 *   the orchestration layer records them separately from worker or
 *   reviewer findings; they are never content.
 * - Usage: parsed per invocation and validated (cost/currency/token
 *   consistency) BEFORE recording — invalid usage is reported as
 *   `usageStatus: 'invalid'` and NOT returned as recordable data.
 */
import { z } from 'zod';
import {
  PROVIDER_ROLES,
  evaluateLocalOnlyRoute,
  litellmApiKeyFromEnv,
  resolveModelRouteForRole,
  type ProviderRole,
  type ProviderSettings,
} from './settings.js';
import {
  invalidSettingsError,
  localOnlyDenialError,
  providerCallError,
  providerPayloadError,
  unknownRoleError,
} from './errors.js';
import { parseInvocationUsage, type InvocationUsage } from './usage.js';

/** Bounded role calls: a hung endpoint must not wedge the request. */
export const PROVIDER_CALL_TIMEOUT_MS = 30_000;

/** Bound the outbound prompt payload (spec: bound payload sizes). */
export const MAX_ROLE_CALL_BODY_BYTES = 256 * 1024;

/** Bound the inbound completion payload (a provider must not stream unbounded). */
export const MAX_ROLE_CALL_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface RoleCallMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface RoleCallRequest {
  messages: RoleCallMessage[];
  /** Request JSON mode (planner/reviewer prompts). */
  jsonMode?: boolean;
  /** Local-only task: the resolved route must be operator-confirmed local. */
  localOnly?: boolean;
  /** Sampling knobs (bounded; merged into the request body). */
  temperature?: number;
  maxTokens?: number;
}

export type UsageStatus = 'recorded' | 'missing' | 'invalid';

export interface RoleCallResult {
  role: ProviderRole;
  /** Resolved model alias (override ?? default). */
  alias: string;
  /** Model echoed by the endpoint (falls back to the alias). */
  model: string;
  /** Assistant content ('' when the endpoint returned null content). */
  content: string;
  finishReason: string | null;
  /** Validated usage, or null when not recordable (missing/invalid). */
  usage: InvocationUsage | null;
  usageStatus: UsageStatus;
}

export interface RoleCallDeps {
  /** API key override (default: the environment credential). */
  apiKey?: string;
  /** Per-request timeout ms (default PROVIDER_CALL_TIMEOUT_MS). */
  timeoutMs?: number;
  /** fetch implementation override (tests). */
  fetchImpl?: typeof fetch;
  /**
   * Caller cancellation signal (F5-1 review round 2, P1-B): composed with
   * the timeout signal — when it aborts, the request aborts (fail closed as
   * a provider failure). The verified review dispatch uses it to abort an
   * in-flight reviewer call when the operator cancels; the single-active
   * barrier holds until the remote outcome is confirmed.
   */
  signal?: AbortSignal;
}

/**
 * The kind of a role-call TRANSPORT failure (F5-1 review round 3, P1). A
 * fetch rejection (any kind) means NO HTTP response was observed — the
 * remote provider may still be processing the request it received:
 * - 'local_abort': the caller signal aborted the request (operator
 *   cancellation);
 * - 'local_timeout': the call budget elapsed;
 * - 'request_failed': any other fetch rejection (network/DNS/etc.).
 * These are LOCAL settlements and are NEVER evidence of remote settlement —
 * the dispatch records durable uncertainty instead of a terminal failure.
 * Errors thrown AFTER a response was observed (auth/HTTP/parse) carry no
 * kind: the remote settled (the request completed at the protocol level).
 */
export type RoleCallFailureKind = 'local_abort' | 'local_timeout' | 'request_failed';

const roleCallFailureKinds = new WeakMap<object, RoleCallFailureKind>();

/** The transport-failure kind attached by `callRole` (undefined for errors
 *  thrown after an observed response, and for non-callRole errors). */
export function roleCallFailureKind(error: unknown): RoleCallFailureKind | undefined {
  return typeof error === 'object' && error !== null ? roleCallFailureKinds.get(error) : undefined;
}

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ role: z.string(), content: z.string().nullable() }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  model: z.string().optional(),
});

export function isProviderRole(value: string): value is ProviderRole {
  return (PROVIDER_ROLES as readonly string[]).includes(value);
}

/** Read a response body with a hard size bound (fail closed). */
async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    throw providerPayloadError(`response exceeds the ${String(maxBytes)}-byte bound`);
  }
  const text = await response.text();
  if (text.length > maxBytes) {
    throw providerPayloadError(`response exceeds the ${String(maxBytes)}-byte bound`);
  }
  return text;
}

/**
 * One role invocation against the configured endpoint. Throws typed
 * errors: 400 (unknown role / broken settings / oversized payload), 403
 * (local-only denial — BEFORE any HTTP request), 502 (transport, auth,
 * schema or parse failure — provider failure, recorded separately from
 * worker/reviewer findings).
 */
export async function callRole(
  settings: ProviderSettings,
  role: string,
  request: RoleCallRequest,
  deps: RoleCallDeps = {},
): Promise<RoleCallResult> {
  if (!isProviderRole(role)) {
    throw unknownRoleError(role);
  }
  if (request.messages.length === 0) {
    throw providerPayloadError('a role call requires at least one message');
  }

  // Local-only policy: deny BEFORE any request leaves the process.
  if (request.localOnly === true) {
    const evaluation = evaluateLocalOnlyRoute(settings, role);
    if (!evaluation.allowed) {
      throw localOnlyDenialError(evaluation.alias, evaluation.classification);
    }
  }

  // Resolve the model route (fail closed on inconsistent settings).
  let alias: string;
  try {
    alias = resolveModelRouteForRole(settings, role).alias;
  } catch (error) {
    if (error instanceof Error && error.name === 'ProviderError') {
      throw error;
    }
    throw invalidSettingsError(`cannot resolve the model route for ${role}`);
  }

  const body: Record<string, unknown> = {
    model: alias,
    messages: request.messages,
    ...(request.jsonMode === true ? { response_format: { type: 'json_object' } } : {}),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
  };
  const serialized = JSON.stringify(body);
  if (serialized.length > MAX_ROLE_CALL_BODY_BYTES) {
    throw providerPayloadError(
      `role call payload exceeds the ${String(MAX_ROLE_CALL_BODY_BYTES)}-byte bound`,
    );
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiKey = deps.apiKey ?? litellmApiKeyFromEnv();
  const timeoutMs = deps.timeoutMs ?? PROVIDER_CALL_TIMEOUT_MS;

  let response: Response;
  try {
    response = await fetchImpl(`${settings.endpoint.replace(/\/+$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      redirect: 'error',
      // P1-B (round 2): the caller cancellation signal composes with the
      // timeout — an operator cancellation aborts the in-flight request.
      signal:
        deps.signal === undefined
          ? AbortSignal.timeout(timeoutMs)
          : AbortSignal.any([deps.signal, AbortSignal.timeout(timeoutMs)]),
      body: serialized,
    });
  } catch (error) {
    // Round 3 (P1): classify the LOCAL settlement. A fetch rejection (any
    // kind) means no response was observed — the remote provider may still
    // be processing. The kind is attached for the caller (the dispatch
    // records durable uncertainty instead of treating a local abort/timeout
    // as remote confirmation).
    const kind: RoleCallFailureKind =
      deps.signal?.aborted === true
        ? 'local_abort'
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'local_timeout'
          : 'request_failed';
    const thrown = providerCallError(
      kind === 'local_timeout'
        ? 'endpoint timed out (no response within the call budget)'
        : `endpoint unreachable: ${error instanceof Error ? error.message : String(error)}`,
    );
    roleCallFailureKinds.set(thrown, kind);
    throw thrown;
  }

  if (response.status === 401 || response.status === 403) {
    // Upstream auth failure is a PROVIDER failure (502), never a 401 —
    // a 401 here would be confused with the app's own session expiry.
    throw providerCallError(`endpoint authentication failed (HTTP ${String(response.status)})`);
  }
  if (!response.ok) {
    throw providerCallError(`endpoint returned HTTP ${String(response.status)}`);
  }

  let text: string;
  try {
    text = await readBounded(response, MAX_ROLE_CALL_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof Error && error.name === 'ProviderError') {
      throw error;
    }
    throw providerCallError('completion response could not be read');
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    throw providerCallError('completion response is not valid JSON');
  }
  const parsed = completionSchema.safeParse(parsedBody);
  if (!parsed.success) {
    throw providerCallError('completion response failed schema validation');
  }
  const choice = parsed.data.choices[0]!;
  const message = choice.message;

  // Usage: validated BEFORE recording (spec). Invalid usage is reported,
  // never recorded as data.
  const rawUsage = (parsedBody as { usage?: unknown }).usage;
  const usageResult = parseInvocationUsage(rawUsage);
  let usage: InvocationUsage | null = null;
  let usageStatus: UsageStatus = 'missing';
  if (usageResult.ok) {
    if (usageResult.usage !== null) {
      usage = usageResult.usage;
      usageStatus = 'recorded';
    }
  } else {
    usageStatus = 'invalid';
  }

  return {
    role,
    alias,
    model: parsed.data.model ?? alias,
    content: message.content ?? '',
    finishReason: choice.finish_reason ?? null,
    usage,
    usageStatus,
  };
}
