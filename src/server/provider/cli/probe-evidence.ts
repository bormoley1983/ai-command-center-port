/**
 * Probe-evidence seam for the availability surface (M1-1a).
 *
 * The availability API reports only what a probe actually returned.
 * Adapters register here; probing is performed by the registered
 * adapter's own probe(), so state and capability key always come
 * from the same trusted source. With no adapters registered (the
 * default until real provider transports land), every provider
 * reports as unprobed — never assumed ready or missing.
 */

import type { CliProbeState, CliProviderId } from './capability.js';
import type { CliProviderAdapter } from './adapter.js';

export type CliProbeEvidence = Partial<Record<CliProviderId, CliProbeState>>;

export class CliProbeEvidenceRegistry {
  private readonly adapters = new Map<CliProviderId, CliProviderAdapter>();

  register(adapter: CliProviderAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  async collect(): Promise<CliProbeEvidence> {
    const evidence: CliProbeEvidence = {};
    for (const adapter of this.adapters.values()) {
      try {
        evidence[adapter.provider] = (await adapter.probe()).state;
      } catch {
        // A failing probe is absent evidence, not a ready state.
      }
    }
    return evidence;
  }
}

/** Default evidence source for the server entry point. */
export const defaultCliProbeEvidence = new CliProbeEvidenceRegistry();

export async function collectDefaultCliProbeEvidence(): Promise<CliProbeEvidence> {
  return defaultCliProbeEvidence.collect();
}
