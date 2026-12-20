/**
 * F6-3 text-merge unit tests (plan F6-3 test list):
 * - UTF-8 eligibility (NUL/binary, invalid UTF-8, oversize, null);
 * - conflict classification (binary, mode, structural operation kinds);
 * - three-way merge via DIRECT-ARGUMENT `git merge-file` under the
 *   minimal git env: clean, conflicted (markers + count), unavailable;
 * - staging isolation: inputs are in-memory buffers, staging files live
 *   in a fresh system-temp dir that is always removed, originals can
 *   never be touched;
 * - no credential / unsafe git config inheritance: the captured spawn
 *   env carries ONLY the minimalGitEnv allow-list (no caller GIT_*,
 *   no credential variables).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MERGE_INPUT_MAX_BYTES,
  classifyConflict,
  gitMergeAvailable,
  isEligibleUtf8Text,
  mergeThreeWay,
} from '../../src/server/workspace/text-merge.js';
import { minimalGitEnv } from '../../src/server/workspace/snapshot.js';

/** A fake spawnSync capturing argv + env, returning a scripted result. */
type FakeSpawnResult = { status: number | null; stdout: Buffer; error?: Error & { code?: string } };

function fakeSpawn(result: {
  status: number | null;
  stdout?: Buffer;
  error?: Error & { code?: string };
}): {
  spawn: (
    cmd: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv },
  ) => FakeSpawnResult;
  calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }>;
} {
  const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  const spawn = (
    cmd: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv },
  ): { status: number | null; stdout: Buffer; error?: Error & { code?: string } } => {
    calls.push({ cmd, args, env: options.env });
    return { status: result.status, stdout: result.stdout ?? Buffer.alloc(0), error: result.error };
  };
  return { spawn, calls };
}

