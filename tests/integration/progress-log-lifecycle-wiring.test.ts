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
import { mkdtempSync, rmSync, realpathSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { withWriteTransaction } from '../../src/server/db/transaction.js';
import { appendEvent } from '../../src/server/board/events.js';
import { createRun } from '../../src/server/runs/store.js';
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
});
