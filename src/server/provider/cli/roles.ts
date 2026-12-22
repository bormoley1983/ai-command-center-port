/**
 * Role assignment, external destination and data disclosure
 * (M1-1a.1, M1-1a.4). A role assignment records the approved
 * external destination and the data classes that may leave the
 * host, stamped with the capability key, route and role it was
 * approved under. Any change to version, role, route or
 * capability invalidates the assignment: prior assumptions are
 * never silently reused. Local-only assignments fail closed
 * before any external launch.
 */

import { capabilityKeyHash, type CliCapabilityKey, type CliProviderId } from './capability.js';
import type { CliStartRequest } from './adapter.js';
import type { CliProviderAdapter } from './adapter.js';
import {
  ROUTING_PERMITTED,
  ProviderSelectionError,
  selectProviderForTask,
  type ProviderSelection,
  type RoutingPreset,
} from './selection.js';
import type { RouteClassification } from '../settings.js';

export const CLI_ROLE_IDS = ['coordinator', 'worker', 'reviewer'] as const;
export type CliRoleId = (typeof CLI_ROLE_IDS)[number];

/** Data classes a role may disclose to an external provider. */
export const CLI_DATA_CLASSES = ['task-context', 'workspace-reads', 'diff', 'run-history'] as const;
export type CliDataClass = (typeof CLI_DATA_CLASSES)[number];

export interface CliRoleDefinition {
  id: CliRoleId;
  label: string;
  /** Data classes approved for disclosure to an external provider. */
  dataClasses: readonly CliDataClass[];
  /** Human-readable description of what the role does. */
  description: string;
}

export const CLI_ROLE_DEFINITIONS: Record<CliRoleId, CliRoleDefinition> = {
  coordinator: {
    id: 'coordinator',
    label: 'Coordinator',
    dataClasses: ['task-context'],
    description: 'Plans work and dispatches assignments; local-only by default.',
  },
  worker: {
    id: 'worker',
    label: 'Worker',
    dataClasses: ['task-context', 'workspace-reads'],
    description: 'Performs bounded read-only work under an explicit access policy.',
  },
  reviewer: {
    id: 'reviewer',
    label: 'Reviewer',
    dataClasses: ['diff', 'run-history'],
    description: 'Reviews results and history; never modifies the workspace.',
  },
};

export interface RoleAssignment {
  role: CliRoleId;
  /** Explicitly selected provider: an external CLI id, or 'litellm'. */
  provider: CliProviderId | 'litellm';
  /** Approved routing preset; selection re-validates against it. */
  routeId: RoutingPreset;
  localOnly: boolean;
  /** Capability key hash the assignment was approved under. */
  capabilityKeyHash: string;
  /** Approved destination shown to the operator before launch. */
  destination: string;
  /** Plain-language data disclosure shown with the assignment. */
  disclosure: string;
}

/**
 * Actual destination of an approved route, supplied from the
 * approved configuration (never inferred from a provider id
 * alone). External CLIs always use the provider-managed
 * endpoint; LiteLLM uses the configured endpoint, classified by
 * host so a remote HTTPS endpoint is never described as local.
 */
export interface CliRouteDestination {
  kind: 'litellm-loopback' | 'litellm-remote' | 'external-cli';
  endpoint?: string;
  /**
   * Operator-declared upstream routing claim for the model alias
   * (settings metadata). Transport location alone never determines
   * this: a loopback proxy can route a model to the cloud.
   */
  routeClassification?: RouteClassification;
}

/** Transport location only — distinct from the model route claim. */
export function classifyLiteLlmEndpoint(
  endpoint: string,
): 'litellm-loopback' | 'litellm-remote' | undefined {
  try {
    const host = new URL(endpoint).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
      ? 'litellm-loopback'
      : 'litellm-remote';
  } catch {
    return undefined;
  }
}

function routeClaim(destination: CliRouteDestination | undefined): string {
  return destination?.routeClassification
    ? `; model route claim: ${destination.routeClassification} (operator-declared)`
    : '';
}

