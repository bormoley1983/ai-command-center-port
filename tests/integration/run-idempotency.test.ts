/**
 * F3.4 async idempotency ledger tests (runIdempotentAsync).
 *
 * The async variant powers the plan flow (a provider role call cannot
 * run inside the writer transaction). Contract under test:
 * - claim -> apply -> store; replay of an identical intent returns the
 *   ORIGINAL result without re-applying (at most once per key);
 * - conflicting reuse (same key, different intent) -> typed 409;
 * - an in-flight claim -> typed 409 (in progress);
 * - a failed apply records nothing (the claim is released; a retry may
 *   apply);
 * - key validation (empty/oversized -> typed 400).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { intentHash, runIdempotentAsync } from '../../src/server/board/idempotency.js';

let app: AppDatabase;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});

afterEach(() => {
  app.close();
});

const INTENT = { runId: 1, expectedStateVersion: 1, localOnly: null };

/** Insert a pending claim directly (the in-flight scenario). */
function insertPendingClaim(key: string, intent: unknown): void {
  app
    .statement(
      `INSERT INTO idempotency_keys (key, intent_hash, resource_type, result, created_at)
       VALUES (?, ?, 'run.plan', '__idempotency_pending__', '2026-12-06T00:00:00.000Z')`,
    )
    .run(key, intentHash(intent));
}

describe('runIdempotentAsync', () => {
  it('claims, applies and stores the result', async () => {
    let applied = 0;
    const outcome = await runIdempotentAsync(app, {
      key: 'plan-key-1',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => {
        applied += 1;
        return { outcome: 'plan-submitted', runId: 1 };
      },
    });
    expect(outcome.duplicate).toBe(false);
    expect(outcome.result).toEqual({ outcome: 'plan-submitted', runId: 1 });
    expect(applied).toBe(1);
  });

  it('replays the original result for an identical intent (never re-applies)', async () => {
    let applied = 0;
    const first = await runIdempotentAsync(app, {
      key: 'plan-key-2',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => {
        applied += 1;
        return { runId: 1, revision: 1 };
      },
    });
    // Key order in the intent must not matter (canonical hash).
    const replay = await runIdempotentAsync(app, {
      key: 'plan-key-2',
      resourceType: 'run.plan',
      intent: { localOnly: null, expectedStateVersion: 1, runId: 1 },
      apply: async () => {
        applied += 1;
        return { runId: 999 };
      },
    });
    expect(replay.duplicate).toBe(true);
    expect(replay.result).toEqual(first.result);
    expect(applied).toBe(1);
  });

  it('refuses conflicting reuse of a key (typed 409)', async () => {
    await runIdempotentAsync(app, {
      key: 'plan-key-3',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => ({ runId: 1 }),
    });
    let thrown: unknown;
    try {
      await runIdempotentAsync(app, {
        key: 'plan-key-3',
        resourceType: 'run.plan',
        intent: { ...INTENT, expectedStateVersion: 99 },
        apply: async () => ({ runId: 2 }),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as { statusCode: number }).statusCode).toBe(409);
  });

  it('refuses an in-flight claim (typed 409, in progress)', async () => {
    insertPendingClaim('plan-key-4', INTENT);
    let thrown: unknown;
    try {
      await runIdempotentAsync(app, {
        key: 'plan-key-4',
        resourceType: 'run.plan',
        intent: INTENT,
        apply: async () => ({ runId: 1 }),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as { statusCode: number }).statusCode).toBe(409);
    expect((thrown as Error).message).toContain('in progress');
  });

  it('releases the claim when apply fails (a retry may apply)', async () => {
    let applied = 0;
    await expect(
      runIdempotentAsync(app, {
        key: 'plan-key-5',
        resourceType: 'run.plan',
        intent: INTENT,
        apply: async () => {
          applied += 1;
          throw new Error('provider unreachable');
        },
      }),
    ).rejects.toThrow('provider unreachable');
    expect(applied).toBe(1);
    // The failed attempt recorded nothing: a retry applies.
    const retry = await runIdempotentAsync(app, {
      key: 'plan-key-5',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => {
        applied += 1;
        return { runId: 1 };
      },
    });
    expect(retry.duplicate).toBe(false);
    expect(applied).toBe(2);
  });

  it('validates the key (empty/oversized -> typed 400)', async () => {
    for (const key of ['', '   ', 'k'.repeat(129)]) {
      let thrown: unknown;
      try {
        await runIdempotentAsync(app, {
          key,
          resourceType: 'run.plan',
          intent: INTENT,
          apply: async () => ({ runId: 1 }),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as { statusCode: number }).statusCode).toBe(400);
    }
  });

  it('round-trips structured results through the ledger JSON', async () => {
    await runIdempotentAsync(app, {
      key: 'plan-key-6',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => ({
        outcome: 'plan-submitted',
        nested: { list: [1, 2, 3], flag: true },
      }),
    });
    const replay = await runIdempotentAsync(app, {
      key: 'plan-key-6',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => ({ runId: 999 }),
    });
    expect(replay.result).toEqual({
      outcome: 'plan-submitted',
      nested: { list: [1, 2, 3], flag: true },
    });
  });
});
