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
  routeId: string;
  localOnly: boolean;
  /** Capability key hash the assignment was approved under. */
  capabilityKeyHash: string;
  /** Approved destination shown to the operator before launch. */
  destination: string;
  /** Plain-language data disclosure shown with the assignment. */
  disclosure: string;
}

export function describeRoleAssignment(
  role: CliRoleId,
  provider: CliProviderId | 'litellm',
  routeId: string,
  localOnly: boolean,
  key: CliCapabilityKey,
): RoleAssignment {
  const definition = CLI_ROLE_DEFINITIONS[role];
  const destination =
    localOnly || provider === 'litellm'
      ? 'LiteLLM (local endpoint only; no external CLI launch)'
      : `${provider} CLI (external; host-configured binary, provider-managed endpoint)`;
  const disclosure =
    `Role ${definition.label} may disclose ${definition.dataClasses.join(', ')} to ` +
    `${destination}. Credentials remain on the host and are never sent; only the ` +
    `approved read scopes in the start request may leave the host.`;
  return {
    role,
    provider,
    routeId,
    localOnly,
    capabilityKeyHash: capabilityKeyHash(key),
    destination,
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

/**
 * Fail-closed launch guard for an assignment: local-only tasks
 * never reach an external CLI, and the start request must match
 * the approved role and provider.
 */
export function assertAssignmentForStart(
  assignment: RoleAssignment,
  request: CliStartRequest,
  provider: CliProviderId | 'litellm',
): void {
  if (assignment.localOnly || request.localOnly) {
    throw new Error('Local-only task cannot use external CLI providers');
  }
  if (assignment.role !== request.role) {
    throw new Error(
      `Start role ${request.role} does not match approved assignment role ${assignment.role}`,
    );
  }
  if (provider !== assignment.provider) {
    throw new Error(
      `Selected provider ${provider} does not match approved assignment provider ${assignment.provider}`,
    );
  }
}
