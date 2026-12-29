import { describe, expect, it } from 'vitest';
import { capabilitiesFromReport, gateEffectiveAccess } from '../../src/server/commands/gate.js';
import type { CapabilityReport, CapabilityResult } from '../../src/server/capabilities/index.js';
import type { AccessPolicy, OperatorCeiling } from '../../src/server/access/policy.js';

function report(supported: readonly string[]): CapabilityReport {
  const ids = [
    'process.spawn',
    'process.termination',
    'process.group-termination',
    'process.containment',
    'fs.canonical-identity',
    'fs.symlinks',
    'fs.reparse-detection',
  ];
  const results: CapabilityResult[] = ids.map((id) => ({
    id,
    category: id.startsWith('process') ? 'process' : 'filesystem',
    status: supported.includes(id) ? ('supported' as const) : ('unproven' as const),
    detail: 'test fake',
  }));
  return {
    platform: 'linux',
    arch: 'x64',
    probedAt: '2026-12-07T12:00:00.000Z',
    results,
    isSupported: (id: string) => supported.includes(id),
  };
}

const all = [
  'process.spawn',
  'process.termination',
  'process.group-termination',
  'process.containment',
  'fs.canonical-identity',
  'fs.symlinks',
  'fs.reparse-detection',
];
const adapter = { verified: true } as never;
const defaults: AccessPolicy = {
  accessMode: 'workspace',
  approval: 'request-confirmation',
  containment: 'contained',
};
const ceiling: OperatorCeiling = {
  ...defaults,
  accessMode: 'full-access',
  maxAccessMode: 'full-access',
  containment: 'none',
};

describe('gateEffectiveAccess', () => {
  it('legacy unrestricted without stored policy still requires a recorded review', () => {
    const e = gateEffectiveAccess(
      { capabilities: report(all), containmentAdapter: adapter },
      'unrestricted',
    );
    expect(e.requiresReview).toBe(true);
  });
  it('tightening input to read-only is honored (no fixed workspace default)', () => {
    const e = gateEffectiveAccess(
      {
        capabilities: report(all),
        containmentAdapter: adapter,
        accessPolicyInput: {
          projectDefaults: defaults,
          taskOverride: { accessMode: 'read-only' },
          ceiling,
        },
      },
      'contained',
    );
    expect(e.policy.accessMode).toBe('read-only');
  });
  it('capability loss (missing group-termination) pauses despite verified adapter', () => {
    const lost = all.filter((id) => id !== 'process.group-termination');
    const caps = capabilitiesFromReport(
      { capabilities: report(lost), containmentAdapter: adapter },
      'contained',
    );
    expect(caps.descendantTermination).toBe('unavailable');
    const e = gateEffectiveAccess(
      { capabilities: report(lost), containmentAdapter: adapter },
      'contained',
    );
    expect(e.status).toBe('paused');
  });
  it('network restriction is never claimed without a probe', () => {
    expect(
      capabilitiesFromReport(
        { capabilities: report(all), containmentAdapter: adapter },
        'contained',
      ).networkRestriction,
    ).toBe('unavailable');
  });
});

describe('capability independence (attempt 3)', () => {
  it('verified adapter without verifiedClaims stays paused (network + write proof unproven)', () => {
    const e = gateEffectiveAccess(
      { capabilities: report(all), containmentAdapter: adapter },
      'contained',
    );
    expect(e.status).toBe('paused');
  });
  it('verifiedClaims for all three boundary claims makes containment ready', () => {
    const claimed = {
      verified: true,
      verifiedClaims: {
        filesystemIsolation: 'supported' as const,
        networkRestriction: 'supported' as const,
        writeProof: 'supported' as const,
      },
    } as never;
    const e = gateEffectiveAccess(
      { capabilities: report(all), containmentAdapter: claimed },
      'contained',
    );
    expect(e.status).toBe('ready');
  });
  it('canonical identity alone never proves write proof', () => {
    const caps = capabilitiesFromReport(
      { capabilities: report(all), containmentAdapter: adapter },
      'contained',
    );
    // Canonical identity proves canonicalization only — isolation
    // requires the adapter's own verified filesystemIsolation claim.
    expect(caps.filesystemIsolation).toBe('unavailable');
    expect(caps.writeProof).toBe('unavailable');
  });
});
