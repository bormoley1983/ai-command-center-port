/**
 * Transport seam for the Codex app-server (M1-1b.1).
 *
 * The adapter speaks only through this interface. The real
 * transport spawns the host-configured `codex app-server` binary
 * over stdio JSONL; the scripted transport lets tests and
 * sanitized replay fixtures drive frames deterministically
 * without a process, authentication, or network.
 *
 * Managed-process ownership: the child runs with an explicit,
 * credential-free environment (only the variables the process
 * needs to locate itself and its home directory), a bounded
 * stdout buffer, and a graceful stdin-close operation the
 * adapter uses to request shutdown after a terminal turn.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** Environment variables the child may see; no credentials. */
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'CODEX_HOME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
] as const;

/** Maximum unterminated stdout buffer before it is discarded. */
export const MAX_STDIN_BUFFER_BYTES = 1_048_576;

export function isolatedChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

export interface CodexTransport {
  /** Owned child process id when spawned by this transport, if any. */
  readonly pid?: number;
  send(frame: Record<string, unknown>): void;
  onFrame(handler: (rawLine: string) => void): void;
  onExit(handler: (code: number | null) => void): void;
  /** Gracefully signal shutdown by ending stdin (no kill). */
  closeStdin(): void;
  close(): void;
  /** Bind a later close() to the snapshotted root process instance. */
  setExpectedRootCreationDate?: (creationDate: string) => void;
  /** Resolve true only when tree termination was confirmed (taskkill exit 0/128 or direct kill). */
  whenClosed?: () => Promise<boolean>;
  /** Register a frame-loss callback (oversized line discard). */
  onFrameLoss?: (handler: () => void) => void;
}

export class ScriptedCodexTransport implements CodexTransport {
  readonly pid?: number = undefined;
  /** Frames the adapter sent, in order (test/replay inspection). */
  readonly sent: Record<string, unknown>[] = [];
  private frameHandlers: ((rawLine: string) => void)[] = [];
  private exitHandlers: ((code: number | null) => void)[] = [];
  private frameLossHandler: (() => void) | undefined;
  closed = false;
  stdinClosed = false;

  onFrameLoss(handler: () => void): void {
    this.frameLossHandler = handler;
  }

  /** Test hook: simulate transport-level frame loss. */
  simulateFrameLoss(): void {
    this.frameLossHandler?.();
  }

  whenClosed(): Promise<boolean> {
    return Promise.resolve(true);
  }

  send(frame: Record<string, unknown>): void {
    this.sent.push(structuredClone(frame));
  }

  onFrame(handler: (rawLine: string) => void): void {
    this.frameHandlers.push(handler);
  }

  onExit(handler: (code: number | null) => void): void {
    this.exitHandlers.push(handler);
  }

  closeStdin(): void {
    this.stdinClosed = true;
  }

  close(): void {
    this.closed = true;
  }

  /** Deliver one frame (object or raw line) to registered handlers. */
  deliver(frame: Record<string, unknown> | string): void {
    const line = typeof frame === 'string' ? frame : JSON.stringify(frame);
    for (const handler of this.frameHandlers) {
      handler(line);
    }
  }

  deliverExit(code: number | null): void {
    for (const handler of this.exitHandlers) {
      handler(code);
    }
  }
}

type SpawnFn = typeof spawn;

export interface SpawnStdioOptions {
  /** `-c key=value` config overrides appended after the listen flag. */
  configOverrides?: string[];
  /** Fired when an oversized line is discarded from the frame stream. */
  onFrameLoss?: () => void;
  /** Isolated CODEX_HOME for the child (host-configured, trusted). */
  codexHome?: string;
  /** Binary path, exposed to node_repl as CODEX_CLI_PATH. */
  binaryPath?: string;
}

/**
 * Read-only enforcement at launch: shell and other out-of-scope
 * tools are disabled before the model can use them, so enforcement
 * does not depend on approval prompts for sandbox-permitted
 * commands. Verified against pinned 0.179.0.
 */
export const READ_ONLY_CONFIG_OVERRIDES: string[] = [
  '-c',
  'features.shell_tool=false',
  '-c',
  'features.browser_use=false',
  '-c',
  'features.computer_use=false',
  '-c',
  'features.apps=false',
  '-c',
  'features.web_search=false',
];

/**
 * Kill the whole process tree so stop proof is not just the
 * direct child: on Windows await taskkill /T (descendants
 * included) before signalling the parent; elsewhere signal the
 * detached child's process group.
 */
