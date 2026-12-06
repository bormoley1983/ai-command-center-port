/**
 * Fresh database initialization race (F0 review item 1).
 *
 * Two processes opening the same fresh database file at (near-)simultaneously
 * used to fail with "database is locked" at `PRAGMA journal_mode = WAL`:
 * the mode switch can return SQLITE_BUSY without invoking the busy handler,
 * so busy_timeout alone does not cover it. Reproduced 17/60 synchronized
 * runs on Windows before the bounded retry in openDatabase (evidence in
 * docs/f0-bootstrap-progress.md); the same signature killed four CI Test
 * jobs at f10cfaa (children exited before STARTED / TABLE_READY).
 *
 * These tests pin the fixed behavior through the REAL production
 * openDatabase, in real child processes released from a shared barrier:
 * - racing openers on the same fresh database all succeed, the database
 *   ends in WAL, and integrity_check returns ok;
 * - an opener whose WAL-retry deadline expires under a held write lock
 *   fails in bounded time with an attributable error (stage, SQLite code),
 *   and the lock holder's committed data survives.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChildBundle } from '../fixtures/build-child.js';
import { spawnChild, type SpawnedChild } from '../fixtures/child-runner.js';
import { openDatabase } from '../../src/server/db/database.js';

let dir: string;
let bundlePath: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'acc-dbinit-'));
  const entry = fileURLToPath(new URL('../fixtures/scripts/db-init-child.ts', import.meta.url));
  bundlePath = join(dir, 'db-init-child.bundle.mjs');
  await buildChildBundle({ entry, outfile: bundlePath });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Spawn one barrier-synchronized opener child. */
function spawnOpener(dbPath: string, startFile: string, busyTimeoutMs?: number): SpawnedChild {
  const args = [bundlePath, 'opener', dbPath, startFile];
  if (busyTimeoutMs !== undefined) {
    args.push(String(busyTimeoutMs));
  }
  return spawnChild(process.execPath, args);
}

describe('fresh database initialization race', () => {
  it('two processes racing to initialize the same fresh database both succeed', async () => {
    // 8 synchronized pairs: before the WAL-retry fix this failed ~28% of
    // pairs per run (17/60 measured), so 8 pairs catch a regression with
    // >99% probability while staying fast enough for CI.
    const PAIRS = 8;
    for (let i = 0; i < PAIRS; i++) {
      const dbPath = join(dir, `fresh-${String(i)}.db`);
      const startFile = join(dir, `start-${String(i)}.signal`);
      const a = spawnOpener(dbPath, startFile);
      const b = spawnOpener(dbPath, startFile);
      try {
        // Wait until both children are parked at the barrier, then release
        // them together so they hit the WAL mode switch simultaneously.
        await a.waitForLine('READY');
        await b.waitForLine('READY');
        writeFileSync(startFile, 'go');

        const [closedA, closedB] = await Promise.all([a.closed, b.closed]);
        expect(closedA.code, `opener a stderr: ${closedA.stderr}`).toBe(0);
        expect(closedB.code, `opener b stderr: ${closedB.stderr}`).toBe(0);
        expect(closedA.stdout).toContain('OPENED journal_mode=wal');
        expect(closedB.stdout).toContain('OPENED journal_mode=wal');

        // The database is usable, in WAL mode, and intact.
        const app = openDatabase({ path: dbPath });
        try {
          const mode = app.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
          expect(mode.journal_mode).toBe('wal');
          const integrity = app.prepare('PRAGMA integrity_check').get() as {
            integrity_check: string;
          };
          expect(integrity.integrity_check).toBe('ok');
        } finally {
          app.close();
        }
      } finally {
        await Promise.all([a.killAndAwait(), b.killAndAwait()]);
      }
    }
  }, 300_000);

  it('an opener whose WAL-retry deadline expires under a held write lock fails bounded and attributable', async () => {
    const dbPath = join(dir, 'held.db');
    const holdMs = 2500;
    const openerTimeoutMs = 300;

    // Holder: raw connection (no WAL switch), write lock held for holdMs.
    const holder = spawnChild(process.execPath, [
      bundlePath,
      'lock-holder',
      dbPath,
      String(holdMs),
    ]);
    await holder.waitForLine('LOCK_HELD');

    // Opener: short retry deadline; the lock outlives it.
    const startFile = join(dir, 'start-held.signal');
    writeFileSync(startFile, 'go');
    const startedAt = Date.now();
    const opener = spawnOpener(dbPath, startFile, openerTimeoutMs);
    const openerClosed = await opener.closed;
    const elapsedMs = Date.now() - startedAt;

    // Await the holder BEFORE any assertion: a failed assertion must never
    // leave it running while holding the database (Windows would then
    // refuse to clean the temp directory, and the child would be orphaned).
    const holderClosed = await holder.closed;

    // Bounded, attributable failure — not a hang, not an opaque timeout.
    expect(openerClosed.code).toBe(1);
    expect(openerClosed.stderr).toContain('journal_mode=WAL');
    expect(openerClosed.stderr).toContain('database is locked');
    expect(openerClosed.stderr).toContain('sqlite code 5');
    expect(elapsedMs).toBeLessThan(15_000);

    // The holder completed and its committed data survives the failed opener.
    expect(holderClosed.code, `holder stderr: ${holderClosed.stderr}`).toBe(0);
    expect(holderClosed.stdout).toContain('COMMITTED');

    const app = openDatabase({ path: dbPath });
    try {
      const row = app.prepare('SELECT COUNT(*) AS c FROM held').get() as { c: number };
      expect(row.c).toBe(1);
      const integrity = app.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      app.close();
    }
  }, 120_000);
});
