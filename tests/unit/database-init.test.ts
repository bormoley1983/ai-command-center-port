/**
 * Unit tests for the database initialization internals (F0 review item 1).
 *
 * The WAL mode-switch retry, its bounded deadline, and the transient-lock
 * classification are exercised here with a fake DatabaseSync: real transient
 * mode-switch locks are only reachable cross-process (the integration-level
 * versions live in tests/integration/db-init-concurrency.test.ts and the
 * blocked-switch test in tests/integration/sqlite-driver.test.ts).
 */
import { describe, it, expect } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  execWalWithRetry,
  isTransientLockError,
  isCorruptTargetError,
  runInitStage,
} from '../../src/server/db/database.js';

interface FakeHandles {
  db: DatabaseSync;
  attempts: () => number;
  sqlSeen: string[];
}

/**
 * Fake DatabaseSync whose journal_mode pragma answers according to `get`
 * (attempt number starts at 1). Any other SQL is a test error.
 */
function fakeHandles(get: (attempt: number) => unknown): FakeHandles {
  let n = 0;
  const sqlSeen: string[] = [];
  const db = {
    prepare: (sql: string) => ({
      get: (): unknown => {
        n += 1;
        sqlSeen.push(sql);
        if (sql !== 'PRAGMA journal_mode = WAL') {
          throw new Error(`unexpected SQL in test fake: ${sql}`);
        }
        return get(n);
      },
    }),
  } as unknown as DatabaseSync;
  return { db, attempts: () => n, sqlSeen };
}

function sqliteError(message: string, errcode: number): Error {
  return Object.assign(new Error(message), { errcode });
}

describe('execWalWithRetry', () => {
  it('returns immediately when the mode is already WAL', () => {
    const fake = fakeHandles(() => ({ journal_mode: 'wal' }));
    expect(() => execWalWithRetry(fake.db, 1000)).not.toThrow();
    expect(fake.attempts()).toBe(1);
  });

  it('accepts memory-mode databases (:memory: reports "memory")', () => {
    const fake = fakeHandles(() => ({ journal_mode: 'memory' }));
    expect(() => execWalWithRetry(fake.db, 1000)).not.toThrow();
    expect(fake.attempts()).toBe(1);
  });

  it('retries a transient busy error and succeeds on a later attempt', () => {
    const fake = fakeHandles((attempt) => {
      if (attempt < 3) {
        throw sqliteError('database is locked', 5);
      }
      return { journal_mode: 'wal' };
    });
    expect(() => execWalWithRetry(fake.db, 5000)).not.toThrow();
    expect(fake.attempts()).toBe(3);
  });

  it('classifies busy errors by message when the result code is absent', () => {
    const fake = fakeHandles((attempt) => {
      if (attempt === 1) {
        throw new Error('SQLITE_BUSY: unable to acquire lock');
      }
      return { journal_mode: 'wal' };
    });
    expect(() => execWalWithRetry(fake.db, 5000)).not.toThrow();
    expect(fake.attempts()).toBe(2);
  });

  it('rethrows non-transient errors immediately without retrying', () => {
    const fake = fakeHandles(() => {
      throw sqliteError('file is not a database', 26);
    });
    expect(() => execWalWithRetry(fake.db, 5000)).toThrow(/file is not a database/);
    expect(fake.attempts()).toBe(1);
  });

  it('gives up with a bounded deadline while the lock persists', () => {
    const fake = fakeHandles(() => {
      throw sqliteError('database is locked', 5);
    });
    const startedAt = Date.now();
    expect(() => execWalWithRetry(fake.db, 80)).toThrow(/database is locked/);
    const elapsed = Date.now() - startedAt;
    expect(fake.attempts()).toBeGreaterThan(1); // it did retry
    expect(elapsed).toBeLessThan(5000); // and stayed bounded
  });

  it('throws when the pragma succeeds but the mode did not become WAL', () => {
    const fake = fakeHandles(() => ({ journal_mode: 'delete' }));
    expect(() => execWalWithRetry(fake.db, 1000)).toThrow(/did not become WAL/);
    expect(fake.attempts()).toBe(1);
  });

  it('throws when the pragma returns no row at all', () => {
    const fake = fakeHandles(() => undefined);
    expect(() => execWalWithRetry(fake.db, 1000)).toThrow(/did not become WAL/);
    expect(fake.attempts()).toBe(1);
  });
});

describe('isTransientLockError', () => {
  it('is false for null and non-object throws', () => {
    expect(isTransientLockError(null)).toBe(false);
    expect(isTransientLockError('database is locked')).toBe(false);
    expect(isTransientLockError(undefined)).toBe(false);
  });

  it('is true for the SQLite busy result code', () => {
    expect(isTransientLockError(sqliteError('database is locked', 5))).toBe(true);
    expect(isTransientLockError({ errcode: 5 })).toBe(true);
  });

  it('is true for busy messages even without a result code', () => {
    expect(isTransientLockError(new Error('database is locked'))).toBe(true);
    expect(isTransientLockError({ message: 'SQLITE_BUSY blah' })).toBe(true);
  });

  it('is false for other SQLite errors', () => {
    expect(isTransientLockError(sqliteError('table widgets already exists', 1))).toBe(false);
    expect(isTransientLockError({ errcode: 26, message: 'file is not a database' })).toBe(false);
    expect(isTransientLockError({})).toBe(false);
  });
});

describe('isCorruptTargetError', () => {
  it('is true for NOTADB and CORRUPT result codes', () => {
    expect(isCorruptTargetError(sqliteError('file is not a database', 26))).toBe(true);
    expect(isCorruptTargetError(sqliteError('database disk image is malformed', 11))).toBe(true);
    expect(isCorruptTargetError({ errcode: 26 })).toBe(true);
  });

  it('is true for corrupt/encrypted messages even without a result code', () => {
    expect(isCorruptTargetError(new Error('file is not a database'))).toBe(true);
    expect(isCorruptTargetError({ message: 'file is encrypted or is not a database' })).toBe(true);
  });

  it('is false for busy, other errors, and non-objects', () => {
    expect(isCorruptTargetError(sqliteError('database is locked', 5))).toBe(false);
    expect(isCorruptTargetError(new Error('disk I/O error'))).toBe(false);
    expect(isCorruptTargetError(null)).toBe(false);
    expect(isCorruptTargetError('unexpected failure')).toBe(false);
  });
});

describe('runInitStage', () => {
  it('attributes failures to the stage with the SQLite code and cause', () => {
    const cause = Object.assign(new Error('sqlite boom'), { errcode: 5 });
    expect(() =>
      runInitStage('journal_mode=WAL', (): void => {
        throw cause;
      }),
    ).toThrow(/stage "journal_mode=WAL"/);
    try {
      runInitStage('journal_mode=WAL', (): void => {
        throw cause;
      });
    } catch (err) {
      expect((err as Error).message).toMatch(/SQLite code 5/);
      expect((err as Error).cause).toBe(cause);
    }
  });

  it('handles errors without a result code', () => {
    expect(() =>
      runInitStage('x', (): void => {
        throw new Error('plain failure');
      }),
    ).toThrow(/SQLite code \(none\)/);
  });

  it('handles non-Error throws', () => {
    expect(() =>
      runInitStage('x', (): void => {
        // biome-ignore lint: deliberately throwing a non-Error
        throw 'bare string';
      }),
    ).toThrow(/bare string/);
  });
});
