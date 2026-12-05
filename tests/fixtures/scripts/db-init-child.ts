/**
 * Database-initialization race child fixtures for the fresh-start tests
 * (tests/integration/db-init-concurrency.test.ts).
 *
 * Roles:
 * - opener: prints READY, waits for the parent's start-barrier file, then
 *   calls the production openDatabase() on the given path and prints OPENED
 *   with the resulting journal_mode. Racing several openers against the
 *   same fresh database file reproduces the WAL mode-switch lock collision
 *   (SQLITE_BUSY without the busy handler) that broke fresh starts on CI.
 * - lock-holder: opens with configure:false (the DB stays in rollback
 *   journal mode), takes a write lock with BEGIN IMMEDIATE + INSERT, holds
 *   it for holdMs, then commits. Used to verify an opener whose WAL-retry
 *   deadline expires while the lock is held fails in a bounded, attributable
 *   way — and that the holder's committed data survives.
 *
 * Run (the test bundles this file with esbuild and spawns plain node on
 * the bundle; for manual runs):
 *   node --import tsx db-init-child.ts <opener|lock-holder> <dbPath> [args...]
 */
import { existsSync } from 'node:fs';
import { openDatabase } from '../../../src/server/db/database.js';

const [role, dbPath, ...rest] = process.argv.slice(2);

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
    `db-init-child [${role}] failed at stage "${stage}": ${top?.message ?? String(err)}` +
      ` (sqlite code ${String(e?.errcode ?? '(none)')}, node code ${String(e?.code ?? '(none)')})`,
  );
  if (top?.stack) {
    console.error(top.stack.split('\n').slice(0, 5).join('\n'));
  }
  process.exit(1);
}

if (!role || !dbPath) {
  console.error('usage: db-init-child.ts <opener|lock-holder> <dbPath> [args...]');
  process.exit(2);
}

if (role === 'opener') {
  const [startFile, busyTimeoutArg] = rest;
  if (!startFile) {
    console.error('usage: db-init-child.ts opener <dbPath> <startFile> [busyTimeoutMs]');
    process.exit(2);
  }
  process.stdout.write('READY\n');
  // Barrier: the parent releases all openers at once so they hit the WAL
  // mode switch simultaneously — the condition that reproduced the flake.
  const deadline = Date.now() + 20_000;
  while (!existsSync(startFile)) {
    if (Date.now() > deadline) {
      console.error('db-init-child [opener]: barrier timeout');
      process.exit(1);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  let app;
  try {
    app = openDatabase(
      busyTimeoutArg ? { path: dbPath, busyTimeoutMs: Number(busyTimeoutArg) } : { path: dbPath },
    );
  } catch (err) {
    fail('openDatabase', err);
  }
  try {
    const row = app.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    process.stdout.write(`OPENED journal_mode=${String(row?.journal_mode ?? '?')}\n`);
  } finally {
    app.close();
  }
} else if (role === 'lock-holder') {
  const holdMs = Number(rest[0] ?? '2000');
  let app;
  try {
    // configure:false — no WAL switch, so the DB stays in rollback journal
    // mode and the opener's WAL retry contends with this write lock.
    app = openDatabase({ path: dbPath, configure: false });
    app.db.exec('BEGIN IMMEDIATE');
    app.db.exec('CREATE TABLE IF NOT EXISTS held (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    app.db.exec("INSERT INTO held (note) VALUES ('committed-before-release')");
  } catch (err) {
    fail('lock-holder-setup', err);
  }
  process.stdout.write(`LOCK_HELD holdMs=${String(holdMs)}\n`);
  const until = Date.now() + holdMs;
  while (Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try {
    app.db.exec('COMMIT');
    process.stdout.write('COMMITTED\n');
  } catch (err) {
    fail('commit', err);
  } finally {
    app.close();
  }
} else {
  console.error('usage: db-init-child.ts <opener|lock-holder> <dbPath> [args...]');
  process.exit(2);
}
