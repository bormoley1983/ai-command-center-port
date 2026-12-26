import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { terminateChild } from '../../src/server/provider/cli/codex-transport.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

type Fake = ChildProcessWithoutNullStreams & {
  pid: number;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
};
function fakeChild(pid = 4242): Fake {
  const child = new EventEmitter() as unknown as Fake;
  child.pid = pid;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  }) as never;
  (child as never as { stdout: unknown }).stdout = new EventEmitter();
  (child as never as { stderr: unknown }).stderr = new EventEmitter();
  return child;
}
function hanging(): EventEmitter & { stdout: EventEmitter } {
  const k = new EventEmitter() as EventEmitter & { stdout: EventEmitter };
  k.stdout = new EventEmitter();
  return k;
}
const realKill = process.kill;
afterEach(() => {
  process.kill = realKill;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('terminateChild fake-timer fallbacks', () => {
  it('taskkill never exits: 5s fallback signals group (killed=false) and resolves false', async () => {
    vi.useFakeTimers();
    const c = fakeChild();
    const killer = hanging();
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        return true;
      }
      return true;
    }) as never);
    const p = terminateChild(c, vi.fn(() => killer) as never, true);
    vi.advanceTimersByTime(5000);
    await expect(p).resolves.toBe(false);
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
  });
  it('taskkill exit with child already killed: no group signal, ESRCH poll resolves true', async () => {
    vi.useFakeTimers();
    const c = fakeChild();
    const killer = hanging();
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid < 0) {
        throw Object.assign(new Error('no group'), { code: 'ESRCH' });
      }
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }) as never);
    const p = terminateChild(c, vi.fn(() => killer) as never, true);
    c.killed = true;
    killer.emit('exit', 0);
    await expect(p).resolves.toBe(true);
    expect(c.kill).not.toHaveBeenCalled();
  });
  it('CIM probe never exits: 3s deadline resolves false; late probe exit is ignored', async () => {
    vi.useFakeTimers();
    const c = fakeChild();
    const probe = hanging();
    vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
    const p = terminateChild(c, vi.fn(() => probe) as never, true, '2026-01-01T00:00:00.000Z');
    vi.advanceTimersByTime(3000);
    await expect(p).resolves.toBe(false);
    probe.stdout.emit('data', Buffer.from('2026-01-01T00:00:00.000Z'));
    probe.emit('exit', 0);
    await expect(p).resolves.toBe(false);
  });
});