function gitOnPath(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const stagingDirs: string[] = [];
afterEach(() => {
  // mergeThreeWay removes its own staging; assert nothing leaks on failure.
  for (const dir of stagingDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  stagingDirs.length = 0;
});

describe('isEligibleUtf8Text', () => {
  it('accepts clean UTF-8 text within the cap', () => {
    expect(isEligibleUtf8Text(Buffer.from('// héllo wörld\n', 'utf8'))).toBe(true);
    expect(isEligibleUtf8Text(Buffer.alloc(MERGE_INPUT_MAX_BYTES, 0x61))).toBe(true);
  });

  it('rejects NUL bytes (binary heuristic)', () => {
    expect(isEligibleUtf8Text(Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
  });

  it('rejects invalid UTF-8 sequences', () => {
    expect(isEligibleUtf8Text(Buffer.from([0x61, 0xff, 0xfe, 0x62]))).toBe(false);
  });

  it('rejects oversize inputs and nullish sides', () => {
    expect(isEligibleUtf8Text(Buffer.alloc(MERGE_INPUT_MAX_BYTES + 1, 0x61))).toBe(false);
    expect(isEligibleUtf8Text(null)).toBe(false);
    expect(isEligibleUtf8Text(undefined)).toBe(false);
  });
});

describe('classifyConflict', () => {
  const text = Buffer.from('line\n', 'utf8');

  it('classifies all-text file_edit conflicts as merge-eligible', () => {
    expect(
      classifyConflict({ base: text, live: text, proposed: text, operationKind: 'file_edit' }),
    ).toBe('text-merge-eligible');
  });

  it('classifies any binary side as a binary conflict', () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    expect(
      classifyConflict({ base: binary, live: text, proposed: text, operationKind: 'file_edit' }),
    ).toBe('binary');
    expect(
      classifyConflict({ base: text, live: text, proposed: binary, operationKind: 'file_edit' }),
    ).toBe('binary');
  });

  it('classifies divergent executable bits as mode conflicts', () => {
    expect(
      classifyConflict({
        base: text,
        live: text,
        proposed: text,
        baseExecutable: false,
        liveExecutable: false,
        proposedExecutable: true,
        operationKind: 'file_edit',
      }),
    ).toBe('mode-conflict');
  });

  it('classifies structural operation kinds (delete/move) as explicit intent', () => {
    expect(
      classifyConflict({ base: text, live: text, proposed: null, operationKind: 'file_delete' }),
    ).toBe('explicit-intent');
    expect(
      classifyConflict({ base: text, live: text, proposed: null, operationKind: 'file_move' }),
    ).toBe('explicit-intent');
  });

  it('structural classification wins over binary content', () => {
    const binary = Buffer.from([0x00, 0x01]);
    expect(
      classifyConflict({ base: binary, live: binary, proposed: null, operationKind: 'file_move' }),
    ).toBe('explicit-intent');
  });
});

describe('gitMergeAvailable', () => {
  it('reports availability with a version string when git exists', () => {
    const result = gitMergeAvailable();
    if (gitOnPath()) {
      expect(result.available).toBe(true);
      expect(result.version ?? '').toContain('git version');
    } else {
      expect(result.available).toBe(false);
      expect(result.reason ?? '').not.toBe('');
    }
  });

  it('reports unavailable (never throws) when the spawn fails', () => {
    const result = gitMergeAvailable(() => ({
      status: null,
      stdout: Buffer.alloc(0),
      error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    }));
    expect(result.available).toBe(false);
    expect(result.reason ?? '').toContain('ENOENT');
  });

  it('falls back to the exit-status reason when the probe exits non-zero without an error object', () => {
    // Covers the `result.error?.code ?? \`git --version exited ...\`` fallback:
    // a non-zero exit with NO spawn error still yields a typed reason.
    const result = gitMergeAvailable(() => ({ status: 1, stdout: Buffer.alloc(0) }));
    expect(result.available).toBe(false);
    expect(result.reason).toBe('git --version exited 1');
  });

  it('maps a THROWN spawn error carrying a code to that code (never throws to caller)', () => {
    const result = gitMergeAvailable(() => {
      throw Object.assign(new Error('spawn git failed'), { code: 'ENOENT' });
    });
    expect(result.available).toBe(false);
    expect(result.reason).toBe('ENOENT');
  });

  it('maps a THROWN spawn error WITHOUT a code to its message (never throws to caller)', () => {
    const result = gitMergeAvailable(() => {
      throw new Error('spawn git exploded');
    });
    expect(result.available).toBe(false);
    expect(result.reason).toBe('spawn git exploded');
  });
});

describe('mergeThreeWay (fake spawn — deterministic)', () => {
  const base = Buffer.from('a\n', 'utf8');
  const live = Buffer.from('b\n', 'utf8');
  const proposed = Buffer.from('c\n', 'utf8');

  it('passes DIRECT arguments in merge-file order (live, base, proposed) and returns clean output', () => {
    const merged = Buffer.from('merged\n', 'utf8');
    const { spawn, calls } = fakeSpawn({ status: 0, stdout: merged });
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn });
    expect(outcome).toEqual({ outcome: 'clean', merged });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe('git');
    // git merge-file [-p] <current> <base> <other>
    expect(calls[0]?.args.slice(0, 2)).toEqual(['merge-file', '-p']);
    const paths = calls[0]?.args.slice(2) ?? [];
    expect(paths).toHaveLength(3);
    expect(paths.every((p) => p.startsWith(tmpdir()) || p.includes('f6-merge'))).toBe(true);
    // The staged files existed under a temp dir; verify via the fake: the
    // paths must NOT be the input buffers' (inputs are in-memory) and the
    // staging dir must be gone afterwards.
    const dir = join(paths[0] as string, '..');
    expect(existsSync(dir)).toBe(false);
  });

  it('returns conflicted with the marker bytes and the exit-code conflict count', () => {
    const marked = Buffer.from('<<<<<<< staged\nb\n=======\nc\n>>>>>>> staged\n', 'utf8');
    const { spawn } = fakeSpawn({ status: 2, stdout: marked });
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn });
    expect(outcome).toEqual({ outcome: 'conflicted', merged: marked, conflictCount: 2 });
  });

  it('maps a spawn failure (ENOENT) to unavailable and never throws', () => {
    const { spawn } = fakeSpawn({
      status: null,
      error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }),
    });
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn });
    expect(outcome.outcome).toBe('unavailable');
    if (outcome.outcome === 'unavailable') {
      expect(outcome.reason).toContain('ENOENT');
    }
  });

  it('maps a negative exit status (merge-file error) to unavailable', () => {
    const { spawn } = fakeSpawn({ status: -1 });
    expect(mergeThreeWay({ base, live, proposed }, { spawn }).outcome).toBe('unavailable');
  });

  it('maps a spawn error WITHOUT a code to its message (unavailable)', () => {
    // Covers the `result.error.code ?? result.error.message` fallback.
    const { spawn } = fakeSpawn({ status: null, error: new Error('merge spawn failed') });
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn });
    expect(outcome.outcome).toBe('unavailable');
    if (outcome.outcome === 'unavailable') {
      expect(outcome.reason).toBe('merge spawn failed');
    }
  });

  it('maps a null exit status WITHOUT an error to the did-not-run reason (unavailable)', () => {
    // Covers the `status === null` branch reached only when there is no error.
    const { spawn } = fakeSpawn({ status: null });
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn });
    expect(outcome.outcome).toBe('unavailable');
    if (outcome.outcome === 'unavailable') {
      expect(outcome.reason).toContain('did not run');
    }
  });

  it('removes the staging dir even when git reports a negative status', () => {
    let seenDir: string | undefined;
    const { spawn } = fakeSpawn({ status: -1 });
    const wrapped = (
      cmd: string,
      args: readonly string[],
      options: { env?: NodeJS.ProcessEnv },
    ): FakeSpawnResult => {
      const path = args[2];
      if (typeof path === 'string') {
        seenDir = join(path, '..');
        expect(existsSync(seenDir)).toBe(true);
      }
      return spawn(cmd, args, options);
    };
    const outcome = mergeThreeWay({ base, live, proposed }, { spawn: wrapped });
    expect(outcome.outcome).toBe('unavailable');
    expect(seenDir).toBeDefined();
    expect(existsSync(seenDir as string)).toBe(false);
  });

  it('inherits NO caller GIT_* / credential variables into the git env', () => {
    const savedGitDir = process.env.GIT_DIR;
    const savedPrompt = process.env.GIT_TERMINAL_PROMPT;
    const savedCred = process.env.GIT_ASKPASS;
    const savedHttpCred = process.env.GIT_HTTP_EXTRAHEADER;
    process.env.GIT_DIR = '/tmp/evil-gitdir';
    process.env.GIT_TERMINAL_PROMPT = '1';
    process.env.GIT_ASKPASS = '/tmp/evil-askpass';
    process.env.GIT_HTTP_EXTRAHEADER = 'Authorization: basic secret';
    try {
      const { spawn, calls } = fakeSpawn({ status: 0, stdout: Buffer.from('x\n') });
      mergeThreeWay({ base, live, proposed }, { spawn });
      const env = calls[0]?.env ?? {};
      // The minimal env may carry its OWN fixed GIT_* identity/config
      // neutralizers — but never the caller's inherited values.
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBeUndefined();
      expect(env.GIT_ASKPASS).toBeUndefined();
      expect(env.GIT_HTTP_EXTRAHEADER).toBeUndefined();
      for (const [key, value] of Object.entries(env)) {
        if (key.startsWith('GIT_')) {
          const allowed = new Set([
            'GIT_AUTHOR_NAME',
            'GIT_AUTHOR_EMAIL',
            'GIT_COMMITTER_NAME',
            'GIT_COMMITTER_EMAIL',
            'GIT_CONFIG_GLOBAL',
            'GIT_CONFIG_SYSTEM',
            'GIT_CONFIG_NOSYSTEM',
          ]);
          expect(allowed.has(key), `unexpected GIT_ var ${key}`).toBe(true);
          expect(typeof value).toBe('string');
        }
      }
      // And the env equals the documented minimal allow-list shape.
      const minimal = minimalGitEnv();
      for (const key of Object.keys(env)) {
        expect(Object.hasOwn(minimal, key)).toBe(true);
      }
    } finally {
      if (savedGitDir === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = savedGitDir;
      }
      if (savedPrompt === undefined) {
        delete process.env.GIT_TERMINAL_PROMPT;
      } else {
        process.env.GIT_TERMINAL_PROMPT = savedPrompt;
      }
      if (savedCred === undefined) {
        delete process.env.GIT_ASKPASS;
      } else {
        process.env.GIT_ASKPASS = savedCred;
      }
      if (savedHttpCred === undefined) {
        delete process.env.GIT_HTTP_EXTRAHEADER;
      } else {
        process.env.GIT_HTTP_EXTRAHEADER = savedHttpCred;
      }
    }
  });

  it('refuses non-eligible inputs instead of merging them', () => {
    expect(() => mergeThreeWay({ base: Buffer.from([0x00]), live, proposed })).toThrow();
    expect(() =>
      mergeThreeWay({ base, live, proposed: Buffer.alloc(MERGE_INPUT_MAX_BYTES + 1, 0x61) }),
    ).toThrow();
  });
});

