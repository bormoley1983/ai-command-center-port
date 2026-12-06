/**
 * Synthetic fixture harness (F0 bootstrap, feeds M0-02 and beyond).
 *
 * Creates deterministic, throwaway project fixtures in a temp sandbox:
 * - Non-Git project with synthetic content.
 * - Git project with staged, modified and untracked files (the M0-02
 *   fixture shape: mixed index/working state).
 *
 * All fixtures are removed by `cleanup()`; tests must call it in afterEach.
 * Content is generated deterministically from a seed so failures reproduce.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export interface Sandbox {
  /** Root temp directory for this sandbox. */
  root: string;
  /** Remove the sandbox and everything in it. Idempotent. */
  cleanup(): void;
}

export interface ProjectFixture {
  /** Absolute path to the project directory. */
  path: string;
  /** Relative paths of files created (forward slashes). */
  files: string[];
}

export interface GitProjectFixture extends ProjectFixture {
  /** Relative paths that are staged but not committed. */
  staged: string[];
  /** Relative paths that are tracked, modified, not staged. */
  modified: string[];
  /** Relative paths that are untracked. */
  untracked: string[];
}

/** Deterministic pseudo-random content from a seed (mulberry32). */
export function syntheticContent(seed: number, length = 256): string {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 \n.,;:';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(next() * alphabet.length)];
  }
  return out;
}

export function createSandbox(prefix = 'acc-fixture-'): Sandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  let removed = false;
  return {
    root,
    cleanup(): void {
      if (!removed) {
        removed = true;
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

function writeFileAbs(absPath: string, content: string): void {
  mkdirSync(join(absPath, '..'), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
}

/**
 * Non-Git project: a directory with synthetic files and subdirectories.
 * No version control metadata of any kind.
 */
export function createNonGitProject(sandbox: Sandbox, seed = 1): ProjectFixture {
  const path = join(sandbox.root, `non-git-${seed}`);
  mkdirSync(path, { recursive: true });
  const files = ['README.md', 'src/main.txt', 'src/util/helper.txt', 'data/records.csv'];
  for (let i = 0; i < files.length; i++) {
    const abs = join(path, files[i]!);
    writeFileAbs(abs, syntheticContent(seed * 1000 + i));
  }
  return { path, files };
}

/** True when a usable `git` executable is present. */
export function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Platform-appropriate null device for Git config env vars. */
function gitNullDevice(): string {
  // Git on Windows cannot open the \\.\nul device path; it expects NUL.
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

/**
 * System environment values Git needs on each platform (F0 review item
 * 12). Everything else is excluded — the fixture env must be minimal,
 * not inherited.
 */
const SYSTEM_ENV_KEYS_POSIX = ['PATH', 'HOME', 'TMPDIR'] as const;
const SYSTEM_ENV_KEYS_WIN32 = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
] as const;

/**
 * Minimal, platform-aware environment for fixture Git operations
 * (F0 review item 12): Git otherwise inherits repository, worktree,
 * index, object-store and configuration overrides from the parent
 * environment (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
 * GIT_OBJECT_DIRECTORY, GIT_CONFIG_COUNT/KEY/VALUE, GIT_TEMPLATE_DIR,
 * ...) plus unrelated credentials (SSH_AUTH_SOCK, tokens, proxies).
 *
 * The sanitized env keeps only the system values Git needs, adds a
 * deterministic credential-free identity, neutralizes global/system
 * Git config, and forces deterministic (C locale) output. Callers'
 * GIT_* and credential variables NEVER reach fixture Git operations.
 * Exported for direct testing.
 */
export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const allow = new Set<string>(
    process.platform === 'win32' ? SYSTEM_ENV_KEYS_WIN32 : SYSTEM_ENV_KEYS_POSIX,
  );
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    // Windows env keys are case-insensitive; POSIX keys are not.
    if (allow.has(process.platform === 'win32' ? key.toUpperCase() : key)) {
      env[key] = value;
    }
  }

  const nullDevice = gitNullDevice();
  return {
    ...env,
    // Deterministic, credential-free, machine-config-free Git identity.
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    // Isolate from global/system Git config (aliases, hooks, includes,
    // credential helpers, gpgsign, ...).
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_SYSTEM: nullDevice,
    GIT_CONFIG_NOSYSTEM: '1',
    // Deterministic porcelain output regardless of the caller's locale.
    LC_ALL: 'C',
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedGitEnv(),
  });
}

/**
 * Git project fixture matching M0-02: an initial commit, plus
 * - staged file (added to index, not committed)
 * - modified tracked file (unstaged working-tree change)
 * - untracked file
 *
 * Throws when git is unavailable; callers should gate on gitAvailable().
 */
export function createGitProject(sandbox: Sandbox, seed = 2): GitProjectFixture {
  const path = join(sandbox.root, `git-${seed}`);
  mkdirSync(path, { recursive: true });

  git(path, 'init', '--initial-branch=main');
  git(path, 'config', 'user.name', 'Fixture');
  git(path, 'config', 'user.email', 'fixture@example.invalid');
  git(path, 'config', 'commit.gpgsign', 'false');

  // Baseline commit.
  const baseline = ['README.md', 'src/app.txt', 'src/lib/core.txt'];
  for (let i = 0; i < baseline.length; i++) {
    writeFileAbs(join(path, baseline[i]!), syntheticContent(seed * 1000 + i));
  }
  git(path, 'add', '--', '.');
  git(path, 'commit', '-m', 'baseline');

  // Staged: new file added to the index, not committed.
  const staged = ['src/staged.txt'];
  writeFileAbs(join(path, staged[0]!), syntheticContent(seed * 1000 + 10));
  git(path, 'add', '--', staged[0]!);

  // Modified: change a tracked file in the working tree, do not stage.
  const modified = ['src/app.txt'];
  writeFileAbs(join(path, modified[0]!), syntheticContent(seed * 1000 + 20, 512));

  // Untracked: brand-new file git has never seen.
  const untracked = ['scratch/notes.txt'];
  writeFileAbs(join(path, untracked[0]!), syntheticContent(seed * 1000 + 30));

  return {
    path,
    files: [...baseline, ...staged, ...modified, ...untracked],
    staged,
    modified,
    untracked,
  };
}

/** Porcelain status lines for a Git fixture (e.g. ['A  src/staged.txt', ...]). */
export function gitStatus(projectPath: string): string[] {
  // -uall lists every untracked file instead of collapsing directories.
  const out = git(projectPath, 'status', '--porcelain', '-uall');
  return out.split('\n').filter((line) => line.length > 0);
}

/** Absolute path existence check helper for fixture assertions. */
export function fixtureExists(...segments: string[]): boolean {
  return existsSync(join(...segments));
}
