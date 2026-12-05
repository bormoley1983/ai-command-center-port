/**
 * Migration-race child fixtures for the cross-process concurrency test
 * (tests/integration/sqlite-driver.test.ts).
 *
 * The parent pre-initializes the database and the migrations table, then
 * races two roles over migration version 1 using the real production
 * functions:
 * - holder: opens the DB, prints HOLDER_READY, waits for the parent's
 *   go-apply signal file, then calls applyMigration(v1).
 * - stale-runner: opens the DB, reads the applied-migration list (the
 *   stale read — the parent only releases this process after the holder
 *   committed, so the read is guaranteed to predate the holder's commit),
 *   prints STALE_READ_DONE, waits for the parent's release signal, then
 *   calls applyMigration(v1) — the in-transaction re-check must skip it —
 *   followed by applyMigration(v2).
 *
 * Coordination through stdout markers and signal files makes the stale-read
 * path deterministic: without the in-transaction re-check, the runner's
 * applyMigration(v1) re-runs non-idempotent DDL ("table widgets already
 * exists") and this fixture exits 1 with diagnostics.
 *
 * Run (the test bundles this file with esbuild and spawns plain node on
 * the bundle; for manual runs):
 *   node --import tsx migrate-child.ts <holder|stale-runner> <dbPath> <signalDir>
 * stdout: marker lines, then a "RESULT {json}" line. Exit code 0 on success.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../../../src/server/db/database.js';
import {
  applyMigration,
  appliedMigrations,
  migrationChecksum,
} from '../../../src/server/db/migrations.js';
import { concurrencyMigrations } from '../migrations-concurrency.js';

const [role, dbPath, signalDir] = process.argv.slice(2);
if (!role || !dbPath || !signalDir || (role !== 'holder' && role !== 'stale-runner')) {
  console.error('usage: migrate-child.ts <holder|stale-runner> <dbPath> <signalDir>');
  process.exit(2);
}

const goApply = join(signalDir, 'go-apply.signal');
const releaseRunner = join(signalDir, 'release-runner.signal');

function waitForSignal(signalPath: string, deadlineMs = 30_000): void {
  const deadline = Date.now() + deadlineMs;
  while (!existsSync(signalPath)) {
    if (Date.now() > deadline) {
      throw new Error(`migrate-child [${role}]: timed out waiting for ${signalPath}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

/** Fail with stage attribution, SQLite code, node code and stack. */
function fail(stage: string, err: unknown): never {
  // Prefer the deepest cause for driver codes: wrapped errors (openDatabase's
  // stage attribution keeps the underlying SQLite error in `cause`).
  const top = err as { message?: string; stack?: string };
  const root =
    err !== null && typeof err === 'object' && 'cause' in err && err.cause instanceof Error
      ? err.cause
      : err;
  const e = root as { errcode?: number; code?: string };
  console.error(
    `migrate-child [${role}] failed at stage "${stage}": ${top?.message ?? String(err)}` +
      ` (sqlite code ${String(e?.errcode ?? '(none)')}, node code ${String(e?.code ?? '(none)')})`,
  );
  if (top?.stack) {
    console.error(top.stack.split('\n').slice(0, 5).join('\n'));
  }
  process.exit(1);
}

const [v1, v2] = concurrencyMigrations;
if (!v1 || !v2) {
  console.error('migrate-child: fixture migration list is incomplete');
  process.exit(2);
}

let app;
try {
  app = openDatabase({ path: dbPath });
} catch (err) {
  fail('openDatabase', err);
}

try {
  if (role === 'holder') {
    process.stdout.write('HOLDER_READY\n');
    waitForSignal(goApply);
    const outcome = applyMigration(app, v1, migrationChecksum(v1));
    process.stdout.write(`RESULT ${JSON.stringify({ role, outcome })}\n`);
  } else {
    // Stale read: the parent releases this process only after the holder
    // committed v1, so this applied-versions read is guaranteed stale.
    const applied = appliedMigrations(app);
    process.stdout.write(`STALE_READ_DONE staleReadCount=${applied.length}\n`);
    waitForSignal(releaseRunner);
    const v1Outcome = applyMigration(app, v1, migrationChecksum(v1));
    const v2Outcome = applyMigration(app, v2, migrationChecksum(v2));
    process.stdout.write(
      `RESULT ${JSON.stringify({
        role,
        v1: v1Outcome,
        v2: v2Outcome,
        staleReadCount: applied.length,
      })}\n`,
    );
  }
} catch (err) {
  fail(role === 'holder' ? 'holder-apply' : 'stale-runner-apply', err);
} finally {
  app.close();
}
