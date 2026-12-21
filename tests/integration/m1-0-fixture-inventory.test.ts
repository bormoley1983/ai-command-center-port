import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('../fixtures/m1-0/', import.meta.url));

function load<T>(name: string): T {
  return JSON.parse(readFileSync(fixtureDir + name, 'utf8')) as T;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

interface GraphCase {
  id: string;
  kind: 'valid' | 'invalid';
  tasks: { id: string; dependsOn: string[] }[];
  expected: { startOrder: string[]; rejections: { code: string }[] };
}

interface MergeCase {
  id: string;
  base: string;
  current: string;
  candidate: string;
  expectedOutcome: string;
  expectedMerged: string | null;
}

interface EnvelopeCase {
  id: string;
  kind: string;
  envelope: Record<string, unknown>;
  expectedNormalized: string;
}

describe('M1-0 fixture inventory', () => {
  it('dependency graphs are well-formed and pin expected outcomes', () => {
    const fixture = load<{ baseline: string; cases: GraphCase[] }>('dependency-graphs.json');
    expect(fixture.baseline).toMatch(/^[0-9a-f]{40}$/);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(7);
    for (const graphCase of fixture.cases) {
      if (graphCase.kind === 'valid') {
        expect(graphCase.expected.rejections).toEqual([]);
        expect(new Set(graphCase.expected.startOrder).size).toBe(graphCase.tasks.length);
      } else {
        expect(graphCase.expected.startOrder).toEqual([]);
        expect(graphCase.expected.rejections.length).toBeGreaterThan(0);
      }
    }
    const validKinds = fixture.cases.filter((c) => c.kind === 'valid').map((c) => c.id);
    expect(validKinds).toEqual(expect.arrayContaining(['chain', 'diamond', 'disjoint-pairs']));
  });

  it('merge outcomes cover clean, conflict, candidate-only and stale-base with digest-stable content', () => {
    const fixture = load<{ cases: MergeCase[] }>('merge-outcomes.json');
    const outcomes = fixture.cases.map((c) => c.expectedOutcome);
    expect(outcomes).toEqual(
      expect.arrayContaining(['clean', 'conflict', 'candidate-only', 'stale-base']),
    );
    for (const mergeCase of fixture.cases) {
      expect(mergeCase.base.length).toBeGreaterThan(0);
      expect(mergeCase.candidate.length).toBeGreaterThan(0);
      // Digests are recomputable from the fixture content alone.
      expect(sha256(mergeCase.base)).toMatch(/^[0-9a-f]{64}$/);
      expect(sha256(mergeCase.current)).toMatch(/^[0-9a-f]{64}$/);
      expect(sha256(mergeCase.candidate)).toMatch(/^[0-9a-f]{64}$/);
      if (mergeCase.expectedMerged !== null) {
        expect(mergeCase.expectedMerged).toContain('export const');
      }
    }
  });

  it('seeded upgrade manifest pins the merged migration chain (v1 to latest)', () => {
    const manifest = load<{
      fromVersion: number;
      toVersion: number;
      seed: number;
      assertions: string[];
    }>('seeded-upgrade-manifest.json');
    expect(manifest.fromVersion).toBe(1);
    expect(manifest.toVersion).toBe(37);
    expect(manifest.seed).toBe(42);
    expect(manifest.assertions.length).toBeGreaterThanOrEqual(6);
  });

  it('CLI envelopes are synthetic, credential-free and cover lifecycle/approval/duplicate/unknown-field', () => {
    const fixture = load<{ providers: { provider: string; envelopes: EnvelopeCase[] }[] }>(
      'cli-envelopes.json',
    );
    expect(fixture.providers.map((p) => p.provider)).toEqual([
      'codex-app-server',
      'claude-cli-stream',
    ]);
    for (const provider of fixture.providers) {
      const kinds = provider.envelopes.map((e) => e.kind);
      expect(kinds).toContain('unknown-field');
      expect(kinds).toContain('terminal');
      for (const envelopeCase of provider.envelopes) {
        const serialized = JSON.stringify(envelopeCase.envelope).toLowerCase();
        expect(serialized).not.toContain('apikey');
        expect(serialized).not.toContain('bearer');
        expect(serialized).not.toContain('password');
        expect(envelopeCase.expectedNormalized.length).toBeGreaterThan(0);
      }
    }
    const codexKinds = fixture.providers[0]!.envelopes.map((e) => e.kind);
    expect(codexKinds).toContain('duplicate');
    const claudeKinds = fixture.providers[1]!.envelopes.map((e) => e.kind);
    expect(claudeKinds).toContain('delta');
  });

  it('all fixture files are deterministic JSON with the pinned baseline', () => {
    for (const name of [
      'dependency-graphs.json',
      'merge-outcomes.json',
      'seeded-upgrade-manifest.json',
      'cli-envelopes.json',
    ]) {
      const parsed = load<{ baseline: string; schemaVersion: number }>(name);
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.baseline).toBe('27c88be5a8099c2ad085502ee8981dcd16b7749a');
    }
  });
});
