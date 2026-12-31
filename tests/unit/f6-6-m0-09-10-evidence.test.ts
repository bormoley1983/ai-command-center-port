import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = readFileSync(join(root, 'docs/test-results/f6/f6-6-m0-09-10-evidence.md'), 'utf8');
const checklist = readFileSync(join(root, 'docs/test-results/f6/f6-6-m0-11-checklist.md'), 'utf8');

describe('F6-6 slice 3 evidence matrix (M0-09..M0-10) and M0-11 checklist', () => {
  it('covers M0-09 and M0-10 and pins a full candidate HEAD', () => {
    expect(doc).toContain('M0-09');
    expect(doc).toContain('M0-10');
    expect(doc).toMatch(/Candidate HEAD: `[0-9a-f]{40}`/);
  });

  it('cites only existing evidence paths and does not claim uncollected evidence', () => {
    for (const p of doc.matchAll(/`((?:docs|tests)\/[^\s`]+)`/g)) {
      expect(readFileSync(join(root, p[1])), p[1]).toBeTruthy();
    }
    expect(doc).toContain('**not collected**');
    expect(doc).not.toMatch(/\| M0-0[90] .* \| VERIFIED \(automated\)/);
  });

  it('M0-11 checklist is operator-run and does not claim completion', () => {
    expect(checklist).toContain('does **not** claim M0-11');
    expect(checklist).toMatch(/internet access disabled/i);
    expect(checklist).toContain('after restart');
    expect(checklist).toMatch(/keyboard-only navigation/i);
    expect(checklist).toMatch(/narrow viewport/i);
    expect(doc).toContain('Classification and idempotency only');
    expect(checklist).toMatch(/OPTIONAL cross-case exercise/i);
    expect(checklist).toMatch(/does \*\*not\*\* block M0-11 sign-off/i);
  });
});
