/**
 * F5-6 slice 2 — capability-gate fail-closed tests (round-2 P1).
 *
 * These tests use the REAL mutation-backend capability (no mock): on Node the
 * verified identity-preserving (openat-style) backend is UNAVAILABLE, so per
 * ADR 0011 §6 + the F4 guard contract the writers must FAIL BEFORE ANY
 * FILESYSTEM MUTATION and touch nothing. The mechanism itself (exclusive temp,
 * staged identity verification, ownership-safe cleanup) is covered with the
 * capability mocked available in the mechanism test files.
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { getMutationCapability } from '../../src/server/progress-log/mutation-backend.js';
import {
  safeWriteFileVerified,
  pinDirectoryIdentity,
} from '../../src/server/progress-log/safe-write.js';
import { publishProgressLog, ProgressLogError } from '../../src/server/progress-log/projection.js';
import { ensureGitExclude } from '../../src/server/progress-log/exclude.js';
import {
  syncProjectionAfterEvents,
  syncAllProjections,
} from '../../src/server/progress-log/lifecycle.js';
import { appendEvent } from '../../src/server/board/events.js';

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-gate-')));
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

describe('mutation capability (real runtime)', () => {
  it('reports the verified backend UNAVAILABLE on Node (pathname-based fs)', () => {
    const capability = getMutationCapability();
    expect(capability.available).toBe(false);
    expect(capability.reason).toContain('node:fs');
  });
});

describe('fail-closed writers (real capability — nothing is touched)', () => {
  it('safe-write fails BEFORE any mutation (create boundary): no target, no temp', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const facts = pinDirectoryIdentity(root);
    let threw: unknown;
    try {
      safeWriteFileVerified(root, facts, 'target.log', 'CONTENT');
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('mutation-backend-unavailable');
    // Zero filesystem effect: the root is empty.
    expect(readdirSync(root)).toEqual([]);
  });

  it('safe-write fails BEFORE any mutation (replace boundary): the existing target is untouched', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    writeFileSync(join(root, 'target.log'), 'ORIGINAL');
    const facts = pinDirectoryIdentity(root);
    let threw: unknown;
    try {
      safeWriteFileVerified(root, facts, 'target.log', 'NEW');
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('mutation-backend-unavailable');
    expect(readFileSync(join(root, 'target.log'), 'utf-8')).toBe('ORIGINAL');
    expect(readdirSync(root)).toEqual(['target.log']); // no stray temp
  });

  it('safe-write fails BEFORE any mutation (cleanup boundary): no temp is ever created to clean up', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const facts = pinDirectoryIdentity(root);
    let threw: unknown;
    try {
      safeWriteFileVerified(root, facts, 'target.log', 'CONTENT', {
        hooks: {
          beforeRename: () => {
            throw new ProgressLogError('injected', 'injected failure');
          },
        },
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    // The gate fires BEFORE the hook/mechanism — the injected error never
    // occurs and no temp exists.
    expect((threw as ProgressLogError).code).toBe('mutation-backend-unavailable');
    expect(readdirSync(root)).toEqual([]);
  });

  it('publishProgressLog fails closed: no projection is written', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    await expect(publishProgressLog(db, projectId)).rejects.toMatchObject({
      code: 'mutation-backend-unavailable',
    });
    expect(existsSync(join(root, '.ai-progress.log'))).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it('ensureGitExclude fails closed: no info dir, no exclude, nothing touched', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git'), { recursive: true });
    const projectId = seedProject(root);
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('mutation-backend-unavailable');
    expect(existsSync(join(root, '.git', 'info'))).toBe(false);
    expect(readdirSync(join(root, '.git'))).toEqual([]);
  });

  it('mutation-boundary root swap (the only pre-gate seam) is REJECTED with nothing outside', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const projectId = seedProject(root);
    // Replace the root between validation and pinning (the afterGuardSetup
    // seam is the window round-2 P1 requires a deterministic test for).
    let threw: unknown;
    try {
      await publishProgressLog(db, projectId, {
        hooks: {
          afterGuardSetup: () => {
            rmSync(root, { recursive: true, force: true });
            symlinkSync(outside, root, process.platform === 'win32' ? 'junction' : 'dir');
          },
        },
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    // The post-setup identity re-verification rejects the replacement BEFORE
    // the gate — and nothing was written outside the verified directory.
    expect((threw as ProgressLogError).code).toBe('redirected-root');
    expect(existsSync(join(outside, '.ai-progress.log'))).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('lifecycle sync fails closed (real capability)', () => {
  function seedRun(projectId: number): number {
    db.statement(
      "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, ?, ?)",
    ).run(projectId, new Date().toISOString(), new Date().toISOString());
    const card = db
      .statement('SELECT id FROM cards WHERE project_id = ? ORDER BY id DESC LIMIT 1')
      .get(projectId) as { id: number };
    db.statement(
      'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(card.id, projectId, 'goal', 'draft', new Date().toISOString(), new Date().toISOString());
    const run = db
      .statement('SELECT id FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT 1')
      .get(projectId) as { id: number };
    return run.id;
  }

  it('syncProjectionAfterEvents records the typed failure — never throws, nothing written', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    const runId = seedRun(projectId);
    const record = appendEvent(db, {
      type: 'run.transitioned',
      actor: 'test',
      payload: { from: 'draft', to: 'planning' },
      runId,
    });
    const report = await syncProjectionAfterEvents(db, [record]);
    expect(report.succeeded).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.results[0].published).toBe(false);
    expect(report.results[0].error?.code).toBe('mutation-backend-unavailable');
    // Nothing was written.
    expect(readdirSync(root)).toEqual([]);
  });

  it('syncAllProjections records failures for every project — nothing written', async () => {
    const rootA = join(dir, 'a');
    mkdirSync(rootA);
    const rootB = join(dir, 'b');
    mkdirSync(rootB);
    seedProject(rootA);
    seedProject(rootB);
    const report = await syncAllProjections(db);
    expect(report.results.length).toBe(2);
    expect(report.failed).toBe(2);
    expect(report.results.every((r) => r.error?.code === 'mutation-backend-unavailable')).toBe(
      true,
    );
    expect(readdirSync(rootA)).toEqual([]);
    expect(readdirSync(rootB)).toEqual([]);
  });
});
