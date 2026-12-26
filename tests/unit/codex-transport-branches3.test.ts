import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { terminateChild } from '../../src/server/provider/cli/codex-transport.js';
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
function emitter(exitCode: number | null, stdoutText = '', times = 1) {
  const k = new EventEmitter() as any;
  k.stdout = new EventEmitter();
  queueMicrotask(() => {
    for (let i = 0; i < times; i++) {
      if (stdoutText) {
        k.stdout.emit('data', Buffer.from(stdoutText));
      }
      k.emit('exit', exitCode);
    }
  });
  return k;
}
const realKill = process.kill;
afterEach(() => {
  process.kill = realKill;
  vi.restoreAllMocks();
});
const esrch = () => {
  const e = new Error('no') as NodeJS.ErrnoException;
  e.code = 'ESRCH';
  throw e;
};

describe('terminateChild verify-poll retry branches', () => {
  it('PowerShell killer exit 2: alive poll retries then ESRCH resolves true', async () => {
    const c = fakeChild();
    const probe = emitter(0, '2026-01-01T00:00:00.000Z');
    const killer = emitter(2);
    let calls = 0;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      if (++calls === 1) {
        return true;
      }
      esrch();
      return true;
    }) as any);
    await expect(
      terminateChild(
        c,
        vi
          .fn()
          .mockImplementationOnce(() => probe)
          .mockImplementationOnce(() => killer) as never,
        true,
        '2026-01-01T00:00:00.000Z',
      ),
    ).resolves.toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
  it('PowerShell killer exit 0: EPERM poll retries then ESRCH resolves true', async () => {
    const c = fakeChild();
    const probe = emitter(0, '2026-01-01T00:00:00.000Z');
    const killer = emitter(0);
    let calls = 0;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      if (++calls === 1) {
        const e = new Error('perm') as NodeJS.ErrnoException;
        e.code = 'EPERM';
        throw e;
      }
      esrch();
      return true;
    }) as any);
    await expect(
      terminateChild(
        c,
        vi
          .fn()
          .mockImplementationOnce(() => probe)
          .mockImplementationOnce(() => killer) as never,
        true,
        '2026-01-01T00:00:00.000Z',
      ),
    ).resolves.toBe(true);
  });
  it('PowerShell killer exit 0: always-alive poll expires after deadline and resolves false', async () => {
    const c = fakeChild();
    const probe = emitter(0, '2026-01-01T00:00:00.000Z');
    const killer = emitter(0);
    vi.spyOn(process, 'kill').mockImplementation((() => true) as any);
    await expect(
      terminateChild(
        c,
        vi
          .fn()
          .mockImplementationOnce(() => probe)
          .mockImplementationOnce(() => killer) as never,
        true,
        '2026-01-01T00:00:00.000Z',
      ),
    ).resolves.toBe(false);
  }, 5000);
  it('probe exit 2: verifyGone retries (non-ESRCH) then ESRCH resolves true', async () => {
    const c = fakeChild();
    let calls = 0;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      if (++calls === 1) {
        return true;
      }
      esrch();
      return true;
    }) as any);
    await expect(
      terminateChild(c, vi.fn(() => emitter(2)) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
  it('probe exit 2 emitted twice: second verifyGone sees done and finishes', async () => {
    const c = fakeChild();
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      esrch();
      return true;
    }) as any);
    await expect(
      terminateChild(c, vi.fn(() => emitter(2, '', 2)) as never, true, '2026-01-01T00:00:00.000Z'),
    ).resolves.toBe(true);
  });
  it('taskkill exit 0 with un-killed child: group kill fallback, alive poll retries then ESRCH', async () => {
    const c = fakeChild();
    let pollCalls = 0;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        const e = new Error('no group') as NodeJS.ErrnoException;
        e.code = 'ESRCH';
        throw e;
      }
      if (++pollCalls === 1) {
        return true;
      }
      esrch();
      return true;
    }) as any);
    await expect(terminateChild(c, vi.fn(() => emitter(0)) as never, true)).resolves.toBe(true);
    expect(c.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('taskkill exit 0 but root always alive resolves false after poll deadline', async () => {
    const c = fakeChild();
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      return true;
    }) as any);
    await expect(terminateChild(c, vi.fn(() => emitter(0)) as never, true)).resolves.toBe(false);
  }, 5000);
});