export function terminateChild(
  child: ChildProcessWithoutNullStreams,
  spawnFn: SpawnFn,
  isWindows: boolean,
  expectedRootCreationDate?: string,
): Promise<boolean> {
  if (child.killed) {
    return Promise.resolve(true);
  }
  if (isWindows && child.pid !== undefined) {
    return new Promise((resolvePromise) => {
      let done = false;
      const finish = (confirmed: boolean): void => {
        if (!done) {
          done = true;
          resolvePromise(confirmed);
        }
      };
      try {
        const doKill = (boundCreationDate?: string): void => {
          if (boundCreationDate !== undefined) {
            // Enumerate the tree first, then kill children
            // before parents, re-checking each PID's
            // CreationDate against its enumeration value
            // before Stop-Process. Exit 0 only when every
            // enumerated instance was stopped or already gone.
            const script =
              `$root=Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}"; ` +
              `if ($null -eq $root) { exit 2 }; ` +
              `if ($root.CreationDate.ToString('o') -ne '${boundCreationDate}') { exit 3 }; ` +
              `$expected=@{}; $expected[${child.pid}]='${boundCreationDate}'; $visited=@{}; $order=@(); $q=New-Object System.Collections.Queue; $q.Enqueue(${child.pid}); ` +
              `while ($q.Count -gt 0) { $p=[int]$q.Dequeue(); if ($visited.ContainsKey($p)) { continue }; $visited[$p]=1; ` +
              `$r=Get-CimInstance Win32_Process -Filter "ProcessId=$p"; if ($null -eq $r) { continue }; ` +
              `if (-not $expected.ContainsKey($p)) { $expected[$p]=$r.CreationDate.ToString('o') }; ` +
              `if ($r.CreationDate.ToString('o') -ne $expected[$p]) { exit 4 }; ` +
              `$order += $p; ` +
              `Get-CimInstance Win32_Process -Filter "ParentProcessId=$p" | ForEach-Object { $q.Enqueue([int]$_.ProcessId) } }; ` +
              `$failed=0; for ($k=$order.Count-1; $k -ge 0; $k--) { $p=$order[$k]; ` +
              `$r=Get-CimInstance Win32_Process -Filter "ProcessId=$p"; ` +
              `if ($null -eq $r) { continue }; ` +
              `if ($r.CreationDate.ToString('o') -ne $expected[$p]) { $failed=1; continue }; ` +
              `Stop-Process -Id $p -Force -ErrorAction Stop }; if ($failed) { exit 4 }; exit 0`;
            const killer = spawnFn(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-Command', script],
              {
                windowsHide: true,
                stdio: 'ignore',
              },
            );
            killer.on('error', () => finish(false));
            killer.on('exit', (code: number | null) => {
              if (code === 0 || code === 2) {
                // Require ESRCH on the root before reporting
                // the tree stopped.
                const deadline = Date.now() + 1000;
                const verify = (): void => {
                  try {
                    process.kill(child.pid as number, 0);
                    if (Date.now() < deadline) {
                      setTimeout(verify, 50).unref();
                    } else {
                      finish(false);
                    }
                  } catch (err) {
                    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
                      finish(true);
                    } else if (Date.now() < deadline) {
                      setTimeout(verify, 50).unref();
                    } else {
                      finish(false);
                    }
                  }
                };
                verify();
              } else {
                finish(false);
              }
            });
            setTimeout(() => {
              if (!done) {
                finish(false);
              }
            }, 5_000).unref();
            return;
          }

          const killer = spawnFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => finish(false));
          // Await kernel-backed tree termination before touching
          // the parent; only signal it if taskkill completed
          // without killing it. taskkill exit 0 = killed, 128 =
          // no such process (already gone): both confirm the tree.
          killer.on('exit', (_code: number | null) => {
            if (!child.killed) {
              killProcessGroup(child.pid as number, () => child.kill('SIGKILL'));
            }
            // Claim success only after the root is observed dead
            // (ESRCH), not merely because taskkill exited.
            const deadline = Date.now() + 1000;
            const verify = (): void => {
              try {
                process.kill(child.pid as number, 0);
                if (Date.now() < deadline) {
                  setTimeout(verify, 50).unref();
                } else {
                  finish(false);
                }
              } catch (err) {
                // Only ESRCH proves death; EPERM and other errors
                // mean the process may still exist.
                if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
                  finish(true);
                } else if (Date.now() < deadline) {
                  setTimeout(verify, 50).unref();
                } else {
                  finish(false);
                }
              }
            };
            verify();
          });
          // Do not race taskkill: only fall back if it never exits.
          setTimeout(() => {
            if (!child.killed) {
              killProcessGroup(child.pid as number, () => child.kill('SIGKILL'));
            }
            finish(false);
          }, 5_000).unref();
        };
        if (expectedRootCreationDate !== undefined) {
          // Bind the kill to the process instance snapshotted:
          // a reused PID with a different CreationDate must not
          // receive taskkill.
          const probe = spawnFn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$r=Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}"; if ($null -eq $r) { exit 2 }; Write-Output $r.CreationDate.ToString('o')`,
            ],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
          );
          let out = '';
          probe.stdout?.on('data', (d: Buffer) => {
            out += d.toString();
          });
          probe.on('error', () => finish(false));
          // Do not let a hung CIM probe wedge cancellation.
          const probeDeadline = setTimeout(() => {
            if (!done) {
              finish(false);
            }
          }, 3000);
          probeDeadline.unref();
          probe.on('exit', (code: number | null) => {
            // A late probe after the deadline must not act.
            if (done) {
              return;
            }
            clearTimeout(probeDeadline);
            if (code === 0 && out.trim() === expectedRootCreationDate) {
              doKill(expectedRootCreationDate);
            } else if (code === 2) {
              // No root identity found: never issue a PID
              // signal. Only an ESRCH poll proves the tree
              // already stopped normally.
              const goneDeadline = Date.now() + 2000;
              const verifyGone = (): void => {
                if (done || Date.now() > goneDeadline) {
                  finish(false);
                  return;
                }
                try {
                  process.kill(child.pid as number, 0);
                  setTimeout(verifyGone, 50).unref();
                } catch (err) {
                  if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
                    finish(true);
                  } else {
                    setTimeout(verifyGone, 50).unref();
                  }
                }
              };
              verifyGone();
            } else {
              finish(false);
            }
          });
        } else {
          doKill();
        }
      } catch {
        child.kill('SIGKILL');
        finish(false);
      }
    });
  }
  if (child.pid !== undefined && !isWindows) {
    killProcessGroup(child.pid, () => child.kill('SIGKILL'));
  } else {
    child.kill('SIGKILL');
  }
  return Promise.resolve(true);
}

