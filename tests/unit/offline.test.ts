/**
 * R3 offline operation gate tests.
 *
 * The gate is the single decision point for "is this call allowed while
 * networking is interrupted": offline mode permits only loopback
 * endpoints with operator-confirmed local aliases, and cloud-dependent
 * features report an explicit `unavailable` state instead of silently
 * falling back.
 */
import { describe, expect, it } from 'vitest';
import {
  cloudFeatureAvailability,
  evaluateOfflineRoute,
  isLoopbackEndpoint,
  parseNetworkMode,
} from '../../src/server/offline.js';
import type { ProviderSettings } from '../../src/server/provider/settings.js';

function settings(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    endpoint: 'http://127.0.0.1:4000',
    defaultModel: 'local-fake',
    models: [
      { alias: 'local-fake', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
      { alias: 'unknown-alias', classification: 'unknown', operatorConfirmedLocal: false },
    ],
    roleOverrides: {},
    reviewerAlternatives: [],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

describe('parseNetworkMode', () => {
  it('defaults to online when unset or blank', () => {
    expect(parseNetworkMode({})).toBe('online');
    expect(parseNetworkMode({ ACC_NETWORK_MODE: '  ' })).toBe('online');
  });

  it('accepts online and offline (case-insensitive)', () => {
    expect(parseNetworkMode({ ACC_NETWORK_MODE: 'offline' })).toBe('offline');
    expect(parseNetworkMode({ ACC_NETWORK_MODE: 'OFFLINE' })).toBe('offline');
    expect(parseNetworkMode({ ACC_NETWORK_MODE: 'Online' })).toBe('online');
  });

  it('fails closed on any other value', () => {
    expect(() => parseNetworkMode({ ACC_NETWORK_MODE: 'airplane' })).toThrow(/ACC_NETWORK_MODE/);
  });
});

describe('isLoopbackEndpoint', () => {
  it('accepts loopback literals and localhost', () => {
    expect(isLoopbackEndpoint('http://127.0.0.1:4000')).toBe(true);
    expect(isLoopbackEndpoint('http://127.10.0.5:4000')).toBe(true);
    expect(isLoopbackEndpoint('http://localhost:4000')).toBe(true);
    expect(isLoopbackEndpoint('http://[::1]:4000')).toBe(true);
  });

  it('rejects remote hosts and malformed URLs', () => {
    expect(isLoopbackEndpoint('https://api.example.com')).toBe(false);
    expect(isLoopbackEndpoint('https://litellm.internal.example')).toBe(false);
    expect(isLoopbackEndpoint('not a url')).toBe(false);
  });
});

describe('evaluateOfflineRoute', () => {
  it('allows a local, operator-confirmed alias on a loopback endpoint', () => {
    expect(evaluateOfflineRoute(settings(), 'coordinator')).toEqual({ allowed: true });
  });

  it('denies a cloud alias before any request', () => {
    const result = evaluateOfflineRoute(
      settings({ defaultModel: 'cloud-fallback' }),
      'coordinator',
    );
    expect(result).toMatchObject({ allowed: false, reason: 'cloud-alias' });
  });

  it('denies unknown classification and unconfirmed local aliases', () => {
    expect(
      evaluateOfflineRoute(settings({ defaultModel: 'unknown-alias' }), 'worker'),
    ).toMatchObject({ allowed: false, reason: 'unknown-alias' });
    const unconfirmed = settings({
      models: [{ alias: 'local-fake', classification: 'local', operatorConfirmedLocal: false }],
    });
    expect(evaluateOfflineRoute(unconfirmed, 'worker')).toMatchObject({
      allowed: false,
      reason: 'unconfirmed-local',
    });
  });

  it('denies a remote endpoint even for a local alias', () => {
    const result = evaluateOfflineRoute(
      settings({ endpoint: 'https://litellm.internal.example' }),
      'coordinator',
    );
    expect(result).toMatchObject({ allowed: false, reason: 'remote-endpoint' });
  });

  it('honours per-role overrides and fails closed on unresolvable roles', () => {
    const overridden = settings({ roleOverrides: { reviewer: 'cloud-fallback' } });
    expect(evaluateOfflineRoute(overridden, 'reviewer')).toMatchObject({
      allowed: false,
      reason: 'cloud-alias',
    });
    expect(evaluateOfflineRoute(settings({ defaultModel: 'ghost' }), 'worker')).toMatchObject({
      allowed: false,
      reason: 'unresolvable-route',
    });
  });
});

describe('cloudFeatureAvailability', () => {
  it('reports every cloud-dependent feature available online', () => {
    const states = Object.fromEntries(
      cloudFeatureAvailability('online').map((entry) => [entry.feature, entry]),
    );
    for (const feature of ['remote-clone', 'cloud-assistance', 'cloud-reviewer', 'transcription']) {
      expect(states[feature].state).toBe('available');
    }
  });

  it('reports explicit unavailable states (never silent fallback) offline', () => {
    const states = cloudFeatureAvailability('offline');
    expect(states).toHaveLength(4);
    for (const entry of states) {
      expect(entry.state).toBe('unavailable');
      expect(entry.reason).toContain('offline');
    }
    expect(states.find((entry) => entry.feature === 'remote-clone')?.reason).toContain('clone');
  });
});
