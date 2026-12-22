/**
 * Explicit provider selection and availability surfacing
 * (M1-1a.1). Selection is never implicit: the operator names a
 * provider, and an external alternative is honored only when the
 * routing preset already permits it for the role. An unavailable
 * provider never blocks LiteLLM or history — callers fall back to
 * the local LiteLLM workflow, which is reported distinctly from
 * the external provider's own availability state. Missing and
 * incompatible adapters produce distinct UI/API states.
 */

import { type CliProbeState, type CliProviderId } from './capability.js';
import type { CliRoleId } from './roles.js';
import type { RouteClassification } from '../settings.js';

export const ROUTING_PRESETS = [
  'local-worker',
  'cloud-reviewer',
  'local-worker-with-cloud-assistance',
] as const;
export type RoutingPreset = (typeof ROUTING_PRESETS)[number];

/** Providers permitted per role under each routing preset. */
export const ROUTING_PERMITTED: Record<
  RoutingPreset,
  Record<CliRoleId, readonly (CliProviderId | 'litellm')[]>
> = {
  'local-worker': {
    coordinator: ['litellm'],
    worker: ['litellm'],
    reviewer: ['litellm'],
  },
  'cloud-reviewer': {
    coordinator: ['litellm'],
    worker: ['litellm'],
    reviewer: ['litellm', 'codex', 'claude'],
  },
  'local-worker-with-cloud-assistance': {
    coordinator: ['litellm'],
    worker: ['litellm', 'codex', 'claude'],
    reviewer: ['litellm', 'codex', 'claude'],
  },
};

export type SelectionReason =
  'explicit-required' | 'not-permitted-by-route' | 'unavailable' | 'local-only';

export class ProviderSelectionError extends Error {
  readonly reason: SelectionReason;
  /** Probe state when reason is 'unavailable'. */
  readonly probeState?: CliProbeState;
  constructor(reason: SelectionReason, detail: string, probeState?: CliProbeState) {
    super(detail);
    this.name = 'ProviderSelectionError';
    this.reason = reason;
    this.probeState = probeState;
  }
}

export type ProviderSelection =
  { kind: 'litellm'; provider: 'litellm' } | { kind: 'external'; provider: CliProviderId };

export function selectProvider(input: {
  role: CliRoleId;
  preset: RoutingPreset;
  explicitProvider?: CliProviderId | 'litellm';
  probeStates: Partial<Record<CliProviderId, CliProbeState>>;
}): ProviderSelection {
  if (input.explicitProvider === undefined) {
    throw new ProviderSelectionError(
      'explicit-required',
      'Provider selection is explicit: name a provider (LiteLLM or an external CLI)',
    );
  }
  if (input.explicitProvider === 'litellm') {
    return { kind: 'litellm', provider: 'litellm' };
  }
  const permitted = ROUTING_PERMITTED[input.preset][input.role];
  if (!permitted.includes(input.explicitProvider)) {
    throw new ProviderSelectionError(
      'not-permitted-by-route',
      `Provider ${input.explicitProvider} is not permitted for role ${input.role} under preset ${input.preset}`,
    );
  }
  const state = input.probeStates[input.explicitProvider];
  if (state !== 'ready-read-only') {
    throw new ProviderSelectionError(
      'unavailable',
      `Provider ${input.explicitProvider} is unavailable (${state ?? 'not probed'}); LiteLLM and history remain usable`,
      state,
    );
  }
  return { kind: 'external', provider: input.explicitProvider };
}

/**
 * Selection for a task: local-only tasks use LiteLLM only, and an
 * explicitly requested external CLI fails closed before launch.
 */
export function selectProviderForTask(input: {
  role: CliRoleId;
  preset: RoutingPreset;
  localOnly: boolean;
  explicitProvider?: CliProviderId | 'litellm';
  probeStates: Partial<Record<CliProviderId, CliProbeState>>;
}): ProviderSelection {
  if (input.localOnly) {
    if (input.explicitProvider !== undefined && input.explicitProvider !== 'litellm') {
      throw new ProviderSelectionError(
        'local-only',
        'Local-only task cannot use external CLI providers',
      );
    }
    return { kind: 'litellm', provider: 'litellm' };
  }
  return selectProvider(input);
}

/** Distinct UI/API state for a probe result (M1-1a.1). */
export interface ProviderStatusView {
  state: CliProbeState;
  /** Stable UI state; missing and incompatible never collapse. */
  uiState: 'available' | 'missing' | 'incompatible' | 'unverified-auth' | 'auth-failure';
  /** API state, identical to the probe state. */
  apiState: CliProbeState;
  available: boolean;
  label: string;
}

export interface ProviderAvailabilityReport {
  providers: Record<CliProviderId, ProviderStatusView>;
  litellm: {
    available: boolean;
    destination: string;
    classification: RouteClassification;
  };
}

/**
 * Production caller for the probe-state mapping: the status surface
 * an operator (or API consumer) sees before launch. Unprobed
 * external providers report as missing — never assumed ready —
 * while LiteLLM availability is reported independently, so a
 * disabled CLI never masks the local workflow.
 */
export function providerAvailabilityReport(input: {
  probes?: Partial<Record<CliProviderId, CliProbeState>>;
  litellmEndpoint?: string;
}): ProviderAvailabilityReport {
  input.probes ??= {};
  const providers = {} as Record<CliProviderId, ProviderStatusView>;
  for (const provider of ['codex', 'claude'] as const) {
    providers[provider] = providerStatusView(input.probes[provider] ?? 'missing-installation');
  }
  let classification: RouteClassification = 'unknown';
  if (input.litellmEndpoint) {
    try {
      const host = new URL(input.litellmEndpoint).hostname.toLowerCase();
      classification =
        host === 'localhost' || host === '127.0.0.1' || host === '::1' ? 'local' : 'cloud';
    } catch {
      classification = 'unknown';
    }
  }
  return {
    providers,
    litellm: {
      available: true,
      destination: input.litellmEndpoint ?? 'LiteLLM (endpoint not configured)',
      classification,
    },
  };
}

export function providerStatusView(state: CliProbeState): ProviderStatusView {
  switch (state) {
    case 'ready-read-only':
      return {
        state,
        uiState: 'available',
        apiState: state,
        available: true,
        label: 'Available (read-only)',
      };
    case 'missing-installation':
      return {
        state,
        uiState: 'missing',
        apiState: state,
        available: false,
        label: 'Not installed',
      };
    case 'incompatible-version':
      return {
        state,
        uiState: 'incompatible',
        apiState: state,
        available: false,
        label: 'Incompatible version',
      };
    case 'unverified-authentication':
      return {
        state,
        uiState: 'unverified-auth',
        apiState: state,
        available: false,
        label: 'Authentication unverified',
      };
    case 'authentication-failure':
      return {
        state,
        uiState: 'auth-failure',
        apiState: state,
        available: false,
        label: 'Authentication failed',
      };
  }
}
