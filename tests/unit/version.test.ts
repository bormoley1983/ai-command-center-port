/**
 * Version drift guard: src/server/version.ts must match package.json.
 *
 * The F0 review found the version hardcoded in three places; the API now
 * reads it from one module and this test fails if they drift.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../../src/server/version.js';

describe('VERSION', () => {
  it('matches the package.json version', () => {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('is a semver-looking string', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