export function describeDestination(
  provider: CliProviderId | 'litellm',
  localOnly: boolean,
  destination?: CliRouteDestination,
): string {
  if (destination?.kind === 'external-cli' || (!localOnly && provider !== 'litellm')) {
    return destination?.endpoint
      ? `${provider} CLI (external; host-configured binary, configured endpoint ${destination.endpoint})${routeClaim(destination)}`
      : `${provider} CLI (external; host-configured binary, provider-managed endpoint)${routeClaim(destination)}`;
  }
  if (destination?.kind === 'litellm-loopback') {
    return `LiteLLM (loopback endpoint ${destination.endpoint ?? ''})${routeClaim(destination)}; no external CLI launch`;
  }
  if (destination?.kind === 'litellm-remote') {
    return `LiteLLM (remote endpoint ${destination.endpoint ?? ''})${routeClaim(destination)}; no external CLI launch`;
  }
  // No endpoint evidence supplied: never claim a local endpoint.
  return 'LiteLLM (local-only route; endpoint classification not supplied; no external CLI launch)';
}

export function describeRoleAssignment(
  role: CliRoleId,
  provider: CliProviderId | 'litellm',
  routeId: RoutingPreset,
  localOnly: boolean,
  key: CliCapabilityKey,
  destination?: CliRouteDestination,
): RoleAssignment {
  const definition = CLI_ROLE_DEFINITIONS[role];
  const resolvedDestination = describeDestination(provider, localOnly, destination);
  const disclosure =
    `Role ${definition.label} may disclose ${definition.dataClasses.join(', ')} to ` +
    `${resolvedDestination}. Credentials remain on the host and are never sent; only the ` +
    `approved read scopes in the start request may leave the host.`;
  return {
    role,
    provider,
    routeId,
    localOnly,
    capabilityKeyHash: capabilityKeyHash(key),
    destination: resolvedDestination,
    disclosure,
  };
}

export interface AssignmentCheck {
  valid: boolean;
  /** Fields whose current value differs from the approved assignment. */
  invalidated: string[];
}

/**
 * Validate an assignment against the current role, provider,
 * route and capability key. Any mismatch invalidates it.
 */
export function checkAssignment(
  assignment: RoleAssignment,
  current: {
    role: CliRoleId;
    provider: CliProviderId | 'litellm';
    routeId: string;
    key: CliCapabilityKey;
  },
): AssignmentCheck {
  const invalidated: string[] = [];
  if (assignment.role !== current.role) {
    invalidated.push('role');
  }
  if (assignment.provider !== current.provider) {
    invalidated.push('provider');
  }
  if (assignment.routeId !== current.routeId) {
    invalidated.push('route');
  }
  if (assignment.capabilityKeyHash !== capabilityKeyHash(current.key)) {
    invalidated.push('capability');
  }
  return { valid: invalidated.length === 0, invalidated };
}

export interface StartBoundaryCurrent {
  role: CliRoleId;
  provider: CliProviderId | 'litellm';
  routeId: RoutingPreset;
  /** Current trusted capability evidence; required for external providers. */
  key?: CliCapabilityKey;
}

/**
 * Fail-closed launch guard for an assignment at the start
 * boundary. It consumes the CURRENT trusted role, provider,
 * route and capability evidence and re-validates the assignment
 * against it (checkAssignment), so a stale version, role, route
 * or capability can never reach launch. Local-only tasks never
 * reach an external CLI, and the start request must match the
 * approved role and local-only flag.
 */
export function assertAssignmentForStart(
  assignment: RoleAssignment,
  request: CliStartRequest,
  current: StartBoundaryCurrent,
): void {
  if (current.provider !== 'litellm' && current.key !== undefined) {
    const check = checkAssignment(assignment, { ...current, key: current.key });
    if (!check.valid) {
      throw new Error(
        `Assignment invalidated by changed ${check.invalidated.join(', ')}; re-approve before launch`,
      );
    }
  } else if (current.provider !== 'litellm') {
    throw new Error('No current capability evidence for external provider launch');
  } else {
    // LiteLLM launches no external CLI: capability is not
    // applicable; role and route still bind the assignment.
    const invalidated: string[] = [];
    if (assignment.role !== current.role) {
      invalidated.push('role');
    }
    if (assignment.routeId !== current.routeId) {
      invalidated.push('route');
    }
    if (invalidated.length > 0) {
      throw new Error(
        `Assignment invalidated by changed ${invalidated.join(', ')}; re-approve before launch`,
      );
    }
  }
  if ((assignment.localOnly || request.localOnly) && current.provider !== 'litellm') {
    throw new Error('Local-only task cannot use external CLI providers');
  }
  if (assignment.role !== request.role) {
    throw new Error(
      `Start role ${request.role} does not match approved assignment role ${assignment.role}`,
    );
  }
}

