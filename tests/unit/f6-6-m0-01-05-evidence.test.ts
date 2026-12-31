import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * F6-6 slice 1 — the M0-01..M0-05 evidence matrix must pin a candidate
 * HEAD, cover every case, and reference only evidence that exists.
 */
const root = join(fileURLToPath(new URL('../..', import.meta.url)));
const doc = readFileSync(join(root, 'docs/test-results/f6/f6-6-m0-01-05-evidence.md'), 'utf8');

describe('F6-6 M0-01..M0-05 evidence matrix', () => {
  it('covers every case M0-01 through M0-05 and pins a candidate HEAD', () => {
    for (const id of ['M0-01', 'M0-02', 'M0-03', 'M0-04', 'M0-05']) {
      expect(doc).toContain(id);
    }
    expect(doc).toMatch(/Candidate HEAD: `[0-9a-f]{40}`/);
    expect(doc).toContain('M0-06–M0-11 are out of');
  });

  it('references only evidence paths that exist, and marks the M0-03 real demo as a gap', () => {
    const refs = [...doc.matchAll(/`((?:docs|tests)\/[^`]+)`/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(10);
    for (const ref of new Set(refs)) {
      expect(existsSync(join(root, ref)), ref).toBe(true);
    }
    expect(doc).toContain('real configured Windows LiteLLM demonstration');
    expect(doc).toContain('**not collected**');
  });
});
