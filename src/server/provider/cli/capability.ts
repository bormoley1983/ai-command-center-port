/**
 * CLI provider capability keys and probe states (M1-1a).
 *
 * The capability key includes provider, binary identity/version, OS
 * and effective profile. Binary identity is a verified file identity
 * (path + size + modification time), not a path alone — replacing
 * the executable at the configured path changes the identity and
 * invalidates ready evidence even when the reported version matches.
 * Evidence recorded under one key is never reused for a different
 * key. Probe states are reported independently and fail closed:
 * only 'ready-read-only' permits read-only roles.
 */

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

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
  'permission-mode-denied',
  'ready-read-only',
] as const;
export type CliProbeState = (typeof CLI_PROBE_STATES)[number];

/** Read-only profile enforcement at the capability boundary (M1-1a.2). */
export const CLI_PROFILES = ['read-only', 'permissive'] as const;
export type CliProfile = (typeof CLI_PROFILES)[number];

export interface CliCapabilityKey {
  provider: CliProviderId;
  /**
   * Verified file identity: `path@sizeBytes@sha256(content)`.
   * Replacing the binary at the same path changes the content hash
   * even when size and mtime are preserved — a path alone is not
   * identity.
   */
  binaryIdentity: string;
  binaryVersion: string;
  /** Host platform, e.g. `win32` / `linux` / `darwin`. */
  os: string;
  effectiveProfile: CliProfile;
}

/** Unambiguous tuple encoding: JSON array, so field boundaries cannot blur. */
export function capabilityKeyHash(key: CliCapabilityKey): string {
  return JSON.stringify([
    key.provider,
    key.binaryIdentity,
    key.binaryVersion,
    key.os,
    key.effectiveProfile,
  ]);
}

export async function binaryIdentityFor(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${path}`);
    }
    const contentHash = createHash('sha256')
      .update(await handle.readFile())
      .digest('hex');
    return `${path}@${info.size}@${contentHash}`;
  } finally {
    await handle.close();
  }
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
