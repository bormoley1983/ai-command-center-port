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
  digests: Record<'base' | 'current' | 'candidate', string>;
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
        expect(graphCase.expected.startOrder).toHaveLength(graphCase.tasks.length);
        expect(new Set(graphCase.expected.startOrder).size).toBe(graphCase.tasks.length);
        expect(new Set(graphCase.expected.startOrder)).toEqual(
          new Set(graphCase.tasks.map((t) => t.id)),
        );
        const position = new Map(graphCase.expected.startOrder.map((id, index) => [id, index]));
        for (const task of graphCase.tasks) {
          for (const dependency of task.dependsOn) {
            expect(position.get(dependency)!).toBeLessThan(position.get(task.id)!);
          }
        }
      } else {
        expect(graphCase.expected.startOrder).toEqual([]);
        expect(graphCase.expected.rejections.length).toBeGreaterThan(0);
      }
    }
    const validKinds = fixture.cases.filter((c) => c.kind === 'valid').map((c) => c.id);
    expect(validKinds).toEqual(expect.arrayContaining(['chain', 'diamond', 'disjoint-pairs']));
    const rejectionsById = Object.fromEntries(
      fixture.cases
        .filter((c) => c.kind === 'invalid')
        .map((c) => [c.id, c.expected.rejections.map((r) => r.code)]),
    );
    expect(rejectionsById).toEqual({
      cycle: ['cycle_detected'],
      'duplicate-task-id': ['duplicate_task_id'],
      'missing-dependency': ['missing_task_id'],
      'out-of-scope-authority': ['authority_outside_scope'],
    });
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
      // Pinned digests: recomputing from content must match exactly,
      // so changing any input byte fails this test.
      expect(mergeCase.digests.base).toBe(sha256(mergeCase.base));
      expect(mergeCase.digests.current).toBe(sha256(mergeCase.current));
      expect(mergeCase.digests.candidate).toBe(sha256(mergeCase.candidate));
      if (mergeCase.expectedMerged !== null) {
        expect(mergeCase.expectedMerged).toContain('export const');
      }
    }
  });

  it('seeded upgrade manifest pins the merged migration chain (v1 to latest)', () => {
    const manifest = load<{
      seed: number;
      emptyChain: { fromVersion: number; toVersion: number };
      populatedUpgrade: {
        seedAtVersion: number;
        toVersion: number;
        seededData: Record<string, unknown>;
      };
      assertions: string[];
    }>('seeded-upgrade-manifest.json');
    // Empty chain check from the v1 baseline to the pinned latest.
    expect(manifest.emptyChain).toEqual({ fromVersion: 1, toVersion: 37 });
    // Populated upgrade must seed only after the tables exist:
    // projects (v3), cards (v4) and runs (v6) at the pinned base.
    expect(manifest.populatedUpgrade.seedAtVersion).toBeGreaterThanOrEqual(6);
    expect(manifest.populatedUpgrade.toVersion).toBe(37);
    expect(manifest.populatedUpgrade.seededData).toMatchObject({
      projects: 2,
      cards: 5,
      runHistory: 3,
      terminalOutcomes: ['completed', 'failed'],
      pausedState: 'paused',
    });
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
    expect(codexKinds).toEqual(
      expect.arrayContaining(['handshake', 'approval-request', 'duplicate']),
    );
    const claudeKinds = fixture.providers[1]!.envelopes.map((e) => e.kind);
    expect(claudeKinds).toEqual(
      expect.arrayContaining(['initialization', 'permission-request', 'delta']),
    );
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
