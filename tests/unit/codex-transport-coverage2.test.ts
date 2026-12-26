import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  spawnStdioTransport,
  terminateChild,
  killProcessGroup,
  isolatedChildEnv,
  READ_ONLY_CONFIG_OVERRIDES,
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
function killerEmitter(exitCode: number | null, stdoutText = '') {
  const k = new EventEmitter() as any;
  k.stdout = new EventEmitter();
  if (stdoutText) {
    k.stdout.emit('data', Buffer.from(stdoutText));
  }
  queueMicrotask(() => k.emit('exit', exitCode));
  return k;
}
const realKill = process.kill;
afterEach(() => {
  process.kill = realKill;
  vi.restoreAllMocks();
});

describe('terminateChild non-windows / misc', () => {
  it('returns true immediately when already killed', async () => {
    const c = fakeChild();
    c.killed = true;
    await expect(terminateChild(c, vi.fn() as never, true)).resolves.toBe(true);
  });
  it('non-windows signals process group (fallback to direct kill on failure)', async () => {
    const c = fakeChild();
    const spawnFn = vi.fn() as never;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        throw new Error('no group');
      }
      return true;
    }) as any);
    await expect(terminateChild(c, spawnFn, false)).resolves.toBe(true);
    expect(c.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('windows without pid kills directly', async () => {
    const c = fakeChild();
    (c as any).pid = undefined;
    await expect(terminateChild(c, vi.fn() as never, true)).resolves.toBe(true);
    expect(c.kill).toHaveBeenCalled();
  });
  it('killProcessGroup falls back on throw', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('x');
    });
    const fb = vi.fn();
    killProcessGroup(99, fb);
    expect(fb).toHaveBeenCalled();
    vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    const fb2 = vi.fn();
    killProcessGroup(99, fb2);
    expect(fb2).not.toHaveBeenCalled();
  });
});

describe('terminateChild windows taskkill path', () => {
  it('taskkill exit 0 then ESRCH verifies success', async () => {
    const c = fakeChild();
    const killer = killerEmitter(0);
    const spawnFn = vi.fn(() => killer) as never;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, _sig?: string) => {
      if (pid < 0) {
        return true;
      }
      const e = new Error('no') as NodeJS.ErrnoException;
      e.code = 'ESRCH';
      throw e;
    }) as any);
    await expect(terminateChild(c, spawnFn, true)).resolves.toBe(true);
  });
  it('taskkill error event resolves false', async () => {
    const c = fakeChild();
    const killer = new EventEmitter() as any;
    queueMicrotask(() => killer.emit('error', new Error('spawn fail')));
    await expect(terminateChild(c, vi.fn(() => killer) as never, true)).resolves.toBe(false);
  });
  it('taskkill non-zero exit still confirms only on ESRCH (live root -> false)', async () => {
    const c = fakeChild();
    vi.spyOn(process, 'kill').mockImplementation((() => true) as any); // root still alive
    await expect(terminateChild(c, vi.fn(() => killerEmitter(1)) as never, true)).resolves.toBe(
      false,
    );
  });
  it('throwing spawnFn catches and resolves false', async () => {
    const c = fakeChild();
    await expect(
      terminateChild(
        c,
        vi.fn(() => {
          throw new Error('boom');
        }) as never,
        true,
      ),
    ).resolves.toBe(false);
  });
});

describe('terminateChild windows bound-creation-date probe', () => {
  it('probe mismatch (code 0, different date) resolves false without kill', async () => {
    const c = fakeChild();
    const probe = killerEmitter(0, '2020-01-01T00:00:00.000Z');
    await expect(
      terminateChild(c, vi.fn(() => probe) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(false);
  });
  it('probe code 2 and ESRCH resolves true', async () => {
    const c = fakeChild();
    const probe = killerEmitter(2);
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      const e = new Error('no') as NodeJS.ErrnoException;
      e.code = 'ESRCH';
      throw e;
    }) as any);
    await expect(
      terminateChild(c, vi.fn(() => probe) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(true);
  });
  it('probe error resolves false', async () => {
    const c = fakeChild();
    const probe = new EventEmitter() as any;
    queueMicrotask(() => probe.emit('error', new Error('x')));
    await expect(
      terminateChild(c, vi.fn(() => probe) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(false);
  });
});

describe('spawnStdioTransport extra branches', () => {
  it('uses codexHome env and configOverrides, reports pid, closeStdin/whenClosed', async () => {
    const child = fakeChild(777);
    const spawnFn = vi.fn(() => child) as unknown as never;
    const t = spawnStdioTransport('/bin/codex', spawnFn, 1024, {
      codexHome: '/home/x',
      binaryPath: '/bin/codex',
      configOverrides: ['-c', 'x=1'],
    });
    const call = (spawnFn as any).mock.calls[0];
    expect(call[0]).toBe('/bin/codex');
    expect(call[1]).toContain('x=1');
    expect(call[2].env.CODEX_HOME).toBe('/home/x');
    expect(call[2].env.CODEX_CLI_PATH).toBe('/bin/codex');
    expect(t.pid).toBe(777);
    t.closeStdin();
    expect((child as any).stdin.end).toHaveBeenCalled();
    await expect(t.whenClosed!()).resolves.toBe(true);
    t.setExpectedRootCreationDate!('2026-01-01'); // stored for close()
    child.killed = true;
    t.close();
    await expect(t.whenClosed!()).resolves.toBe(true);
  });
  it('oversized unterminated line discards through its newline across chunks', () => {
    const child = fakeChild();
    const spawnFn = vi.fn(() => child) as unknown as never;
    const t = spawnStdioTransport('/fake/codex', spawnFn, 8, {});
    const frames: string[] = [];
    let losses = 0;
    t.onFrame((l) => frames.push(l));
    t.onFrameLoss?.(() => losses++);
    (child as any).stdout.emit('data', Buffer.from('0123456789ABC')); // >8 unterminated
    expect(losses).toBeGreaterThan(0);
    (child as any).stdout.emit('data', Buffer.from('DEF\n{"ok":1}\n')); // newline ends discard; next frame kept
    expect(frames).toEqual(['{"ok":1}']);
    child.killed = true;
    t.close();
  });
  it('error event fires exit once (close after error does not refire)', () => {
    const child = fakeChild();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never);
    const exits: (number | null)[] = [];
    t.onExit((c) => exits.push(c));
    child.emit('error', new Error('x'));
    child.emit('close', 1);
    expect(exits).toEqual([null]);
    child.killed = true;
    t.close();
  });
  it('empty lines do not fire frame loss', () => {
    const child = fakeChild();
    const t = spawnStdioTransport('/fake/codex', vi.fn(() => child) as unknown as never, 16);
    let losses = 0;
    t.onFrameLoss?.(() => losses++);
    (child as any).stdout.emit('data', Buffer.from('\n\n{"a":1}\n'));
    expect(losses).toBe(0);
    child.killed = true;
    t.close();
  });
  it('isolatedChildEnv filters to allowlist and READ_ONLY overrides shape', () => {
    expect(isolatedChildEnv({ PATH: 'p', SECRET_TOKEN: 'x', HOME: 'h' })).toEqual({
      PATH: 'p',
      HOME: 'h',
    });
    expect(READ_ONLY_CONFIG_OVERRIDES).toContain('features.shell_tool=false');
  });
});
