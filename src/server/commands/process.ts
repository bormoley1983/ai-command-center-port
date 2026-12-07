/**
 * Command process adapter (F4.4).
 *
 * Technical specification ("Workspace and command policy"): "Process
 * adapters register ownership before the child-process launch gate is
 * released, use minimal environments, bound output, and require
 * verified ownership for termination."
 *
 * Contract:
 *
 * - MINIMAL ENVIRONMENT: children get an allow-listed system environment
 *   (PATH/PATHEXT/SYSTEMROOT/... + a deterministic C locale) — the
 *   parent's environment is NEVER inherited wholesale, so credentials
 *   (provider keys, session secrets, anything credential-shaped) cannot
 *   leak into a command by inheritance. Callers may add explicit,
 *   non-credential variables via `env` (the orchestration layer's
 *   responsibility; documented).
 *
 * - OWNERSHIP: the adapter registers the child handle in an in-memory
 *   registry keyed by the durable operation id BEFORE the child can do
 *   work (spawn returns the handle synchronously; registration follows
 *   immediately). Termination goes through the held HANDLE — a handle
 *   cannot be reused by another process, so ownership is verified by
 *   construction (raw pid kills are never performed: pid reuse after a
 *   crash would kill an innocent process). The durable operation record
 *   (written by the gate BEFORE launch) carries the pre-launch owner
 *   evidence; this module's registry carries the post-launch handle.
 *   This is the port's equivalent of the upstream RunProcess ordering
 *   (group lease recorded on disk before the launch gate releases) —
 *   the durable DB record is the stronger form of the lease.
 *
 * - BOUNDED OUTPUT: stdout/stderr are collected with per-stream caps
 *   (default 64 KiB); the first stream to overflow terminates the
 *   process tree (a runaway command must not run forever) and the
 *   result carries the truncation flags.
 *
 * - TIMEOUT: a default 120s deadline terminates the tree and flags
 *   `timedOut`.
 *
 * - TREE KILL: POSIX children are spawned detached (own process group,
 *   group leader) so the whole tree dies via kill(-pid); Windows uses
 *   taskkill /T (tree kill by pid) with child.kill as the fallback.
 *   The `process.group-termination` capability probe proves the tree
 *   kill before contained execution is enabled (the gate checks it).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

// ---------------------------------------------------------------------------
// Minimal environment
// ---------------------------------------------------------------------------

/**
 * The allow-listed system environment for children. Windows needs the
 * system32-root variables + PATHEXT/COMSPEC; POSIX needs PATH/HOME.
 * Everything else (credentials, provider keys, user config) stays
 * behind — children inherit NO ambient environment.
 */
const WINDOWS_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'OS',
] as const;

const POSIX_ENV_ALLOWLIST = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG'] as const;

export function minimalCommandEnv(): NodeJS.ProcessEnv {
  const allowlist =
    process.platform === 'win32'
      ? (WINDOWS_ENV_ALLOWLIST as readonly string[])
      : (POSIX_ENV_ALLOWLIST as readonly string[]);
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  // Deterministic, credential-free locale (stable output parsing).
  env.LC_ALL = 'C';
  return env;
}

// ---------------------------------------------------------------------------
// Ownership registry (verified termination)
// ---------------------------------------------------------------------------

interface OwnershipEntry {
  child: ChildProcess;
  pid: number;
  launchedAt: string;
  serviceInstance: string;
}

/**
 * The in-memory ownership registry. A ChildProcess handle is the
 * ownership proof: it references the exact child the adapter spawned
 * (no pid reuse), so terminateCommand can only kill children this
 * process launched. Entries are released when the child exits
 * naturally or the gate completes/fails the operation.
 */
const ownershipRegistry = new Map<string, OwnershipEntry>();

/**
 * Operation ids terminated THROUGH terminateCommand (external
 * termination): the adapter's finish() reports these as `killed` even
 * though the kill did not come from its own deadline/overflow path.
 * Cleaned when the operation finishes.
 */
const externallyTerminated = new Set<string>();

export interface ProcessOwnership {
  operationId: string;
  pid: number;
  launchedAt: string;
  serviceInstance: string;
}

/**
 * Register the child handle for a durable operation (called by the
 * adapter immediately after spawn — before the child can do work).
 * A duplicate registration for the same operation is a programming
 * error (fail loudly: two live children cannot share one operation).
 */
export function registerOwnership(
  operationId: string,
  child: ChildProcess,
  serviceInstance: string,
  launchedAt: string,
): ProcessOwnership {
  if (ownershipRegistry.has(operationId)) {
    throw new Error(`ownership already registered for operation ${operationId}`);
  }
  const entry: OwnershipEntry = {
    child,
    pid: child.pid ?? -1,
    launchedAt,
    serviceInstance,
  };
  ownershipRegistry.set(operationId, entry);
  return {
    operationId,
    pid: entry.pid,
    launchedAt,
    serviceInstance,
  };
}

/** The ownership record for an operation (undefined when unregistered). */
export function getOwnership(operationId: string): ProcessOwnership | undefined {
  const entry = ownershipRegistry.get(operationId);
  if (entry === undefined) {
    return undefined;
  }
  return {
    operationId,
    pid: entry.pid,
    launchedAt: entry.launchedAt,
    serviceInstance: entry.serviceInstance,
  };
}

