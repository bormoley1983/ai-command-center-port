/**
 * Capability probes (F0 bootstrap; honesty pass for F0 review items 8-9).
 *
 * The development plan requires canonical workspace and process capability
 * probes early, with a fail-closed policy: a capability is only usable when
 * a live probe on the current machine proves it. Everything else is
 * `unproven`/`unsupported` and must stay disabled in dependent features
 * (workspace snapshots, worktrees, command execution, patch application).
 *
 * Honesty rules applied in this revision (F0 review items 8-9):
 *
 * - Results are SCOPED: every filesystem probe records the directory it
 *   exercised (`probedIn`) and accepts an explicit probe directory, so
 *   consumers can re-probe the actual workspace (which may live on a
 *   different filesystem/volume than the temp dir).
 * - Canonical identity tests ALIAS RESOLUTION (a link resolving to the same
 *   canonical path), not just plain realpath of an ordinary file.
 * - The hardlink probe verifies the LINK COUNT (nlink), which consumers
 *   need to refuse multiply-linked files.
 * - The case probe distinguishes precise lookup outcomes: ENOENT is
 *   evidence, arbitrary errors (access denied, ...) are NOT and yield
 *   `unproven`.
 * - The reparse probe names the exact behavior verified (a Windows junction
 *   created via symlink 'junction' and detected via lstat); it does not
 *   claim coverage of every reparse type.
 * - The termination probes report ordinary and detached termination
 *   SEPARATELY (`process.termination`, `process.detached-termination`),
 *   request a detached child on every platform (including Windows),
 *   verify WHY the child exited (signal/code), and guarantee cleanup:
 *   timers are cleared and a surviving child is killed by a bounded,
 *   unref'd safety net on every resolve path.
 *
 * Probes never touch anything outside their own sandbox (a child of the
 * probe directory).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getContainmentAdapter } from '../commands/containment.js';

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
  /**
   * The directory this probe actually exercised (filesystem probes).
   * Results are only valid for that directory/volume; consumers working
   * with a workspace on a different volume MUST re-probe with `dir`.
   */
  probedIn?: string;
}

export interface CapabilityReport {
  platform: string;
  arch: string;
  probedAt: string;
  results: CapabilityResult[];
  /** True only when every probed capability relevant to a feature is supported. */
  isSupported(id: string): boolean;
}

export interface FsProbeOptions {
  /**
   * Directory the probe sandbox should live in (defaults to the OS temp
   * dir). Pass the workspace directory to scope results to the filesystem
   * and directory settings that actually matter.
   */
  dir?: string;
}

/**
 * Resolve the probe base directory WITHOUT ever creating it (F2 review
 * finding 5): a read path (the project detail route) must not recreate
 * a workspace root that was moved or deleted after registration. An
 * explicitly given directory that does not exist yields `undefined`;
 * the calling probe reports that as `unproven` (fail-closed).
 */
function resolveProbeDir(explicit?: string): string | undefined {
  if (explicit !== undefined && explicit.trim() !== '') {
    const resolved = resolve(explicit);
    return existsSync(resolved) ? resolved : undefined;
  }
  return tmpdir();
}

/** Fail-closed result for a filesystem probe whose directory is gone. */
function unavailableFsProbe(id: string, detail: string): CapabilityResult {
  return { id, category: 'filesystem', status: 'unproven', detail };
}

const UNAVAILABLE_DIR_DETAIL =
  'probe directory unavailable (moved or deleted); probes never create workspace directories';

