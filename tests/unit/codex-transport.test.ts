import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('attempt-7 read-only launch config and frame-loss signalling', () => {
  it('passes read-only config overrides and signals oversized-line loss', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const spawnFn = vi.fn(() => child) as unknown as never;
    let losses = 0;
    const transport = spawnStdioTransport('/fake/codex', spawnFn, 16, {
      onFrameLoss: () => {
        losses += 1;
      },
    });
    const args = (spawnFn as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][1] as string[];
    expect(args).toContain('features.shell_tool=false');
    expect(args).toContain('features.apps=false');
    stdout.emit('data', Buffer.from(`${'x'.repeat(64)}\n`));
    expect(losses).toBe(1);
    transport.close();
  });
});

describe('attempt-7 process-tree close', () => {
  it.skipIf(process.platform !== 'win32')(
    'awaits taskkill on Windows before signalling the parent',
    () => {
      const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdout = new EventEmitter();
      (child as unknown as { stdout: unknown }).stdout = stdout;
      (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
      (child as unknown as { killed: boolean }).killed = false;
      (child as unknown as { pid: number }).pid = 4242;
      const kills: string[] = [];
      (child as unknown as { kill: (s: string) => void }).kill = (s: string): void => {
        kills.push(s);
        (child as unknown as { killed: boolean }).killed = true;
      };
      const killer = new EventEmitter();
      const spawnFn = vi.fn((cmd: string): unknown =>
        cmd === 'taskkill' ? killer : child,
      ) as unknown as never;
      const transport = spawnStdioTransport('/fake/codex', spawnFn);
      transport.close();
      expect(kills).toEqual([]); // parent not signalled until taskkill exits
      (killer as EventEmitter).emit('exit', 0);
      expect(kills).toEqual(['SIGKILL']);
    },
  );

  it('killProcessGroup falls back to the direct child when the group signal fails', async () => {
    const { killProcessGroup } = await import('../../src/server/provider/cli/codex-transport.js');
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('no such group');
    });
    let fallback = false;
    killProcessGroup(99999, () => {
      fallback = true;
    });
    expect(fallback).toBe(true);
    spy.mockRestore();
  });
});

describe('attempt-7 taskkill failure paths', () => {
  const fakeChild = (): { child: ChildProcessWithoutNullStreams; kills: string[] } => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 5555;
    const kills: string[] = [];
    (child as unknown as { kill: (s: string) => void }).kill = (s: string): void => {
      kills.push(s);
      (child as unknown as { killed: boolean }).killed = true;
    };
    return { child, kills };
  };
  it.skipIf(process.platform !== 'win32')(
    'signals the parent directly when taskkill emits an error',
    () => {
      const { child, kills } = fakeChild();
      const killer = new EventEmitter();
      const spawnFn = vi.fn((cmd: string): unknown =>
        cmd === 'taskkill' ? killer : child,
      ) as unknown as never;
      spawnStdioTransport('/fake/codex', spawnFn).close();
      (killer as EventEmitter).emit('exit', 1);
      expect(kills).toEqual(['SIGKILL']);
    },
  );
  it.skipIf(process.platform !== 'win32')(
    'signals the parent directly when taskkill spawn throws',
    () => {
      const { child, kills } = fakeChild();
      const spawnFn = vi.fn((cmd: string): unknown => {
        if (cmd === 'taskkill') {
          throw new Error('no taskkill');
        }
        return child;
      }) as unknown as never;
      spawnStdioTransport('/fake/codex', spawnFn).close();
      expect(kills).toEqual(['SIGKILL']);
    },
  );
});

