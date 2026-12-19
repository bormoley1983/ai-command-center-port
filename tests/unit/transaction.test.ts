/**
 * F2 transaction helper unit tests: nesting, commit, rollback-on-throw,
 * and the swallowed-rollback-failure branch — driven with a fake
 * AppDatabase that records exec calls (the real transient ROLLBACK
 * failure is only reachable cross-process).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  registerRollbackCleanup,
  withReadTransaction,
  withWriteTransaction,
} from '../../src/server/db/transaction.js';
import type { AppDatabase } from '../../src/server/db/database.js';

function fakeApp(execImpl?: (sql: string) => void): AppDatabase & { calls: string[] } {
  const calls: string[] = [];
  const app = {
    db: {
      exec: (sql: string): void => {
        calls.push(sql);
        execImpl?.(sql);
      },
    },
    calls,
  };
  return app as unknown as AppDatabase & { calls: string[] };
}

describe('withWriteTransaction', () => {
  it('owns BEGIN/COMMIT for the outermost call and returns the fn result', () => {
    const app = fakeApp();
    const result = withWriteTransaction(app, () => 'value');
    expect(result).toBe('value');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });

  it('rolls back and rethrows when the fn throws', () => {
    const app = fakeApp();
    expect(() =>
      withWriteTransaction(app, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('inner calls nest: exactly one BEGIN/COMMIT for the whole unit', () => {
    const app = fakeApp();
    const result = withWriteTransaction(app, () =>
      withWriteTransaction(app, () => withWriteTransaction(app, () => 'deep')),
    );
    expect(result).toBe('deep');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });

  it('a throw in an inner call rolls back the WHOLE unit', () => {
    const app = fakeApp();
    expect(() =>
      withWriteTransaction(app, () => {
        withWriteTransaction(app, () => {
          throw new Error('inner boom');
        });
        return 'unreachable';
      }),
    ).toThrow('inner boom');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('swallows a failed ROLLBACK and still propagates the original error', () => {
    const app = fakeApp((sql) => {
      if (sql === 'ROLLBACK') {
        throw new Error('no transaction is active');
      }
    });
    expect(() =>
      withWriteTransaction(app, () => {
        throw new Error('original');
      }),
    ).toThrow('original');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('depth resets after success and after failure (next call re-begins)', () => {
    const app = fakeApp();
    withWriteTransaction(app, () => 'first');
    expect(() =>
      withWriteTransaction(app, () => {
        throw new Error('second');
      }),
    ).toThrow('second');
    withWriteTransaction(app, () => 'third');
    expect(app.calls).toEqual([
      'BEGIN IMMEDIATE',
      'COMMIT',
      'BEGIN IMMEDIATE',
      'ROLLBACK',
      'BEGIN IMMEDIATE',
      'COMMIT',
    ]);
  });

  it('tracks depth per connection (two databases do not nest)', () => {
    const appA = fakeApp();
    const appB = fakeApp();
    withWriteTransaction(appA, () =>
      withWriteTransaction(appB, () => {
        expect(appA.calls).toEqual(['BEGIN IMMEDIATE']);
        expect(appB.calls).toEqual(['BEGIN IMMEDIATE']);
        return 'ok';
      }),
    );
    expect(appA.calls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
    expect(appB.calls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });

  it('the fn runs exactly once per call (no retry semantics of its own)', () => {
    const app = fakeApp();
    const fn = vi.fn(() => 'once');
    withWriteTransaction(app, fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('resets the depth when BEGIN itself fails (next call still transacts)', () => {
    // Regression: the depth used to be set before the try, so a failed
    // BEGIN left it stuck at 1 and the NEXT call ran as a phantom nested
    // call — with no transaction at all.
    let beginFails = true;
    const app = fakeApp((sql) => {
      if (sql === 'BEGIN IMMEDIATE' && beginFails) {
        throw new Error('database is locked');
      }
    });
    expect(() => withWriteTransaction(app, () => 'never')).toThrow('database is locked');
    // The best-effort ROLLBACK after a failed BEGIN is a no-op error,
    // swallowed; the original error propagates.
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);

    beginFails = false;
    const result = withWriteTransaction(app, () => 'recovered');
    expect(result).toBe('recovered');
    expect(app.calls.slice(2)).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });
});

describe('registerRollbackCleanup', () => {
  it('is a no-op outside a tracked write transaction (no throw, cleanup never runs)', () => {
    const app = fakeApp();
    const cleanup = vi.fn();
    expect(() => registerRollbackCleanup(app, cleanup)).not.toThrow();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('runs the registered cleanup BEFORE ROLLBACK when the transaction aborts', () => {
    const order: string[] = [];
    const app = fakeApp((sql) => {
      if (sql === 'ROLLBACK') {
        order.push('ROLLBACK');
      }
    });
    expect(() =>
      withWriteTransaction(app, () => {
        registerRollbackCleanup(app, () => order.push('cleanup'));
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(order).toEqual(['cleanup', 'ROLLBACK']);
  });
});

describe('withReadTransaction', () => {
  it('runs the read unit inside ONE deferred transaction (a consistent snapshot)', () => {
    const app = fakeApp();
    const result = withReadTransaction(app, () => 'snapshot');
    expect(result).toBe('snapshot');
    expect(app.calls).toEqual(['BEGIN', 'COMMIT']);
  });

  it('a throw rolls back and propagates, and the connection recovers', () => {
    const app = fakeApp();
    expect(() =>
      withReadTransaction(app, () => {
        throw new Error('read failed');
      }),
    ).toThrow('read failed');
    expect(app.calls).toEqual(['BEGIN', 'ROLLBACK']);
    // The depth was reset: the NEXT read runs as a fresh transaction.
    expect(withReadTransaction(app, () => 'again')).toBe('again');
    expect(app.calls.slice(2)).toEqual(['BEGIN', 'COMMIT']);
  });

  it('a read inside an open WRITE transaction joins it (no nested BEGIN)', () => {
    const app = fakeApp();
    const result = withWriteTransaction(app, () => withReadTransaction(app, () => 'joined'));
    expect(result).toBe('joined');
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
  });

  it('a BEGIN failure before a transaction existed resets the depth (no phantom nesting)', () => {
    let beginFails = true;
    const app = fakeApp((sql) => {
      if (sql === 'BEGIN' && beginFails) {
        throw new Error('cannot start a transaction within a transaction');
      }
    });
    expect(() => withReadTransaction(app, () => 'never')).toThrow('cannot start');
    expect(app.calls).toEqual(['BEGIN', 'ROLLBACK']);
    beginFails = false;
    expect(withReadTransaction(app, () => 'recovered')).toBe('recovered');
    expect(app.calls.slice(2)).toEqual(['BEGIN', 'COMMIT']);
  });
});
