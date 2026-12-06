/**
 * Crash-recovery child script (F0 SQLite driver validation).
 *
 * Modes:
 * - commit-then-hang: inserts committed rows, begins a transaction with an
 *   uncommitted insert, prints READY, then hangs until killed.
 * - concurrent-writer: opens the same database file, waits for a lock file
 *   signal, then writes; used to prove simultaneous start serializes.
 *
 * Run: node crash-child.mjs <mode> <dbPath>
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';

const [mode, dbPath] = process.argv.slice(2);
if (!mode || !dbPath) {
  console.error('usage: crash-child.mjs <mode> <dbPath>');
  process.exit(2);
}

function isBusy(err) {
  return /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? err));
}

/**
 * Run `fn`, retrying while another process holds the database write lock.
 * SQLite's busy_timeout covers short waits; the retry loop covers longer
 * contention under CI load so writers serialize instead of failing.
 */
function withBusyRetry(fn, label, deadlineMs = 20_000) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!isBusy(err) || Date.now() > deadline) {
        throw new Error(`${label} failed: ${err?.message ?? err}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

try {
  const db = new DatabaseSync(dbPath);
  // busy_timeout MUST be set before journal_mode: the WAL pragma acquires an
  // exclusive lock, and the default timeout of 0 makes it fail immediately
  // ("database is locked") when another writer is mid-transaction.
  db.exec('PRAGMA busy_timeout = 5000');
  withBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), 'journal_mode');
  db.exec('PRAGMA foreign_keys = ON');

  // Schema DDL can contend when several children start at once.
  withBusyRetry(
    () =>
      db.exec(`
    CREATE TABLE IF NOT EXISTS crash_rows (
      id INTEGER PRIMARY KEY,
      tag TEXT NOT NULL
    )
  `),
    'schema setup',
  );

  if (mode === 'commit-then-hang') {
    // Committed writes first — these must survive the kill.
    db.exec("INSERT INTO crash_rows (tag) VALUES ('committed-1')");
    db.exec("INSERT INTO crash_rows (tag) VALUES ('committed-2')");

    // Uncommitted transaction — this must be rolled back by recovery.
    db.exec('BEGIN IMMEDIATE');
    db.exec("INSERT INTO crash_rows (tag) VALUES ('uncommitted')");

    // Signal readiness, then hang so the parent can SIGKILL mid-transaction.
    process.stdout.write('READY\n');
    setInterval(() => {}, 1000);
  } else if (mode === 'concurrent-writer') {
    // Wait until the parent creates the go signal, then write once.
    const signalPath = dbPath + '.go';
    const deadline = Date.now() + 30_000;
    while (!existsSync(signalPath) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    const tag = readFileSync(signalPath, 'utf8').trim();
    // BEGIN retries while the other writer holds the lock: the point of the
    // test is that writers serialize and both commits land, not that they
    // collide within one busy_timeout window.
    withBusyRetry(() => db.exec('BEGIN IMMEDIATE'), 'begin transaction');
    db.prepare('INSERT INTO crash_rows (tag) VALUES (?)').run(tag);
    db.exec('COMMIT');
    process.stdout.write('WRITTEN\n');
    db.close();
  } else if (mode === 'hold-lock') {
    // Take the write lock, hold it briefly, then commit. Proves that an
    // openDatabase in another process waits for the lock (busy_timeout set
    // before the WAL pragma) instead of failing with "database is locked".
    withBusyRetry(() => db.exec('BEGIN IMMEDIATE'), 'begin transaction');
    db.prepare('INSERT INTO crash_rows (tag) VALUES (?)').run('held-row');
    process.stdout.write('LOCKED\n');
    // Hold the lock ~800ms; the parent signals readiness receipt via timing.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    db.exec('COMMIT');
    process.stdout.write('DONE\n');
    db.close();
  } else {
    console.error('unknown mode:', mode);
    process.exit(2);
  }
} catch (err) {
  // Surface the failure on stderr so the parent test can report it.
  console.error(`crash-child [${mode}] failed:`, err?.stack ?? err);
  process.exit(1);
}