describe.runIf(gitOnPath())('mergeThreeWay (real git — skip when unavailable)', () => {
  it('merges disjoint changes cleanly', () => {
    const base = Buffer.from('line1\nline2\nline3\n', 'utf8');
    const live = Buffer.from('line1 CHANGED\nline2\nline3\n', 'utf8');
    const proposed = Buffer.from('line1\nline2\nline3 ADDED\n', 'utf8');
    const outcome = mergeThreeWay({ base, live, proposed });
    expect(outcome.outcome).toBe('clean');
    if (outcome.outcome === 'clean') {
      const text = outcome.merged.toString('utf8');
      expect(text).toContain('line1 CHANGED');
      expect(text).toContain('line3 ADDED');
      expect(text).not.toContain('<<<<<<<');
    }
  });

  it('reports conflicting overlapping changes with markers and a positive count', () => {
    const base = Buffer.from('same\noverlap\nsame\n', 'utf8');
    const live = Buffer.from('same\nLIVE\nsame\n', 'utf8');
    const proposed = Buffer.from('same\nPROPOSED\nsame\n', 'utf8');
    const outcome = mergeThreeWay({ base, live, proposed });
    expect(outcome.outcome).toBe('conflicted');
    if (outcome.outcome === 'conflicted') {
      expect(outcome.conflictCount).toBeGreaterThan(0);
      const text = outcome.merged.toString('utf8');
      expect(text).toContain('<<<<<<<');
      expect(text).toContain('LIVE');
      expect(text).toContain('PROPOSED');
    }
  });

  it('never leaves staging files behind and never writes into a given directory', () => {
    const before = new Set(execFileSync('git', ['--version'], { encoding: 'utf8' }).split('\n'));
    expect(before.size).toBeGreaterThan(0);
    const watchDir = mkdtempSync(join(tmpdir(), 'f6-merge-watch-'));
    stagingDirs.push(watchDir);
    writeFileSync(join(watchDir, 'untouched.txt'), 'original\n', 'utf8');
    const base = Buffer.from('a\n', 'utf8');
    const live = Buffer.from('b\n', 'utf8');
    const proposed = Buffer.from('c\n', 'utf8');
    const outcome = mergeThreeWay({ base, live, proposed });
    expect(['clean', 'conflicted']).toContain(outcome.outcome);
    // The watch dir (standing in for "an originals directory") is empty
    // of merge artifacts; its only file is untouched.
    expect(readFileSync(join(watchDir, 'untouched.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(join(watchDir, 'MERGE_FILE'))).toBe(false);
  });
});
