/**
 * F6-1 effective workspace policy binding — unit tests (round-7 finding 2).
 *
 * Covers `policy.ts`: the stable digest identity of the effective policy
 * (order-insensitive canonical form, narrowing flips the digest), the
 * resolution rules (injection wins, private-data entry derivation, case
 * rules), and the persistable snapshot shape.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { DEFAULT_EXCLUSIONS, type ExclusionRule } from '../../src/server/workspace/exclusions.js';
import {
  policyDigest,
  policySnapshot,
  resolveEffectivePolicy,
} from '../../src/server/workspace/policy.js';

let app: AppDatabase;

function rule(component: string): ExclusionRule {
  return { component, reason: `test exclusion ${component}` };
}

describe('policyDigest — the policy identity', () => {
  it('is order-insensitive: the same rule set hashes identically', () => {
    const a = policyDigest([rule('.git'), rule('node_modules')], true);
    const b = policyDigest([rule('node_modules'), rule('.git')], true);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when the rule set changes (narrowing is detectable)', () => {
    const wide = policyDigest([rule('.git'), rule('node_modules')], true);
    const narrow = policyDigest([rule('.git')], true);
    expect(narrow).not.toBe(wide);
  });

  it('changes when the case rule flips', () => {
    const sensitive = policyDigest([rule('.git')], true);
    const insensitive = policyDigest([rule('.git')], false);
    expect(sensitive).not.toBe(insensitive);
  });
});

describe('resolveEffectivePolicy — the CURRENT effective policy', () => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);

  it('defaults to the static policy + platform case rules for an in-memory database', () => {
    const policy = resolveEffectivePolicy(app);
    expect(policy.exclusionRules).toEqual(DEFAULT_EXCLUSIONS);
    expect(policy.caseSensitive).toBe(process.platform !== 'win32');
    expect(policy.digest).toBe(policyDigest(DEFAULT_EXCLUSIONS, process.platform !== 'win32'));
  });

  it('an injected rule set wins and defines the digest', () => {
    const rules = [rule('src'), rule('.git')];
    const policy = resolveEffectivePolicy(app, {
      exclusionRules: rules,
      caseSensitive: true,
    });
    expect(policy.exclusionRules).toEqual(rules);
    expect(policy.caseSensitive).toBe(true);
    expect(policy.digest).toBe(policyDigest(rules, true));
  });

  it('derives the private-data entry from an explicit private data dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'f6-1-policy-'));
    try {
      const policy = resolveEffectivePolicy(app, { privateDataDir: dir });
      const components = policy.exclusionRules.map((r) => r.component);
      // Static policy plus the private-data entry for the given directory.
      for (const staticRule of DEFAULT_EXCLUSIONS) {
        expect(components).toContain(staticRule.component);
      }
      expect(components).toContain(dir);
      expect(policy.digest).toBe(policyDigest(policy.exclusionRules, policy.caseSensitive));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it('an explicit null private data dir suppresses the private-data entry', () => {
    const policy = resolveEffectivePolicy(app, { privateDataDir: null });
    expect(policy.exclusionRules).toEqual(DEFAULT_EXCLUSIONS);
  });
});

describe('policySnapshot — the persistable binding', () => {
  it('carries digest, case rule and sorted exclusion components', () => {
    const policy = resolveEffectivePolicy(app, {
      exclusionRules: [rule('node_modules'), rule('.git')],
      caseSensitive: false,
    });
    expect(policySnapshot(policy)).toEqual({
      digest: policy.digest,
      caseSensitive: false,
      exclusions: ['.git', 'node_modules'],
    });
  });

  it('snapshots of the same effective rules are identical (stable binding)', () => {
    const a = resolveEffectivePolicy(app, { exclusionRules: [rule('.git')], caseSensitive: true });
    const b = resolveEffectivePolicy(app, { exclusionRules: [rule('.git')], caseSensitive: true });
    expect(policySnapshot(a)).toEqual(policySnapshot(b));
  });
});
