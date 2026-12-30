/**
 * R3 offline operation gate.
 *
 * Single decision point for "is this outbound call allowed while
 * networking is interrupted":
 * - `ACC_NETWORK_MODE=offline` (parsed fail-closed) permits only
 *   loopback LiteLLM endpoints with operator-confirmed local aliases.
 *   Anything else is denied BEFORE any HTTP request — a disabled
 *   network never triggers an external retry or silent fallback.
 * - Cloud-dependent features report an explicit `unavailable` state
 *   (with a reason) instead of degrading silently.
 */
import {
  evaluateLocalOnlyRoute,
  resolveModelRouteForRole,
  type ProviderRole,
  type ProviderSettings,
} from './provider/settings.js';

export type NetworkMode = 'online' | 'offline';

/** Read the network mode createServer decorated onto the instance. */
export function getServerNetworkMode(server: { networkMode?: NetworkMode }): NetworkMode {
  return server.networkMode ?? 'online';
}

export function parseNetworkMode(env: NodeJS.ProcessEnv): NetworkMode {
  const raw = env.ACC_NETWORK_MODE?.trim().toLowerCase();
  if (raw === undefined || raw === '') {
    return 'online';
  }
  if (raw === 'online' || raw === 'offline') {
    return raw;
  }
  throw new Error(`ACC_NETWORK_MODE "${env.ACC_NETWORK_MODE}" is not "online" or "offline"`);
}

const LOOPBACK_IPV4_PATTERN = /^127(\.\d{1,3}){3}$/;

/** True when the endpoint URL host is a loopback literal or localhost. */
export function isLoopbackEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    host === 'localhost' || LOOPBACK_IPV4_PATTERN.test(host) || host === '::1' || host === '[::1]'
  );
}

export type OfflineDenialReason =
  'remote-endpoint' | 'cloud-alias' | 'unknown-alias' | 'unconfirmed-local' | 'unresolvable-route';

export type OfflineRouteEvaluation =
  { allowed: true } | { allowed: false; reason: OfflineDenialReason; detail: string };

/**
 * Offline-mode route evaluation for a role call. The endpoint check
 * runs first: a remote LiteLLM endpoint is denied regardless of the
 * alias claim, because the call itself would leave the host.
 */
export function evaluateOfflineRoute(
  settings: ProviderSettings,
  role: string,
): OfflineRouteEvaluation {
  if (!isLoopbackEndpoint(settings.endpoint)) {
    return {
      allowed: false,
      reason: 'remote-endpoint',
      detail: `LiteLLM endpoint "${settings.endpoint}" is not loopback; offline mode forbids remote endpoints`,
    };
  }
  try {
    resolveModelRouteForRole(settings, role as ProviderRole);
  } catch {
    return {
      allowed: false,
      reason: 'unresolvable-route',
      detail: `no resolvable model route for role "${role}"`,
    };
  }
  const evaluation = evaluateLocalOnlyRoute(settings, role as ProviderRole);
  if (!evaluation.allowed) {
    return {
      allowed: false,
      reason:
        evaluation.classification === 'cloud'
          ? 'cloud-alias'
          : evaluation.classification === 'unknown'
            ? 'unknown-alias'
            : 'unconfirmed-local',
      detail: `alias "${evaluation.alias}" is classified "${evaluation.classification}"; offline mode requires an operator-confirmed local alias`,
    };
  }
  return { allowed: true };
}

export const OFFLINE_CLOUD_FEATURES = [
  'remote-clone',
  'cloud-assistance',
  'cloud-reviewer',
  'transcription',
] as const;

export type CloudFeature = (typeof OFFLINE_CLOUD_FEATURES)[number];

export interface CloudFeatureAvailability {
  feature: CloudFeature;
  state: 'available' | 'unavailable';
  reason: string;
}

const OFFLINE_REASONS: Record<CloudFeature, string> = {
  'remote-clone':
    'Remote clone is unavailable while offline: fetching a remote repository requires networking.',
  'cloud-assistance':
    'Cloud assistance is unavailable while offline: outbound handoffs require networking. Local planning and review continue.',
  'cloud-reviewer':
    'Cloud reviewer is unavailable while offline: only the local LiteLLM reviewer route is permitted.',
  transcription:
    'Transcription is unavailable while offline: external transcription fetches are blocked.',
};

export function cloudFeatureAvailability(mode: NetworkMode): CloudFeatureAvailability[] {
  return OFFLINE_CLOUD_FEATURES.map((feature) => ({
    feature,
    state: mode === 'offline' ? 'unavailable' : 'available',
    reason: mode === 'offline' ? OFFLINE_REASONS[feature] : `${feature} is available.`,
  }));
}
