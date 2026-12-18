/**
 * F5-6 slice 3 — projection lifecycle + failure-recovery tests (TDD
 * red-first). Contract: ADR 0011 + the queue slice-3 scope.
 *
 * The lifecycle sync connects projection updates to project/task lifecycle
 * events WITHOUT treating the log as authority: the database history stays
 * authoritative, failures are surfaced (typed) and never fatal, and
 * replacement is recoverable (the next sync rebuilds from the database).
 *
 * Mechanism tests run with the mutation capability MOCKED available (the
 * real-capability fail-closed behavior is covered in
 * progress-log-capability-gate.test.ts).
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  mapEventsToProjects,
  syncProjectionAfterEvents,
  syncAllProjections,
} from '../../src/server/progress-log/lifecycle.js';
import { appendEvent } from '../../src/server/board/events.js';

// MECHANISM TESTS: the mutation backend with the capability AVAILABLE
// (production on Node fails closed — covered with the REAL capability in
// tests/unit/progress-log-capability-gate.test.ts).
vi.mock('../../src/server/progress-log/mutation-backend.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/server/progress-log/mutation-backend.js')>();
  return {
    ...actual,
    getMutationCapability: (): { available: boolean; reason: string } => ({
      available: true,
      reason: 'test backend (capability mocked for mechanism coverage)',
    }),
    requireMutationBackend: (): void => {},
  };
});

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-life-')));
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

function logLines(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, '.ai-progress.log'), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('mapEventsToProjects', () => {
  it('maps run-scoped events to the run project and retention events to payload.projectId', () => {
    const rootA = join(dir, 'a');
    mkdirSync(rootA);
    const rootB = join(dir, 'b');
    mkdirSync(rootB);
    const projA = seedProject(rootA);
    const projB = seedProject(rootB);
    const runA = seedRun(projA);
    const runB = seedRun(projB);
    const events = [
      { type: 'run.transitioned', runId: runA, payload: { from: 'draft', to: 'planning' } },
      { type: 'retention.deletion_completed', runId: null, payload: { projectId: projB } },
      { type: 'run.created', runId: runB, payload: {} },
    ];
    const projects = mapEventsToProjects(db, events);
    expect(projects.sort()).toEqual([projA, projB].sort());
  });

  it('ignores a retention event whose payload.projectId is missing or invalid', () => {
    const root = join(dir, 'a');
    mkdirSync(root);
    const proj = seedProject(root);
    expect(
      mapEventsToProjects(db, [{ type: 'retention.deletion_started', runId: null, payload: {} }]),
    ).toEqual([]);
    expect(
      mapEventsToProjects(db, [
        { type: 'retention.deletion_started', runId: null, payload: { projectId: 'nope' } },
      ]),
    ).toEqual([]);
    expect(proj).toBeGreaterThan(0);
  });
});

describe('syncProjectionAfterEvents — lifecycle connection', () => {
  it('updates the affected project log after lifecycle events (log stays a projection)', async () => {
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
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(0);
    const lines = logLines(root);
    expect(lines[0].kind).toBe('header');
    expect(lines.some((l) => l.kind === 'run_transition' && l.run_id === runId)).toBe(true);
  });

  it('does not touch other projects (per-project scoping)', async () => {
    const rootA = join(dir, 'a');
    mkdirSync(rootA);
    const rootB = join(dir, 'b');
    mkdirSync(rootB);
    const projA = seedProject(rootA);
    seedProject(rootB);
    const runA = seedRun(projA);
    const record = appendEvent(db, {
      type: 'run.transitioned',
      actor: 'test',
      payload: { from: 'draft', to: 'planning' },
      runId: runA,
    });
    await syncProjectionAfterEvents(db, [record]);
    expect(existsSync(join(rootA, '.ai-progress.log'))).toBe(true);
    expect(existsSync(join(rootB, '.ai-progress.log'))).toBe(false);
  });

  it('surfaces a failure (missing root) as a typed record — never throws, DB stays authoritative', async () => {
    const root = join(dir, 'missing');
    const projectId = seedProject(root); // root does not exist
    const record = appendEvent(db, { type: 'run.created', actor: 'test', payload: {} });
    const report = await syncProjectionAfterEvents(db, [record]);
    // The event maps to no project (no run) — use a direct project sync instead.
    expect(report.results).toEqual([]);
    const all = await syncAllProjections(db);
    const result = all.results.find((r) => r.projectId === projectId);
    expect(result).toBeDefined();
    expect(result!.published).toBe(false);
    expect(result!.error?.code).toBe('root-not-found');
    expect(all.failed).toBe(1);
  });

  it('RECOVERS: after the failure is fixed, the next sync replaces the log', async () => {
    const root = join(dir, 'proj');
    const projectId = seedProject(root);
    let all = await syncAllProjections(db);
    expect(all.results.find((r) => r.projectId === projectId)!.error?.code).toBe('root-not-found');
    // Fix: create the root.
    mkdirSync(root);
    all = await syncAllProjections(db);
    const result = all.results.find((r) => r.projectId === projectId)!;
    expect(result.published).toBe(true);
    expect(existsSync(join(root, '.ai-progress.log'))).toBe(true);
  });

  it('serializes concurrent syncs (one coherent file)', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    seedProject(root);
    await Promise.all([syncAllProjections(db), syncAllProjections(db), syncAllProjections(db)]);
    const lines = logLines(root);
    expect(lines.filter((l) => l.kind === 'header').length).toBe(1);
  });

  it('RESTART: after a database reopen the projection is rebuilt consistently', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    const runId = seedRun(projectId);
    appendEvent(db, {
      type: 'run.transitioned',
      actor: 'test',
      payload: { from: 'draft', to: 'planning' },
      runId,
    });
    await syncAllProjections(db);
    // "Restart": close and reopen the database, then sweep again.
    db.close();
    db = openDatabase({ path: join(dir, 'app.sqlite') });
    const report = await syncAllProjections(db);
    expect(report.succeeded).toBe(1);
    const lines = logLines(root);
    expect(lines.filter((l) => l.kind === 'header').length).toBe(1);
    expect(lines.some((l) => l.kind === 'run_transition' && l.run_id === runId)).toBe(true);
  });

  it('PATH CHANGE: the next sync publishes to the NEW root; the old location is untouched', async () => {
    const oldRoot = join(dir, 'old');
    mkdirSync(oldRoot);
    const projectId = seedProject(oldRoot);
    await syncAllProjections(db);
    expect(existsSync(join(oldRoot, '.ai-progress.log'))).toBe(true);
    // Path change: the project moves to a new root.
    const newRoot = join(dir, 'new');
    mkdirSync(newRoot);
    db.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(newRoot, projectId);
    const report = await syncAllProjections(db);
    expect(report.succeeded).toBe(1);
    expect(existsSync(join(newRoot, '.ai-progress.log'))).toBe(true);
    // The stale old-root log is left in place (recorded limitation — safe).
    expect(existsSync(join(oldRoot, '.ai-progress.log'))).toBe(true);
  });

  it('EXCLUSION FAILURE: a refused Git layout is recorded; the projection still publishes', async () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git'), { recursive: true }); // root + .git directory
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const projectId = seedProject(root);
    // Make the exclusion refuse: .git/info as a FILE (unexpected-info-layout).
    rmSync(join(root, '.git', 'info'), { recursive: true, force: true });
    writeFileSync(join(root, '.git', 'info'), 'not a dir');
    const report = await syncAllProjections(db);
    const result = report.results.find((r) => r.projectId === projectId)!;
    expect(result.published).toBe(true); // the projection still publishes
    expect(result.exclusion?.status).toBe('refused');
  });

  it('REDACTION: adversarial lifecycle payloads never reach the log', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    const runId = seedRun(projectId);
    const secret = 'sk-***';
    const record = appendEvent(db, {
      type: 'run.transitioned',
      actor: 'test',
      payload: { from: 'draft', to: 'planning', secret, transcript: 'x'.repeat(3000) },
      runId,
    });
    await syncProjectionAfterEvents(db, [record]);
    const content = readFileSync(join(root, '.ai-progress.log'), 'utf-8');
    expect(content).not.toContain(secret);
    expect(content).not.toContain('xxxxxxxxxx');
  });

  it('TRACKED-FILE INTEGRITY: sync + exclusion never modify tracked ignore files or sources', async () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    writeFileSync(join(root, 'source.ts'), 'export const x = 1;\n');
    const projectId = seedProject(root);
    const runId = seedRun(projectId);
    appendEvent(db, { type: 'run.created', actor: 'test', payload: {}, runId });
    await syncAllProjections(db);
    expect(readFileSync(join(root, '.gitignore'), 'utf-8')).toBe('node_modules\n');
    expect(readFileSync(join(root, 'source.ts'), 'utf-8')).toBe('export const x = 1;\n');
    // The exclusion entry was written (log ignored), the ignore file intact.
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf-8')).toContain(
      '.ai-progress.log',
    );
  });
});