describe('attempt-7 taskkill timeout and error handler', () => {
  const fakeChild = (): { child: ChildProcessWithoutNullStreams; kills: string[] } => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 7777;
    const kills: string[] = [];
    (child as unknown as { kill: (s: string) => void }).kill = (s: string): void => {
      kills.push(s);
      (child as unknown as { killed: boolean }).killed = true;
    };
    return { child, kills };
  };
  it.skipIf(process.platform !== 'win32')(
    'falls back to a direct kill if taskkill never exits',
    () => {
      vi.useFakeTimers();
      try {
        const { child, kills } = fakeChild();
        const killer = new EventEmitter();
        const spawnFn = vi.fn((cmd: string): unknown =>
          cmd === 'taskkill' ? killer : child,
        ) as unknown as never;
        spawnStdioTransport('/fake/codex', spawnFn).close();
        expect(kills).toEqual([]);
        vi.advanceTimersByTime(5_001);
        expect(kills).toEqual(['SIGKILL']);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.skipIf(process.platform !== 'win32')(
    'consumes a taskkill error event without throwing',
    () => {
      const { child } = fakeChild();
      const killer = new EventEmitter();
      const spawnFn = vi.fn((cmd: string): unknown =>
        cmd === 'taskkill' ? killer : child,
      ) as unknown as never;
      spawnStdioTransport('/fake/codex', spawnFn).close();
      expect(() => (killer as EventEmitter).emit('error', new Error('boom'))).not.toThrow();
    },
  );
});

describe('attempt-7 custom overrides and pid-less close', () => {
  it('honours explicit config overrides and kills directly without a pid', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    let killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => {
      (child as unknown as { killed: boolean }).killed = true;
      killed = true;
    };
    const spawnFn = vi.fn(() => child) as unknown as never;
    spawnStdioTransport('/fake/codex', spawnFn, 1024, { configOverrides: [] }).close();
    const args = (spawnFn as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][1] as string[];
    expect(args).toEqual(['app-server', '--listen', 'stdio://']);
    expect(killed).toBe(true);
  });
});

describe('attempt-7 terminateChild platform paths', () => {
  it('signals the process group on non-Windows', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 31337;
    const spy = vi.spyOn(process, 'kill').mockImplementation((): true => true);
    terminateChild(child, vi.fn() as unknown as never, false);
    expect(spy).toHaveBeenCalledWith(-31337, 'SIGKILL');
    spy.mockRestore();
  });
  it('confirms a Windows tree kill only on ESRCH, not on other kill errors', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 424242;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const killer = new EventEmitter();
    const spawnFn = vi.fn().mockReturnValue(killer);
    const poll = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    const pending = terminateChild(child, spawnFn as unknown as never, true);
    killer.emit('exit', 0);
    await expect(pending).resolves.toBe(false);
    poll.mockRestore();
  });
  it('binds the Windows kill to the snapshotted root creation date', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 5150;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const probe = new EventEmitter();
    const probeStdout = new EventEmitter();
    (probe as unknown as { stdout: unknown }).stdout = probeStdout;
    const killer = new EventEmitter();
    const spawnFn = vi.fn().mockReturnValueOnce(probe).mockReturnValueOnce(killer);
    const poll = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    const pending = terminateChild(child, spawnFn as unknown as never, true, '2026-01-01');
    probeStdout.emit('data', Buffer.from('2026-01-01\r\n'));
    probe.emit('exit', 0);
    killer.emit('exit', 0);
    await expect(pending).resolves.toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(2);
    poll.mockRestore();
  });
  it('refuses taskkill when the creation date does not match', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 5151;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const probe = new EventEmitter();
    const probeStdout = new EventEmitter();
    (probe as unknown as { stdout: unknown }).stdout = probeStdout;
    const spawnFn = vi.fn().mockReturnValue(probe);
    const pending = terminateChild(child, spawnFn as unknown as never, true, '2026-01-01');
    probeStdout.emit('data', Buffer.from('2026-02-02\r\n'));
    probe.emit('exit', 0);
    await expect(pending).resolves.toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });
  it('never signals the PID when the creation-date probe reports no root identity', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 5152;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const probe = new EventEmitter();
    const probeStdout = new EventEmitter();
    (probe as unknown as { stdout: unknown }).stdout = probeStdout;
    const killer = new EventEmitter();
    const spawnFn = vi.fn().mockReturnValueOnce(probe).mockReturnValueOnce(killer);
    const poll = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    const pending = terminateChild(child, spawnFn as unknown as never, true, '2026-01-01');
    probe.emit('exit', 2);
    await expect(pending).resolves.toBe(true);
    // Only the CIM probe may spawn; no taskkill against the
    // unbound PID.
    expect(spawnFn).toHaveBeenCalledTimes(1);
    poll.mockRestore();
  });
  it('is a no-op when the child is already killed', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = true;
    const spawnFn = vi.fn() as unknown as never;
    terminateChild(child, spawnFn, true);
    expect(spawnFn).not.toHaveBeenCalled();
  });
  it('keeps discarding an unterminated oversized stream across chunks', () => {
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
    stdout.emit('data', Buffer.from('x'.repeat(64))); // over limit, no newline
    stdout.emit('data', Buffer.from('more')); // still no newline while discarding
    stdout.emit('data', Buffer.from('\n{"ok":true}\n'));
    expect(frames).toEqual(['{"ok":true}']);
    transport.close();
  });
});

