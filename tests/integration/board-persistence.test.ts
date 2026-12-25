/**
 * F2.2 integration tests: durable board state — cards, attempts, the
 * event stream and the idempotency ledger — against the real SQLite
 * database (migration v4) and real temp fixtures.
 *
 * Covers the technical specification contracts:
 * - "Write state and events together" (every mutation's event lands in
 *   the same transaction; a rejection leaves NO event behind);
 * - "Mutations carry an idempotency key and an expected revision. A
 *   duplicate key with identical intent returns the original result, and
 *   conflicting reuse or stale approval returns a typed 409";
 * - the cursor event stream (ordered pages, stable reconnect cursor);
 * - restart recovery of card/attempt/event/ledger state (M0-02 seed).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createSandbox, type Sandbox } from '../fixtures/harness.js';
import { BoardError } from '../../src/server/board/errors.js';
import {
  createCard,
  getCard,
  listCards,
  updateCard,
  MAX_TITLE_LENGTH,
} from '../../src/server/board/cards.js';
import {
  finishAttempt,
  listAttempts,
  startAttempt,
  MAX_RESULT_SUMMARY_LENGTH,
} from '../../src/server/board/attempts.js';
import { appendEvent, readEvents, type EventType } from '../../src/server/board/events.js';
import { MAX_IDEMPOTENCY_KEY_LENGTH, runIdempotent } from '../../src/server/board/idempotency.js';
import { registerProject, type ProjectRecord } from '../../src/server/workspace/registration.js';

let sandbox: Sandbox;
let app: AppDatabase;
let privateDir: string;
let project: ProjectRecord;

const FIXED = new Date('2026-06-01T12:00:00.000Z');
const deps = { actor: 'tester', now: (): Date => FIXED };

function projectDir(name: string): string {
  const dir = join(sandbox.root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Assert fn throws a BoardError with the given status and message part. */
function expectBoardError(fn: () => unknown, statusCode: number, messagePart: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BoardError);
    const boardError = err as BoardError;
    expect(boardError.statusCode).toBe(statusCode);
    expect(boardError.message).toContain(messagePart);
    return;
  }
  throw new Error('expected a BoardError to be thrown');
}

function eventCount(): number {
  return app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM events').get()!.c;
}

beforeEach(() => {
  sandbox = createSandbox('acc-board-');
  app = openDatabase({ path: join(sandbox.root, 'test.sqlite') });
  runMigrations(app, allMigrations);
  privateDir = join(sandbox.root, 'private-data');
  mkdirSync(privateDir, { recursive: true });
  project = registerProject(
    app,
    { path: projectDir('proj'), alias: 'Test Project' },
    { privateDataDir: privateDir, now: (): Date => FIXED, actor: 'tester' },
  );
});

afterEach(() => {
  app.close();
  sandbox.cleanup();
});

