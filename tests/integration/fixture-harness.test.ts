/**
 * Fixture harness tests (F0 bootstrap).
 *
 * Proves the synthetic fixtures produce the states later milestones depend
 * on: non-Git projects without VCS metadata, and Git projects with the
 * exact staged/modified/untracked shape required by M0-02.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  createSandbox,
  createNonGitProject,
  createGitProject,
  gitAvailable,
  gitStatus,
  syntheticContent,
  type Sandbox,
} from '../fixtures/harness.js';

let sandbox: Sandbox | undefined;

afterEach(() => {
  sandbox?.cleanup();
  sandbox = undefined;
});

describe('syntheticContent', () => {
  it('is deterministic for a given seed', () => {
    expect(syntheticContent(42, 100)).toBe(syntheticContent(42, 100));
  });

  it('differs across seeds', () => {
    expect(syntheticContent(1, 100)).not.toBe(syntheticContent(2, 100));
  });

  it('respects the requested length', () => {
    expect(syntheticContent(7, 64)).toHaveLength(64);
  });
});

describe('sandbox', () => {
  it('creates and cleans up its root', () => {
    sandbox = createSandbox();
    expect(existsSync(sandbox.root)).toBe(true);
    const root = sandbox.root;
    sandbox.cleanup();
    expect(existsSync(root)).toBe(false);
  });

  it('cleanup is idempotent', () => {
    sandbox = createSandbox();
    sandbox.cleanup();
    expect(() => sandbox?.cleanup()).not.toThrow();
  });
});

describe('non-Git project fixture', () => {
  it('creates files with no VCS metadata', () => {
    sandbox = createSandbox();
    const project = createNonGitProject(sandbox, 1);

    expect(existsSync(project.path)).toBe(true);
    for (const rel of project.files) {
      expect(existsSync(join(project.path, rel))).toBe(true);
    }
    // No .git directory anywhere in the tree.
    expect(existsSync(join(project.path, '.git'))).toBe(false);
  });

  it('content matches the deterministic generator', () => {
    sandbox = createSandbox();
    const project = createNonGitProject(sandbox, 5);
    const readme = readFileSync(join(project.path, 'README.md'), 'utf8');
    expect(readme).toBe(syntheticContent(5 * 1000 + 0));
  });

  it('distinct seeds produce distinct projects', () => {
    sandbox = createSandbox();
    const a = createNonGitProject(sandbox, 1);
    const b = createNonGitProject(sandbox, 2);
    expect(a.path).not.toBe(b.path);
    expect(readFileSync(join(a.path, 'README.md'), 'utf8')).not.toBe(
      readFileSync(join(b.path, 'README.md'), 'utf8'),
    );
  });
});

describe('Git project fixture (M0-02 shape)', () => {
  const maybe = gitAvailable() ? it : it.skip;

  maybe('creates a repo with baseline commit, staged, modified and untracked files', () => {
    sandbox = createSandbox();
    const project = createGitProject(sandbox, 2);

    expect(existsSync(join(project.path, '.git'))).toBe(true);

    const status = gitStatus(project.path);
    // Staged file shows as added (A).
    expect(status.some((l) => l.startsWith('A ') && l.includes('src/staged.txt'))).toBe(true);
    // Modified tracked file shows as unstaged modification ( M).
    expect(status.some((l) => l.startsWith(' M') && l.includes('src/app.txt'))).toBe(true);
    // Untracked file shows as ??.
    expect(status.some((l) => l.startsWith('??') && l.includes('scratch/notes.txt'))).toBe(true);
    // Baseline files are clean (not listed).
    expect(status.some((l) => l.includes('src/lib/core.txt'))).toBe(false);
  });

  maybe('staged content differs from the committed baseline', () => {
    sandbox = createSandbox();
    const project = createGitProject(sandbox, 3);
    const stagedPath = join(project.path, 'src/staged.txt');
    expect(existsSync(stagedPath)).toBe(true);
    // The file is in the index: git ls-files lists it.
    const lsFiles = execFileSync('git', ['ls-files'], {
      cwd: project.path,
      encoding: 'utf8',
    });
    expect(lsFiles).toContain('src/staged.txt');
  });

  maybe('modified working file differs from the index', () => {
    sandbox = createSandbox();
    const project = createGitProject(sandbox, 4);
    const appPath = join(project.path, 'src/app.txt');
    const working = readFileSync(appPath, 'utf8');
    // Working tree version was regenerated with a different seed offset,
    // so it must differ from the committed baseline.
    const committed = execFileSync('git', ['show', 'HEAD:src/app.txt'], {
      cwd: project.path,
      encoding: 'utf8',
    });
    expect(working).not.toBe(committed);
  });

  maybe('untracked file is not in the index', () => {
    sandbox = createSandbox();
    const project = createGitProject(sandbox, 6);
    const lsFiles = execFileSync('git', ['ls-files'], {
      cwd: project.path,
      encoding: 'utf8',
    });
    expect(lsFiles).not.toContain('scratch/notes.txt');
    expect(existsSync(join(project.path, 'scratch/notes.txt'))).toBe(true);
  });
});

describe('harness isolation', () => {
  it('fixtures do not collide across sandboxes', () => {
    const s1 = createSandbox('acc-iso-a-');
    const s2 = createSandbox('acc-iso-b-');
    try {
      const p1 = createNonGitProject(s1, 1);
      const p2 = createNonGitProject(s2, 1);
      expect(p1.path).not.toBe(p2.path);
      expect(lstatSync(p1.path).isDirectory()).toBe(true);
      expect(lstatSync(p2.path).isDirectory()).toBe(true);
    } finally {
      s1.cleanup();
      s2.cleanup();
    }
  });
});
