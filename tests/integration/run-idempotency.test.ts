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

/**
 * Insert a pending claim directly (the in-flight scenario). createdAt
 * defaults to now — a YOUNG pending claim is genuinely in progress.
 * Pass an old date to simulate a claim stranded by a crash before the
 * result was finalized (the stale-reaping scenario, F3 review P2).
 */
function insertPendingClaim(
  key: string,
  intent: unknown,
  createdAt = new Date().toISOString(),
): void {
  app
    .statement(
      `INSERT INTO idempotency_keys (key, intent_hash, resource_type, result, created_at)
       VALUES (?, ?, 'run.plan', '__idempotency_pending__', ?)`,
    )
    .run(key, intentHash(intent), createdAt);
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

  it('reaps a STALE pending claim (crashed applier) so the retry applies (F3 review P2)', async () => {
    // A claim stranded by a crash before the result was finalized: its
    // applier can no longer be running. Older than the staleness window
    // (STALE_CLAIM_MS, which exceeds the provider call timeout), a retry
    // reaps the dead claim and applies instead of hanging "in progress"
    // forever.
    insertPendingClaim('plan-key-7', INTENT, '2020-01-01T00:00:00.000Z');
    let applied = 0;
    const outcome = await runIdempotentAsync(app, {
      key: 'plan-key-7',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => {
        applied += 1;
        return { runId: 1, revision: 1 };
      },
    });
    expect(applied).toBe(1);
    expect(outcome.duplicate).toBe(false);
    expect(outcome.result).toEqual({ runId: 1, revision: 1 });
    // The reaped claim became a stored result: a further retry replays it
    // (the dead applier can never overwrite it — its phase-3 UPDATE matches
    // no pending row).
    const replay = await runIdempotentAsync(app, {
      key: 'plan-key-7',
      resourceType: 'run.plan',
      intent: INTENT,
      apply: async () => ({ runId: 999 }),
    });
    expect(replay.duplicate).toBe(true);
    expect(replay.result).toEqual({ runId: 1, revision: 1 });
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
