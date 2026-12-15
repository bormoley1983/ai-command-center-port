/**
 * F5-6 slice 2 — progress-log integration tests (TDD red-first).
 *
 * Contract: ADR 0011. These tests cover the Git-local EXCLUDE service
 * operation (normal checkout vs linked worktree vs redirected metadata vs
 * non-Git), the end-to-end publish over a real file-backed database, and
 * the project-level path/link swap races (fail closed, nothing outside).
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
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { publishProgressLog } from '../../src/server/progress-log/projection.js';
import { ensureGitExclude } from '../../src/server/progress-log/exclude.js';

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-int-')));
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

function seedProject(rootPath: string, gitDetected = 0): number {
  db.statement(
    'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, ?, ?, 1)',
  ).run(
    `p-${Math.random().toString(36).slice(2, 8)}`,
    rootPath,
    gitDetected,
    new Date().toISOString(),
  );
  const row = db.statement('SELECT id FROM projects WHERE root_path = ?').get(rootPath) as {
    id: number;
  };
  return row.id;
}

describe('ensureGitExclude — Git-local exclude service operation', () => {
  it('NORMAL checkout: appends the log filename to .git/info/exclude; .gitignore untouched', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const gitignore = join(root, '.gitignore');
    writeFileSync(gitignore, 'node_modules\n');
    const projectId = seedProject(root, 1);

    const result = ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(result.status).toBe('written');
    const exclude = readFileSync(join(root, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude).toContain('.ai-progress.log');
    // The tracked ignore file is NEVER modified.
    expect(readFileSync(gitignore, 'utf-8')).toBe('node_modules\n');
  });

  it('is idempotent: a second call reports already-present and does not duplicate', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const projectId = seedProject(root, 1);
    const first = ensureGitExclude(db, projectId, '.ai-progress.log');
    const second = ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(first.status).toBe('written');
    expect(second.status).toBe('already-present');
    const exclude = readFileSync(join(root, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude.split('.ai-progress.log').length - 1).toBe(1);
  });

  it('LINKED worktree (.git is a file): FAILS CLOSED (refused)', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    writeFileSync(join(root, '.git'), 'gitdir: /elsewhere/worktrees/x\n');
    const projectId = seedProject(root, 1);
    const result = ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(result.status).toBe('refused');
    expect(result.reason).toBe('linked-worktree');
  });

  it('REDIRECTED metadata (.git/info symlink/junction): FAILS CLOSED (refused)', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git'), { recursive: true });
    // Redirect .git/info to an outside directory (a directory symlink on
    // POSIX, a Windows junction — neither needs elevated privilege).
    const outsideInfo = join(dir, 'outside-info');
    mkdirSync(outsideInfo);
    writeFileSync(join(outsideInfo, 'exclude'), 'x\n');
    symlinkSync(
      outsideInfo,
      join(root, '.git', 'info'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const projectId = seedProject(root, 1);
    const result = ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(result.status).toBe('refused');
    expect(result.reason).toBe('redirected-metadata');
    // The outside exclude is untouched.
    expect(readFileSync(join(outsideInfo, 'exclude'), 'utf-8')).toBe('x\n');
  });

  it('NON-Git workspace: reports the limitation (no error, no exclusion)', () => {
    const root = join(dir, 'proj');
    mkdirSync(root); // no .git
    const projectId = seedProject(root, 0);
    const result = ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(result.status).toBe('non-git');
  });

  it('REFUSED linked worktree leaves no exclude file behind', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    writeFileSync(join(root, '.git'), 'gitdir: /elsewhere\n');
    const projectId = seedProject(root, 1);
    ensureGitExclude(db, projectId, '.ai-progress.log');
    expect(existsSync(join(root, '.git', 'info', 'exclude'))).toBe(false);
  });
});

describe('publishProgressLog — end-to-end over a real database', () => {
  it('publishes a coherent projection for a project with runs + events', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    db.statement(
      "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, ?, ?)",
    ).run(projectId, new Date().toISOString(), new Date().toISOString());
    const card = db
      .statement('SELECT id FROM cards WHERE project_id = ? ORDER BY id DESC LIMIT 1')
      .get(projectId) as { id: number };
    db.statement(
      'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      card.id,
      projectId,
      'goal',
      'accepted',
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const run = db
      .statement('SELECT id FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT 1')
      .get(projectId) as { id: number };
    db.statement(
      'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'e1',
      'run.transitioned',
      new Date().toISOString(),
      'test',
      JSON.stringify({ from: 'proposed', to: 'accepted' }),
      run.id,
    );

    const result = await publishProgressLog(db, projectId);
    const logPath = join(root, '.ai-progress.log');
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines[0].kind).toBe('header');
    expect(lines.some((l) => l.kind === 'run_transition' && l.run_id === run.id)).toBe(true);
    expect(result.path).toBe(logPath);
  });

  it('project-level swap race: a root redirected after verification fails closed, nothing outside', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const projectId = seedProject(root);
    // Swap the project root path to a symlink to `outside` mid-publish.
    let threw: unknown;
    try {
      await publishProgressLog(db, projectId, {
        hooks: {
          beforeTemp: () => {
            rmSync(root, { recursive: true, force: true });
            symlinkSync(outside, root, process.platform === 'win32' ? 'junction' : 'dir');
          },
        },
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeDefined();
    // No projection landed in the swapped-out directory.
    expect(existsSync(join(outside, '.ai-progress.log'))).toBe(false);
  });
});
