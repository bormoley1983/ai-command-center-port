/**
 * F5-6 slice 3 round-1 P1 — production wiring tests.
 *
 * Observes the EVENT-DRIVEN projection sync through a normal production
 * mutation entry point (createRun — a run-scoped lifecycle producer) WITHOUT
 * calling the sync helper: the producer's appendEvent queues the event and
 * the OUTERMEST transaction dispatches it AFTER commit. Also covers ROLLBACK
 * (rolled-back state is never published) and EVENT-DRIVEN RETRY (a failed
 * sync is recovered by the next event — the projection rebuilds from the
 * database).
 *
 * The mutation capability is mocked available (the real-capability fail-closed
 * behavior is covered in progress-log-capability-gate.test.ts).
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { withWriteTransaction } from '../../src/server/db/transaction.js';
import { appendEvent } from '../../src/server/board/events.js';
import { createRun } from '../../src/server/runs/store.js';
import { createCard } from '../../src/server/board/cards.js';
import { logger } from '../../src/server/logger.js';
import type { StartupSyncLog } from '../../src/server/progress-log/lifecycle.js';
// Importing the lifecycle module registers the post-commit sync handler.
import '../../src/server/progress-log/lifecycle.js';

vi.mock('../../src/server/progress-log/mutation-backend.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/server/progress-log/mutation-backend.js')>();
  return {
    ...actual,
    getMutationCapability: (): { available: boolean; reason: string } => ({
      available: true,
      reason: 'test backend',
    }),
    requireMutationBackend: (): void => {},
  };
});

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-wire-')));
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

function seedProject(rootPath: string): number {
  db.statement(
    'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
  ).run(`p-${Math.random().toString(36).slice(2, 8)}`, rootPath, new Date().toISOString());
  const row = db.statement('SELECT id FROM projects WHERE root_path = ?').get(rootPath) as {
    id: number;
  };
  return row.id;
}

function seedCard(projectId: number): number {
  db.statement(
    "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, ?, ?)",
  ).run(projectId, new Date().toISOString(), new Date().toISOString());
  const row = db
    .statement('SELECT id FROM cards WHERE project_id = ? ORDER BY id DESC LIMIT 1')
    .get(projectId) as { id: number };
  return row.id;
}

// Poll for the async fire-and-forget post-commit sync to land the log.
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for the post-commit sync');
}

function logLines(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, '.ai-progress.log'), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('event-driven projection sync via a production mutation entry point', () => {
  it('createRun schedules a post-commit sync that projects the run event (no helper call)', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    const cardId = seedCard(projectId);
    createRun(db, { cardId, projectId, goal: 'wired run' }, { actor: 'test' });
    // Observe the sync WITHOUT calling the helper — poll for the log.
    await waitFor(() => existsSync(join(root, '.ai-progress.log')));
    const lines = logLines(root);
    expect(lines[0].kind).toBe('header');
    expect(lines.some((l) => l.kind === 'task_event' && l.summary === 'run.created')).toBe(true);
  });

  it('ROLLBACK: a rolled-back transaction never publishes (rolled-back state is dropped)', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    expect(() =>
      withWriteTransaction(db, () => {
        appendEvent(db, { type: 'card.created', actor: 'test', payload: { projectId } });
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    // Give any (incorrect) sync a chance to land — it must NOT.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(join(root, '.ai-progress.log'))).toBe(false);
  });

  it('EVENT-DRIVEN RETRY: a failed sync is recovered by the next event', async () => {
    const root = join(dir, 'proj'); // root does NOT exist yet -> first sync fails
    const projectId = seedProject(root);
    const cardId = seedCard(projectId);
    createRun(db, { cardId, projectId, goal: 'first' }, { actor: 'test' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(join(root, '.ai-progress.log'))).toBe(false); // first sync failed
    // Fix the root; the NEXT event's sync recovers (rebuilds from the database).
    mkdirSync(root);
    createRun(db, { cardId, projectId, goal: 'second' }, { actor: 'test' });
    await waitFor(() => existsSync(join(root, '.ai-progress.log')));
    const lines = logLines(root);
    // The projection rebuilt from the database includes BOTH runs' events.
    expect(lines.filter((l) => l.kind === 'task_event' && l.summary === 'run.created').length).toBe(
      2,
    );
  });

  it('projects card.created for projects with NO runs; scoped per project; sanitized', async () => {
    const rootA = join(dir, 'a');
    mkdirSync(rootA);
    const rootB = join(dir, 'b');
    mkdirSync(rootB);
    const projA = seedProject(rootA);
    const projB = seedProject(rootB);
    // Neither project has any runs — the card events are project-scoped only.
    const secret = '***';
    createCard(db, { projectId: projA, title: `A ${secret}` }, { actor: 'test' });
    createCard(db, { projectId: projB, title: 'B card' }, { actor: 'test' });
    await waitFor(
      () =>
        existsSync(join(rootA, '.ai-progress.log')) && existsSync(join(rootB, '.ai-progress.log')),
    );
    const linesA = logLines(rootA);
    const linesB = logLines(rootB);
    // Each project's log carries exactly its OWN card.created (no cross-leak).
    expect(
      linesA.filter((l) => l.kind === 'task_event' && l.summary === 'card.created').length,
    ).toBe(1);
    expect(
      linesB.filter((l) => l.kind === 'task_event' && l.summary === 'card.created').length,
    ).toBe(1);
    // Sanitized payloads stay excluded (the secret in A's title is not projected).
    expect(JSON.stringify(linesA)).not.toContain(secret);
    expect(JSON.stringify(linesB)).not.toContain(secret);
  });

  it('producer-driven publication failure AND exclusion refusal reach the reporting boundary (nonfatal, no paths/payloads)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      // Case 1: a typed publication failure (missing root).
      const missingRoot = join(dir, 'missing');
      const projA = seedProject(missingRoot);
      const cardA = seedCard(projA);
      createRun(db, { cardId: cardA, projectId: projA, goal: 'x' }, { actor: 'test' });
      await waitFor(() => warnSpy.mock.calls.length > 0);
      const payload1 = warnSpy.mock.calls[0][0] as StartupSyncLog;
      expect(payload1.shouldWarn).toBe(true);
      expect(payload1.failed).toBe(1);
      expect(payload1.projects[0].projectId).toBe(projA);
      expect(payload1.projects[0].publishError).toBe('root-not-found');
      const serialized1 = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized1).not.toContain(missingRoot); // no host path
      expect(serialized1).not.toContain('logPath');
      // The committed mutation is NOT altered by the sync failure.
      const runsA = db
        .statement('SELECT COUNT(*) AS c FROM runs WHERE project_id = ?')
        .get(projA) as { c: number };
      expect(runsA.c).toBe(1);

      // Case 2: exclusion REFUSAL (linked-worktree .git) with a successful publication.
      warnSpy.mockClear();
      const rootB = join(dir, 'b');
      mkdirSync(rootB);
      writeFileSync(join(rootB, '.git'), 'gitdir: /elsewhere/worktrees/x\n'); // .git FILE
      const projB = seedProject(rootB);
      const cardB = seedCard(projB);
      createRun(db, { cardId: cardB, projectId: projB, goal: 'y' }, { actor: 'test' });
      await waitFor(() => warnSpy.mock.calls.length > 0);
      const payload2 = warnSpy.mock.calls[0][0] as StartupSyncLog;
      expect(payload2.shouldWarn).toBe(true);
      expect(payload2.succeeded).toBe(1); // publication succeeded ...
      expect(payload2.failed).toBe(0);
      expect(payload2.projects[0].exclusionStatus).toBe('refused'); // ... but the exclusion was refused
      expect(payload2.projects[0].exclusionReason).toBe('linked-worktree');
      const serialized2 = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized2).not.toContain(rootB); // no host path
      expect(serialized2).not.toContain('logPath');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a synchronous mapping lookup failure surfaces event-sync-unexpected; the committed mutation survives', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    const cardId = seedCard(projectId);
    // Force the project-mapping's runs-by-id lookup to fail SYNCHRONOUSLY (the
    // producer's own queries still delegate to the real statement). This is the
    // round-3 P2 path: the mapping throw must land in the async error boundary
    // (rejected promise -> .catch), NOT escape to the dispatcher's swallow.
    const realStatement = db.statement.bind(db);
    const statementSpy = vi
      .spyOn(db as unknown as { statement: (sql: string) => unknown }, 'statement')
      .mockImplementation((sql: string) => {
        if (sql.includes('FROM runs WHERE id')) {
          throw new Error('forced mapping lookup failure');
        }
        return realStatement(sql);
      });
    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      createRun(db, { cardId, projectId, goal: 'survives' }, { actor: 'test' });
      // The committed mutation SURVIVES (the run is durably committed) ...
      const runs = realStatement('SELECT COUNT(*) AS c FROM runs WHERE project_id = ?').get(
        projectId,
      ) as { c: number };
      expect(runs.c).toBe(1);
      // ... and the mapping failure reaches the reporting boundary as the stable code.
      await waitFor(() =>
        warnSpy.mock.calls.some(
          (c) => (c[0] as { code?: string })?.code === 'event-sync-unexpected',
        ),
      );
      const unexpectedCall = warnSpy.mock.calls.find(
        (c) => (c[0] as { code?: string })?.code === 'event-sync-unexpected',
      );
      // The logger receives ONLY the stable code (no paths, no payloads).
      expect(unexpectedCall?.[0]).toEqual({ code: 'event-sync-unexpected' });
    } finally {
      statementSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
