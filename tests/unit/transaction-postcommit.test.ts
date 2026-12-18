/**
 * F5-6 slice 3 — post-commit handler isolation (transaction.ts).
 *
 * A registered post-commit handler's throw is ISOLATED: it never propagates
 * to the committed mutation (the mutation still commits; the bookkeeping
 * failure is swallowed). This covers the handler-isolation catch in the
 * post-commit dispatch.
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { withWriteTransaction, onEventsCommitted } from '../../src/server/db/transaction.js';
import { appendEvent } from '../../src/server/board/events.js';

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'transaction-postcommit-')));
  db = openDatabase({ path: join(dir, 'app.sqlite') });
  runMigrations(db, allMigrations);
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* already closed */
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('post-commit handler isolation', () => {
  it('delivers a committed event once when a handler is registered twice', () => {
    const handler = vi.fn();
    onEventsCommitted(handler);
    onEventsCommitted(handler);

    withWriteTransaction(db, () => {
      appendEvent(db, { type: 'card.created', actor: 'test', payload: {} });
      expect(handler).not.toHaveBeenCalled();
    });

    expect(handler).toHaveBeenCalledExactlyOnceWith(db, [
      expect.objectContaining({ type: 'card.created' }),
    ]);
  });

  it('a throwing handler never breaks the committed mutation', () => {
    // Register a handler that THROWS — its failure must be isolated.
    onEventsCommitted(() => {
      throw new Error('handler boom');
    });
    // A transaction that appends an event and commits — the handler's throw
    // must NOT propagate (the mutation still commits).
    expect(() =>
      withWriteTransaction(db, () => {
        appendEvent(db, { type: 'card.created', actor: 'test', payload: {} });
      }),
    ).not.toThrow();
    // The mutation committed: the event is durably inserted.
    const row = db.statement('SELECT COUNT(*) AS c FROM events').get() as { c: number };
    expect(row.c).toBe(1);
  });
});
