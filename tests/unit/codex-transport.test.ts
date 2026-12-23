import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';

describe('scripted Codex transport', () => {
  it('records sent messages and delivers frames to handlers', () => {
    const transport = new ScriptedCodexTransport();
    const frames: string[] = [];
    transport.onFrame((raw) => frames.push(raw));
    transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    transport.deliver({ jsonrpc: '2.0', id: 1, result: { userAgent: 'codex 0.179.0' } });
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!)).toMatchObject({ id: 1 });
    expect(transport.sent).toEqual([{ jsonrpc: '2.0', id: 1, method: 'initialize' }]);
    expect(transport.closed).toBe(false);
  });

  it('delivers exit codes and supports raw lines', () => {
    const transport = new ScriptedCodexTransport();
    let exitCode: number | null | undefined;
    const frames: string[] = [];
    transport.onFrame((raw) => frames.push(raw));
    transport.onExit((code) => {
      exitCode = code;
    });
    transport.deliver('not-json');
    expect(frames).toEqual(['not-json']);
    transport.deliverExit(0);
    expect(exitCode).toBe(0);
    transport.close();
    expect(transport.closed).toBe(true);
  });
});

import { spawnStdioTransport } from '../../src/server/provider/cli/codex-transport.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

describe('spawnStdioTransport framing', () => {
  it('buffers split lines, skips blanks, writes JSONL and reports exit', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    const stdinWrites: string[] = [];
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (s: string): boolean => {
        stdinWrites.push(s);
        return true;
      },
    };
    let killed = false;
    (child as unknown as { killed: boolean; kill: () => void }).killed = false;
    (child as unknown as { killed: boolean; kill: () => void }).kill = (): void => {
      (child as unknown as { killed: boolean }).killed = true;
      killed = true;
    };
    const spawnFn = vi.fn(() => child) as unknown as never;
    const transport = spawnStdioTransport('/fake/codex', spawnFn);
    const frames: string[] = [];
    const exits: (number | null)[] = [];
    transport.onFrame((line) => frames.push(line));
    transport.onExit((code) => exits.push(code));
    transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(stdinWrites).toEqual(['{"jsonrpc":"2.0","id":1,"method":"initialize"}\n']);
    stdout.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"result":'));
    expect(frames).toEqual([]);
    stdout.emit('data', Buffer.from('{}}\n\n{"jsonrpc":"2.0","method":"turn/started"}\n'));
    expect(frames).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","method":"turn/started"}',
    ]);
    child.emit('close', 0);
    expect(exits).toEqual([0]);
    transport.close();
    expect(killed).toBe(true);
    transport.close(); // already killed: no-op, no throw
  });
});

describe('spawnStdioTransport bounded buffering', () => {
  it('discards an unterminated stream past the byte limit instead of buffering unboundedly', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const transport = spawnStdioTransport(
      '/fake/codex',
      vi.fn(() => child) as unknown as never,
      16,
    );
    const frames: string[] = [];
    transport.onFrame((l) => frames.push(l));
    stdout.emit('data', Buffer.from('x'.repeat(64))); // no newline, over limit
    expect(frames).toEqual([]);
    // Continuation of the oversized line: discarded through its newline.
    stdout.emit('data', Buffer.from('{"ok":true}\n'));
    expect(frames).toEqual([]);
    stdout.emit('data', Buffer.from('{"ok":true}\n'));
    expect(frames).toEqual(['{"ok":true}']);
    transport.close();
  });

  it('discards an oversized line through its newline, keeping the next frame', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const transport = spawnStdioTransport(
      '/fake/codex',
      vi.fn(() => child) as unknown as never,
      16,
    );
    const frames: string[] = [];
    transport.onFrame((l) => frames.push(l));
    stdout.emit('data', Buffer.from(`${'x'.repeat(64)}\n{"ok":true}\n`));
    expect(frames).toEqual(['{"ok":true}']);
    transport.close();
  });
});

describe('spawnStdioTransport error and stdin-close paths', () => {
  it('reports child errors as exit null once and closes stdin gracefully', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    let stdinEnded = false;
    (child as unknown as { stdout: unknown }).stdout = new EventEmitter();
    (child as unknown as { stdin: unknown }).stdin = {
      write: (): void => undefined,
      end: (): void => {
        stdinEnded = true;
      },
    };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const transport = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never);
    const exits: (number | null)[] = [];
    transport.onExit((c) => exits.push(c));
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('error', new Error('again'));
    expect(exits).toEqual([null]);
    transport.closeStdin();
    expect(stdinEnded).toBe(true);
    transport.close();
  });
  it('isolatedChildEnv keeps only allowlisted variables', async () => {
    const { isolatedChildEnv } = await import('../../src/server/provider/cli/codex-transport.js');
    expect(isolatedChildEnv({ PATH: '/bin', SECRET_TOKEN: 'sk-1' })).toEqual({ PATH: '/bin' });
  });
});
