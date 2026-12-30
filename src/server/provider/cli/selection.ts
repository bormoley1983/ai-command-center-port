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
  /** R3: in offline mode external CLI adapters are unavailable (no fallback). */
  offline?: boolean;
}): ProviderSelection {
  if (
    input.explicitProvider !== undefined &&
    input.explicitProvider !== 'litellm' &&
    input.offline === true
  ) {
    throw new ProviderSelectionError(
      'local-only',
      `Provider ${input.explicitProvider} is unavailable in offline mode; only the local LiteLLM route is permitted`,
    );
  }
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
  /** R3: offline mode behaves as local-only for provider selection. */
  offline?: boolean;
}): ProviderSelection {
  if (input.offline === true) {
    if (input.explicitProvider !== undefined && input.explicitProvider !== 'litellm') {
      throw new ProviderSelectionError(
        'local-only',
        `Provider ${input.explicitProvider} is unavailable in offline mode; only the local LiteLLM route is permitted`,
      );
    }
    return { kind: 'litellm', provider: 'litellm' };
  }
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
  uiState:
    'available' | 'missing' | 'incompatible' | 'unverified-auth' | 'auth-failure' | 'unprobed';
  /**
   * API state: the probe state, or 'unprobed' when the provider was
   * never probed — absent evidence is its own distinct API state.
   */
  apiState: CliProbeState | 'unprobed';
  available: boolean;
  label: string;
  /** False when the provider was never probed — absent evidence is not missing-installation. */
  probed: boolean;
}

export interface ProviderAvailabilityReport {
  providers: Record<CliProviderId, ProviderStatusView>;
  litellm: {
    /** True only when an endpoint is actually configured. */
    available: boolean;
    destination: string;
    /** Transport location, distinct from upstream routing. */
    transportLocation: 'loopback' | 'remote' | 'unknown';
    /** Operator-declared model route claim from settings, else 'unknown'. */
    classification: RouteClassification;
  };
}

/**
 * Production caller for the probe-state mapping: the status surface
 * an operator (or API consumer) sees before launch. Providers that
 * were never probed report as unprobed — never as missing — and
 * LiteLLM availability is reported independently, so a disabled CLI
 * never masks the local workflow.
 */
export function providerAvailabilityReport(input: {
  probes?: Partial<Record<CliProviderId, CliProbeState>>;
  litellmEndpoint?: string;
  routeClassification?: RouteClassification;
}): ProviderAvailabilityReport {
  input.probes ??= {};
  const providers = {} as Record<CliProviderId, ProviderStatusView>;
  for (const provider of ['codex', 'claude'] as const) {
    const state = input.probes[provider];
    providers[provider] =
      state === undefined
        ? providerStatusView('unverified-authentication', false)
        : providerStatusView(state, true);
  }
  let transportLocation: ProviderAvailabilityReport['litellm']['transportLocation'] = 'unknown';
  if (input.litellmEndpoint) {
    try {
      const host = new URL(input.litellmEndpoint).hostname
        .toLowerCase()
        .replace(/^\[(.*)\]$/, '$1');
      transportLocation =
        host === 'localhost' || host === '127.0.0.1' || host === '::1' ? 'loopback' : 'remote';
    } catch {
      transportLocation = 'unknown';
    }
  }
  // Never infer upstream routing from transport location: only an
  // operator-declared model route claim counts as classification.
  const classification: RouteClassification = input.routeClassification ?? 'unknown';
  return {
    providers,
    litellm: {
      available: input.litellmEndpoint !== undefined && input.litellmEndpoint !== '',
      destination: input.litellmEndpoint ?? 'LiteLLM (endpoint not configured)',
      transportLocation,
      classification,
    },
  };
}

export function providerStatusView(state: CliProbeState, probed = true): ProviderStatusView {
  if (!probed) {
    return {
      state: 'unverified-authentication',
      uiState: 'unprobed',
      apiState: 'unprobed',
      available: false,
      label: 'Not probed',
      probed: false,
    };
  }
  switch (state) {
    case 'ready-read-only':
      return {
        state,
        uiState: 'available',
        apiState: state,
        available: true,
        label: 'Available (read-only)',
        probed,
      };
    case 'missing-installation':
      return {
        state,
        uiState: 'missing',
        apiState: state,
        available: false,
        label: 'Not installed',
        probed,
      };
    case 'incompatible-version':
      return {
        state,
        uiState: 'incompatible',
        apiState: state,
        available: false,
        label: 'Incompatible version',
        probed,
      };
    case 'unverified-authentication':
      return {
        state,
        uiState: 'unverified-auth',
        apiState: state,
        available: false,
        label: 'Authentication unverified',
        probed,
      };
    case 'authentication-failure':
      return {
        state,
        uiState: 'auth-failure',
        apiState: state,
        available: false,
        label: 'Authentication failed',
        probed,
      };
  }
}
