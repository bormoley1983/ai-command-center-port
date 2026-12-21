/**
 * CLI provider capability keys and probe states (M1-1a).
 *
 * The capability key includes provider, binary identity/version, OS
 * and effective profile. Evidence recorded under one key is never
 * reused for a different key — any relevant change invalidates prior
 * evidence. Probe states are reported independently and fail closed:
 * only 'ready-read-only' permits read-only roles.
 */

export const CLI_PROVIDER_IDS = ['codex', 'claude'] as const;
export type CliProviderId = (typeof CLI_PROVIDER_IDS)[number];

/**
 * Distinct probe dispositions (M1-1a acceptance M1-1a.1). Missing
 * installation, incompatible version, unverified authentication,
 * authentication failure and ready read-only are separate states —
 * none collapses into a generic "unavailable".
 */
export const CLI_PROBE_STATES = [
  'missing-installation',
  'incompatible-version',
  'unverified-authentication',
  'authentication-failure',
  'ready-read-only',
] as const;
export type CliProbeState = (typeof CLI_PROBE_STATES)[number];

/** Read-only profile enforcement at the capability boundary (M1-1a.2). */
export const CLI_PROFILES = ['read-only', 'permissive'] as const;
export type CliProfile = (typeof CLI_PROFILES)[number];

export interface CliCapabilityKey {
  provider: CliProviderId;
  /** Trusted host-configured executable path (binary identity). */
  binaryIdentity: string;
  binaryVersion: string;
  /** Host platform, e.g. `win32` / `linux` / `darwin`. */
  os: string;
  effectiveProfile: CliProfile;
}

export function capabilityKeyHash(key: CliCapabilityKey): string {
  const parts = [key.provider, key.binaryIdentity, key.binaryVersion, key.os, key.effectiveProfile];
  // Order-independent fields are positional by construction; a plain
  // join with a separator that cannot appear in a version/path token
  // is sufficient for an in-process evidence key (not a security hash).
  return parts.join('::');
}

/**
 * In-process evidence store keyed by capability key. Re-probing with
 * any relevant change (binary identity, version, OS, profile) yields
 * a different key and therefore no previously recorded evidence.
 */
export class CliCapabilityEvidenceStore {
  private readonly evidence = new Map<string, CliProbeState>();

  record(key: CliCapabilityKey, state: CliProbeState): void {
    this.evidence.set(capabilityKeyHash(key), state);
  }

  lookup(key: CliCapabilityKey): CliProbeState | undefined {
    return this.evidence.get(capabilityKeyHash(key));
  }

  /** True only when recorded evidence for THIS exact key is ready. */
  isReady(key: CliCapabilityKey): boolean {
    return this.lookup(key) === 'ready-read-only';
  }
}

/** Version compatibility: only exact pins in the allowlist are supported. */
export function isCompatibleVersion(
  provider: CliProviderId,
  version: string,
  pins: Record<CliProviderId, string[]>,
): boolean {
  return (pins[provider] ?? []).includes(version);
}
