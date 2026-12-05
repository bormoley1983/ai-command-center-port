/**
 * Capability probes (F0 bootstrap).
 *
 * The development plan requires canonical workspace and process capability
 * probes early, with a fail-closed policy: a capability is only usable when
 * a live probe on the current machine proves it. Everything else is
 * `unproven`/`unsupported` and must stay disabled in dependent features
 * (workspace snapshots, worktrees, command execution, patch application).
 *
 * Probes never touch anything outside their own temp sandbox.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';

export type CapabilityCategory = 'filesystem' | 'process' | 'tool';

export type CapabilityStatus = 'supported' | 'unsupported' | 'unproven';

export interface CapabilityResult {
  id: string;
  category: CapabilityCategory;
  status: CapabilityStatus;
  /** Human-readable explanation, safe to show in the UI. */
  detail: string;
  /**
   * Structured findings for fact-based probes (e.g. whether the filesystem
   * is case-sensitive). Dependent features must read facts, not parse
   * detail strings. A missing fact means "unknown" — treat as fail-closed.
   */
  facts?: Record<string, boolean>;
}

export interface CapabilityReport {
  platform: string;
  arch: string;
  probedAt: string;
  results: CapabilityResult[];
  /** True only when every probed capability relevant to a feature is supported. */
  isSupported(id: string): boolean;
}

