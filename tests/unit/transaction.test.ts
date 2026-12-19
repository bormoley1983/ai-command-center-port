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

  // F6-3 review d38f5048 P1: the rollback-only marker must be detected by
  // PRESENCE (WeakMap.has), not by the thrown value's truthiness, and must be
  // first-error-wins even when the first error is falsy. A nested participant
  // may throw `undefined` (or null/0/''); a value check would mistake the stored
  // falsy value for "no failure" and let the owner COMMIT partial writes.
  it('a caught nested throw of undefined still rolls back the whole unit and re-throws it', () => {
    const app = fakeApp();
    const NOT_THROWN = Symbol('not-thrown');
    let returned: unknown = NOT_THROWN;
    let rethrown: unknown = NOT_THROWN;
    let caughtByIntermediate: unknown = NOT_THROWN;
    try {
      returned = withWriteTransaction(app, () => {
        try {
          withWriteTransaction(app, () => {
            throw undefined;
          });
        } catch (err) {
          caughtByIntermediate = err;
        }
        return 'committed-value';
      });
    } catch (err) {
      rethrown = err;
    }
    // The intermediate caller caught the nested `undefined` and continued...
    expect(caughtByIntermediate).toBe(undefined);
    // ...but the owner did NOT return normally: it re-threw the undefined.
    expect(returned).toBe(NOT_THROWN);
    expect(rethrown).toBe(undefined);
    // The unit ROLLED BACK (cleanups would run before this), never COMMITted.
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('first-error-wins keeps an earlier falsy nested throw over a later truthy one', () => {
    const app = fakeApp();
    const NOT_THROWN = Symbol('not-thrown');
    const second = new Error('second');
    let rethrown: unknown = NOT_THROWN;
    try {
      withWriteTransaction(app, () => {
        try {
          withWriteTransaction(app, () => {
            throw undefined; // first nested failure (falsy) — must win
          });
        } catch {
          // caught and continued
        }
        try {
          withWriteTransaction(app, () => {
            throw second; // second nested failure (truthy) — must NOT replace
          });
        } catch {
          // caught and continued
        }
        return 'committed-value';
      });
    } catch (err) {
      rethrown = err;
    }
    // The FIRST (falsy) error wins: the owner re-throws `undefined`, not `second`.
    expect(rethrown).toBe(undefined);
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('a caught nested throw of null still rolls back (falsy non-undefined value)', () => {
    const app = fakeApp();
    const NOT_THROWN = Symbol('not-thrown');
    let rethrown: unknown = NOT_THROWN;
    try {
      withWriteTransaction(app, () => {
        try {
          withWriteTransaction(app, () => {
            throw null;
          });
        } catch {
          // caught and continued
        }
        return 'committed-value';
      });
    } catch (err) {
      rethrown = err;
    }
    expect(rethrown).toBe(null);
    expect(app.calls).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });

  it('runs the registered cleanup before ROLLBACK when a caught nested falsy throw aborts', () => {
    const order: string[] = [];
    const app = fakeApp((sql) => {
      if (sql === 'ROLLBACK') {
        order.push('ROLLBACK');
      }
    });
    let rethrown: unknown = null;
    try {
      withWriteTransaction(app, () => {
        registerRollbackCleanup(app, () => order.push('cleanup'));
        try {
          withWriteTransaction(app, () => {
            throw undefined;
          });
        } catch {
          // caught and continued — but the unit is rollback-only
        }
        return 'committed-value';
      });
    } catch (err) {
      rethrown = err;
    }
    expect(rethrown).toBe(undefined);
    // The cleanup ran BEFORE ROLLBACK while the lock was still held.
    expect(order).toEqual(['cleanup', 'ROLLBACK']);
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
