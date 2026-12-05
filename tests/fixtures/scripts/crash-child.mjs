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

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS crash_rows (
    id INTEGER PRIMARY KEY,
    tag TEXT NOT NULL
  )
`);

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
  const deadline = Date.now() + 10_000;
  while (!existsSync(signalPath) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const tag = readFileSync(signalPath, 'utf8').trim();
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO crash_rows (tag) VALUES (?)').run(tag);
  db.exec('COMMIT');
  process.stdout.write('WRITTEN\n');
} else {
  console.error('unknown mode:', mode);
  process.exit(2);
}

db.close();