function withSandbox<T>(baseDir: string, fn: (sandbox: string) => T): T {
  const sandbox = mkdtempSync(join(baseDir, 'acc-cap-'));
  try {
    return fn(sandbox);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/**
 * Canonical filesystem identity WITH alias resolution: a link (file
 * symlink, or — the privilege-free Windows fallback — a directory
 * junction) must resolve to the same canonical path as its target.
 * Without an alias the probe would only test plain realpath of an
 * ordinary file; when no link type can be created, alias resolution is
 * `unproven` (fail-closed).
 */
export function probeCanonicalIdentity(options: FsProbeOptions = {}): CapabilityResult {
  const id = 'fs.canonical-identity';
  const baseDir = resolveProbeDir(options.dir);
  if (baseDir === undefined) {
    return unavailableFsProbe(id, UNAVAILABLE_DIR_DETAIL);
  }
  try {
    return withSandbox(baseDir, (sandbox) => {
      const file = join(sandbox, 'probe.txt');
      writeFileSync(file, 'x');
      const real = realpathSync(file);
      if (!real || (!real.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(real))) {
        return {
          id,
          category: 'filesystem',
          status: 'unsupported',
          probedIn: baseDir,
          detail: 'realpath did not return an absolute path',
        };
      }

      // Alias resolution: symlink first; on systems that refuse file
      // symlinks (Windows without developer mode/elevation) fall back to
      // a directory junction, which needs no special privileges.
      const aliasFile = join(sandbox, 'alias.txt');
      const targetDir = join(sandbox, 'real-dir');
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, 'inner.txt'), 'x');

      let aliasMode: 'symlink' | 'junction' | 'none' = 'none';
      let aliasVerified = false;
      try {
        symlinkSync(file, aliasFile);
        aliasMode = 'symlink';
        aliasVerified = realpathSync(aliasFile) === real;
      } catch {
        try {
          const junction = join(sandbox, 'alias-junction');
          symlinkSync(targetDir, junction, 'junction');
          aliasMode = 'junction';
          aliasVerified = realpathSync(junction) === realpathSync(targetDir);
        } catch {
          aliasMode = 'none';
        }
      }

      if (aliasMode === 'none') {
        return {
          id,
          category: 'filesystem',
          status: 'unproven',
          probedIn: baseDir,
          detail:
            'realpath works for plain files, but no link type (file symlink, directory junction) ' +
            'could be created; canonical alias resolution stays unproven',
        };
      }
      return aliasVerified
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            probedIn: baseDir,
            detail: `realpath resolves canonical identity; ${aliasMode} alias resolves to the same canonical path`,
            facts: { aliasResolutionVerified: true },
          }
        : {
            id,
            category: 'filesystem',
            status: 'unproven',
            probedIn: baseDir,
            detail: `${aliasMode} alias did not resolve to the same canonical path; alias resolution stays unproven`,
          };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      probedIn: baseDir,
      detail: `realpath probe failed: ${String(err)}`,
    };
  }
}

/**
 * Hard link support: required to refuse multiply-linked files in approved
 * operations. Verifies content sharing, inode identity AND the link count
 * (nlink) — consumers need a working nlink to detect multiply-linked
 * files, so an unverifiable count stays fail-closed.
 */
export function probeHardlinks(options: FsProbeOptions = {}): CapabilityResult {
  const id = 'fs.hardlinks';
  const baseDir = resolveProbeDir(options.dir);
  if (baseDir === undefined) {
    return unavailableFsProbe(id, UNAVAILABLE_DIR_DETAIL);
  }
  try {
    return withSandbox(baseDir, (sandbox) => {
      const a = join(sandbox, 'a.txt');
      const b = join(sandbox, 'b.txt');
      writeFileSync(a, 'hardlink-probe');
      linkSync(a, b);
      const same = readFileSync(b, 'utf8') === 'hardlink-probe';
      const statA = statSync(a);
      const statB = statSync(b);
      const inodeShared = statA.ino !== 0 && statA.ino === statB.ino && statA.dev === statB.dev;
      const linkCountVerified = statA.nlink === 2 && statB.nlink === 2;
      return same && inodeShared && linkCountVerified
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            probedIn: baseDir,
            detail: 'hard links created; inode and link count (nlink=2) verified',
            facts: { inodeShared: true, linkCountVerified: true },
          }
        : {
            id,
            category: 'filesystem',
            status: 'unsupported',
            probedIn: baseDir,
            detail:
              'hard link did not share verified inode/link-count identity ' +
              `(content=${String(same)}, inode=${String(inodeShared)}, ` +
              `nlink=${String(statA.nlink)}/${String(statB.nlink)}); ` +
              'multiply-linked file detection stays disabled',
            facts: { inodeShared, linkCountVerified },
          };
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      id,
      category: 'filesystem',
      status: 'unsupported',
      probedIn: baseDir,
      detail: `hard link creation failed (${code ?? 'unknown'}); multiply-linked file detection stays disabled`,
    };
  }
}

/**
 * Symbolic link support: probes creation AND detection (lstat isSymbolicLink).
 * Windows typically requires developer mode or elevation for file symlinks;
 * a failure here is a legitimate `unsupported` result, not an error.
 */
