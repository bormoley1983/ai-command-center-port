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
  evaluateLocalOnlyModel,
  evaluateLocalOnlyRoute,
  findModelRoute,
  litellmApiKeyFromEnv,
  resolveModelRouteForRole,
  type ProviderRole,
  type ProviderSettings,
} from './settings.js';
import {
  invalidSettingsError,
  localOnlyDenialError,
  offlineDenialError,
  providerCallError,
  providerPayloadError,
  unknownRoleError,
} from './errors.js';
import { evaluateOfflineRoute, isLoopbackEndpoint, type NetworkMode } from '../offline.js';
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
  /**
   * F5-3 slice 3 (route-targeted fallback): bind this EXPLICIT configured
   * alias instead of the role-resolved route (the fallback schedule's
   * recorded target). Fail closed: an alias the settings no longer offer
   * is a typed 400 BEFORE any HTTP request; the local-only backstop (when
   * requested) is evaluated against the TARGET itself.
   */
  targetRouteAlias?: string;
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
   * R3 network mode (default 'online'). In 'offline' the route is
   * evaluated against the offline gate BEFORE any HTTP request; a
   * remote endpoint or non-local alias is a typed 403 denial.
   */
  networkMode?: NetworkMode;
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
 * The kind of a role-call TRANSPORT failure (F5-1 review round 3, P1 +
 * round 4, P1). These are LOCAL settlements and are NEVER evidence of
 * remote settlement — the dispatch records durable uncertainty instead of
 * a terminal failure:
 * - 'local_abort': the caller signal aborted the request (operator
 *   cancellation) before any response was observed;
 * - 'local_timeout': the call budget elapsed before any response was
 *   observed;
 * - 'request_failed': any other fetch rejection (network/DNS/etc.) — no
 *   response was observed;
 * - 'response_incomplete': response HEADERS were observed but the body
 *   was NOT fully consumed within the bound (the body read failed —
 *   network/abort/timeout/disconnect; a declared-oversize body was refused
 *   BEFORE consumption; or the byte bound was reached BEFORE end-of-body —
 *   round 6, P2: the bound is enforced DURING consumption by a byte-counting
 *   streaming reader, so an over-cap body never buffers unbounded). fetch
 *   resolves on response headers, not body completion: the provider may
 *   still be processing/generating the response, so the outcome is
 *   unconfirmed (round 4, P1 — header receipt is NOT remote settlement).
 * Errors thrown AFTER a fully observed, within-bound response (auth/HTTP
 * status/parse/schema) carry NO kind: the remote settled (the request
 * completed at the protocol level) — terminal failures.
 */
export type RoleCallFailureKind =
  'local_abort' | 'local_timeout' | 'request_failed' | 'response_incomplete';

const roleCallFailureKinds = new WeakMap<object, RoleCallFailureKind>();

/** The transport-failure kind attached by `callRole` (undefined for errors
 *  thrown after an observed response, and for non-callRole errors). */
export function roleCallFailureKind(error: unknown): RoleCallFailureKind | undefined {
  return typeof error === 'object' && error !== null ? roleCallFailureKinds.get(error) : undefined;
}

/**
 * Round-1 P2-5 (request 4243d52a): the observed-response disposition.
 * TRANSIENT statuses (408, 429, 5xx) are marked here; the dispatch
 * records them as the retryable `provider_transient` failure code, while
 * every other observed-response failure (401/403 auth, other 4xx,
 * invalid JSON/envelope) stays the PERMANENT `provider_error` — a
 * permanent rejection must not consume the outage retry budget. Carried
 * in a WeakSet (like the failure kinds) so `callRole`'s error contract
 * is unchanged. Errors with NO observed response keep their failure
 * kinds (the dispatch's durable-uncertainty path) and are never marked.
 */
const observedTransientProviderFailures = new WeakSet<object>();

/** True for an observed-response provider failure the retry may succeed on. */
export function isTransientObservedProviderFailure(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && observedTransientProviderFailures.has(error)
  );
}

