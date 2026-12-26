import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  spawnStdioTransport,
  terminateChild,
} from '../../src/server/provider/cli/codex-transport.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

function fakeChild(pid = 4242) {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    pid: number;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  }) as any;
  (child as any).stdout = new EventEmitter();
  (child as any).stderr = new EventEmitter();
  (child as any).stdin = { write: vi.fn(() => true), end: vi.fn() };
  return child;
}
function emitter(exitCode: number | null, stdoutText = '') {
  const k = new EventEmitter() as any;
  k.stdout = new EventEmitter();
  queueMicrotask(() => {
    if (stdoutText) {
      k.stdout.emit('data', Buffer.from(stdoutText));
    }
    k.emit('exit', exitCode);
  });
  return k;
}
const realKill = process.kill;
afterEach(() => {
  process.kill = realKill;
  vi.restoreAllMocks();
});

describe('terminateChild windows bound-date doKill path', () => {
  it('probe match then PowerShell killer exit 0 + ESRCH resolves true', async () => {
    const c = fakeChild();
    const probe = emitter(0, '2026-01-01T00:00:00.000Z');
    const killer = emitter(0);
    const spawnFn = vi
      .fn()
      .mockImplementationOnce(() => probe)
      .mockImplementationOnce(() => killer) as never;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      const e = new Error('no') as NodeJS.ErrnoException;
      e.code = 'ESRCH';
      throw e;
    }) as any);
    await expect(terminateChild(c, spawnFn, true, '2026-01-01T00:00:00.000Z')).resolves.toBe(true);
  });
  it('probe match then killer error resolves false', async () => {
    const c = fakeChild();
    const probe = emitter(0, '2026-01-01T00:00:00.000Z');
    const killer = new EventEmitter() as any;
    setTimeout(() => killer.emit('error', new Error('x')), 10);
    const spawnFn = vi
      .fn()
      .mockImplementationOnce(() => probe)
      .mockImplementationOnce(() => killer) as never;
    await expect(terminateChild(c, spawnFn, true, '2026-01-01T00:00:00.000Z')).resolves.toBe(false);
  });
  it('probe unexpected exit code resolves false', async () => {
    const c = fakeChild();
    await expect(
      terminateChild(c, vi.fn(() => emitter(1)) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(false);
  });
  it('taskkill exit 0 but root still alive resolves false (poll deadline)', async () => {
    const c = fakeChild();
    vi.spyOn(process, 'kill').mockImplementation((() => true) as any);
    await expect(terminateChild(c, vi.fn(() => emitter(0)) as never, true)).resolves.toBe(false);
  });
  it('non-windows without pid kills directly', async () => {
    const c = fakeChild();
    (c as any).pid = undefined;
    await expect(terminateChild(c, vi.fn() as never, false)).resolves.toBe(true);
    expect(c.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('spawnStdioTransport branch gaps', () => {
  it('drops an oversized complete line and keeps subsequent frames', () => {
    const child = fakeChild();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never, 8, {});
    const frames: string[] = [];
    let losses = 0;
    t.onFrame((l) => frames.push(l));
    t.onFrameLoss?.(() => losses++);
    (child as any).stdout.emit('data', Buffer.from('0123456789\n{"ok":1}\n'));
    expect(losses).toBe(1);
    expect(frames).toEqual(['{"ok":1}']);
    child.killed = true;
    t.close();
  });
  it('discards unterminated oversized remainder without newline across chunks', () => {
    const child = fakeChild();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never, 8, {});
    const frames: string[] = [];
    let losses = 0;
    t.onFrame((l) => frames.push(l));
    t.onFrameLoss?.(() => losses++);
    (child as any).stdout.emit('data', Buffer.from('123456789')); // unterminated >8 -> discard mode
    (child as any).stdout.emit('data', Buffer.from('abc')); // still discarding, no newline
    expect(frames).toEqual([]);
    expect(losses).toBeGreaterThan(0);
    (child as any).stdout.emit('data', Buffer.from('\n{"a":1}\n'));
    expect(frames).toEqual(['{"a":1}']);
    child.killed = true;
    t.close();
  });
  it('fires options.onFrameLoss as well as registered handlers', () => {
    const child = fakeChild();
    const viaOption = vi.fn();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never, 4, {
      onFrameLoss: viaOption,
    });
    const viaHandler = vi.fn();
    t.onFrameLoss?.(viaHandler);
    (child as any).stdout.emit('data', Buffer.from('12345\n'));
    expect(viaOption).toHaveBeenCalled();
    expect(viaHandler).toHaveBeenCalled();
    child.killed = true;
    t.close();
  });
  it('uses default READ_ONLY overrides when configOverrides omitted', () => {
    const child = fakeChild();
    const spawnFn = vi.fn(() => child) as unknown as never;
    const t = spawnStdioTransport('/fake/codex', spawnFn);
    const args = (spawnFn as any).mock.calls[0][1] as string[];
    expect(args).toContain('features.shell_tool=false');
    expect(args).toContain('stdio://');
    child.killed = true;
    t.close();
  });
  it('close() binds expected root creation date and whenClosed tracks it', async () => {
    const child = fakeChild();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never);
    t.setExpectedRootCreationDate!('2026-01-01T00:00:00.000Z');
    child.killed = true;
    t.close();
    await expect(t.whenClosed!()).resolves.toBe(true);
  });
});