/**
 * Terminate a command's process tree THROUGH THE HELD HANDLE (verified
 * ownership). Returns false when the operation has no registered
 * child (already reaped or never launched) — a raw pid kill is never
 * performed (pid reuse would kill an innocent process).
 */
export function terminateCommand(operationId: string): boolean {
  const entry = ownershipRegistry.get(operationId);
  if (entry === undefined) {
    return false;
  }
  externallyTerminated.add(operationId);
  killChildTree(entry.child);
  ownershipRegistry.delete(operationId);
  return true;
}

/** Release the registry entry (the child exited on its own). */
export function releaseOwnership(operationId: string): void {
  ownershipRegistry.delete(operationId);
}

/** Test hook: drop every registry entry (suite isolation). */
export function clearOwnershipRegistry(): void {
  ownershipRegistry.clear();
  externallyTerminated.clear();
}

// ---------------------------------------------------------------------------
// Tree kill
// ---------------------------------------------------------------------------

/**
 * Kill the child's whole process tree: POSIX group kill (the child was
 * spawned detached — group leader — so kill(-pid) takes the tree);
 * Windows taskkill /T with child.kill fallback. Best-effort and
 * synchronous-bounded: a failed tree kill never throws (the caller's
 * timeout/overflow path must always complete).
 */
export function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) {
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Not a group leader (or already dead): fall back to the handle.
    }
  } else {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        timeout: 10_000,
        stdio: 'ignore',
      });
    } catch {
      // taskkill unavailable: fall back to the handle.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already dead: fine.
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export interface CommandProcessInput {
  executable: string;
  args: readonly string[];
  /** Working directory (the gate verified it inside the workspace). */
  cwd: string;
  /** Explicit, non-credential environment additions (orchestration's call). */
  env?: Readonly<Record<string, string>>;
  /** Deadline before the tree is terminated (default 120s). */
  timeoutMs?: number;
  /** Per-stream output cap (default 64 KiB). */
  maxOutputBytes?: number;
  /** The durable operation id (ownership registry key). */
  ownershipId: string;
  /** Server instance identity (ownership evidence). */
  serviceInstance: string;
}

export interface CommandProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  /** True when the process was terminated (timeout/overflow) not natural exit. */
  killed: boolean;
  ownership: ProcessOwnership;
}

export interface ProcessDeps {
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Spawn + run one command to completion (or termination), with the
 * minimal environment, bounded output and a deadline. The durable
 * operation record must already exist (the gate writes it BEFORE this
 * call — ownership evidence precedes launch).
 */
export async function runCommandProcess(
  input: CommandProcessInput,
  deps: ProcessDeps = {},
): Promise<CommandProcessResult> {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const env: NodeJS.ProcessEnv = { ...minimalCommandEnv(), ...(input.env ?? {}) };

  const child = spawn(input.executable, [...input.args], {
    cwd: input.cwd,
    env,
    // POSIX: detached = own process group (group leader) so the tree
    // kill is well-defined. Windows: taskkill /T kills by pid tree.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  // Ownership registration: immediately after spawn, before the child
  // can do work (spawn returns the handle synchronously).
  const ownership = registerOwnership(input.ownershipId, child, input.serviceInstance, now);

  return new Promise<CommandProcessResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let killed = false;
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const terminate = (): void => {
      killed = true;
      killChildTree(child);
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (deadline !== undefined) {
        clearTimeout(deadline);
      }
      releaseOwnership(input.ownershipId);
      // An external terminateCommand() kill counts as killed even
      // though it did not come from this call's deadline/overflow.
      const externalKill = externallyTerminated.has(input.ownershipId);
      externallyTerminated.delete(input.ownershipId);
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        killed: killed || externalKill,
        ownership,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) {
        return; // already terminated for overflow; drop the rest
      }
      const next = stdout + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > maxOutputBytes) {
        stdoutTruncated = true;
        stdout = next.slice(0, maxOutputBytes);
        terminate();
        return;
      }
      stdout = next;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTruncated) {
        return;
      }
      const next = stderr + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > maxOutputBytes) {
        stderrTruncated = true;
        stderr = next.slice(0, maxOutputBytes);
        terminate();
        return;
      }
      stderr = next;
    });

    child.on('error', (err) => {
      // Spawn/communication failure (e.g. ENOENT — executable not
      // found): REJECT (the gate maps it to a typed 500 + a failed
      // operation record). Never throw inside an event handler.
      if (settled) {
        return;
      }
      settled = true;
      if (deadline !== undefined) {
        clearTimeout(deadline);
      }
      releaseOwnership(input.ownershipId);
      reject(err);
    });

    child.on('exit', (code, signal) => {
      finish(code, signal as NodeJS.Signals | null);
    });

    deadline = setTimeout(() => {
      timedOut = true;
      terminate();
      // The exit event (triggered by the kill) settles the promise.
      // A belt-and-suspenders finish in case the exit never arrives:
      setTimeout(() => finish(null, null), 5_000).unref?.();
    }, timeoutMs);
  });
}
