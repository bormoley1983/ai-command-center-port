/**
 * Typed provider errors (F3).
 *
 * Same contract as the F1 AuthError / F2 WorkspaceError / BoardError:
 * every error carries an HTTP `statusCode`, so the F0 error contract
 * (mapErrorToEnvelope -> sendError) maps them without special cases.
 *
 * Status vocabulary for the provider surface:
 * - 400: invalid input (bad endpoint URL, embedded credentials,
 *   non-loopback http, inconsistent settings, unknown role).
 * - 403: local-only routing denial (spec: "prohibit routing to aliases
 *   with unknown or cloud classification").
 * - 409: stale expected revision or first-save conflict (same contract
 *   as board mutations).
 */

export class ProviderError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = statusCode;
  }
}

/** The endpoint URL fails the transport/host rules (typed 400). */
export function invalidEndpointError(reason: string): ProviderError {
  return new ProviderError(400, `Invalid provider endpoint: ${reason}`);
}

/** The settings payload fails schema or consistency validation (400). */
export function invalidSettingsError(reason: string): ProviderError {
  return new ProviderError(400, `Invalid provider settings: ${reason}`);
}

/**
 * The mutation carried an expected revision that no longer matches the
 * stored settings — someone else changed them in between (typed 409,
 * same stale-approval contract as board mutations).
 */
export function staleSettingsRevisionError(expected: number, actual: number): ProviderError {
  return new ProviderError(
    409,
    `Provider settings were modified since they were read (expected revision ${String(expected)}, found ${String(actual)}). Reload and retry.`,
  );
}

/** The referenced provider role is not part of the role vocabulary. */
export function unknownRoleError(role: string): ProviderError {
  return new ProviderError(400, `Unknown provider role: ${role}`);
}

/**
 * Local-only routing denial: the resolved alias is not an
 * operator-confirmed local route (spec: local-only tasks require an
 * operator-confirmed local model alias; unknown/cloud are prohibited).
 */
export function localOnlyDenialError(alias: string, classification: string): ProviderError {
  return new ProviderError(
    403,
    `Local-only routing denied: alias "${alias}" is classified "${classification}" and local-only tasks require an operator-confirmed local alias.`,
  );
}

/**
 * R3 offline-mode denial: the resolved route would leave the host
 * (remote endpoint or non-local alias) while networking is
 * interrupted. Typed 403, raised BEFORE any HTTP request so a
 * disabled network never triggers an external retry.
 */
export function offlineDenialError(detail: string): ProviderError {
  return new ProviderError(403, `Offline mode: ${detail}`);
}

/**
 * The probe/role-call surface needs stored settings; none exist yet
 * (typed 409 — a state precondition, same vocabulary as the stale
 * revision conflicts).
 */
export function providerNotConfiguredError(): ProviderError {
  return new ProviderError(
    409,
    'Provider settings are not configured. Save an endpoint configuration first.',
  );
}

/**
 * A role call failed at the transport level (unreachable, timed out,
 * upstream auth failure, HTTP error, malformed or schema-invalid
 * response). Typed 502: provider failure, recorded separately from
 * worker/reviewer findings, never surfaced as content. The F0 envelope
 * maps 5xx to a generic retryable message (no internals leak).
 */
export function providerCallError(reason: string): ProviderError {
  return new ProviderError(502, `Provider call failed: ${reason}`);
}

/**
 * A role call payload (or the provider's response) exceeds a bound
 * (spec: "Bound individual tool requests and payload sizes"). Typed
 * 400 — a caller/input problem, not a provider outage.
 */
export function providerPayloadError(reason: string): ProviderError {
  return new ProviderError(400, `Provider payload bound exceeded: ${reason}`);
}
