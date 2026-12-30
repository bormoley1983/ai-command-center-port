/**
 * Gap 2: the operator must install exactly the validated/migrated
 * private copy, retain the original until the installed DB re-verifies,
 * and roll back on failure.
 */
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { runRestoreOperator } from '../../scripts/restore-operator.js';

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let dir: string;
let dbPath: string;
let backupPath: string;
let app: AppDatabase | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restore-operator-'));
  dbPath = join(dir, 'live.sqlite');
  backupPath = join(dir, 'backup.sqlite');
});

afterEach(() => {
  if (app) {
    app.close();
    app = undefined;
  }
  rmSync(dir, { recursive: true, force: true });
});

// Fixture templates are migrated once per file (in beforeAll) and copied per
// seed() call. Re-running the full ~85-migration chain twice for every test
// made this file take >5s under full-suite parallel load on CI runners.
let templateDir: string;
let fullTemplate: string;
let v2Template: string;

function buildTemplate(name: string, upToVersion?: number): string {
  const path = join(templateDir, name);
  const db = openDatabase({ path });
  runMigrations(
    db,
    upToVersion ? allMigrations.filter((m) => m.version <= upToVersion) : allMigrations,
  );
  db.statement('CREATE TABLE IF NOT EXISTS drill (k TEXT PRIMARY KEY, v TEXT)').run();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // single-file template for cpSync
  db.close();
  return path;
}

beforeAll(() => {
  templateDir = mkdtempSync(join(tmpdir(), 'restore-operator-templates-'));
  fullTemplate = buildTemplate('full.sqlite');
  v2Template = buildTemplate('v2.sqlite', 2);
});

afterAll(() => {
  rmSync(templateDir, { recursive: true, force: true });
});

function seed(path: string, marker: string, upToVersion?: number): void {
  cpSync(upToVersion ? v2Template : fullTemplate, path);
  const db = openDatabase({ path });
  db.statement('INSERT OR REPLACE INTO drill (k, v) VALUES (?, ?)').run('marker', marker);
  db.close();
}

function markerOf(path: string): string {
  const db = openDatabase({ path });
  const row = db.statement<{ v: string }>('SELECT v FROM drill').get();
  db.close();
  return row?.v ?? '';
}

describe('restore-operator', () => {
  it('restores an older supported backup, migrating it, and verifies after restart', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'old-backup', 2);
    runRestoreOperator(backupPath, dbPath);
    expect(markerOf(dbPath)).toBe('old-backup');
    const db = openDatabase({ path: dbPath });
    expect(
      db
        .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
        .get()?.value,
    ).toBe(String(Math.max(...allMigrations.map((m) => m.version))));
    db.close();
  });

  it('restores the private copy even when the original source is swapped after staging', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'private-marker');
    runRestoreOperator(backupPath, dbPath, {
      onPrivateCopy: () => {
        writeFileSync(backupPath, 'swapped-corrupt');
      },
    });
    expect(markerOf(dbPath)).toBe('private-marker');
  });

  it('refuses a backup with a missing required table and preserves the live marker', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const db = openDatabase({ path: backupPath });
    db.exec('DROP TABLE app_meta');
    db.close();
    expect(() => runRestoreOperator(backupPath, dbPath)).toThrow();
    expect(markerOf(dbPath)).toBe('live');
  });

  it('refuses a backup with an incorrect schema_version marker and preserves the live marker', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    const db = openDatabase({ path: backupPath });
    db.statement("UPDATE app_meta SET value = '999' WHERE key = 'schema_version'").run();
    db.close();
    expect(() => runRestoreOperator(backupPath, dbPath)).toThrow(/schema_version/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('rolls back to the original live marker when final verification fails', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    expect(() =>
      runRestoreOperator(backupPath, dbPath, {
        onInstalled: () => {
          writeFileSync(dbPath, 'corrupt-installed');
        },
      }),
    ).toThrow(/final verification failed/);
    expect(markerOf(dbPath)).toBe('live');
  });

  it('gap3: removes the owned staging directory after success, corrupt input and migration refusal', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'restore-operator-root-'));
    let stagingDir = '';
    const capture = {
      onStagingDir: (d: string) => {
        stagingDir = d;
      },
    };
    try {
      seed(dbPath, 'live');
      seed(backupPath, 'backup');
      runRestoreOperator(backupPath, dbPath, { ...capture, tempRoot });
      expect(stagingDir.startsWith(tempRoot)).toBe(true);
      expect(existsSync(stagingDir)).toBe(false);
      expect(markerOf(dbPath)).toBe('backup');

      writeFileSync(backupPath, 'corrupt');
      expect(() => runRestoreOperator(backupPath, dbPath, { ...capture, tempRoot })).toThrow();
      expect(existsSync(stagingDir)).toBe(false);
      expect(markerOf(dbPath)).toBe('backup');

      rmSync(backupPath, { force: true });
      seed(backupPath, 'backup2');
      const db = openDatabase({ path: backupPath });
      db.exec('DROP TABLE app_meta');
      db.close();
      expect(() => runRestoreOperator(backupPath, dbPath, { ...capture, tempRoot })).toThrow();
      expect(existsSync(stagingDir)).toBe(false);
      expect(markerOf(dbPath)).toBe('backup');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('gap3: retains and reports the recovery staging directory when rollback fails', () => {
    seed(dbPath, 'live');
    seed(backupPath, 'backup');
    let retainedDir = '';
    let thrown: Error | undefined;
    try {
      runRestoreOperator(backupPath, dbPath, {
        onInstalled: () => writeFileSync(dbPath, 'corrupt-installed'),
        onBeforeRollback: (dir) => {
          retainedDir = dir;
          rmSync(join(dir, 'saved'), { force: true });
        },
      });
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(retainedDir);
    expect(existsSync(retainedDir)).toBe(true);
    // Source backup preserved untouched.
    expect(markerOf(backupPath)).toBe('backup');
    rmSync(retainedDir, { recursive: true, force: true });
  });

  // Measured 1401-2089ms isolated (two tsx subprocess boots); exceeds the
  // 5s default under full-suite parallel load on CI runners (run 52786425886).
  it('CLI: restores via the published command and refuses a corrupt backup', async () => {
    seed(dbPath, 'live');
    seed(backupPath, 'cli-backup');
    await execFileAsync(
      'npx',
      ['tsx', 'scripts/restore-operator.ts', '--backup', backupPath, '--target', dbPath],
      { cwd: repoRoot, shell: process.platform === 'win32' },
    );
    expect(markerOf(dbPath)).toBe('cli-backup');
    writeFileSync(backupPath, 'corrupt');
    seed(dbPath, 'live-again');
    await expect(
      execFileAsync(
        'npx',
        ['tsx', 'scripts/restore-operator.ts', '--backup', backupPath, '--target', dbPath],
        {
          cwd: repoRoot,
          shell: process.platform === 'win32',
        },
      ),
    ).rejects.toMatchObject({ code: 1 });
    expect(markerOf(dbPath)).toBe('live-again');
  }, 20000);
});
