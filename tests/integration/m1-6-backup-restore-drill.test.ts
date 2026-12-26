/**
 * M1-6 remediation: executable backup/restore drill against a
 * disposable upgraded database, using the real entry points
 * `backupDatabase` / `restoreDatabase` (src/server/db/database.ts).
 * Covers: stop writers, backup, corrupt target, restore, restart
 * verification, corrupt-backup refusal, and interrupted-restore
 * recovery (stale .pre-restore artifacts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

  it('survives an interrupted restore: stale .pre-restore artifacts are cleared and a fresh restore succeeds', () => {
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
    // Successful restore removes the stale artifacts.
    expect(existsSync(`${dbPath}.pre-restore`)).toBe(false);
    expect(existsSync(`${dbPath}.restore-staged`)).toBe(false);
  });

  it('keeps an independent copy outside the target directory and confirms its marker after a failed-then-successful restore', () => {
    seed(dbPath, 'original');
    const app = openDatabase({ path: dbPath });
    backupDatabase(app, backupPath);
    app.close();
    // Independent copy, outside the target directory, kept until the
    // restore is verified (restoreDatabase clears stale .pre-restore
    // artifacts, so the target's own saved original is not reliable).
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
});