/** The retryable observed HTTP statuses (408, 429, 5xx) — round-1 P2-5. */
function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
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

/** Read a response body with a hard BYTE bound enforced DURING consumption
 *  (fail closed). Round 4 (P1): a DECLARED-oversize body is refused BEFORE
 *  consumption — the provider may still be generating it (header receipt is
 *  NOT remote settlement): the error is marked 'response_incomplete' so the
 *  dispatch records durable uncertainty.
 *
 *  Round 6 (P2, request 2438ae56): the bound is enforced with a shared
 *  BYTE-COUNTING STREAMING reader. The previous `response.text()` path
 *  buffered the entire body before any size check and compared a JavaScript
 *  (UTF-16 code unit) length against a BYTE cap — so a streamed body with no
 *  Content-Length could grow past the cap while the request was still open,
 *  and a multibyte body could exceed the cap in bytes while staying under it
 *  in code units. The reader now counts BYTES as they arrive and fails closed
 *  the moment the cap is crossed BEFORE end-of-body: the local stream is
 *  CANCELLED (closed) and the error is marked 'response_incomplete' — the
 *  remote outcome is unconfirmed (the request may still be open), so the
 *  dispatch records durable uncertainty and the single-active barrier holds.
 *  A body that completes WITHIN the bound is fully consumed (settled — the
 *  status decides; terminal, no kind). Byte counting is exact (no UTF-16
 *  drift): a multibyte body over the bound trips the cap on bytes. */
