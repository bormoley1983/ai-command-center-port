/**
 * Transport seam for the Codex app-server (M1-1b.1).
 *
 * The adapter speaks only through this interface. The real
 * transport spawns the host-configured `codex app-server` binary
 * over stdio JSONL; the scripted transport lets tests and
 * sanitized replay fixtures drive frames deterministically
 * without a process, authentication, or network.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface CodexTransport {
  send(frame: Record<string, unknown>): void;
  onFrame(handler: (rawLine: string) => void): void;
  onExit(handler: (code: number | null) => void): void;
  close(): void;
}

export class ScriptedCodexTransport implements CodexTransport {
  /** Frames the adapter sent, in order (test/replay inspection). */
  readonly sent: Record<string, unknown>[] = [];
  private frameHandlers: ((rawLine: string) => void)[] = [];
  private exitHandlers: ((code: number | null) => void)[] = [];
  closed = false;

  send(frame: Record<string, unknown>): void {
    this.sent.push(structuredClone(frame));
  }

  onFrame(handler: (rawLine: string) => void): void {
    this.frameHandlers.push(handler);
  }

  onExit(handler: (code: number | null) => void): void {
    this.exitHandlers.push(handler);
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

export function spawnStdioTransport(binaryPath: string, spawnFn: SpawnFn = spawn): CodexTransport {
  const child: ChildProcessWithoutNullStreams = spawnFn(binaryPath, [
    'app-server',
    '--listen',
    'stdio://',
  ]);
  let buffer = '';
  const frameHandlers: ((rawLine: string) => void)[] = [];
  const exitHandlers: ((code: number | null) => void)[] = [];
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        for (const handler of frameHandlers) {
          handler(line);
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  child.on('exit', (code) => {
    for (const handler of exitHandlers) {
      handler(code);
    }
  });
  return {
    send(frame: Record<string, unknown>): void {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    onFrame(handler: (rawLine: string) => void): void {
      frameHandlers.push(handler);
    },
    onExit(handler: (code: number | null) => void): void {
      exitHandlers.push(handler);
    },
    close(): void {
      if (!child.killed) {
        child.kill();
      }
    },
  };
}
