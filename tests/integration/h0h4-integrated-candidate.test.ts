/**
 * H0 integrated-candidate evidence (automated, local fixtures only).
 * Pins shared migration order/idempotency and offline adapter gating.
 * Live Windows operator checks are NOT covered here; see
 * docs/test-results/h0h4-integrated-acceptance.md.
 */
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { ProviderSelectionError, selectProvider } from '../../src/server/provider/cli/selection.js';

describe('H0 shared migration order', () => {
  it('applies the shared registry in strictly increasing version order and is idempotent', () => {
    const app = openDatabase({ path: ':memory:' });
    try {
      const versions = allMigrations.map((m) => m.version);
      expect(new Set(versions).size).toBe(versions.length);
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
      const first = runMigrations(app, allMigrations);
      expect(first.applied.map((a) => a.version)).toEqual(versions);
      const second = runMigrations(app, allMigrations);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toBe(versions.length);
    } finally {
      app.close();
    }
  });
});

describe('H0/H2 adapter inventory gating (offline)', () => {
  it('permits LiteLLM offline and fails closed for external CLIs offline', () => {
    expect(
      selectProvider({
        role: 'worker',
        preset: 'local-worker',
        explicitProvider: 'litellm',
        probeStates: {},
        offline: true,
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
    // Each CLI must be selectable online (preset permits it, probe is
    // ready), so the offline throw below can only be the offline gate
    // itself — not a preset/readiness rejection masking a missing gate.
    for (const provider of ['codex', 'claude'] as const) {
      const base = {
        role: 'worker' as const,
        preset: 'local-worker-with-cloud-assistance' as const,
        explicitProvider: provider,
        probeStates: { [provider]: 'ready-read-only' as const },
      };
      expect(selectProvider({ ...base, offline: false })).toEqual({
        kind: 'external',
        provider,
      });
      let caught: unknown;
      try {
        selectProvider({ ...base, offline: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderSelectionError);
      expect((caught as ProviderSelectionError).reason).toBe('local-only');
    }
  });
});