export function probeSymlinks(options: FsProbeOptions = {}): CapabilityResult {
  const id = 'fs.symlinks';
  const baseDir = resolveProbeDir(options.dir);
  if (baseDir === undefined) {
    return unavailableFsProbe(id, UNAVAILABLE_DIR_DETAIL);
  }
  try {
    return withSandbox(baseDir, (sandbox) => {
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
          probedIn: baseDir,
          detail: `symlink creation refused (${code ?? 'unknown'}); link-aware protections stay disabled on this system`,
        };
      }
      const st = lstatSync(link);
      return st.isSymbolicLink()
        ? {
            id,
            category: 'filesystem',
            status: 'supported',
            probedIn: baseDir,
            detail: 'symlinks created and detected via lstat',
          }
        : {
            id,
            category: 'filesystem',
            status: 'unproven',
            probedIn: baseDir,
            detail: 'symlink created but lstat does not report it',
          };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      probedIn: baseDir,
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
 *
 * Lookup outcomes are precise: ENOENT for the case variant is evidence of
 * case-sensitivity, a successful stat is evidence of case-insensitivity,
 * and ANY OTHER error (access denied, ...) is NOT evidence and yields
 * `unproven`. A decisive second signal writes through the case variant:
 * a case-insensitive filesystem clobbers the original (aliasing proven),
 * a case-sensitive one keeps both files. Contradictory signals are
 * `unproven` — never guessed.
 */
export function probeCaseSensitivity(options: FsProbeOptions = {}): CapabilityResult {
  const id = 'fs.case-sensitivity';
  const baseDir = resolveProbeDir(options.dir);
  if (baseDir === undefined) {
    return unavailableFsProbe(id, UNAVAILABLE_DIR_DETAIL);
  }
  try {
    return withSandbox(baseDir, (sandbox) => {
      mkdirSync(sandbox, { recursive: true });
      const upper = join(sandbox, 'CaseProbe.txt');
      const lower = join(sandbox, 'caseprobe.txt');
      writeFileSync(upper, 'upper');

      let lookup: 'distinct' | 'same' | 'error';
      let lookupErrorCode: string | undefined;
      try {
        lookup = statSync(lower).isFile() ? 'same' : 'distinct';
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        lookupErrorCode = code;
        lookup = code === 'ENOENT' ? 'distinct' : 'error';
      }
      if (lookup === 'error') {
        return {
          id,
          category: 'filesystem',
          status: 'unproven',
          probedIn: baseDir,
          detail:
            `case-variant lookup failed (${lookupErrorCode ?? 'unknown'}); ` +
            'an arbitrary error is not evidence of case sensitivity — treat as fail-closed',
        };
      }

      let writeOutcome: 'clobbered' | 'coexist' | 'error';
      try {
        writeFileSync(lower, 'lower');
        writeOutcome = readFileSync(upper, 'utf8') === 'upper' ? 'coexist' : 'clobbered';
      } catch {
        writeOutcome = 'error';
      }
      if (writeOutcome === 'error') {
        return {
          id,
          category: 'filesystem',
          status: 'unproven',
          probedIn: baseDir,
          detail: 'case-variant write failed; treat as fail-closed',
        };
      }
      if (writeOutcome === 'clobbered' && lookup === 'same') {
        return {
          id,
          category: 'filesystem',
          status: 'supported',
          probedIn: baseDir,
          detail:
            'filesystem is case-insensitive; the case-variant write clobbered the original ' +
            '(aliasing proven); case collisions must be refused by patch policy',
          facts: { caseSensitive: false },
        };
      }
      if (writeOutcome === 'coexist' && lookup === 'distinct') {
        return {
          id,
          category: 'filesystem',
          status: 'supported',
          probedIn: baseDir,
          detail: 'filesystem is case-sensitive; case-distinct paths coexist safely',
          facts: { caseSensitive: true },
        };
      }
      return {
        id,
        category: 'filesystem',
        status: 'unproven',
        probedIn: baseDir,
        detail: `contradictory case signals (lookup=${lookup}, write=${writeOutcome}); treat as fail-closed`,
      };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      probedIn: baseDir,
      detail: `case sensitivity probe failed: ${String(err)}`,
    };
  }
}

/**
 * Reparse point detection — SCOPED TO WHAT IS ACTUALLY VERIFIED: on
 * Windows, a directory JUNCTION (the symlink 'junction' type) is created
 * and detected via lstat (reparsePoint/isSymbolicLink). Other reparse
 * point types (cloud-file placeholders, mounts, ...) are NOT covered by
 * this probe and must not be assumed detected. On POSIX, symlink
 * detection (fs.symlinks probe) covers the equivalent need.
 */
export function probeReparseDetection(options: FsProbeOptions = {}): CapabilityResult {
  const id = 'fs.reparse-detection';
  const baseDir = resolveProbeDir(options.dir);
  if (process.platform !== 'win32') {
    // On POSIX, symlink detection (fs.symlinks probe) covers the same need.
    return {
      id,
      category: 'filesystem',
      status: 'unsupported',
      probedIn: baseDir,
      detail:
        'Windows reparse points are not applicable on this platform; symlink detection applies instead',
    };
  }
  if (baseDir === undefined) {
    return unavailableFsProbe(id, UNAVAILABLE_DIR_DETAIL);
  }
  try {
    return withSandbox(baseDir, (sandbox) => {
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
          probedIn: baseDir,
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
            probedIn: baseDir,
            detail:
              "verified: a Windows junction (symlink 'junction' type) is created and detected " +
              'via lstat; other reparse point types are NOT verified by this probe',
            facts: { junctionCreated: true, junctionDetected: true },
          }
        : {
            id,
            category: 'filesystem',
            status: 'unproven',
            probedIn: baseDir,
            detail: 'junction created but not detected; reparse protections stay disabled',
          };
    });
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      status: 'unproven',
      probedIn: baseDir,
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
 * Child termination probes: needed for the gated command launch path.
 *
 * Item 9 of the F0 review requires reporting ORDINARY child termination
 * separately from DETACHED termination, each with the launch mode and the
 * observed termination outcome verified on every OS:
 *
 * - `process.termination`         — ordinary (non-detached) child.
 * - `process.detached-termination` — detached child (every platform,
 *   including Windows; the previous revision used a non-detached child
 *   there and therefore could not prove detached termination).
 * - `process.group-termination`   — process-GROUP kill (F4.4): a
 *   detached child AND its grandchild must both die from one group
 *   kill (POSIX kill(-pid) / Windows taskkill /T) before contained
 *   command execution is enabled.
 *
 * The termination probes verify WHY the child exited: it must have died
 * from the probe's kill (a spontaneous exit is `unproven`, never
 * success). Full process-group semantics (killing the whole tree) are
 * NOT claimed by the termination probes — that proof lives in
 * `process.group-termination` (F4.4), which contained command
 * execution requires before it runs anything.
 *
 * Cleanup is guaranteed on every resolve path: timers are cleared, and a
 * child that survives a refused kill is terminated by a bounded, unref'd
 * safety net (the deadline never resolves while leaving a live probe
 * child behind).
 *
 * Timing and the child/kill implementations are injectable so tests can
 * exercise spontaneous-exit, failed-termination and timeout branches
 * without waiting on production delays.
 */
export interface TerminationProbeOptions {
  /** Delay before terminating the child (default 500ms). */
  killDelayMs?: number;
  /** Overall probe deadline (default 15000ms). */
  timeoutMs?: number;
  /** Child script under test (tests inject spontaneous-exit scripts). */
  childScript?: string;
  /** Kill implementation override (tests simulate a refused termination). */
  killImpl?: (child: ChildProcess, signal: string) => boolean;
  /** Receives the spawned child (tests assert cleanup/reaping). */
  onChild?: (child: ChildProcess) => void;
}

/** @deprecated alias of {@link TerminationProbeOptions}; kept for import stability. */
export type DetachedProbeOptions = TerminationProbeOptions;

const DEFAULT_CHILD_SCRIPT = 'setTimeout(() => {}, 60000)';

async function runTerminationProbe(
  id: string,
  detached: boolean,
  options: TerminationProbeOptions = {},
): Promise<CapabilityResult> {
  const {
    killDelayMs = 500,
    timeoutMs = 15_000,
    childScript = DEFAULT_CHILD_SCRIPT,
    killImpl,
    onChild,
  } = options;
  // The launch mode is part of the claim and reported as a fact.
  const launchedDetached = detached;
  // Wording reflects the mode under test.
  const mode = detached ? 'detached child' : 'child';

  return new Promise<CapabilityResult>((resolve) => {
    let settled = false;
    let killSent = false;
    let childExited = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess | undefined;

    const killNow = (): boolean => {
      if (!child) {
        return false;
      }
      return killImpl ? killImpl(child, 'SIGKILL') : child.kill('SIGKILL');
    };

    // Guarded: injected test doubles may not implement unref().
    const unrefChild = (): void => {
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
    };

    const done = (result: CapabilityResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      resolve(result);
    };

    try {
      child = spawn(process.execPath, ['-e', childScript], {
        detached,
        stdio: 'ignore',
      });
      onChild?.(child);

      timeout = setTimeout(() => {
        // The deadline never resolves while leaving a live probe child
        // behind: safety-net kill (unref'd so it cannot block process
        // exit), then resolve unproven.
        if (!childExited) {
          killNow();
          unrefChild();
        }
        done({
          id,
          category: 'process',
          status: 'unproven',
          detail: `${mode} termination probe timed out; command execution stays disabled`,
        });
      }, timeoutMs);

      child.on('error', (err) => {
        done({
          id,
          category: 'process',
          status: 'unproven',
          detail: `${mode} spawn failed: ${String(err)}`,
        });
      });

      child.on('exit', (code, signal) => {
        childExited = true;
        if (!killSent) {
          // Spontaneous exit: the probe never got to terminate the child.
          done({
            id,
            category: 'process',
            status: 'unproven',
            detail: 'child exited before termination probe completed; result unreliable',
          });
          return;
        }
        // Verify WHY the child exited: it must have died from our kill.
        // POSIX delivers signal 'SIGKILL'; Windows TerminateProcess yields
        // a non-zero exit code with no signal.
        const killedByProbe = signal === 'SIGKILL' || (process.platform === 'win32' && code !== 0);
        done({
          id,
          category: 'process',
          status: killedByProbe ? 'supported' : 'unproven',
          detail: killedByProbe
            ? `${mode} started and terminated on demand (exit verified: signal=${String(signal)}, code=${String(code)})`
            : `child exited for an unexpected reason after the kill (signal=${String(signal)}, code=${String(code)}); result unreliable`,
          facts: { launchedDetached, terminatedOnDemand: true, exitVerified: killedByProbe },
        });
      });

      // Give the child a moment to start, then terminate it.
      killTimer = setTimeout(() => {
        // A real ChildProcess reports exitCode/signalCode === null while
        // running; injected test doubles may not define them at all, so
        // only an explicit non-null value counts as "already dead".
        const childAlreadyDead =
          childExited ||
          (child !== undefined &&
            ((child.exitCode !== null && child.exitCode !== undefined) ||
              (child.signalCode !== null && child.signalCode !== undefined)));
        if (childAlreadyDead) {
          // The child died on its own between the delay start and the kill.
          done({
            id,
            category: 'process',
            status: 'unproven',
            detail: 'child exited before the termination kill landed; result unreliable',
          });
          return;
        }
        killSent = true;
        const killed = killNow();
        if (!killed) {
          // Resolve now, but do NOT leave the child behind: a bounded,
          // unref'd safety net retries the kill shortly (the probe result
          // is already fail-closed).
          const safety = setTimeout(() => {
            killNow();
            unrefChild();
          }, 100);
          safety.unref();
          done({
            id,
            category: 'process',
            status: 'unsupported',
            detail: 'child could not be terminated; command execution stays disabled',
          });
        }
      }, killDelayMs);
    } catch (err) {
      done({
        id,
        category: 'process',
        status: 'unproven',
        detail: `${mode} probe failed: ${String(err)}`,
      });
    }
  });
}

/** Ordinary (non-detached) child termination, separately reported. */
export function probeOrdinaryTermination(
  options: TerminationProbeOptions = {},
): Promise<CapabilityResult> {
  return runTerminationProbe('process.termination', false, options);
}

/** Detached child termination (every platform), separately reported. */
export function probeDetachedTermination(
  options: TerminationProbeOptions = {},
): Promise<CapabilityResult> {
  return runTerminationProbe('process.detached-termination', true, options);
}

/**
 * Process-GROUP termination (F4.4): contained command execution must be
 * able to kill the WHOLE process tree a command spawns — the termination
 * probes above explicitly defer group kill to F4 ("F4 must probe and
 * prove group kill separately before enabling contained command
 * execution").
 *
 * The probe spawns a detached child (its own process group on POSIX)
 * that spawns a grandchild sleeper, then kills the GROUP and verifies
 * BOTH pids die:
 * - POSIX: the child is launched detached (setsid — group leader) and
 *   killed via kill(-pid, SIGKILL) (group kill);
 * - Windows: taskkill /F /T /PID (tree kill by pid).
 *
 * Fail-closed: a refused kill is `unsupported`; survivors after the
 * verification window are `unproven`; contained command execution stays
 * disabled unless this probe reports `supported`. PID-reuse within the
 * verification window can only cause a conservative `unproven`.
 *
 * Timing and the kill/deadness implementations are injectable so tests
 * exercise the refused-kill and survivor branches without waiting.
 */
export interface GroupTerminationProbeOptions {
  /** Overall probe deadline (default 15000ms). */
  timeoutMs?: number;
  /** Verification window after the group kill (default 5000ms). */
  verifyWindowMs?: number;
  /** Receives the spawned child (tests assert cleanup/reaping). */
  onChild?: (child: ChildProcess) => void;
  /** Group-kill implementation override (tests simulate a refusal). */
  killImpl?: (pid: number) => boolean;
  /** Deadness check override (tests simulate survivors). */
  isDeadImpl?: (pid: number) => boolean;
}

const GROUP_PROBE_GRANDCHILD_SCRIPT = 'setTimeout(() => {}, 60000)';
const GROUP_PROBE_CHILD_SCRIPT = [
  "const { spawn } = require('node:child_process');",
  `const grand = spawn(process.execPath, ['-e', ${JSON.stringify(GROUP_PROBE_GRANDCHILD_SCRIPT)}], { stdio: 'ignore' });`,
  "process.stdout.write(JSON.stringify({ child: process.pid, grand: grand.pid }) + '\\n');",
  'setTimeout(() => {}, 60000);',
].join('\n');

export async function probeGroupTermination(
  options: GroupTerminationProbeOptions = {},
): Promise<CapabilityResult> {
  const id = 'process.group-termination';
  const { timeoutMs = 15_000, verifyWindowMs = 5_000, onChild, killImpl, isDeadImpl } = options;

  return new Promise<CapabilityResult>((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let pids: { child: number; grand: number } | undefined;
    let exited = false;
    let stdout = '';
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;

    const groupKill = (pid: number): boolean => {
      if (killImpl !== undefined) {
        return killImpl(pid);
      }
      if (process.platform === 'win32') {
        try {
          const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
            timeout: 10_000,
            stdio: 'ignore',
          });
          return result.status === 0;
        } catch {
          // taskkill unavailable: refuse (fail closed).
          return false;
        }
      }
      try {
        // The child was launched detached (group leader): kill(-pid)
        // kills the whole group. If the child were NOT the leader, no
        // group with that pgid exists -> ESRCH -> caught -> refusal.
        process.kill(-pid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    };
    const isDead = (pid: number): boolean => {
      if (isDeadImpl !== undefined) {
        return isDeadImpl(pid);
      }
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
    };

    const done = (result: CapabilityResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (deadline !== undefined) {
        clearTimeout(deadline);
      }
      if (poll !== undefined) {
        clearInterval(poll);
      }
      // Safety net: EVERY resolve path reaps a surviving child (a
      // refused kill or a survivor must never leave a live probe
      // process behind). Killing an already-dead child is a harmless
      // caught ESRCH.
      if (child !== undefined && !exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already dead: fine.
        }
      }
      resolve(result);
    };

    const startVerification = (): void => {
      if (pids === undefined || settled) {
        return;
      }
      const targets = pids;
      const killOk = groupKill(targets.child);
      if (!killOk) {
        done({
          id,
          category: 'process',
          status: 'unsupported',
          detail: 'process-group kill was refused; contained command execution stays disabled',
          facts: { launchedDetached: true, killRefused: true },
        });
        return;
      }
      const startedAt = Date.now();
      poll = setInterval(() => {
        if (isDead(targets.child) && isDead(targets.grand)) {
          done({
            id,
            category: 'process',
            status: 'supported',
            detail:
              `child AND grandchild terminated by the process-group kill ` +
              `(verified: both pids dead after ${String(Date.now() - startedAt)}ms)`,
            facts: { launchedDetached: true, groupKilled: true, bothDead: true },
          });
        } else if (Date.now() - startedAt > verifyWindowMs) {
          done({
            id,
            category: 'process',
            status: 'unproven',
            detail: 'processes survived the group kill; contained command execution stays disabled',
          });
        }
      }, 100);
    };

    try {
      child = spawn(process.execPath, ['-e', GROUP_PROBE_CHILD_SCRIPT], {
        // POSIX: detached = own process group (group leader) so the
        // group kill is well-defined. Windows: taskkill /T kills the
        // tree by pid (no group semantics needed).
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      onChild?.(child);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const newline = stdout.indexOf('\n');
        if (newline < 0 || pids !== undefined || settled) {
          return;
        }
        try {
          const parsed = JSON.parse(stdout.slice(0, newline)) as {
            child?: number;
            grand?: number;
          };
          if (typeof parsed.child === 'number' && typeof parsed.grand === 'number') {
            pids = { child: parsed.child, grand: parsed.grand };
            startVerification();
          }
        } catch {
          done({
            id,
            category: 'process',
            status: 'unproven',
            detail: 'child did not report its process ids; result unreliable',
          });
        }
      });
      child.on('error', (err) => {
        done({
          id,
          category: 'process',
          status: 'unproven',
          detail: `spawn failed: ${String(err)}`,
        });
      });
      child.on('exit', () => {
        // Track death for the safety net; a child that exits before
        // reporting its pids simply never triggers verification (the
        // deadline resolves it as unproven).
        exited = true;
      });
      deadline = setTimeout(() => {
        done({
          id,
          category: 'process',
          status: 'unproven',
          detail: 'group termination probe timed out; contained command execution stays disabled',
        });
      }, timeoutMs);
    } catch (err) {
      done({
        id,
        category: 'process',
        status: 'unproven',
        detail: `group termination probe failed: ${String(err)}`,
      });
    }
  });
}

/**
 * OS-backed containment availability (F4 review #1, P1): contained
 * command execution requires a VERIFIED containment adapter (spawn +
 * termination capabilities alone do not restrict what a child can
 * access). No verified adapter ships in this milestone — the probe
 * reports `unsupported` on every platform and contained mode stays
 * disabled (fail closed) until an adapter lands with a live proof.
 */
export function probeContainment(): CapabilityResult {
  const id = 'process.containment';
  const adapter = getContainmentAdapter();
  return adapter?.verified === true
    ? {
        id,
        category: 'process',
        status: 'supported',
        detail: `verified OS-backed containment adapter: ${adapter.id} — ${adapter.description}`,
        facts: { containmentAdapterVerified: true },
      }
    : {
        id,
        category: 'process',
        status: 'unsupported',
        detail:
          'no verified OS-backed containment adapter for this platform; contained command ' +
          'execution stays disabled until one is verified (tree-kill capability alone does ' +
          'not restrict child access)',
        facts: { containmentAdapterVerified: false },
      };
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

/** Default (temp-dir-scoped) probe list, in report order. */
export const allProbes: readonly CapabilityProbe[] = [
  probeCanonicalIdentity,
  probeHardlinks,
  probeSymlinks,
  probeCaseSensitivity,
  probeReparseDetection,
  probeProcessSpawn,
  probeOrdinaryTermination,
  probeDetachedTermination,
  probeGroupTermination,
  probeContainment,
  probeGit,
];

export interface RunCapabilityProbesOptions {
  /**
   * Directory the filesystem probes should exercise (defaults to a temp
   * sandbox under the OS temp dir). Pass the workspace directory to scope
   * results to the filesystem/volume the workspace actually lives on.
   */
  probeDir?: string;
}

/** Run every probe once and assemble the report. Fail-closed by construction. */
export async function runCapabilityProbes(
  options: RunCapabilityProbesOptions = {},
): Promise<CapabilityReport> {
  const { probeDir } = options;
  const probes: readonly CapabilityProbe[] = [
    (): CapabilityResult => probeCanonicalIdentity({ dir: probeDir }),
    (): CapabilityResult => probeHardlinks({ dir: probeDir }),
    (): CapabilityResult => probeSymlinks({ dir: probeDir }),
    (): CapabilityResult => probeCaseSensitivity({ dir: probeDir }),
    (): CapabilityResult => probeReparseDetection({ dir: probeDir }),
    probeProcessSpawn,
    (): Promise<CapabilityResult> => probeOrdinaryTermination(),
    (): Promise<CapabilityResult> => probeDetachedTermination(),
    (): Promise<CapabilityResult> => probeGroupTermination(),
    probeContainment,
    probeGit,
  ];
  const results: CapabilityResult[] = [];
  for (const probe of probes) {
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
