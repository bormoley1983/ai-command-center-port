/**
 * R3 offline rehearsal fixture (delivery.md "Rehearsal fixture"):
 * the scripted, CI-runnable proof that the real server in offline
 * mode accepts a local LiteLLM result and has zero unintended
 * fallback (cloud alias, remote endpoint, external CLI adapters).
 */
import { describe, expect, it } from 'vitest';
import { runRehearsal } from '../../scripts/r3-offline-rehearsal.js';

describe('R3 offline rehearsal fixture', () => {
  it('proves an accepted local result with zero unintended fallback', async () => {
    const receipt = await runRehearsal();
    expect(receipt.networkMode).toBe('offline');
    expect(receipt.allPassed).toBe(true);
    expect(receipt.checks.map((entry) => entry.id)).toEqual([
      'local-result-accepted',
      'cloud-alias-denied-no-fallback',
      'remote-endpoint-denied',
      'cli-adapters-off',
      'info-offline-unavailable-states',
    ]);
    expect(receipt.checks.every((entry) => entry.passed)).toBe(true);
    // Exactly one outbound request: the accepted local call.
    expect(receipt.localRequests).toBe(1);
  }, 30_000);
});
