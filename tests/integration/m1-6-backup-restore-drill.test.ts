/**
 * M1-6 remediation: executable backup/restore drill against a
 * disposable upgraded database, using the real entry points
 * `backupDatabase` / `restoreDatabase` (src/server/db/database.ts).
 * Covers: stop writers, backup, corrupt target, restore, restart
 * verification, corrupt-backup refusal, and interrupted-restore
 * recovery (stale .pre-restore artifacts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { backupDatabase, openDatabase, restoreDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createSandbox, type Sandbox } from '../fixtures/harness.js';

let sandbox: Sandbox;
let dbPath: string;
let backupPath: string;

beforeEach(() => {
  sandbox = createSandbox('m1-6-restore-drill-');
  dbPath = join(sandbox.root, 'live.sqlite');
  backupPath = join(sandbox.root, 'backup.sqlite');
});

afterEach(() => {
  sandbox.cleanup();
});

function seed(path: string, marker: string): void {
  const app = openDatabase({ path });
  runMigrations(app, allMigrations);
  app.statement('CREATE TABLE IF NOT EXISTS drill (k TEXT PRIMARY KEY, v TEXT)').run();
  app.statement('INSERT INTO drill (k, v) VALUES (?, ?)').run('marker', marker);
  app.close();
}

function markerOf(path: string): string {
  const app = openDatabase({ path });
  const row = app.statement<{ v: string }>('SELECT v FROM drill').get();
  app.close();
  return row?.v ?? '';
}

describe('M1-6 backup/restore drill', () => {
  it('restores a corrupted live database from a verified backup', () => {
    seed(dbPath, 'before');
    const app = openDatabase({ path: dbPath });
    backupDatabase(app, backupPath);
    app.close();

    writeFileSync(dbPath, 'corrupt-not-a-database');
    restoreDatabase(backupPath, dbPath);
    expect(markerOf(dbPath)).toBe('before');
  });

  it('refuses a corrupt backup and leaves the target untouched', () => {
    seed(dbPath, 'live');
    writeFileSync(backupPath, 'corrupt-not-a-database');
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow();
    expect(markerOf(dbPath)).toBe('live');
  });

  it('survives an interrupted restore: stale .pre-restore artifacts are preserved and a fresh restore succeeds', () => {
    seed(dbPath, 'before');
    const app = openDatabase({ path: dbPath });
    backupDatabase(app, backupPath);
    app.close();
    // Simulate a crashed previous restore that left recovery artifacts.
    writeFileSync(`${dbPath}.pre-restore`, 'stale saved original');
    writeFileSync(`${dbPath}.restore-staged`, 'stale staged copy');
    writeFileSync(dbPath, 'corrupted');
    restoreDatabase(backupPath, dbPath);
    expect(markerOf(dbPath)).toBe('before');
    // A fresh restore uses its own staging directory and must not erase
    // recovery artifacts left by an earlier restore.
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(true);
    expect(existsSync(`${dbPath}.restore-staged`)).toBe(true);
    expect(readdirSync(sandbox.root).filter((n) => n.includes('.restore-staging-'))).toHaveLength(
      0,
    );
  });

  it('keeps an independent copy outside the target directory and confirms its marker after a failed-then-successful restore', () => {
    seed(dbPath, 'original');
    const app = openDatabase({ path: dbPath });
    backupDatabase(app, backupPath);
    app.close();
    // Independent copy, outside the target directory, kept until the
    // restore is verified (per-restore staging dirs are retained on
    // failure, but an independent copy remains the reliable safeguard).
    const independentPath = join(sandbox.root, 'independent', 'safe-copy.sqlite');
    mkdirSync(join(sandbox.root, 'independent'), { recursive: true });
    const src = openDatabase({ path: backupPath });
    backupDatabase(src, independentPath);
    src.close();
    // First restore attempt from a corrupt backup fails; target untouched.
    writeFileSync(backupPath, 'corrupt-not-a-database');
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow();
    expect(markerOf(dbPath)).toBe('original');
    // Recover the backup from the independent copy and restore for real.
    writeFileSync(dbPath, 'corrupt');
    rmSync(backupPath, { force: true }); // VACUUM INTO requires a fresh target
    const recovery = openDatabase({ path: independentPath });
    backupDatabase(recovery, backupPath);
    recovery.close();
    restoreDatabase(backupPath, dbPath);
    expect(markerOf(dbPath)).toBe('original');
    // The independent copy itself is still intact.
    expect(markerOf(independentPath)).toBe('original');
  });

  it('refuses a valid foreign SQLite database (no schema_migrations) and preserves the live marker', () => {
    seed(dbPath, 'live');
    // A perfectly valid SQLite database that is not an application backup.
    const foreign = openDatabase({ path: backupPath });
    foreign.statement('CREATE TABLE foreign_data (k TEXT PRIMARY KEY, v TEXT)').run();
    foreign.statement("INSERT INTO foreign_data VALUES ('k', 'foreign')").run();
    foreign.close();
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/schema_migrations/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a backup with a tampered migration checksum and preserves the live marker', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const tampered = openDatabase({ path: backupPath });
    tampered
      .statement('UPDATE schema_migrations SET checksum = ? WHERE version = 1')
      .run('0'.repeat(64));
    tampered.close();
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/checksum mismatch/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a reserved .pre-restore / .restore-staged path as the backup source', () => {
    seed(dbPath, 'live');
    // Staging clears the target's reserved paths before validation, so
    // passing one as the source must never be accepted.
    expect(() => restoreDatabase(`${dbPath}.pre-restore`, dbPath)).toThrow();
    expect(() => restoreDatabase(`${dbPath}.restore-staged`, dbPath)).toThrow();
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a distinct valid backup placed at a reserved path and preserves both markers', () => {
    seed(dbPath, 'live');
    seed(`${dbPath}.pre-restore`, 'reserved-copy');
    expect(() => restoreDatabase(`${dbPath}.pre-restore`, dbPath)).toThrow(/reserved restore path/);
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(`${dbPath}.pre-restore`)).toBe('reserved-copy');
    seed(`${dbPath}.restore-staged`, 'staged-copy');
    expect(() => restoreDatabase(`${dbPath}.restore-staged`, dbPath)).toThrow(
      /reserved restore path/,
    );
    expect(markerOf(`${dbPath}.restore-staged`)).toBe('staged-copy');
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a backup with an empty schema_migrations registry and preserves the live marker', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const emptied = openDatabase({ path: backupPath });
    emptied.statement('DELETE FROM schema_migrations').run();
    emptied.close();
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/empty or non-baseline/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a backup with a non-contiguous migration history', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const gapped = openDatabase({ path: backupPath });
    gapped.statement('DELETE FROM schema_migrations WHERE version = 3').run();
    gapped.close();
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/not a registry prefix/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('restores a valid upgrade backup and verifies the marker after restart', () => {
    seed(dbPath, 'old');
    seed(backupPath, 'upgraded');
    writeFileSync(dbPath, 'corrupt');
    restoreDatabase(backupPath, dbPath);
    const reopened = openDatabase({ path: dbPath });
    runMigrations(reopened, allMigrations);
    expect(reopened.statement<{ v: string }>('SELECT v FROM drill').get()!.v).toBe('upgraded');
    reopened.close();
  });

  it('round-trips through restart after restore', () => {
    seed(dbPath, 'v1');
    const app = openDatabase({ path: dbPath });
    backupDatabase(app, backupPath);
    app.close();
    writeFileSync(dbPath, 'corrupt');
    restoreDatabase(backupPath, dbPath);
    const reopened = openDatabase({ path: dbPath });
    runMigrations(reopened, allMigrations);
    expect(reopened.statement<{ v: string }>('SELECT v FROM drill').get()!.v).toBe('v1');
    reopened.close();
  });

  it.runIf(process.platform !== 'win32')(
    'refuses a symlink alias of the target as backup source and preserves the live marker',
    () => {
      seed(dbPath, 'live');
      seed(backupPath, 'backup');
      const alias = join(sandbox.root, 'alias.sqlite');
      symlinkSync(dbPath, alias, process.platform === 'win32' ? 'file' : undefined);
      expect(() => restoreDatabase(alias, dbPath)).toThrow(/ambiguous filesystem alias/);
      expect(markerOf(dbPath)).toBe('live');
      expect(markerOf(backupPath)).toBe('backup');
    },
  );

  it('refuses a source reached through a linked parent directory pointing at the target', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const linkDir = join(sandbox.root, 'linked');
    symlinkSync(sandbox.root, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => restoreDatabase(join(linkDir, 'live.sqlite'), dbPath)).toThrow(
      /ambiguous filesystem alias/,
    );
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(backupPath)).toBe('backup');
  });

  it.runIf(process.platform === 'win32')(
    'refuses a case-variant of a reserved path holding a distinct backup',
    () => {
      seed(dbPath, 'live');
      seed(`${dbPath}.pre-restore`, 'reserved-copy');
      expect(() => restoreDatabase(`${dbPath}.pre-restore`.toUpperCase(), dbPath)).toThrow(
        /ambiguous filesystem alias/,
      );
      expect(markerOf(dbPath)).toBe('live');
      expect(markerOf(`${dbPath}.pre-restore`)).toBe('reserved-copy');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'refuses a dangling symlink reserved path pointing at an absent sidecar',
    () => {
      seed(dbPath, 'live');
      seed(backupPath, 'backup');
      symlinkSync(`${dbPath}-wal`, `${dbPath}.pre-restore`);
      expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/dangling symbolic link/);
      expect(markerOf(dbPath)).toBe('live');
      expect(markerOf(backupPath)).toBe('backup');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'refuses a source that is a symlink alias of a target sidecar',
    () => {
      seed(dbPath, 'live');
      seed(backupPath, 'backup');
      writeFileSync(`${dbPath}-wal`, 'dummy wal');
      const alias = join(sandbox.root, 'wal-alias');
      symlinkSync(`${dbPath}-wal`, alias, process.platform === 'win32' ? 'file' : undefined);
      expect(() => restoreDatabase(alias, dbPath)).toThrow(/ambiguous filesystem alias/);
      // The actual sidecar (the symlink target) is untouched — check its
      // bytes before reopening live, which could clean sidecars up.
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('dummy wal');
      expect(markerOf(dbPath)).toBe('live');
      expect(markerOf(backupPath)).toBe('backup');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'refuses a source that is a symlink alias of a target -shm sidecar',
    () => {
      seed(dbPath, 'live');
      seed(backupPath, 'backup');
      writeFileSync(`${dbPath}-shm`, 'dummy shm');
      const alias = join(sandbox.root, 'shm-alias');
      symlinkSync(`${dbPath}-shm`, alias);
      expect(() => restoreDatabase(alias, dbPath)).toThrow(/ambiguous filesystem alias/);
      expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('dummy shm');
      expect(markerOf(dbPath)).toBe('live');
      expect(markerOf(backupPath)).toBe('backup');
    },
  );

  it('refuses a distinct backup reached through a linked parent as a reserved path', () => {
    seed(dbPath, 'live');
    seed(`${dbPath}.pre-restore`, 'reserved-copy');
    const linkDir = join(sandbox.root, 'linked-reserved');
    symlinkSync(sandbox.root, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => restoreDatabase(join(linkDir, 'live.sqlite.pre-restore'), dbPath)).toThrow(
      /ambiguous filesystem alias/,
    );
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(`${dbPath}.pre-restore`)).toBe('reserved-copy');
  });

  it('refuses a hard link to the target as backup source and preserves markers', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const hard = join(sandbox.root, 'hard.sqlite');
    linkSync(dbPath, hard);
    expect(() => restoreDatabase(hard, dbPath)).toThrow(/ambiguous filesystem alias/);
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(backupPath)).toBe('backup');
  });

  it('refuses when a hard link makes a legacy reserved path alias the backup source', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    linkSync(backupPath, `${dbPath}.pre-restore`);
    expect(() => restoreDatabase(backupPath, dbPath)).toThrow(/ambiguous filesystem alias/);
    expect(markerOf(dbPath)).toBe('live');
    expect(markerOf(backupPath)).toBe('backup');
  });
});