describe('migration v4 (board-state)', () => {
  it('applies the board-state migration and bumps the schema marker', () => {
    // The marker reflects the LATEST applied migration: v37
    // (f6-resolutions, F6-3) follows v4 in the registry.
    const marker = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
      .get()!;
    expect(marker.value).toBe(String(Math.max(...allMigrations.map((m) => m.version))));
    const record = app
      .statement<{ version: number; name: string }>(
        'SELECT version, name FROM schema_migrations WHERE version = 4',
      )
      .get()!;
    expect(record.name).toBe('board-state');
    for (const table of ['cards', 'attempts', 'events', 'idempotency_keys']) {
      const found = app
        .statement<{ c: number }>(
          "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table)!;
      expect(found.c, `table ${table}`).toBe(1);
    }
  });
});

describe('project.registered event', () => {
  it('is written together with the registration row', () => {
    const page = readEvents(app);
    expect(page.events).toHaveLength(1);
    const event = page.events[0]!;
    expect(event.type).toBe('project.registered');
    expect(event.version).toBe(1);
    expect(event.actor).toBe('tester');
    expect(event.payload).toEqual({
      projectId: project.id,
      alias: 'Test Project',
      rootPath: project.rootPath,
      gitDetected: false,
    });
    expect(event.occurredAt).toBe('2026-06-01T12:00:00.000Z');
  });

  it('defaults the actor to system for host-context callers', () => {
    const record = registerProject(
      app,
      { path: projectDir('host-proj'), alias: 'Host' },
      {
        privateDataDir: privateDir,
      },
    );
    const page = readEvents(app, { afterSeq: 1 });
    expect(page.events[0]!.actor).toBe('system');
    expect(page.events[0]!.payload.projectId).toBe(record.id);
  });
});

describe('createCard', () => {
  it('stores the card and writes card.created in the same transaction', () => {
    const card = createCard(app, { projectId: project.id, title: '  First card  ' }, deps);
    expect(card.id).toBeGreaterThan(0);
    expect(card.title).toBe('First card');
    expect(card.status).toBe('open');
    expect(card.revision).toBe(1);
    expect(card.area).toBe('default');
    expect(card.details).toBe('');
    expect(card.createdAt).toBe('2026-06-01T12:00:00.000Z');

    const page = readEvents(app, { afterSeq: 1 });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]!.type).toBe('card.created');
    expect(page.events[0]!.actor).toBe('tester');
    expect(page.events[0]!.payload).toMatchObject({
      cardId: card.id,
      projectId: project.id,
      title: 'First card',
      status: 'open',
    });
  });

  it('rejects an unknown project (404) and leaves no event', () => {
    expectBoardError(
      () => createCard(app, { projectId: 999999, title: 'x' }, deps),
      404,
      'Project not found',
    );
    expect(eventCount()).toBe(1); // only project.registered
  });

  it('rejects empty and oversized titles (400)', () => {
    expectBoardError(
      () => createCard(app, { projectId: project.id, title: '  ' }, deps),
      400,
      'empty',
    );
    expectBoardError(
      () =>
        createCard(app, { projectId: project.id, title: 'x'.repeat(MAX_TITLE_LENGTH + 1) }, deps),
      400,
      String(MAX_TITLE_LENGTH),
    );
    expect(listCards(app)).toHaveLength(0);
  });
});

