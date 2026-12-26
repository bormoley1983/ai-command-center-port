/**
 * M1-6 remediation: executable backup/restore drill against a
 * disposable upgraded database, using the real entry points
 * `backupDatabase` / `restoreDatabase` (src/server/db/database.ts).
 * Covers: stop writers, backup, corrupt target, restore, restart
 * verification, corrupt-backup refusal, and interrupted-restore
 * recovery (stale .pre-restore artifacts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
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
