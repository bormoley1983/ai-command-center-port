/**
 * Shared child-process helper for integration tests that race real
 * processes (database initialization, migration concurrency).
 *
 * - Line-buffered stdout parsing: chunks can split a marker line in half;
   the old per-chunk split silently missed markers and presented as
 *   timeouts. Lines are reassembled from the buffer remainder.
 * - Fail-fast diagnostics: if the child exits before a awaited marker, the
 *   rejection carries the child's full stdout/stderr instead of an opaque
 *   timeout (this is how the fresh-start lock flake presented on CI).
 * - killAndAwait(): cleanup always awaits the child's exit.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export interface ChildClosed {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SpawnedChild {
  proc: ChildProcess;
  /** Complete stdout lines seen so far (without terminators). */
  lines: string[];
  /** Resolves with the first line starting with `prefix` (may already be buffered). */
  waitForLine(prefix: string, timeoutMs?: number): Promise<string>;
  /** Resolves when the child exits (or fails to spawn). */
  closed: Promise<ChildClosed>;
  /** SIGKILL if still running, then await exit. Safe to call repeatedly. */
  killAndAwait(): Promise<ChildClosed>;
}

interface LineWaiter {
  prefix: string;
  resolve: (line: string) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

export function spawnChild(
  command: string,
  args: readonly string[],
  options?: { cwd?: string },
): SpawnedChild {
  const proc = spawn(command, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });

  let stdout = '';
  let stderr = '';
  let buffer = '';
  const lines: string[] = [];
  const waiters: LineWaiter[] = [];

  function settleWaiter(waiter: LineWaiter, line: string): void {
    if (waiter.settled) {
      return;
    }
    waiter.settled = true;
    waiter.resolve(line);
  }

  proc.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    stdout += text;
    buffer += text;
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      const line = part.replace(/\r$/, '');
      lines.push(line);
      for (const waiter of waiters) {
        if (!waiter.settled && line.startsWith(waiter.prefix)) {
          settleWaiter(waiter, line);
        }
      }
    }
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const closed = new Promise<ChildClosed>((resolve) => {
    const finish = (result: ChildClosed): void => {
      // Flush any unterminated trailing line, then fail pending waiters
      // with full diagnostics instead of letting them time out.
      if (buffer) {
        const line = buffer.replace(/\r$/, '');
        lines.push(line);
        buffer = '';
        for (const waiter of waiters) {
          if (!waiter.settled && line.startsWith(waiter.prefix)) {
            settleWaiter(waiter, line);
          }
        }
      }
      for (const waiter of waiters) {
        if (!waiter.settled) {
          waiter.settled = true;
          waiter.reject(
            new Error(
              `child exited (code ${String(result.code)}) before printing "${waiter.prefix}"` +
                `\nstdout: ${result.stdout || '(empty)'}` +
                `\nstderr: ${result.stderr || '(empty)'}`,
            ),
          );
        }
      }
      resolve(result);
    };
    proc.once('close', (code) => finish({ code, stdout, stderr }));
    proc.once('error', (err) => finish({ code: -1, stdout: `${stdout}\n${String(err)}`, stderr }));
  });

  function waitForLine(prefix: string, timeoutMs = 60_000): Promise<string> {
    const existing = lines.find((line) => line.startsWith(prefix));
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise<string>((resolve, reject) => {
      const waiter: LineWaiter = { prefix, resolve, reject, settled: false };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        if (!waiter.settled) {
          waiter.settled = true;
          reject(
            new Error(
              `timed out after ${String(timeoutMs)}ms waiting for line "${prefix}"` +
                `\nstdout so far: ${stdout || '(empty)'}` +
                `\nstderr so far: ${stderr || '(empty)'}`,
            ),
          );
        }
      }, timeoutMs);
      const originalResolve = waiter.resolve;
      waiter.resolve = (line: string): void => {
        clearTimeout(timer);
        originalResolve(line);
      };
    });
  }

  async function killAndAwait(): Promise<ChildClosed> {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
    }
    return closed;
  }

  return { proc, lines, waitForLine, closed, killAndAwait };
}

/** Parse a "RESULT {json}" line from captured child stdout. */
export function parseResultLine(stdout: string): Record<string, unknown> | undefined {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('RESULT '));
  return line ? (JSON.parse(line.slice('RESULT '.length)) as Record<string, unknown>) : undefined;
}
