/**
 * F5-2 review round 2 (P2-A/P2-B): the shared bounded, handle-based
 * content-store read — containment (sha256-hex digests only, so a digest
 * can never become a path component that escapes the store), the
 * stat-checked bounded read (an oversized object is never fully read),
 * and the defensive short-read/incomplete-read paths (exercised
 * deterministically through the injectable read seam).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { constants, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { readBoundedContentBytes } from '../../src/server/workspace/content-store.js';

// --- F6-3 P1-A regression: conditional node:fs mock -------------------------
// The bounded reader opens the content leaf with O_NOFOLLOW (+ POSIX
// O_NONBLOCK). The openSync wrapper captures those flags so the hardening is
// asserted directly (POSIX); the fstatSync wrapper can report a swapped-in
// non-regular inode so the fail-closed identity guard is exercised on any host
// (Windows has no FIFOs — the controlled swap stands in for the lstat→open
// race). Both wrappers delegate to the real module by default, so the existing
// F5-2 bounded-read tests are unaffected.
const fsMockState = vi.hoisted(() => ({
  openFlags: [] as Array<{ target: string; flags: number }>,
  fstatOverride: null as null | {
    dev?: number;
    ino?: number;
    isFile?: boolean;
    size?: number;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((target: unknown, flags: unknown) => {
      fsMockState.openFlags.push({
        target: String(target).replaceAll('\\', '/'),
        flags: Number(flags),
      });
      return (actual.openSync as (...args: unknown[]) => unknown)(target, flags);
    }) as typeof actual.openSync,
    fstatSync: ((fd: unknown) => {
      const real = actual.fstatSync(fd as number);
      const override = fsMockState.fstatOverride;
      if (override === null) {
        return real;
      }
      return {
        dev: override.dev ?? real.dev,
        ino: override.ino ?? real.ino,
        size: override.size ?? real.size,
        mode: real.mode,
        isFile: (): boolean => override.isFile ?? real.isFile(),
        isDirectory: (): boolean => real.isDirectory(),
        isSymbolicLink: (): boolean => real.isSymbolicLink(),
      };
    }) as typeof actual.fstatSync,
  };
});

let app: AppDatabase;
let sandboxRoot: string;
let privateDir: string;
let storeDir: string;

const DIGEST = createHash('sha256').update('hello world').digest('hex');

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-content-store-')));
  privateDir = join(sandboxRoot, 'private');
  storeDir = join(privateDir, 'proposal-content');
  mkdirSync(storeDir, { recursive: true });
  fsMockState.openFlags.length = 0;
  fsMockState.fstatOverride = null;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('readBoundedContentBytes (P2-A bounded read + P2-B containment)', () => {
  it('reads a stored object within the bound', () => {
    writeFileSync(join(storeDir, DIGEST), 'hello world');
    const result = readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir });
    expect(result.bytes.toString('utf8')).toBe('hello world');
    expect(result.truncated).toBe(false);
  });

  it('refuses a semantically invalid digest (containment — never a path component)', () => {
    // Path-traversal attempts: the digest is validated as a sha256 hex
    // string, so it can never become a path component that resolves
    // outside the store directory.
    expect(() =>
      readBoundedContentBytes(app, '../../secret', 1024, { privateDataDir: privateDir }),
    ).toThrow(/sha256 hex/);
    expect(() =>
      readBoundedContentBytes(app, 'not-a-digest', 1024, { privateDataDir: privateDir }),
    ).toThrow(/sha256 hex/);
  });

  it('refuses a missing object', () => {
    expect(() =>
      readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir }),
    ).toThrow();
  });

  it('returns a bounded prefix (truncated) for an oversized object', () => {
    const large = 'x'.repeat(2048);
    const largeDigest = createHash('sha256').update(large).digest('hex');
    writeFileSync(join(storeDir, largeDigest), large);
    const result = readBoundedContentBytes(app, largeDigest, 1024, { privateDataDir: privateDir });
    expect(result.truncated).toBe(true);
    expect(result.bytes.byteLength).toBe(1024);
  });

  it('throws on a short read (the injectable seam exercises the defensive path)', () => {
    writeFileSync(join(storeDir, DIGEST), 'hello world');
    // A reader that returns 0 (EOF/short read) trips the break + the
    // incomplete-read throw deterministically (a real regular file never
    // short-reads before EOF; the loop is capped at the stat-checked size).
    expect(() =>
      readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir }, () => 0),
    ).toThrow(/could not be read completely/);
  });
});

describe('readBoundedContentBytes — F6-3 P1-A special-file swap hardening', () => {
  it('refuses a swapped-in non-regular inode at the content leaf (fail closed)', () => {
    // Controlled FIFO/special-file swap: the leaf is a regular file at lstat
    // time, but the post-open fstat reveals a non-regular inode — the identity
    // guard must refuse rather than hand back unverified bytes. Runs on every
    // host (Windows has no FIFOs; the controlled swap stands in for the race).
    writeFileSync(join(storeDir, DIGEST), 'hello world');
    fsMockState.fstatOverride = { isFile: false };
    expect(() =>
      readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir }),
    ).toThrow(/identity mismatch|path swap/);
  });

  it.skipIf(process.platform === 'win32')(
    'opens the content leaf with O_NOFOLLOW and O_NONBLOCK',
    () => {
      // Direct verification of the P1-A hardening on POSIX: the guarded open
      // must carry O_NOFOLLOW (never follow a symlink swapped onto the leaf)
      // and O_NONBLOCK (never block on a FIFO swapped onto the leaf). On win32
      // these constants are undefined and the flag expression is a documented
      // no-op (flags 0 = read-only) — the lstat isSymbolicLink/isFile checks are
      // the Windows defense — so the assertion is skipped there.
      writeFileSync(join(storeDir, DIGEST), 'hello world');
      fsMockState.openFlags.length = 0;
      readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir });
      const open = fsMockState.openFlags.find((entry) => entry.target.endsWith(DIGEST));
      expect(open).toBeDefined();
      const flags = open?.flags ?? 0;
      expect(flags & constants.O_NOFOLLOW).toBeTruthy();
      expect(flags & constants.O_NONBLOCK).toBeTruthy();
    },
  );
});