describe('updateCard', () => {
  it('applies changes, bumps the revision and writes card.updated', () => {
    const card = createCard(app, { projectId: project.id, title: 'Original' }, deps);
    const updated = updateCard(app, card.id, { title: 'Renamed', expectedRevision: 1 }, deps);
    expect(updated.title).toBe('Renamed');
    expect(updated.revision).toBe(2);
    expect(updated.status).toBe('open');

    const page = readEvents(app, { afterSeq: 2 });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]!.type).toBe('card.updated');
    expect(page.events[0]!.payload).toMatchObject({
      cardId: card.id,
      revision: 2,
      title: 'Renamed',
    });
  });

  it('rejects a stale expected revision (typed 409)', () => {
    const card = createCard(app, { projectId: project.id, title: 'Original' }, deps);
    updateCard(app, card.id, { title: 'First', expectedRevision: 1 }, deps);
    expectBoardError(
      () => updateCard(app, card.id, { title: 'Second', expectedRevision: 1 }, deps),
      409,
      'expected revision 1, found 2',
    );
    // The stale attempt left the card and the event stream untouched.
    expect(getCard(app, card.id)!.title).toBe('First');
    expect(eventCount()).toBe(3); // registered + created + updated
  });

  it('enforces the lifecycle transition table', () => {
    const card = createCard(app, { projectId: project.id, title: 'Lifecycle' }, deps);
    // open -> done is not allowed.
    expectBoardError(
      () => updateCard(app, card.id, { status: 'done', expectedRevision: 1 }, deps),
      400,
      'open -> done',
    );
    // open -> in_progress -> done is allowed.
    updateCard(app, card.id, { status: 'in_progress', expectedRevision: 1 }, deps);
    const done = updateCard(app, card.id, { status: 'done', expectedRevision: 2 }, deps);
    expect(done.status).toBe('done');
    // done is terminal.
    expectBoardError(
      () => updateCard(app, card.id, { status: 'open', expectedRevision: 3 }, deps),
      400,
      'done -> open',
    );
    // in_progress -> open (back to open) is allowed.
    const card2 = createCard(app, { projectId: project.id, title: 'Reopen' }, deps);
    updateCard(app, card2.id, { status: 'in_progress', expectedRevision: 1 }, deps);
    const reopened = updateCard(app, card2.id, { status: 'open', expectedRevision: 2 }, deps);
    expect(reopened.status).toBe('open');
  });

  it('rejects unknown statuses (400) and no-op updates (400)', () => {
    const card = createCard(app, { projectId: project.id, title: 'Status' }, deps);
    expectBoardError(
      () =>
        updateCard(
          app,
          card.id,
          { status: 'bogus' as unknown as 'open', expectedRevision: 1 },
          deps,
        ),
      400,
      'Unknown card status',
    );
    expectBoardError(
      () => updateCard(app, card.id, { expectedRevision: 1 }, deps),
      400,
      'at least one change',
    );
  });

  it('rejects an unknown card (404)', () => {
    expectBoardError(
      () => updateCard(app, 999999, { title: 'x', expectedRevision: 1 }, deps),
      404,
      'Card not found',
    );
  });

  it('rejects oversized details (400)', () => {
    const card = createCard(app, { projectId: project.id, title: 'Details' }, deps);
    expectBoardError(
      () => updateCard(app, card.id, { details: 'x'.repeat(4001), expectedRevision: 1 }, deps),
      400,
      '4000',
    );
  });

  it('applies a details-only update and records it on the event', () => {
    const card = createCard(app, { projectId: project.id, title: 'Keep' }, deps);
    const updated = updateCard(
      app,
      card.id,
      { details: 'New details body', expectedRevision: 1 },
      deps,
    );
    expect(updated.details).toBe('New details body');
    expect(updated.title).toBe('Keep');
    expect(updated.revision).toBe(2);
    const page = readEvents(app, { afterSeq: 2 });
    expect(page.events[0]!.payload).toMatchObject({
      cardId: card.id,
      details: 'New details body',
      revision: 2,
    });
    // A details-only event carries no title/status keys.
    expect(page.events[0]!.payload.title).toBeUndefined();
    expect(page.events[0]!.payload.status).toBeUndefined();
  });

  it('applies a combined title+details+status update in one revision bump', () => {
    const card = createCard(app, { projectId: project.id, title: 'Before' }, deps);
    const updated = updateCard(
      app,
      card.id,
      { title: 'After', details: 'body', status: 'in_progress', expectedRevision: 1 },
      deps,
    );
    expect(updated).toMatchObject({
      title: 'After',
      details: 'body',
      status: 'in_progress',
      revision: 2,
    });
    const page = readEvents(app, { afterSeq: 2 });
    expect(page.events[0]!.payload).toMatchObject({
      cardId: card.id,
      title: 'After',
      details: 'body',
      previousStatus: 'open',
      status: 'in_progress',
      revision: 2,
    });
  });

  it('refuses transitions from a status outside the vocabulary (400)', () => {
    // Defense in depth: CARD_TRANSITIONS has no entry for an unknown
    // stored status, so ANY transition from it is refused (the `?? []`
    // fallback), never silently allowed.
    const card = createCard(app, { projectId: project.id, title: 'Weird' }, deps);
    app.statement("UPDATE cards SET status = 'weird' WHERE id = ?").run(card.id);
    expectBoardError(
      () => updateCard(app, card.id, { status: 'done', expectedRevision: 1 }, deps),
      400,
      'weird -> done',
    );
    expect(getCard(app, card.id)!.status).toBe('weird');
  });
});

describe('listCards / getCard', () => {
  it('lists in creation order, filtered by project', () => {
    const other = registerProject(
      app,
      { path: projectDir('other'), alias: 'Other' },
      { privateDataDir: privateDir, now: (): Date => FIXED },
    );
    const a = createCard(app, { projectId: project.id, title: 'A' }, deps);
    const b = createCard(app, { projectId: other.id, title: 'B' }, deps);
    const c = createCard(app, { projectId: project.id, title: 'C' }, deps);

    expect(listCards(app).map((card) => card.id)).toEqual([a.id, b.id, c.id]);
    expect(listCards(app, project.id).map((card) => card.id)).toEqual([a.id, c.id]);
    expect(getCard(app, b.id)?.title).toBe('B');
    expect(getCard(app, 999999)).toBeUndefined();
  });
});

