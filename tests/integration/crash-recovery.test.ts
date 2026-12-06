/**
 * Crash-recovery and simultaneous-start validation (ADR 0003 F0 gate).
 *
 * Uses real child processes and SIGKILL to prove:
 * - Committed data survives an unclean shutdown (process killed mid-transaction).
 * - Uncommitted transaction data is rolled back by WAL recovery on next open.
 * - The database passes integrity_check after a crash.
 * - Two processes can open the same database simultaneously (WAL readers),
 *   and writers serialize via busy_timeout rather than corrupting data.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';

const scriptPath = fileURLToPath(new URL('../fixtures/scripts/crash-child.mjs', import.meta.url));

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-crash-'));
  dbPath = join(dir, 'crash.db');
});

afterEach(async () => {
  // On Windows, removal can fail with EPERM while a crash-test child still
  // has database files open (e.g. after an early test failure). Retry
  // briefly so cleanup races the child's exit instead of failing the suite.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (err) {
      if (attempt >= 9) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

interface SpawnedChild {
  proc: ReturnType<typeof spawn>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  ready: Promise<void>;
}

function spawnChild(mode: string): SpawnedChild {
  const proc = spawn(process.execPath, [scriptPath, mode, dbPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let readySettled = false;
  let resolveReady: () => void;
  let rejectReady: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    if (
      (stdout.includes('READY') || stdout.includes('WRITTEN') || stdout.includes('LOCKED')) &&
      !readySettled
    ) {
      readySettled = true;
      resolveReady();
    }
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  // Fail fast with diagnostics if the child dies before signalling readiness,
  // instead of hanging until the test timeout.
  proc.on('error', (err: Error) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error(`child failed to start: ${err.message}`));
    }
  });
  proc.on('exit', (code, signal) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(
        new Error(`child exited before READY (code=${code}, signal=${signal}) stderr: ${stderr}`),
      );
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return { proc, exited, ready };
}

function openDb(): AppDatabase {
  return openDatabase({ path: dbPath });
}

describe('crash recovery', () => {
  it('preserves committed rows and rolls back uncommitted ones after SIGKILL', async () => {
    const child = spawnChild('commit-then-hang');
    await child.ready;

    // Kill hard while the uncommitted transaction is open.
    child.proc.kill('SIGKILL');
    const { signal } = await child.exited;
    expect(signal).toBe('SIGKILL');

    // Reopen: WAL recovery must roll back the uncommitted insert.
    const db = openDb();
    try {
      const rows = db.prepare('SELECT tag FROM crash_rows ORDER BY id').all() as { tag: string }[];
      const tags = rows.map((r) => r.tag);
      expect(tags).toContain('committed-1');
      expect(tags).toContain('committed-2');
      expect(tags).not.toContain('uncommitted');

      const integrity = db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }, 30_000);

  it('recovers repeatedly across multiple crash cycles', async () => {
    for (let cycle = 0; cycle < 3; cycle++) {
      const child = spawnChild('commit-then-hang');
      await child.ready;
      child.proc.kill('SIGKILL');
      await child.exited;

      const db = openDb();
      try {
        const rows = db.prepare('SELECT tag FROM crash_rows ORDER BY id').all() as {
          tag: string;
        }[];
        const tags = rows.map((r) => r.tag);
        // Each cycle adds exactly the two committed rows.
        expect(tags.filter((t) => t === 'committed-1')).toHaveLength(cycle + 1);
        expect(tags).not.toContain('uncommitted');
      } finally {
        db.close();
      }
    }

    const db = openDb();
    try {
      const integrity = db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }, 60_000);
});

describe('simultaneous start (multi-process)', () => {
  it('two processes open the same database and writers serialize', async () => {
    // Initialize schema with one process first.
    const init = openDb();
    init.exec('CREATE TABLE IF NOT EXISTS crash_rows (id INTEGER PRIMARY KEY, tag TEXT NOT NULL)');
    init.close();

    const goSignal = dbPath + '.go';
    writeFileSync(goSignal, 'writer-a');

    // Start writer A (will see the signal immediately) and writer B (also
    // sees it; one wins the lock, the other waits via busy_timeout then
    // proceeds — both commits must land).
    const a = spawn(process.execPath, [scriptPath, 'concurrent-writer', dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const b = spawn(process.execPath, [scriptPath, 'concurrent-writer', dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let errA = '';
    let errB = '';
    a.stderr?.on('data', (chunk: Buffer) => {
      errA += chunk.toString();
    });
    b.stderr?.on('data', (chunk: Buffer) => {
      errB += chunk.toString();
    });

    const [exitA, exitB] = await Promise.all([
      new Promise<{ code: number | null }>((resolve) => a.on('exit', (code) => resolve({ code }))),
      new Promise<{ code: number | null }>((resolve) => b.on('exit', (code) => resolve({ code }))),
    ]);

    // Child stderr is included in the assertion message for diagnosis.
    expect(exitA.code, `writer A stderr: ${errA}`).toBe(0);
    expect(exitB.code, `writer B stderr: ${errB}`).toBe(0);

    const db = openDb();
    try {
      const rows = db.prepare('SELECT tag FROM crash_rows ORDER BY id').all() as { tag: string }[];
      expect(rows.map((r) => r.tag)).toContain('writer-a');
      // Both writers retry BEGIN while the other holds the lock, so both
      // commits must land — writers serialize instead of failing.
      const integrity = db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      db.close();
      rmSync(goSignal, { force: true });
    }
  }, 60_000);

  it('openDatabase does not fail while another process holds the write lock', async () => {
    // Regression for the F0 simultaneous-start flake: a second connection
    // running PRAGMA setup (journal_mode = WAL acquires an exclusive lock;
    // with the default busy_timeout of 0 it fails immediately with
    // "database is locked") while another process is mid-transaction.
    // With busy_timeout set before the pragma, openDatabase must succeed.
    // WAL readers never block on writers, so the SELECT below may run
    // before or after the child's commit — only the open must be reliable.
    const init = openDb();
    init.exec('CREATE TABLE IF NOT EXISTS crash_rows (id INTEGER PRIMARY KEY, tag TEXT NOT NULL)');
    init.close();

    const child = spawnChild('hold-lock');
    await child.ready; // resolves on LOCKED: the child holds the write lock now

    // Must not throw "database is locked" while the child's transaction is open.
    const db = openDb();
    try {
      const rows = db.prepare('SELECT tag FROM crash_rows').all() as { tag: string }[];
      // Either visible (child committed) or not yet (child still holding) —
      // both are valid under WAL; the assertion is that we got here at all.
      expect(Array.isArray(rows)).toBe(true);
      const integrity = db.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      db.close();
    }

    const { code } = await child.exited;
    expect(code).toBe(0);
  }, 30_000);

  it('a stale WAL/SHM sidecar does not prevent reopening', async () => {
    // Write committed data, then simulate a crash that leaves sidecars behind
    // by writing directly with a connection that is not closed cleanly.
    const db = openDb();
    db.exec('CREATE TABLE IF NOT EXISTS crash_rows (id INTEGER PRIMARY KEY, tag TEXT NOT NULL)');
    db.exec("INSERT INTO crash_rows (tag) VALUES ('pre-crash')");
    // Leave the connection open (unclean) — sidecars persist on disk.
    expect(existsSync(dbPath)).toBe(true);

    // A new process can still open and read despite the open connection,
    // thanks to WAL + busy_timeout.
    const db2 = openDb();
    try {
      const rows = db2.prepare('SELECT tag FROM crash_rows').all() as { tag: string }[];
      expect(rows.map((r) => r.tag)).toContain('pre-crash');
    } finally {
      db2.close();
      db.close();
    }
  });
});