/**
 * The normal selection-to-start path: probe the adapter that will
 * launch, run explicit selection against the approved preset and
 * that fresh probe state, then guard the launch against the
 * probe's own capability key and the current effective route,
 * then start. Probe state and key are never taken from caller
 * fields — a stale or foreign key cannot authorize a launch.
 * LiteLLM selections never launch an external CLI. Returns the
 * selection and, for external selections, the invocation.
 */
export async function launchAssigned(input: {
  adapter: CliProviderAdapter;
  assignment: RoleAssignment;
  request: CliStartRequest;
  /** CURRENT effective route at the launch boundary (never the assignment's own value). */
  currentRoute: RoutingPreset;
}): Promise<{ selection: ProviderSelection; invocation?: import('./adapter.js').CliInvocation }> {
  // Refuse ineligible assignments BEFORE touching the external
  // adapter: probing is not guaranteed process-free at this
  // boundary, and a local-only or misrouted task must never reach
  // it. The fresh probe below runs only for eligible launches.
  if (
    (input.assignment.localOnly || input.request.localOnly) &&
    input.assignment.provider !== 'litellm'
  ) {
    throw new Error('Local-only task cannot use external CLI providers');
  }
  if (input.assignment.routeId !== input.currentRoute) {
    throw new Error('Assignment invalidated by changed route; re-approve before launch');
  }
  if (input.assignment.role !== input.request.role) {
    throw new Error(
      `Start role ${input.request.role} does not match approved assignment role ${input.assignment.role}`,
    );
  }
  // Route-permission matrix and adapter identity are knowable
  // without probing; refuse before touching the external adapter.
  if (input.assignment.provider !== 'litellm') {
    if (
      !ROUTING_PERMITTED[input.assignment.routeId][input.assignment.role].includes(
        input.assignment.provider,
      )
    ) {
      throw new ProviderSelectionError(
        'not-permitted-by-route',
        `Provider ${input.assignment.provider} is not permitted for role ${input.assignment.role} under preset ${input.assignment.routeId}`,
      );
    }
    if (input.adapter.provider !== input.assignment.provider) {
      throw new Error(
        `Adapter provider ${input.adapter.provider} does not match selected provider ${input.assignment.provider}`,
      );
    }
  }
  const isExternal = input.assignment.provider !== 'litellm';
  const probe = isExternal ? await input.adapter.probe() : undefined;
  if (probe !== undefined && probe.key.provider !== input.adapter.provider) {
    throw new Error('Adapter probe returned a capability key for a different provider');
  }
  const selection = selectProviderForTask({
    role: input.request.role as CliRoleId,
    preset: input.assignment.routeId,
    localOnly: input.request.localOnly,
    explicitProvider: input.assignment.provider,
    probeStates: probe ? { [probe.key.provider]: probe.state } : {},
  });
  assertAssignmentForStart(input.assignment, input.request, {
    role: input.request.role as CliRoleId,
    provider: selection.provider,
    routeId: input.currentRoute,
    // The probe's own key (LiteLLM selections launch nothing and
    // are not capability-checked, so no key is supplied).
    ...(probe ? { key: probe.key } : {}),
  });
  if (selection.kind !== 'external') {
    return { selection };
  }
  if (input.adapter.provider !== selection.provider) {
    throw new Error(
      `Adapter provider ${input.adapter.provider} does not match selected provider ${selection.provider}`,
    );
  }
  return { selection, invocation: await input.adapter.start(input.request) };
}