describe('attempts', () => {
  it('records start/finish with events and an ordered history', () => {
    const card = createCard(app, { projectId: project.id, title: 'Work' }, deps);

    const first = startAttempt(app, card.id, deps);
    expect(first.status).toBe('running');
    expect(first.startedAt).toBe('2026-06-01T12:00:00.000Z');

    const finished = finishAttempt(
      app,
      first.id,
      { status: 'succeeded', resultSummary: 'All checks green' },
      deps,
    );
    expect(finished.status).toBe('succeeded');
    expect(finished.finishedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(finished.resultSummary).toBe('All checks green');

    const second = startAttempt(app, card.id, deps);
    finishAttempt(app, second.id, { status: 'failed' }, deps);

    const history = listAttempts(app, card.id);
    expect(history.map((attempt) => attempt.id)).toEqual([first.id, second.id]);
    expect(history[0]!.resultSummary).toBe('All checks green');
    expect(history[1]!.resultSummary).toBeUndefined();

    // Events: registered + created + started + finished + started + finished.
    const page = readEvents(app);
    const types = page.events.map((event) => event.type);
    expect(types).toEqual([
      'project.registered',
      'card.created',
      'attempt.started',
      'attempt.finished',
      'attempt.started',
      'attempt.finished',
    ]);
  });

  it('rejects an unknown card (404) and an unknown attempt (404)', () => {
    expectBoardError(() => startAttempt(app, 999999, deps), 404, 'Card not found');
    expectBoardError(
      () => finishAttempt(app, 999999, { status: 'succeeded' }, deps),
      404,
      'Attempt not found',
    );
  });

  it('rejects a double finish (typed 409)', () => {
    const card = createCard(app, { projectId: project.id, title: 'Double' }, deps);
    const attempt = startAttempt(app, card.id, deps);
    finishAttempt(app, attempt.id, { status: 'succeeded' }, deps);
    expectBoardError(
      () => finishAttempt(app, attempt.id, { status: 'failed' }, deps),
      409,
      'not running',
    );
  });

  it('rejects invalid finish statuses (400) and oversized summaries (400)', () => {
    const card = createCard(app, { projectId: project.id, title: 'Bad' }, deps);
    const attempt = startAttempt(app, card.id, deps);
    expectBoardError(
      () => finishAttempt(app, attempt.id, { status: 'bogus' as unknown as 'succeeded' }, deps),
      400,
      'Unknown attempt finish status',
    );
    expectBoardError(
      () =>
        finishAttempt(
          app,
          attempt.id,
          { status: 'succeeded', resultSummary: 'x'.repeat(MAX_RESULT_SUMMARY_LENGTH + 1) },
          deps,
        ),
      400,
      '4000',
    );
    // Neither rejection finished the attempt (still running, no events).
    expect(listAttempts(app, card.id)[0]!.status).toBe('running');
    expect(eventCount()).toBe(3); // registered + created + started
  });
});

describe('event stream', () => {
  it('pages by cursor in seq order with a stable reconnect cursor', () => {
    const card = createCard(app, { projectId: project.id, title: 'Stream' }, deps);
    startAttempt(app, card.id, deps);
    // Stream: registered + created + started = 3 events.

    const all = readEvents(app);
    expect(all.events).toHaveLength(3);
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(all.nextCursor).toBe(3);

    const secondPage = readEvents(app, { afterSeq: all.nextCursor });
    expect(secondPage.events).toHaveLength(0);
    // An empty page keeps the cursor: a reconnecting client resumes
    // exactly where it left off.
    expect(secondPage.nextCursor).toBe(3);

    const limited = readEvents(app, { limit: 2 });
    expect(limited.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(limited.nextCursor).toBe(2);
    const rest = readEvents(app, { afterSeq: limited.nextCursor });
    expect(rest.events.map((event) => event.seq)).toEqual([3]);
  });

  it('returns causation ids and parsed payloads', () => {
    appendEvent(
      app,
      { type: 'card.created', actor: 'tester', payload: { cardId: 1 }, causationId: 'cause-1' },
      { now: (): Date => FIXED },
    );
    const page = readEvents(app, { afterSeq: 1 });
    expect(page.events[0]!.causationId).toBe('cause-1');
    expect(page.events[0]!.payload).toEqual({ cardId: 1 });
  });

  it('fails closed on unknown event types and non-object payloads', () => {
    expect(() =>
      appendEvent(
        app,
        { type: 'bogus.event' as unknown as EventType, actor: 'x', payload: {} },
        {},
      ),
    ).toThrow(/Unknown event type/);
    expect(() =>
      appendEvent(
        app,
        {
          type: 'card.created',
          actor: 'x',
          payload: ['not', 'an', 'object'] as unknown as Record<string, unknown>,
        },
        {},
      ),
    ).toThrow(/plain JSON object/);
    expect(eventCount()).toBe(1); // only project.registered
  });
});

describe('idempotency ledger (K4 contract, productionized)', () => {
  it('applies once; a duplicate key with identical intent replays the original result', () => {
    const intent = { projectId: project.id, title: 'Idempotent card' };
    const apply = (): { title: string } => {
      const card = createCard(app, { projectId: project.id, title: intent.title }, deps);
      return { title: card.title };
    };

    const first = runIdempotent(app, { key: 'key-1', resourceType: 'card.create', intent, apply });
    expect(first.duplicate).toBe(false);
    expect(first.result).toEqual({ title: 'Idempotent card' });
    expect(listCards(app)).toHaveLength(1);

    // Retry with the SAME key and identical intent (even with the keys in
    // a different order): the original result comes back, apply never
    // runs again, no second card appears.
    const retry = runIdempotent(app, {
      key: 'key-1',
      resourceType: 'card.create',
      intent: { title: 'Idempotent card', projectId: project.id },
      apply: (): never => {
        throw new Error('apply must not run for a duplicate');
      },
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.result).toEqual(first.result);
    expect(listCards(app)).toHaveLength(1);
    // Only one card.created event exists.
    const created = readEvents(app).events.filter((event) => event.type === 'card.created');
    expect(created).toHaveLength(1);
  });

  it('refuses key reuse with a different intent (typed 409)', () => {
    runIdempotent(app, {
      key: 'key-2',
      resourceType: 'card.create',
      intent: { title: 'First intent' },
      apply: () => ({ ok: true }),
    });
    expectBoardError(
      () =>
        runIdempotent(app, {
          key: 'key-2',
          resourceType: 'card.create',
          intent: { title: 'Different intent' },
          apply: () => ({ ok: true }),
        }),
      409,
      'different intent',
    );
  });

  it('a failed apply leaves no ledger entry — the retry applies', () => {
    expect(() =>
      runIdempotent(app, {
        key: 'key-3',
        resourceType: 'card.create',
        intent: { title: 'Will fail' },
        apply: () => {
          throw new Error('simulated crash before commit');
        },
      }),
    ).toThrow('simulated crash');

    // Nothing was recorded (state AND ledger rolled back together).
    const ledger = app
      .statement<{ c: number }>('SELECT COUNT(*) AS c FROM idempotency_keys')
      .get()!;
    expect(ledger.c).toBe(0);

    const retry = runIdempotent(app, {
      key: 'key-3',
      resourceType: 'card.create',
      intent: { title: 'Will fail' },
      apply: () => ({ recovered: true }),
    });
    expect(retry.duplicate).toBe(false);
    expect(retry.result).toEqual({ recovered: true });
  });

  it('rejects empty and oversized keys (400)', () => {
    expectBoardError(
      () =>
        runIdempotent(app, {
          key: '   ',
          resourceType: 'card.create',
          intent: {},
          apply: () => null,
        }),
      400,
      'Idempotency key',
    );
    expectBoardError(
      () =>
        runIdempotent(app, {
          key: 'x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1),
          resourceType: 'card.create',
          intent: {},
          apply: () => null,
        }),
      400,
      'Idempotency key',
    );
  });
});

describe('restart recovery (M0-02 seed)', () => {
  it('card, attempt, event and ledger state survive close and reopen', () => {
    const card = createCard(app, { projectId: project.id, title: 'Durable' }, deps);
    const attempt = startAttempt(app, card.id, deps);
    finishAttempt(app, attempt.id, { status: 'succeeded', resultSummary: 'done' }, deps);
    runIdempotent(app, {
      key: 'key-durable',
      resourceType: 'card.update',
      intent: { cardId: card.id },
      apply: () => ({ updated: true }),
    });
    const eventsBefore = eventCount();
    const dbPath = app.path;
    app.close();

    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);

    const restored = getCard(app, card.id);
    expect(restored?.title).toBe('Durable');
    expect(restored?.status).toBe('open');
    expect(listAttempts(app, card.id)).toHaveLength(1);
    expect(eventCount()).toBe(eventsBefore);
    const ledger = app
      .statement<{ c: number }>(
        "SELECT COUNT(*) AS c FROM idempotency_keys WHERE key = 'key-durable'",
      )
      .get()!;
    expect(ledger.c).toBe(1);
    // The replayed duplicate still resolves after the restart.
    const replay = runIdempotent(app, {
      key: 'key-durable',
      resourceType: 'card.update',
      intent: { cardId: card.id },
      apply: (): never => {
        throw new Error('must not run');
      },
    });
    expect(replay.duplicate).toBe(true);
  });
});
