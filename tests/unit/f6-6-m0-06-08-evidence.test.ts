import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = readFileSync(join(root, 'docs/test-results/f6/f6-6-m0-06-08-evidence.md'), 'utf8');

describe('F6-6 slice 2 evidence matrix (M0-06..M0-08)', () => {
  it('covers M0-06, M0-07 and M0-08 and pins a full candidate HEAD', () => {
    for (const id of ['M0-06', 'M0-07', 'M0-08']) {
      expect(doc).toContain(id);
    }
    expect(doc).toMatch(/Candidate HEAD: `[0-9a-f]{40}`/);
  });

  it('cites only existing evidence paths and does not claim uncollected evidence', () => {
    for (const p of doc.matchAll(/`((?:docs|tests)\/[^\s`]+)`/g)) {
      expect(readFileSync(join(root, p[1])), p[1]).toBeTruthy();
    }
    expect(doc).toContain('**not collected**');
    expect(doc).not.toMatch(/\| M0-0[678] .* \| VERIFIED \(automated\)/);
  });
});
