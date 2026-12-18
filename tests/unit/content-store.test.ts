/**
 * F5-2 review round 2 (P2-A/P2-B): the shared bounded, handle-based
 * content-store read — containment (sha256-hex digests only, so a digest
 * can never become a path component that escapes the store), the
 * stat-checked bounded read (an oversized object is never fully read),
 * and the defensive short-read/incomplete-read paths (exercised
 * deterministically through the injectable read seam).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { readBoundedContentBytes } from '../../src/server/workspace/content-store.js';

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
