/**
 * F2.1 unit tests: canonical filesystem identity, exclusion policy, alias
 * policy, Git recognition, private data directory default.
 *
 * Platform rule (cross-platform coverage parity): every behaviour that
 * depends on `process.platform` is covered with platform-FAKED tests
 * (Object.defineProperty + restore in finally), never gated on the host
 * OS — the suite must behave identically on all three CI runners.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalizePath, pathsEqual, pathsOverlap } from '../../src/server/workspace/identity.js';
import {
  DEFAULT_EXCLUSIONS,
  exclusionsForProject,
  isCredentialPath,
  isExcluded,
} from '../../src/server/workspace/exclusions.js';
import {
  MAX_ALIAS_LENGTH,
  privateDataDirFor,
  detectGit,
  validateAlias,
} from '../../src/server/workspace/registration.js';
import type { AppDatabase } from '../../src/server/db/database.js';

/** Run `fn` with a faked process.platform, always restoring the original. */
function withPlatform<T>(platform: string, fn: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('canonicalizePath', () => {
  it('resolves an existing directory to its absolute canonical path', () => {
    const dir = tempDir('acc-identity-');
    try {
      const canonical = canonicalizePath(dir);
      expect(isAbsolute(canonical)).toBe(true);
      expect(canonical).toBe(realpathSync(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws ENOENT for a missing path (callers map to typed errors)', () => {
    const dir = tempDir('acc-identity-');
    try {
      expect(() => canonicalizePath(join(dir, 'missing'))).toThrow(/ENOENT|not found/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pathsEqual / pathsOverlap (host-independent rules)', () => {
  it('treats identical paths as equal and overlapping', () => {
    expect(pathsEqual('/a/b', '/a/b')).toBe(true);
    expect(pathsOverlap('/a/b', '/a/b')).toBe(true);
  });

  it('detects containment in both directions', () => {
    expect(pathsOverlap('/a/b', '/a/b/c')).toBe(true);
    expect(pathsOverlap('/a/b/c', '/a/b')).toBe(true);
    expect(pathsEqual('/a/b', '/a/b/c')).toBe(false);
  });

  it('respects component boundaries (no raw string prefixes)', () => {
    expect(pathsOverlap('/a/b', '/a/bc')).toBe(false);
    expect(pathsOverlap('/a/bc', '/a/b')).toBe(false);
    expect(pathsOverlap('/a/b', '/a/c')).toBe(false);
    expect(pathsOverlap('/a', '/b')).toBe(false);
  });

  it('works on relative paths (component-wise)', () => {
    expect(pathsOverlap('a/b', 'a/b/c')).toBe(true);
    expect(pathsOverlap('a/b', 'a/bc')).toBe(false);
  });
});

describe('pathsEqual / pathsOverlap (explicit caseSensitive override)', () => {
  it('pins case-insensitive comparison on any platform', () => {
    withPlatform('linux', () => {
      expect(pathsEqual('/A/B', '/a/b', false)).toBe(true);
      expect(pathsOverlap('/A/B/c', '/a/b', false)).toBe(true);
    });
  });

  it('pins case-sensitive comparison on any platform', () => {
    withPlatform('win32', () => {
      expect(pathsEqual('/A/B', '/a/b', true)).toBe(false);
      expect(pathsOverlap('/A/B/c', '/a/b', true)).toBe(false);
    });
  });
});

describe('pathsEqual / pathsOverlap (platform rules)', () => {
  it('POSIX: comparison is case-sensitive', () => {
    withPlatform('linux', () => {
      expect(pathsEqual('/A/B', '/a/b')).toBe(false);
      expect(pathsOverlap('/A/B', '/a/b')).toBe(false);
      expect(pathsEqual('/A/B', '/A/B')).toBe(true);
    });
  });

  it('Windows: comparison ignores case and unifies separators', () => {
    withPlatform('win32', () => {
      expect(pathsEqual('C:\\Dev\\Foo', 'c:/dev/foo')).toBe(true);
      expect(pathsOverlap('C:\\Dev\\Foo', 'c:\\DEV\\foo\\inner')).toBe(true);
      expect(pathsOverlap('C:\\Dev\\Foo', 'C:\\Dev2')).toBe(false);
    });
  });

  it('treats a literal POSIX backslash as a path character (F2 review P3)', () => {
    withPlatform('linux', () => {
      // On POSIX a backslash is a valid filename character, NOT a
      // separator: `a\b` and `a/b` are DISTINCT paths and must not
      // compare equal (the unnormalized comparison did).
      expect(pathsEqual('/w/a\\b', '/w/a/b')).toBe(false);
      expect(pathsOverlap('/w/a\\b', '/w/a/b')).toBe(false);
      expect(pathsOverlap('/w/a', '/w/a\\b')).toBe(false);
      expect(pathsEqual('/w/a\\b', '/w/a\\b')).toBe(true);
      expect(pathsOverlap('/w/a', '/w/a/b')).toBe(true);
    });
    withPlatform('win32', () => {
      // On Windows the backslash IS a separator (and case is folded).
      expect(pathsEqual('C:\\w\\a\\b', 'c:/w/a/b')).toBe(true);
      expect(pathsOverlap('C:\\w\\a', 'C:\\w\\a\\b')).toBe(true);
    });
  });

  it('faking the platform does not leak into later tests', () => {
    const original = process.platform;
    withPlatform('win32', () => {
      // Inside the fake, win32 rules apply…
      expect(pathsEqual('/A/B', '/a/b')).toBe(true);
    });
    expect(process.platform).toBe(original);
    // …and outside it the host's own rules are back in force.
    expect(pathsEqual('/A/B', '/a/b')).toBe(original === 'win32');
  });
});

describe('exclusion policy', () => {
  it('matches excluded components at any depth', () => {
    expect(isExcluded('.git/config', DEFAULT_EXCLUSIONS)).toBe(true);
    expect(isExcluded('src/.git/config', DEFAULT_EXCLUSIONS)).toBe(true);
    expect(isExcluded('node_modules/pkg/index.js', DEFAULT_EXCLUSIONS)).toBe(true);
    expect(isExcluded('dist\\app.js', DEFAULT_EXCLUSIONS)).toBe(true);
  });

  it('does not match lookalike names or ordinary files', () => {
    expect(isExcluded('src/git/config', DEFAULT_EXCLUSIONS)).toBe(false);
    expect(isExcluded('README.md', DEFAULT_EXCLUSIONS)).toBe(false);
    expect(isExcluded('src/main.ts', DEFAULT_EXCLUSIONS)).toBe(false);
  });

  it('covers the specification categories (control dirs + generated caches)', () => {
    const components = DEFAULT_EXCLUSIONS.map((rule) => rule.component);
    expect(components).toContain('.git');
    expect(components).toContain('node_modules');
    expect(components).toContain('.venv');
    expect(components).toContain('__pycache__');
    expect(components).toContain('dist');
    for (const rule of DEFAULT_EXCLUSIONS) {
      expect(rule.reason).not.toBe('');
    }
  });

  it('adds the dynamic private-data entry per project', () => {
    const exclusions = exclusionsForProject('/var/acc/data');
    expect(exclusions.static).toEqual(DEFAULT_EXCLUSIONS);
    expect(exclusions.privateData.component).toBe('/var/acc/data');
    expect(exclusions.privateData.reason).toBe('Application private data directory');
  });

  it('folds case on case-insensitive volumes (F4 review P2, gap 7)', () => {
    // On a case-insensitive volume `.GIT`/`Node_Modules` ARE the same
    // entries as their lowercase forms — protected names fold case.
    expect(isExcluded('.GIT/config', DEFAULT_EXCLUSIONS, { caseSensitive: false })).toBe(true);
    expect(
      isExcluded('src/Node_Modules/pkg.js', DEFAULT_EXCLUSIONS, { caseSensitive: false }),
    ).toBe(true);
    // Credential names fold case too: dotenv variants, exact names.
    expect(isCredentialPath('.ENV', { caseSensitive: false })).toBe(true);
    expect(isCredentialPath('config/.Env.Local', { caseSensitive: false })).toBe(true);
    expect(isCredentialPath('.NPMRC', { caseSensitive: false })).toBe(true);
    expect(isCredentialPath('CREDENTIALS', { caseSensitive: false })).toBe(true);
    expect(isCredentialPath('creds/credentials.JSON', { caseSensitive: false })).toBe(true);
  });

  it('keeps exact matching on case-sensitive volumes', () => {
    // On a case-sensitive volume `.GIT` is a DIFFERENT entry — the
    // exact (lowercase) rules stand.
    expect(isExcluded('.GIT/config', DEFAULT_EXCLUSIONS, { caseSensitive: true })).toBe(false);
    expect(isExcluded('.git/config', DEFAULT_EXCLUSIONS, { caseSensitive: true })).toBe(true);
    expect(isCredentialPath('.ENV', { caseSensitive: true })).toBe(false);
    expect(isCredentialPath('.env', { caseSensitive: true })).toBe(true);
    // Extension/SSH-name rules carry /i by nature: case-insensitive on
    // BOTH volume rules.
    expect(isCredentialPath('keys/server.PEM', { caseSensitive: true })).toBe(true);
    expect(isCredentialPath('keys/ID_RSA', { caseSensitive: true })).toBe(true);
  });

  it('defaults to the platform volume rules', () => {
    // No explicit rules: the platform default applies (case-
    // insensitive on Windows, case-sensitive elsewhere).
    withPlatform('win32', () => {
      expect(isExcluded('.GIT/config', DEFAULT_EXCLUSIONS)).toBe(true);
      expect(isCredentialPath('.ENV')).toBe(true);
    });
    withPlatform('linux', () => {
      expect(isExcluded('.GIT/config', DEFAULT_EXCLUSIONS)).toBe(false);
      expect(isCredentialPath('.ENV')).toBe(false);
    });
  });
});

describe('validateAlias', () => {
  it('rejects empty and whitespace-only aliases', () => {
    expect(validateAlias('').ok).toBe(false);
    expect(validateAlias('   ').ok).toBe(false);
  });

  it('rejects aliases over the maximum length (boundary exact)', () => {
    expect(validateAlias('x'.repeat(MAX_ALIAS_LENGTH)).ok).toBe(true);
    const oversize = validateAlias('x'.repeat(MAX_ALIAS_LENGTH + 1));
    expect(oversize.ok).toBe(false);
    if (!oversize.ok) {
      expect(oversize.reason).toContain(String(MAX_ALIAS_LENGTH));
    }
  });

  it('accepts ordinary aliases', () => {
    expect(validateAlias('My Project').ok).toBe(true);
  });
});

describe('detectGit', () => {
  it('is false without a .git entry', () => {
    const dir = tempDir('acc-git-');
    try {
      expect(detectGit(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is true for a .git directory (repository)', () => {
    const dir = tempDir('acc-git-');
    try {
      mkdirSync(join(dir, '.git'));
      expect(detectGit(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is true for a .git file (linked worktree / submodule pointer)', () => {
    const dir = tempDir('acc-git-');
    try {
      writeFileSync(join(dir, '.git'), 'gitdir: /elsewhere/.git');
      expect(detectGit(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('privateDataDirFor', () => {
  it('is the directory of the ACTIVE database (F2 review finding 6)', () => {
    // createServer may open an override path or a shared instance — the
    // guard follows the database in use, NOT config.dbPath.
    const fake = { path: join(tmpdir(), 'acc-fake-db', 'data', 'app.sqlite') } as AppDatabase;
    expect(privateDataDirFor(fake)).toBe(dirname(resolve(fake.path)));
  });

  it('canonicalizes an EXISTING database directory (F2 review P3)', () => {
    // A symlinked data directory must guard its REAL directory: the
    // comparison basis is the canonical identity, like the workspace
    // root (macOS: /tmp is a symlink to /private/tmp — the
    // uncanonicalized guard missed the overlap entirely).
    const real = tempDir('acc-fake-db-real-');
    const link = join(real, 'link');
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const fake = { path: join(link, 'app.sqlite') } as AppDatabase;
      expect(privateDataDirFor(fake)).toBe(realpathSync(real));
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('is null for an in-memory database (nothing persistent to protect)', () => {
    expect(privateDataDirFor({ path: ':memory:' } as AppDatabase)).toBeNull();
  });
});