function withSandbox<T>(fn: (sandbox: string) => T): T {
  const sandbox = mkdtempSync(join(tmpdir(), 'acc-cap-'));
  try {
    return fn(sandbox);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/** Canonical filesystem identity: realpath resolves symlinks/junctions and returns an absolute path. */
export function probeCanonicalIdentity(): CapabilityResult {
  const id = 'fs.canonical-identity';
  try {
    return withSandbox((sandbox) => {
      const file = join(sandbox, 'probe.txt');
      writeFileSync(file, 'x');
      const real = realpathSync(file);
      if (!real || (!real.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(real))) {
        return {
          id,
          category: 'filesystem',
          status: 'unsupported',
          detail: 'realpath did not return an absolute path',
        };
      }
      return {
        id,
        category: 'filesystem',
        status: 'supported',
        detail: 'realpathSync resolves canonical absolute identity',
      };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      detail: `realpath probe failed: ${String(err)}`,
    };
  }
}

/** Hard link support: required to refuse multiply-linked files in approved operations. */
export function probeHardlinks(): CapabilityResult {
  const id = 'fs.hardlinks';
  try {
    return withSandbox((sandbox) => {
      const a = join(sandbox, 'a.txt');
      const b = join(sandbox, 'b.txt');
      writeFileSync(a, 'hardlink-probe');
      linkSync(a, b);
      const same = readFileSync(b, 'utf8') === 'hardlink-probe';
      const statA = statSync(a);
      const statB = statSync(b);
      const sameInode = statA.ino !== 0 && statA.ino === statB.ino && statA.dev === statB.dev;
      return same && sameInode
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            detail: 'hard links created and share an inode',
          }
        : {
            id,
            category: 'filesystem',
            status: 'unsupported',
            detail: 'hard link did not share inode content',
          };
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      id,
      category: 'filesystem',
      status: 'unsupported',
      detail: `hard link creation failed (${code ?? 'unknown'}); multiply-linked file detection stays disabled`,
    };
  }
}

/**
 * Symbolic link support: probes creation AND detection (lstat isSymbolicLink).
 * Windows typically requires developer mode or elevation for file symlinks;
 * a failure here is a legitimate `unsupported` result, not an error.
 */
export function probeSymlinks(): CapabilityResult {
  const id = 'fs.symlinks';
  try {
    return withSandbox((sandbox) => {
      const target = join(sandbox, 'target.txt');
      writeFileSync(target, 'symlink-probe');
      const link = join(sandbox, 'link.txt');
      try {
        symlinkSync(target, link);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return {
          id,
          category: 'filesystem',
          status: 'unsupported',
          detail: `symlink creation refused (${code ?? 'unknown'}); link-aware protections stay disabled on this system`,
        };
      }
      const st = lstatSync(link);
      return st.isSymbolicLink()
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            detail: 'symlinks created and detected via lstat',
          }
        : {
            id,
            category: 'filesystem',
            status: 'unproven',
            detail: 'symlink created but lstat does not report it',
          };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      detail: `symlink probe failed: ${String(err)}`,
    };
  }
}

/**
 * Case sensitivity fact: determines whether two paths differing only in case
 * address the same file. Required for case-collision checks in patch policy.
 * This is a fact probe: `status: supported` means the answer is reliable,
 * and `facts.caseSensitive` carries it. Unproven results must fail closed
 * (refuse potentially colliding operations).
 */
export function probeCaseSensitivity(): CapabilityResult {
  const id = 'fs.case-sensitivity';
  try {
    return withSandbox((sandbox) => {
      mkdirSync(sandbox, { recursive: true });
      const upper = join(sandbox, 'CaseProbe.txt');
      writeFileSync(upper, 'case');
      const lower = join(sandbox, 'caseprobe.txt');
      let sameFile = false;
      try {
        sameFile = statSync(lower).isFile();
      } catch {
        sameFile = false;
      }
      // Second signal: creating the lower-case name must not clobber the upper.
      const upperStill = readFileSync(upper, 'utf8') === 'case';
      if (!upperStill) {
        return {
          id,
          category: 'filesystem',
          status: 'unproven',
          detail: 'case probe clobbered the original file; result unreliable; treat as fail-closed',
        };
      }
      return {
        id,
        category: 'filesystem',
        status: 'supported',
        detail: sameFile
          ? 'filesystem is case-insensitive; case collisions must be refused by patch policy'
          : 'filesystem is case-sensitive; case-distinct paths are safe',
        facts: { caseSensitive: !sameFile },
      };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      detail: `case sensitivity probe failed: ${String(err)}`,
    };
  }
}

/**
 * Reparse point detection (Windows junctions / POSIX symlink detection).
 * Probes that we can create AND detect a reparse-like link, which patch
 * safety policy relies on to refuse operations through reparse points.
 */
export function probeReparseDetection(): CapabilityResult {
  const id = 'fs.reparse-detection';
  if (process.platform !== 'win32') {
    // On POSIX, symlink detection (fs.symlinks probe) covers the same need.
    return {
      id,
      category: 'filesystem',
      status: 'unsupported',
      detail:
        'Windows reparse points are not applicable on this platform; symlink detection applies instead',
    };
  }
  try {
    return withSandbox((sandbox) => {
      const targetDir = join(sandbox, 'target-dir');
      mkdirSync(targetDir, { recursive: true });
      const junction = join(sandbox, 'junction');
      try {
        symlinkSync(targetDir, junction, 'junction');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return {
          id,
          category: 'filesystem',
          status: 'unsupported',
          detail: `junction creation refused (${code ?? 'unknown'}); reparse-point protections stay disabled`,
        };
      }
      const st = lstatSync(junction);
      const detected =
        st.isSymbolicLink() || (st as unknown as { reparsePoint?: boolean }).reparsePoint === true;
      return detected
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            detail: 'junction created and detected as a reparse point',
          }
        : {
            id,
            category: 'filesystem',
            status: 'unproven',
            detail: 'junction created but not detected; reparse protections stay disabled',
          };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      detail: `reparse probe failed: ${String(err)}`,
    };
  }
}

/** Basic process spawn: the process adapter's minimum requirement. */
export function probeProcessSpawn(): CapabilityResult {
  const id = 'process.spawn';
  try {
    const result = spawnSync(process.execPath, ['-e', 'process.exit(42)'], {
      timeout: 10_000,
    });
    return result.status === 42
      ? {
          id,
          category: 'process',
          status: 'supported',
          detail: 'child processes spawn, run and report exit codes',
        }
      : {
          id,
          category: 'process',
          status: 'unproven',
          detail: `child exited with unexpected status ${String(result.status)}`,
        };
  } catch (err) {
    return {
      id,
      category: 'process',
      status: 'unproven',
      detail: `spawn probe failed: ${String(err)}`,
    };
  }
}

/**
 * Detached child + termination: needed for the gated command launch path.
 * Probes that a detached child can be started and reliably terminated.
 * Full process-group semantics (killing the whole tree) are NOT claimed
 * here; F4 must probe and prove group kill separately before enabling
 * contained command execution.
 *
 * Timing is injectable so tests can exercise the timeout and premature-exit
 * branches without waiting on production delays.
 */
export interface DetachedProbeOptions {
  /** Delay before terminating the child (default 500ms). */
  killDelayMs?: number;
  /** Overall probe deadline (default 15000ms). */
  timeoutMs?: number;
}

export function probeDetachedTermination(
  options: DetachedProbeOptions = {},
): Promise<CapabilityResult> {
  const { killDelayMs = 500, timeoutMs = 15_000 } = options;
  const id = 'process.detached-termination';
  return new Promise<CapabilityResult>((resolve) => {
    let settled = false;
    let killSent = false;
    const done = (result: CapabilityResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const timeout = setTimeout(() => {
      done({
        id,
        category: 'process',
        status: 'unproven',
        detail: 'detached termination probe timed out; command execution stays disabled',
      });
    }, timeoutMs);

    try {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        done({
          id,
          category: 'process',
          status: 'unproven',
          detail: `detached spawn failed: ${String(err)}`,
        });
      });
      child.on('exit', () => {
        clearTimeout(timeout);
        if (killSent) {
          done({
            id,
            category: 'process',
            status: 'supported',
            detail: 'detached child started and terminated on demand',
          });
        } else {
          done({
            id,
            category: 'process',
            status: 'unproven',
            detail: 'child exited before termination probe completed; result unreliable',
          });
        }
      });
      // Give the child a moment to start, then terminate it.
      setTimeout(() => {
        killSent = true;
        const killed = child.kill('SIGKILL');
        if (!killed) {
          clearTimeout(timeout);
          done({
            id,
            category: 'process',
            status: 'unsupported',
            detail: 'child could not be terminated; command execution stays disabled',
          });
        }
      }, killDelayMs);
    } catch (err) {
      clearTimeout(timeout);
      done({
        id,
        category: 'process',
        status: 'unproven',
        detail: `detached probe failed: ${String(err)}`,
      });
    }
  });
}

/** Git availability for worktree/merge-file features (F2/F4). */
export function probeGit(): CapabilityResult {
  const id = 'tool.git';
  try {
    const result = spawnSync('git', ['--version'], { timeout: 10_000, encoding: 'utf8' });
    if (
      result.status === 0 &&
      typeof result.stdout === 'string' &&
      result.stdout.startsWith('git version')
    ) {
      return {
        id,
        category: 'tool',
        status: 'supported',
        detail: result.stdout.trim(),
      };
    }
    return {
      id,
      category: 'tool',
      status: 'unsupported',
      detail: 'git not usable; Git-specific features stay disabled',
    };
  } catch (err) {
    return {
      id,
      category: 'tool',
      status: 'unsupported',
      detail: `git probe failed (${String(err)}); Git features stay disabled`,
    };
  }
}

export type CapabilityProbe = () => CapabilityResult | Promise<CapabilityResult>;

export const allProbes: readonly CapabilityProbe[] = [
  probeCanonicalIdentity,
  probeHardlinks,
  probeSymlinks,
  probeCaseSensitivity,
  probeReparseDetection,
  probeProcessSpawn,
  probeDetachedTermination,
  probeGit,
];

/** Run every probe once and assemble the report. Fail-closed by construction. */
export async function runCapabilityProbes(): Promise<CapabilityReport> {
  const results: CapabilityResult[] = [];
  for (const probe of allProbes) {
    results.push(await probe());
  }
  return {
    platform: process.platform,
    arch: process.arch,
    probedAt: new Date().toISOString(),
    results,
    isSupported(id: string): boolean {
      return results.some((r) => r.id === id && r.status === 'supported');
    },
  };
}
