/**
 * F5-6 slice 2 — exclude.ts surfaced-failure coverage (round-1 P1-3).
 *
 * The Git-local exclude operation must SURFACE unexpected filesystem
 * failures (never conflate them with absence) and treat only a CONFIRMED
 * absence (ENOENT) as missing — so an unreadable existing rule set is never
 * replaced by a fresh file. These paths need fs-level failure injection (a
 * permission/read failure cannot be produced portably otherwise), so this
 * file mocks node:fs with controllable overrides that delegate to the real
 * fs unless a failure is armed.
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { ensureGitExclude } from '../../src/server/progress-log/exclude.js';
import { ProgressLogError } from '../../src/server/progress-log/types.js';

// MECHANISM TESTS: exercise the mutation backend with the capability
// AVAILABLE. Production on Node fails closed (the verified identity-preserving
// backend is unavailable) — that behavior is covered by
// tests/unit/progress-log-capability-gate.test.ts with the REAL capability.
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

// Controllable failure injection: arm a function name to make it throw a
// non-ENOENT error; null delegates to the real fs.
const fsControl = vi.hoisted(() => ({
  throwOn: null as string | null,
  // Path-conditional injection: throw only when the armed function is called
  // with a first argument ending in `suffix` (e.g. fail the `.git` lstat but
  // not the root lstat).
  throwOnPathSuffix: null as { fn: string; suffix: string } | null,
  code: 'EACCES' as string,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  type AnyFn = (...args: unknown[]) => unknown;
  const wrap =
    (name: string, fn: AnyFn): AnyFn =>
    (...args: unknown[]): unknown => {
      const pathSuffix = fsControl.throwOnPathSuffix;
      const pathMatch =
        pathSuffix !== null &&
        pathSuffix.fn === name &&
        typeof args[0] === 'string' &&
        (args[0] as string).replace(/\\/g, '/').endsWith(pathSuffix.suffix);
      if (fsControl.throwOn === name || pathMatch) {
        throw Object.assign(new Error(`injected ${name} failure`), { code: fsControl.code });
      }
      return fn(...args);
    };
  return {
    ...actual,
    lstatSync: wrap('lstatSync', actual.lstatSync as unknown as AnyFn),
    readFileSync: wrap('readFileSync', actual.readFileSync as unknown as AnyFn),
    mkdirSync: wrap('mkdirSync', actual.mkdirSync as unknown as AnyFn),
    realpathSync: wrap('realpathSync', actual.realpathSync as unknown as AnyFn),
  };
});

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  fsControl.throwOn = null;
  fsControl.throwOnPathSuffix = null;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-excf-')));
  db = openDatabase({ path: join(dir, 'app.sqlite') });
  runMigrations(db, allMigrations);
});

afterEach(() => {
  fsControl.throwOn = null;
  fsControl.throwOnPathSuffix = null;
  try {
    db.close();
  } catch {
    /* already closed */
  }
  rmSync(dir, { recursive: true, force: true });
});

function seedProject(rootPath: string): number {
  db.statement(
    'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 1, ?, 1)',
  ).run(`p-${Math.random().toString(36).slice(2, 8)}`, rootPath, new Date().toISOString());
  const row = db.statement('SELECT id FROM projects WHERE root_path = ?').get(rootPath) as {
    id: number;
  };
  return row.id;
}

describe('ensureGitExclude — surfaced filesystem failures (P1-3)', () => {
  it('SURFACES a root inspection failure (non-ENOENT) — never treats it as absence', () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    const projectId = seedProject(root);
    fsControl.throwOn = 'lstatSync';
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('root-unreadable');
  });

  it('SURFACES an exclude read failure and PRESERVES the existing rules', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const excludePath = join(root, '.git', 'info', 'exclude');
    writeFileSync(excludePath, 'existing-rule-1\nexisting-rule-2\n');
    const projectId = seedProject(root);
    // Arm readFileSync to fail (non-ENOENT) when reading the exclude.
    fsControl.throwOn = 'readFileSync';
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    fsControl.throwOn = null;
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('exclude-read-failed');
    // The existing rules SURVIVE (the unreadable file was NOT replaced).
    expect(readFileSync(excludePath, 'utf-8')).toBe('existing-rule-1\nexisting-rule-2\n');
  });

  it('SURFACES a .git inspection failure (non-ENOENT, path-conditional)', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const projectId = seedProject(root);
    // Fail ONLY the `.git` lstat (the root lstat succeeds).
    fsControl.throwOnPathSuffix = { fn: 'lstatSync', suffix: '.git' };
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    fsControl.throwOnPathSuffix = null;
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('git-metadata-unreadable');
  });

  it('SURFACES an info-directory inspection failure (non-ENOENT, path-conditional)', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const projectId = seedProject(root);
    // Fail ONLY the `.git/info` lstat (the root + .git lstats succeed).
    fsControl.throwOnPathSuffix = { fn: 'lstatSync', suffix: 'info' };
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    fsControl.throwOnPathSuffix = null;
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('info-unreadable');
  });

  it('SURFACES an info-directory creation failure (non-ENOENT)', () => {
    const root = join(dir, 'proj');
    mkdirSync(join(root, '.git'), { recursive: true }); // .git WITHOUT info/
    const projectId = seedProject(root);
    fsControl.throwOn = 'mkdirSync';
    let threw: unknown;
    try {
      ensureGitExclude(db, projectId, '.ai-progress.log');
    } catch (err) {
      threw = err;
    }
    fsControl.throwOn = null;
    expect(threw).toBeInstanceOf(ProgressLogError);
    expect((threw as ProgressLogError).code).toBe('info-create-failed');
  });
});
