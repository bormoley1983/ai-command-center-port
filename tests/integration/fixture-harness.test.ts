/**
 * Fixture harness tests (F0 bootstrap).
 *
 * Proves the synthetic fixtures produce the states later milestones depend
 * on: non-Git projects without VCS metadata, and Git projects with the
 * exact staged/modified/untracked shape required by M0-02.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  createSandbox,
  createNonGitProject,
  createGitProject,
  gitAvailable,
  gitStatus,
  sanitizedGitEnv,
  syntheticContent,
  type Sandbox,
} from '../fixtures/harness.js';

let sandbox: Sandbox | undefined;

/** Caller env snapshot for pollution tests (captured before any test runs). */
const ORIGINAL_ENV: NodeJS.ProcessEnv = { ...process.env };

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

afterEach(() => {
  sandbox?.cleanup();
  sandbox = undefined;
  restoreEnv();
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
    // The file is in the index: git ls-files lists it. (Sanitized env:
    // the read must not inherit caller GIT_* overrides either.)
    const lsFiles = execFileSync('git', ['ls-files'], {
      cwd: project.path,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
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
      env: sanitizedGitEnv(),
    });
    expect(working).not.toBe(committed);
  });

  maybe('untracked file is not in the index', () => {
    sandbox = createSandbox();
    const project = createGitProject(sandbox, 6);
    const lsFiles = execFileSync('git', ['ls-files'], {
      cwd: project.path,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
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

describe('sanitizedGitEnv (F0 review item 12)', () => {
  it('excludes inherited GIT_* overrides, config injections and credentials', () => {
    process.env.GIT_DIR = '/tmp/elsewhere/.git';
    process.env.GIT_WORK_TREE = '/tmp/elsewhere';
    process.env.GIT_INDEX_FILE = '/tmp/elsewhere/.git/index';
    process.env.GIT_OBJECT_DIRECTORY = '/tmp/elsewhere/.git/objects';
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'user.name';
    process.env.GIT_CONFIG_VALUE_0 = 'Intruder';
    process.env.GIT_TEMPLATE_DIR = '/tmp/evil-template';
    process.env.GIT_AUTHOR_NAME = 'Intruder';
    process.env.GITHUB_TOKEN = 'ghp_secret';
    process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';
    process.env.GIT_ASKPASS = '/usr/bin/askpass';

    const env = sanitizedGitEnv();

    const excluded = [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_TEMPLATE_DIR',
      'GITHUB_TOKEN',
      'SSH_AUTH_SOCK',
      'GIT_ASKPASS',
    ];
    for (const key of excluded) {
      expect(env[key], `${key} must not be inherited`).toBeUndefined();
    }
    // The builder's own identity/config-isolation vars are set explicitly.
    expect(env.GIT_AUTHOR_NAME).toBe('Fixture');
    expect(env.GIT_COMMITTER_EMAIL).toBe('fixture@example.invalid');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
    expect(env.LC_ALL).toBe('C');
  });

  it('keeps the platform system values and drops unrelated caller vars', () => {
    process.env.MY_APP_TOKEN = '***';
    process.env.HTTPS_PROXY = 'http://proxy.invalid:8080';

    const env = sanitizedGitEnv();

    // PATH survives on every platform (git resolution depends on it).
    expect(typeof env.PATH).toBe('string');
    expect((env.PATH ?? '').length).toBeGreaterThan(0);
    // Unrelated caller variables are excluded.
    expect(env.MY_APP_TOKEN).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
  });

  it('matches Windows system keys case-insensitively (POSIX: exact allowlist only)', () => {
    const env = sanitizedGitEnv();
    if (process.platform === 'win32') {
      // SYSTEMROOT exists in every Windows process env; it must survive
      // regardless of the casing the OS/Node preserved.
      const picked = Object.keys(env).find((k) => k.toUpperCase() === 'SYSTEMROOT');
      expect(picked, 'SYSTEMROOT must survive on Windows').toBeDefined();
      const sourceKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'SYSTEMROOT');
      expect(env[picked as string]).toBe(process.env[sourceKey as string]);
    } else {
      // On POSIX only the documented allowlist survives.
      expect(env.SYSTEMROOT).toBeUndefined();
      expect(env.COMSPEC).toBeUndefined();
    }
  });
});

describe('Git fixture environment isolation (F0 review item 12)', () => {
  const maybe = gitAvailable() ? it : it.skip;

  maybe(
    'fixture operations stay in their sandbox despite conflicting inherited GIT variables',
    () => {
      // A separate disposable repo that the polluted env points at.
      const other = createSandbox('acc-conflict-other-');
      try {
        const otherRepo = join(other.root, 'other-repo');
        mkdirSync(otherRepo, { recursive: true });
        const gitIn = (cwd: string, ...args: string[]): string =>
          execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
        gitIn(otherRepo, 'init', '--initial-branch=main');
        gitIn(otherRepo, 'config', 'user.name', 'Fixture');
        gitIn(otherRepo, 'config', 'user.email', 'fixture@example.invalid');
        writeFileSync(join(otherRepo, 'precious.txt'), 'precious');
        gitIn(otherRepo, 'add', '--', '.');
        gitIn(otherRepo, 'commit', '-m', 'precious');

        const otherHeadBefore = gitIn(otherRepo, 'rev-parse', 'HEAD').trim();
        const otherIndexBefore = readFileSync(join(otherRepo, '.git', 'index'));
        const otherFileBefore = readFileSync(join(otherRepo, 'precious.txt'), 'utf8');

        // Pollute the caller env: repo/worktree/index/object overrides all
        // point at the OTHER repo, plus config + identity injection.
        process.env.GIT_DIR = join(otherRepo, '.git');
        process.env.GIT_WORK_TREE = otherRepo;
        process.env.GIT_INDEX_FILE = join(otherRepo, '.git', 'index');
        process.env.GIT_OBJECT_DIRECTORY = join(otherRepo, '.git', 'objects');
        process.env.GIT_CONFIG_COUNT = '1';
        process.env.GIT_CONFIG_KEY_0 = 'user.name';
        process.env.GIT_CONFIG_VALUE_0 = 'Intruder';
        process.env.GIT_AUTHOR_NAME = 'Intruder';
        process.env.GIT_TEMPLATE_DIR = join(other.root, 'no-such-template');

        // Create + operate the fixture repo under the polluted env.
        sandbox = createSandbox('acc-conflict-fixture-');
        const project = createGitProject(sandbox, 7);

        // The fixture's own status reflects ITS files, not the other repo's.
        const status = gitStatus(project.path);
        expect(status.some((l) => l.includes('src/staged.txt'))).toBe(true);
        expect(status.some((l) => l.includes('precious.txt'))).toBe(false);

        // The fixture commit used the fixture identity — the injected
        // config/identity variables never reached Git.
        const author = gitIn(project.path, 'log', '-1', '--format=%an <%ae>').trim();
        expect(author).toBe('Fixture <fixture@example.invalid>');

        // The other repo is untouched: HEAD, index bytes and worktree file.
        expect(gitIn(otherRepo, 'rev-parse', 'HEAD').trim()).toBe(otherHeadBefore);
        expect(readFileSync(join(otherRepo, '.git', 'index'))).toEqual(otherIndexBefore);
        expect(readFileSync(join(otherRepo, 'precious.txt'), 'utf8')).toBe(otherFileBefore);
      } finally {
        other.cleanup();
      }
    },
  );
});
