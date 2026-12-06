/**
 * Measured recovery drill (F0 review item 13).
 *
 * Full backup -> loss -> verified-restore cycle with a MEASURED
 * duration, evidencing the ADR 0003 criterion "Recovery time under 5
 * seconds" with a real measurement instead of "recovery is immediate".
 * Also pins, at drill level, that the pre-restore integrity validation
 * runs BEFORE the target is touched (a corrupt backup never reaches the
 * target) and that a verified restore replaces an existing live database.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, backupDatabase, restoreDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';

let dir: string | undefined;

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function seedMarker(app: ReturnType<typeof openDatabase>, value: string): void {
  app
    .statement(
      'INSERT INTO app_meta (key, value) VALUES (?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run('interchange_marker', value);
}

describe('measured recovery drill (ADR 0003: recovery time under 5s)', () => {
  it('backup -> loss -> verified restore completes under the criterion with data intact', () => {
    dir = mkdtempSync(join(tmpdir(), 'acc-drill-'));
    const dbPath = join(dir, 'app.db');
    const backupPath = join(dir, 'backup.sqlite');

    // Create + seed the live database.
    const source = openDatabase({ path: dbPath });
    runMigrations(source, allMigrations);
    seedMarker(source, 'drill-v1');
    const before = source
      .statement<{ value: string }>('SELECT value FROM app_meta WHERE key = ?')
      .get('interchange_marker');
    source.close();

    // Backup (VACUUM INTO).
    const opener = openDatabase({ path: dbPath });
    backupDatabase(opener, backupPath);
    opener.close();
    expect(existsSync(backupPath)).toBe(true);

    // Simulate loss of the live database (and its sidecars).
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    // MEASURED verified restore.
    const started = performance.now();
    restoreDatabase(backupPath, dbPath);
    const restoreMs = performance.now() - started;

    // The ADR 0003 criterion: recovery time under 5 seconds.
    expect(restoreMs).toBeLessThan(5000);

    // Restored data intact.
    const restored = openDatabase({ path: dbPath });
    try {
      const integrity = restored
        .statement<{ integrity_check: string }>('PRAGMA integrity_check')
        .get();
      expect(integrity?.integrity_check).toBe('ok');
      const after = restored
        .statement<{ value: string }>('SELECT value FROM app_meta WHERE key = ?')
        .get('interchange_marker');
      expect(after).toEqual(before);
    } finally {
      restored.close();
    }
  });

  it('verified restore replaces an existing live database', () => {
    dir = mkdtempSync(join(tmpdir(), 'acc-drill-replace-'));
    const targetPath = join(dir, 'app.db');
    const backupPath = join(dir, 'backup.sqlite');

    // Backup of a seeded database.
    const source = openDatabase({ path: join(dir, 'source.db') });
    runMigrations(source, allMigrations);
    seedMarker(source, 'replace-v1');
    backupDatabase(source, backupPath);
    source.close();

    // An existing (different) live target.
    const live = openDatabase({ path: targetPath });
    runMigrations(live, allMigrations);
    seedMarker(live, 'different-content');
    live.close();

    restoreDatabase(backupPath, targetPath);

    const restored = openDatabase({ path: targetPath });
    try {
      const marker = restored
        .statement<{ value: string }>('SELECT value FROM app_meta WHERE key = ?')
        .get('interchange_marker');
      expect(marker?.value).toBe('replace-v1');
      const integrity = restored
        .statement<{ integrity_check: string }>('PRAGMA integrity_check')
        .get();
      expect(integrity?.integrity_check).toBe('ok');
    } finally {
      restored.close();
    }
    // The saved original is cleaned up after a successful replacement.
    expect(existsSync(`${targetPath}.pre-restore`)).toBe(false);
  });

  it('refuses a corrupt backup BEFORE touching the target (pre-restore validation)', () => {
    dir = mkdtempSync(join(tmpdir(), 'acc-drill-corrupt-'));
    const targetPath = join(dir, 'app.db');

    // Seed a good target and record its bytes.
    const target = openDatabase({ path: targetPath });
    runMigrations(target, allMigrations);
    seedMarker(target, 'intact-v1');
    target.close();
    const bytesBefore = readFileSync(targetPath);

    // A corrupt "backup" must fail validation without touching the target.
    const corruptPath = join(dir, 'corrupt.sqlite');
    writeFileSync(corruptPath, 'not a database');
    expect(() => restoreDatabase(corruptPath, targetPath)).toThrow(/validation|not a database/i);

    expect(readFileSync(targetPath)).toEqual(bytesBefore);
    // No staging leftovers.
    expect(existsSync(`${targetPath}.restore-staged`)).toBe(false);
  });
});