describe('attempt-8 onFrameLoss signalling', () => {
  it('invokes onFrameLoss exactly once for an oversized line', () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = { write: (): void => undefined };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => undefined;
    const onFrameLoss = vi.fn();
    const transport = spawnStdioTransport(
      '/fake/codex',
      vi.fn(() => child) as unknown as never,
      16,
      { onFrameLoss },
    );
    stdout.emit('data', Buffer.from('x'.repeat(64) + '\n{"ok":true}\n'));
    expect(onFrameLoss).toHaveBeenCalledTimes(1);
    transport.close();
  });
});

describe('attempt-9 terminateChild non-Windows paths', () => {
  it('kills directly when the child has no pid', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    let killed = false;
    (child as unknown as { kill: () => void }).kill = (): void => {
      (child as unknown as { killed: boolean }).killed = true;
      killed = true;
    };
    await terminateChild(child, vi.fn() as unknown as never, false);
    expect(killed).toBe(true);
  });
  it('kills the process group on non-Windows when a pid exists', async () => {
    const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 5150;
    const spy = vi.spyOn(process, 'kill').mockImplementation((): true => true);
    await terminateChild(child, vi.fn() as unknown as never, false);
    expect(spy).toHaveBeenCalledWith(-5150, 'SIGKILL');
    spy.mockRestore();
  });
});

describe('attempt-9 terminateChild Windows killer completion', () => {
  // The Windows killer path is exercised through spawnFn mocks; the
  // only real OS interaction left is process.kill(pid, 0) liveness
  // probing, so mock it for the whole lifecycle (ESRCH = dead).
  let killSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    killSpy = vi.spyOn(process, 'kill').mockImplementation((): true => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
  });
  afterEach(() => {
    killSpy.mockRestore();
  });
  {
    it('resolves once when the killer exits after the child was killed', async () => {
      const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
      const killer = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      (child as unknown as { killed: boolean }).killed = false;
      (child as unknown as { pid: number }).pid = 777;
      (child as unknown as { kill: () => void }).kill = (): void => {
        (child as unknown as { killed: boolean }).killed = true;
      };
      const pending = terminateChild(child, (() => killer) as unknown as never, true);
      (killer as unknown as EventEmitter).emit('exit', 0);
      (killer as unknown as EventEmitter).emit('exit', 0);
      await expect(pending).resolves.toBe(true);
      expect((child as unknown as { killed: boolean }).killed).toBe(true);
    });
    it('awaits killer exit before resolving on Windows', async () => {
      const { terminateChild } = await import('../../src/server/provider/cli/codex-transport.js');
      const killer = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      (child as unknown as { killed: boolean }).killed = false;
      (child as unknown as { pid: number }).pid = 778;
      (child as unknown as { kill: () => void }).kill = (): void => {
        (child as unknown as { killed: boolean }).killed = true;
      };
      const pending = terminateChild(child, (() => killer) as unknown as never, true);
      let resolved = false;
      void pending.then(() => {
        resolved = true;
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(resolved).toBe(false);
      (killer as unknown as EventEmitter).emit('exit', 0);
      await pending;
      expect(resolved).toBe(true);
    });
  }
});

describe('attempt-9 real transport surface', () => {
  it('exposes pid, whenClosed and onFrameLoss registration', async () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdout = new EventEmitter();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (): void => undefined,
      end: (): void => undefined,
    };
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { pid: number }).pid = 6060;
    (child as unknown as { kill: () => void }).kill = (): void => {
      (child as unknown as { killed: boolean }).killed = true;
    };
    const transport = spawnStdioTransport(
      '/fake/codex',
      vi.fn(() => child) as unknown as never,
      1024,
    );
    expect(transport.pid).toBe(6060);
    const onFrameLoss = vi.fn();
    transport.onFrameLoss?.(onFrameLoss);
    stdout.emit('data', Buffer.from('x'.repeat(2000) + '\n'));
    expect(onFrameLoss).toHaveBeenCalled();
    transport.close();
    (child as unknown as EventEmitter).emit('exit', 0);
    await expect(transport.whenClosed?.()).resolves.toBe(true);
  });
});
