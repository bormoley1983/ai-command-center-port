/**
 * Gap 1 remediation regression tests:
 * - a retry forced into the same staging directory (fixed UUID) after a
 *   failed rollback must refuse (EEXIST on exclusive mkdir) and preserve
 *   the retained recovery copy and the input backup;
 * - non-ENOENT identity/canonical lookup errors must propagate as
 *   refusals before the target is touched, preserving live and backup;
 * - a dangling symbolic link is refused (mocked realpath/lstat, so the
 *   branch is covered on Windows too; the real-link case is Linux-gated
 *   in the drill suite).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  existsSync,
  renameSync,
  statSync,
} from 'node:fs';
import type { PathLike } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, restoreDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => 'fixed-staging-uuid' };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    statSync: vi.fn(actual.statSync),
    realpathSync: vi.fn(actual.realpathSync),
    lstatSync: vi.fn(actual.lstatSync),
  };
});

let dir: string;
let dbPath: string;
let bakPath: string;
let app: AppDatabase | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-restore-collision-'));
  dbPath = join(dir, 'test.db');
  bakPath = join(dir, 'src.db');
});

afterEach(() => {
  if (app) {
    app.close();
    app = undefined;
  }
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function seed(path: string, marker: string): void {
  const db = openDatabase({ path });
  runMigrations(db, allMigrations);
  db.statement('CREATE TABLE IF NOT EXISTS drill (k TEXT PRIMARY KEY, v TEXT)').run();
  db.statement('INSERT INTO drill (k, v) VALUES (?, ?)').run('marker', marker);
  db.close();
}

function markerOf(path: string): string {
  const db = openDatabase({ path });
  const row = db.statement<{ v: string }>('SELECT v FROM drill').get();
  db.close();
  return row?.v ?? '';
}

function keptStagingDir(): string {
  const found = join(dir, `test.db.restore-staging-${process.pid}-fixed-staging-uuid`);
  expect(existsSync(found)).toBe(true);
  return found;
}

describe('restore staging collision / lookup-error regressions', () => {
  it('refuses a retry forced into a retained staging directory and preserves all markers', async () => {
    seed(dbPath, 'original');
    seed(bakPath, 'from-backup');
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realRename = actualFs.renameSync;
    vi.mocked(renameSync)
      .mockImplementationOnce(((from: PathLike, to: PathLike): void => {
        realRename(from, to);
      }) as typeof renameSync)
      .mockImplementationOnce(((): never => {
        throw new Error('simulated replace failure');
      }) as typeof renameSync)
      .mockImplementationOnce(((): never => {
        throw new Error('simulated rollback failure');
      }) as typeof renameSync);
    expect(() => restoreDatabase(bakPath, dbPath)).toThrow(/manual recovery required/);
    vi.restoreAllMocks();
    const kept = keptStagingDir();
    expect(markerOf(join(kept, 'saved'))).toBe('original');
    expect(markerOf(join(kept, 'staged'))).toBe('from-backup');
    expect(markerOf(bakPath)).toBe('from-backup');
    expect(() => restoreDatabase(bakPath, dbPath)).toThrow(/Restore failed at stage "staging"/);
    expect(markerOf(join(kept, 'saved'))).toBe('original');
    expect(markerOf(join(kept, 'staged'))).toBe('from-backup');
    expect(markerOf(bakPath)).toBe('from-backup');
    expect(existsSync(dbPath)).toBe(false);
  });

  it('refuses a dangling symbolic link via mocked realpath/lstat and preserves markers', async () => {
    seed(dbPath, 'live');
    seed(bakPath, 'backup');
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realRealpath = actualFs.realpathSync;
    const realLstat = actualFs.lstatSync;
    vi.mocked(realpathSync).mockImplementation(((target: PathLike, ...rest: unknown[]): string => {
      if (String(target).endsWith('.pre-restore')) {
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      }
      return (realRealpath as unknown as (t: PathLike, ...r: unknown[]) => string)(target, ...rest);
    }) as typeof realpathSync);
    vi.mocked(lstatSync).mockImplementation(((target: PathLike, ...rest: unknown[]) => {
      if (String(target).endsWith('.pre-restore')) {
        return { isSymbolicLink: () => true } as ReturnType<typeof lstatSync>;
      }
      return (
        realLstat as unknown as (t: PathLike, ...r: unknown[]) => ReturnType<typeof lstatSync>
      )(target, ...rest);
    }) as typeof lstatSync);
    expect(() => restoreDatabase(bakPath, dbPath)).toThrow(/dangling symbolic link/);
    vi.restoreAllMocks();
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(bakPath)).toBe('backup');
  });

  it('propagates a non-ENOENT realpath lookup error before touching the target', async () => {
    seed(dbPath, 'live');
    seed(bakPath, 'backup');
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realRealpath = actualFs.realpathSync;
    vi.mocked(realpathSync).mockImplementation(((target: PathLike, ...rest: unknown[]): string => {
      if (String(target) === bakPath) {
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
      return (realRealpath as unknown as (t: PathLike, ...r: unknown[]) => string)(target, ...rest);
    }) as typeof realpathSync);
    expect(() => restoreDatabase(bakPath, dbPath)).toThrow(/Operation not permitted/);
    vi.restoreAllMocks();
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(bakPath)).toBe('backup');
  });

  it('propagates a non-ENOENT identity lookup error and preserves live and backup', async () => {
    seed(dbPath, 'live');
    seed(bakPath, 'backup');
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realStat = actualFs.statSync;
    // Clear any mock left from earlier tests.
    vi.mocked(realpathSync).mockImplementation(actualFs.realpathSync as typeof realpathSync);
    vi.mocked(lstatSync).mockImplementation(actualFs.lstatSync as typeof lstatSync);
    vi.mocked(statSync).mockImplementation(((
      target: PathLike,
      ...rest: unknown[]
    ): ReturnType<typeof statSync> => {
      if (String(target).endsWith('test.db-wal')) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return (realStat as unknown as (t: PathLike, ...r: unknown[]) => ReturnType<typeof statSync>)(
        target,
        ...rest,
      );
    }) as typeof statSync);
    expect(() => restoreDatabase(bakPath, dbPath)).toThrow(/Permission denied/);
    vi.restoreAllMocks();
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(bakPath)).toBe('backup');
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(join(dir, `test.db.restore-staging-${process.pid}-fixed-staging-uuid`))).toBe(
      false,
    );
  });
});