async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    const error = providerPayloadError(`response exceeds the ${String(maxBytes)}-byte bound`);
    // The body was never consumed — the remote may still be generating it.
    roleCallFailureKinds.set(error, 'response_incomplete');
    throw error;
  }
  const body = response.body;
  if (body === null) {
    // No body to consume (e.g. a 204): trivially complete within the bound.
    return '';
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        // Limit reached BEFORE end-of-body: fail closed, CLOSE the local
        // stream, and mark the outcome incomplete — the remote may still be
        // generating the response (durable uncertainty; the barrier holds).
        await reader.cancel().catch(() => {});
        const error = providerPayloadError(`response exceeds the ${String(maxBytes)}-byte bound`);
        roleCallFailureKinds.set(error, 'response_incomplete');
        throw error;
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'ProviderError') {
      // The typed outcomes keep their classification (declared-oversize /
      // limit-reached-above — both 'response_incomplete').
      throw error;
    }
    // A failed mid-read (network/abort/timeout/disconnect): close the local
    // stream and rethrow — callRole classifies it 'response_incomplete'
    // ('could not be read'): the body was NOT fully consumed, for ANY status.
    await reader.cancel().catch(() => {});
    throw error;
  }
  // The body completed WITHIN the bound: decode the accumulated bytes
  // (totalBytes <= maxBytes). Streaming decode preserves multibyte
  // boundaries across chunk edges.
  const decoder = new TextDecoder('utf-8');
  let text = '';
  for (const chunk of chunks) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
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

  // F5-3 slice 3 (route-targeted fallback): bind the caller's EXPLICIT
  // configured alias (the fallback schedule's recorded target) instead of
  // the role-resolved route. Fail closed: an alias the settings no longer
  // offer is refused BEFORE any HTTP request, and the local-only backstop
  // (when requested) is evaluated against the TARGET itself — the fallback
  // is never re-checked against a different route.
  let alias: string;
  if (request.targetRouteAlias !== undefined) {
    const target = findModelRoute(settings, request.targetRouteAlias);
    if (target === undefined) {
      throw invalidSettingsError(
        `the targeted model route is no longer a configured alias: ${request.targetRouteAlias}`,
      );
    }
    if (request.localOnly === true) {
      const evaluation = evaluateLocalOnlyModel(target);
      if (!evaluation.allowed) {
        throw localOnlyDenialError(evaluation.alias, evaluation.classification);
      }
    }
    if (deps.networkMode === 'offline') {
      // The offline gate is evaluated against the TARGET alias itself
      // (not the role-resolved route), mirroring the local-only backstop.
      if (!isLoopbackEndpoint(settings.endpoint)) {
        throw offlineDenialError(
          `LiteLLM endpoint "${settings.endpoint}" is not loopback; offline mode forbids remote endpoints`,
        );
      }
      const offlineTarget = evaluateLocalOnlyModel(target);
      if (!offlineTarget.allowed) {
        throw offlineDenialError(
          `alias "${offlineTarget.alias}" is classified "${offlineTarget.classification}"; offline mode requires an operator-confirmed local alias`,
        );
      }
    }
    alias = target.alias;
  } else {
    // Local-only policy: deny BEFORE any request leaves the process.
    if (request.localOnly === true) {
      const evaluation = evaluateLocalOnlyRoute(settings, role);
      if (!evaluation.allowed) {
        throw localOnlyDenialError(evaluation.alias, evaluation.classification);
      }
    }

    // R3 offline gate: deny BEFORE any request leaves the process.
    if (deps.networkMode === 'offline') {
      const offline = evaluateOfflineRoute(settings, role);
      if (!offline.allowed) {
        throw offlineDenialError(offline.detail);
      }
    }

    // Resolve the model route (fail closed on inconsistent settings).
    try {
      alias = resolveModelRouteForRole(settings, role).alias;
    } catch (error) {
      if (error instanceof Error && error.name === 'ProviderError') {
        throw error;
      }
      throw invalidSettingsError(`cannot resolve the model route for ${role}`);
    }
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

  // Round 5 (P1, request 0e3cc190): ALL response statuses go through the
  // SAME bounded, cancellation-aware body consumption BEFORE the response
  // counts as complete. fetch resolves on response HEADERS: a proxy or
  // provider can flush error headers (401/403/503) and keep processing or
  // generating the response — headers alone are NEVER proof of full
  // completion. Only once the body was FULLY observed does the status
  // decide: the sanitized terminal auth/HTTP error (no kind — the remote
  // settled) or the parsed success. The body text is NEVER surfaced (the
  // errors stay sanitized; provider content is not a finding).
  let text: string;
  try {
    text = await readBounded(response, MAX_ROLE_CALL_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof Error && error.name === 'ProviderError') {
      // readBounded's typed outcomes keep their own classification:
      // declared-oversize (refused BEFORE consumption) and limit-reached
      // BEFORE end-of-body (round 6, P2 — the byte bound is enforced during
      // consumption) are both marked 'response_incomplete' — the remote
      // outcome is unconfirmed, so the dispatch records durable uncertainty.
      throw error;
    }
    // Round 4 (P1) + round 5 (P1): the body read FAILED (network/abort/
    // timeout/disconnect during consumption) — for ANY status. Headers were
    // observed but the body was NOT fully consumed, so the remote may still
    // be processing/generating the response. Mark the outcome incomplete
    // (the dispatch records durable uncertainty) instead of an unclassified
    // terminal error: round 4 fixed the 2xx branch; round 5 extends the same
    // rule to non-2xx statuses (an error body held open must not release the
    // single-active barrier).
    const thrown = providerCallError('completion response could not be read');
    roleCallFailureKinds.set(thrown, 'response_incomplete');
    throw thrown;
  }

  // The body was FULLY observed: the status now decides (terminal errors —
  // the remote settled; these carry NO failure kind).
  if (response.status === 401 || response.status === 403) {
    // Upstream auth failure is a PROVIDER failure (502), never a 401 —
    // a 401 here would be confused with the app's own session expiry.
    throw providerCallError(`endpoint authentication failed (HTTP ${String(response.status)})`);
  }
  if (!response.ok) {
    const thrown = providerCallError(`endpoint returned HTTP ${String(response.status)}`);
    // Round-1 P2-5: TRANSIENT observed statuses (408/429/5xx) are marked
    // for the dispatch's retryable `provider_transient` classification;
    // other 4xx stay PERMANENT (`provider_error`).
    if (isTransientHttpStatus(response.status)) {
      observedTransientProviderFailures.add(thrown);
    }
    throw thrown;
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