/** Signal the detached child's process group, falling back to the direct child. */
export function killProcessGroup(pid: number, fallback: () => void): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    fallback();
  }
}

export function spawnStdioTransport(
  binaryPath: string,
  spawnFn: SpawnFn = spawn,
  maxBufferBytes: number = MAX_STDIN_BUFFER_BYTES,
  options: SpawnStdioOptions = {},
): CodexTransport {
  const child: ChildProcessWithoutNullStreams = spawnFn(
    binaryPath,
    [
      'app-server',
      '--listen',
      'stdio://',
      ...(options.configOverrides ?? READ_ONLY_CONFIG_OVERRIDES),
    ],
    {
      env: options.codexHome
        ? {
            ...isolatedChildEnv(),
            CODEX_HOME: options.codexHome,
            // node_repl's managed execution requires it.
            CODEX_CLI_PATH: options.binaryPath,
          }
        : isolatedChildEnv(),
      detached: process.platform !== 'win32',
    },
  );
  // A failed spawn surfaces as an asynchronous 'error' event;
  // consume it here so it can never crash the host process.
  child.on('error', () => undefined);
  let buffer = '';
  let discardingOversized = false;
  const decoder = new StringDecoder('utf8');
  let exitFired = false;
  const frameHandlers: ((rawLine: string) => void)[] = [];
  const exitHandlers: ((code: number | null) => void)[] = [];
  const frameLossHandlers: (() => void)[] = [];
  const fireFrameLoss = (): void => {
    options.onFrameLoss?.();
    for (const handler of frameLossHandlers) {
      handler();
    }
  };
  const fireExit = (code: number | null): void => {
    if (exitFired) {
      return;
    }
    exitFired = true;
    for (const handler of exitHandlers) {
      handler(code);
    }
  };
  // Drain stderr so a chatty child cannot block on a full pipe;
  // diagnostics stay out of the frame stream.
  child.stderr?.resume?.();
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    if (discardingOversized) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) {
        buffer = '';
        return;
      }
      buffer = buffer.slice(nl + 1);
      discardingOversized = false;
    }
    // Per-frame bound: extract complete lines one by one and drop
    // only the oversized line, never a whole chunk of valid frames.
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0 && Buffer.byteLength(line, 'utf8') <= maxBufferBytes) {
        for (const handler of frameHandlers) {
          handler(line);
        }
      } else if (line.length > 0) {
        fireFrameLoss();
      }
      index = buffer.indexOf('\n');
    }
    // Unterminated remainder past the limit: discard it and keep
    // discarding through its newline across chunks.
    if (Buffer.byteLength(buffer, 'utf8') > maxBufferBytes) {
      buffer = '';
      discardingOversized = true;
      fireFrameLoss();
    }
  });
  // 'close' fires only after stdio drains, so exit evidence is
  // never declared while buffered frames are still arriving.
  child.on('close', fireExit);
  child.on('error', () => fireExit(null));
  let closePromise: Promise<boolean> | undefined;
  let expectedRootCreationDate: string | undefined;
  return {
    get pid(): number | undefined {
      return child.pid;
    },
    send(frame: Record<string, unknown>): void {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    onFrame(handler: (rawLine: string) => void): void {
      frameHandlers.push(handler);
    },
    onExit(handler: (code: number | null) => void): void {
      exitHandlers.push(handler);
    },
    closeStdin(): void {
      child.stdin.end();
    },
    setExpectedRootCreationDate(creationDate: string): void {
      expectedRootCreationDate = creationDate;
    },
    close(): void {
      closePromise = terminateChild(
        child,
        spawnFn,
        process.platform === 'win32',
        expectedRootCreationDate,
      );
    },
    whenClosed(): Promise<boolean> {
      return closePromise ?? Promise.resolve(true);
    },
    onFrameLoss(handler: () => void): void {
      frameLossHandlers.push(handler);
    },
  };
}
