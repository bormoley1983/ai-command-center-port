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
}

export class ScriptedCodexTransport implements CodexTransport {
  readonly pid?: number = undefined;
  /** Frames the adapter sent, in order (test/replay inspection). */
  readonly sent: Record<string, unknown>[] = [];
  private frameHandlers: ((rawLine: string) => void)[] = [];
  private exitHandlers: ((code: number | null) => void)[] = [];
  closed = false;
  stdinClosed = false;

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

export function spawnStdioTransport(
  binaryPath: string,
  spawnFn: SpawnFn = spawn,
  maxBufferBytes: number = MAX_STDIN_BUFFER_BYTES,
): CodexTransport {
  const child: ChildProcessWithoutNullStreams = spawnFn(
    binaryPath,
    ['app-server', '--listen', 'stdio://'],
    { env: isolatedChildEnv() },
  );
  let buffer = '';
  let discardingOversized = false;
  const decoder = new StringDecoder('utf8');
  let exitFired = false;
  const frameHandlers: ((rawLine: string) => void)[] = [];
  const exitHandlers: ((code: number | null) => void)[] = [];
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
      }
      index = buffer.indexOf('\n');
    }
    // Unterminated remainder past the limit: discard it and keep
    // discarding through its newline across chunks.
    if (Buffer.byteLength(buffer, 'utf8') > maxBufferBytes) {
      buffer = '';
      discardingOversized = true;
    }
  });
  // 'close' fires only after stdio drains, so exit evidence is
  // never declared while buffered frames are still arriving.
  child.on('close', fireExit);
  child.on('error', () => fireExit(null));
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
    close(): void {
      if (child.killed) {
        return;
      }
      // Kill the whole process tree so stop proof is not just the
      // direct child: on Windows taskkill /T takes descendants;
      // elsewhere SIGKILL the direct child (spawned without a
      // shell, so no intermediate shell exists).
      if (process.platform === 'win32' && child.pid !== undefined) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          }).unref();
        } catch {
          // fall through to direct kill
        }
      }
      child.kill('SIGKILL');
    },
  };
}
