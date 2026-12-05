/**
 * Migration-runner child process for the concurrency test
 * (tests/integration/sqlite-driver.test.ts).
 *
 * Two roles race for migration version 1 against the same database file:
 * - holder: creates schema_migrations, prints TABLE_READY, waits for the
 *   parent's go-apply signal file, then calls applyMigration(v1) — the
 *   real production function.
 * - runner: prints STARTED (before its first applied-state read), then
 *   runs runMigrations() over the full list.
 *
 * The parent coordinates through stdout markers and the signal file, so
 * the runner's initial read is always stale with respect to the holder's
 * apply. Whichever process loses the write-lock race for v1 must hit the
 * in-transaction re-check and skip — not fail on the version primary key
 * or re-run non-idempotent DDL.
 *
 * Run (the integration test bundles this file with esbuild and spawns
 * plain node on the bundle; for manual runs):
 *   node --import tsx migrate-child.ts <holder|runner> <dbPath> <goApplySignal>
 * stdout: a marker line, then a "RESULT {json}" line. Exit code 0 on success.
 */
import { existsSync } from 'node:fs';
import { openDatabase } from '../../../src/server/db/database.js';
import {
  applyMigration,
  ensureMigrationsTable,
  migrationChecksum,
  runMigrations,
} from '../../../src/server/db/migrations.js';
import { concurrencyMigrations } from '../migrations-concurrency.js';

const [role, dbPath, goApplySignal] = process.argv.slice(2);
if (!role || !dbPath || !goApplySignal) {
  console.error('usage: migrate-child.ts <holder|runner> <dbPath> <goApplySignal>');
  process.exit(2);
}

function waitForSignal(signalPath: string, deadlineMs = 30_000): void {
  const deadline = Date.now() + deadlineMs;
  while (!existsSync(signalPath)) {
    if (Date.now() > deadline) {
      throw new Error(`migrate-child [${role}]: timed out waiting for ${signalPath}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

try {
  const app = openDatabase({ path: dbPath });
  try {
    if (role === 'holder') {
      ensureMigrationsTable(app);
      process.stdout.write('TABLE_READY\n');
      waitForSignal(goApplySignal);
      const [v1] = concurrencyMigrations;
      if (!v1) {
        throw new Error('holder: migration list is empty');
      }
      const outcome = applyMigration(app, v1, migrationChecksum(v1));
      process.stdout.write(`RESULT ${JSON.stringify({ role, outcome })}\n`);
    } else if (role === 'runner') {
      // The parent creates the go-apply signal only after seeing STARTED,
      // so this initial read is guaranteed to happen before the holder's
      // apply — the stale-read scenario the re-check exists for.
      process.stdout.write('STARTED\n');
      const result = runMigrations(app, concurrencyMigrations);
      process.stdout.write(
        `RESULT ${JSON.stringify({ role, applied: result.applied.length, skipped: result.skipped })}\n`,
      );
    } else {
      throw new Error(`unknown role: ${role}`);
    }
  } finally {
    app.close();
  }
} catch (err) {
  console.error(
    `migrate-child [${role}] failed:`,
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
}
