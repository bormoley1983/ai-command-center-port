/**
 * Operator restore: restore a database from a backup taken with
 * `backupDatabase`, installing exactly the validated/migrated snapshot.
 *
 *   npx tsx scripts/restore-operator.ts --backup <backup.sqlite> --target <app.sqlite>
 *
 * Preconditions: stop all writers first (no live server may hold the
 * target). Keep an independent copy of the backup outside the target
 * directory until the restore is verified.
 *
 * Safety contract (gap 2):
 * - The backup is copied ONCE into a private staging directory. Every
 *   later step uses that private copy, so swapping the original file
 *   after staging cannot change what gets installed.
 * - The private copy's original migration history is validated
 *   (integrity + registry-prefix checksums) BEFORE migrating it.
 * - The private copy is then migrated, and required tables plus the
 *   expected schema_version (the last migration in the registry) are
 *   verified on that migrated copy.
 * - Only then is that same snapshot installed via restoreDatabase with
 *   the saved original retained. The installed database is reopened
 *   and re-verified (integrity + marker + required tables); on any
 *   failure the retained original is rolled back into place.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  openDatabase,
  restoreDatabase,
  restoreSavedOriginal,
  validateBackupFile,
  type AppDatabase,
} from '../src/server/db/database.js';
import { runMigrations } from '../src/server/db/migrations.js';
import { allMigrations } from '../src/server/db/migrations-baseline.js';

export const EXPECTED_SCHEMA_VERSION = String(Math.max(...allMigrations.map((m) => m.version)));

export const REQUIRED_TABLES = ['schema_migrations', 'app_meta'] as const;

export interface RestoreOperatorHooks {
  /** Isolated temporary root for the owned staging directory (default: OS temp dir). */
  tempRoot?: string;
  /** Test hook: called with the owned staging directory path. */
  onStagingDir?: (stagingDir: string) => void;
  /** Test hook: called after the private copy is made. */
  onPrivateCopy?: () => void;
  /** Test hook: called after install, before final verification. */
  onInstalled?: () => void;
  /** Test hook: called with the retained staging directory before rollback. */
  onBeforeRollback?: (retainedStagingDir: string) => void;
}

function verifyDatabase(app: AppDatabase, context: string): void {
  const integrity = app.prepare('PRAGMA integrity_check').get() as
    { integrity_check?: string } | undefined;
  if (integrity?.integrity_check !== 'ok') {
    throw new Error(`${context}: integrity_check did not return ok`);
  }
  for (const table of REQUIRED_TABLES) {
    const row = app
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { c?: number } | undefined;
    if ((row?.c ?? 0) === 0) {
      throw new Error(`${context}: required table ${table} is missing`);
    }
  }
  const marker = app
    .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
    .get();
  if (marker?.value !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(
      `${context}: schema_version marker is ${JSON.stringify(marker?.value)}, expected ${EXPECTED_SCHEMA_VERSION}`,
    );
  }
}

export function runRestoreOperator(
  backupPath: string,
  targetPath: string,
  hooks: RestoreOperatorHooks = {},
): void {
  const stagingDir = mkdtempSync(join(hooks.tempRoot ?? tmpdir(), 'restore-operator-'));
  hooks.onStagingDir?.(stagingDir);
  const privateCopy = join(stagingDir, 'private.sqlite');
  try {
    // Copy the backup once; all later steps use this private copy.
    copyFileSync(backupPath, privateCopy);
    hooks.onPrivateCopy?.();
    // Validate the copy's ORIGINAL history before migrating it.
    validateBackupFile(privateCopy);
    // Migrate the private copy, then verify the migrated snapshot.
    let probe: AppDatabase | undefined;
    try {
      probe = openDatabase({ path: privateCopy });
      runMigrations(probe, allMigrations);
      verifyDatabase(probe, 'staged copy');
    } finally {
      probe?.close();
    }
    // Install exactly that migrated snapshot, retaining the saved
    // original (and sidecars) until the installed DB is re-verified.
    const retained = restoreDatabase(privateCopy, targetPath, { retainSavedOriginal: true });
    hooks.onInstalled?.();
    try {
      const app = openDatabase({ path: targetPath });
      try {
        verifyDatabase(app, 'installed database');
      } finally {
        app.close();
      }
    } catch (err) {
      if (retained) {
        hooks.onBeforeRollback?.(retained);
        try {
          restoreSavedOriginal(retained, targetPath);
        } catch (rollbackErr) {
          // Rollback failed: retain the recovery files and report their
          // paths so an operator can restore the saved original manually.
          throw new Error(
            `restore-operator: final verification failed and rollback failed; recovery files retained at ${retained} (saved original: ${join(retained, 'saved')}); verification error: ${err instanceof Error ? err.message : String(err)}; rollback error: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            { cause: rollbackErr },
          );
        }
      }
      throw new Error(
        `restore-operator: final verification failed; original restored: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    console.log(
      `restore-operator: restored ${backupPath} -> ${targetPath} (schema_version ${EXPECTED_SCHEMA_VERSION})`,
    );
    if (retained && existsSync(retained)) {
      try {
        rmSync(retained, { force: true, recursive: true });
      } catch (cleanupErr) {
        // The installed database is verified; only the retained recovery
        // copy could not be removed. Report its path instead of hiding it.
        console.error(
          `restore-operator: restored, but could not remove retained staging directory ${retained}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
        );
      }
    }
  } finally {
    // Remove the owned staging directory (handles are closed above).
    // A retained recovery staging dir is handled above via
    // restoreSavedOriginal / the success path. On rollback failure the
    // retained dir is intentionally NOT removed; this only owns the
    // private copy staging directory.
    try {
      rmSync(stagingDir, { force: true, recursive: true });
    } catch (cleanupErr) {
      console.error(
        `restore-operator: could not remove staging directory ${stagingDir}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
      );
    }
  }
}

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      backup: { type: 'string' },
      target: { type: 'string' },
    },
  });
  if (!values.backup || !values.target) {
    console.error('usage: npx tsx scripts/restore-operator.ts --backup <path> --target <path>');
    process.exit(2);
  }
  try {
    runRestoreOperator(values.backup, values.target);
  } catch (err) {
    console.error(`restore-operator: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
