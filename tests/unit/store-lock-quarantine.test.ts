import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({
  detachAndThrow: false,
  quarantineReadFailNext: false,
  tamperQuarantine: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: ((oldPath: string, newPath: string) => {
      if (fsState.detachAndThrow && !newPath.includes('.quarantine-')) {
        fsState.detachAndThrow = false;
        // Another contender detaches the lock first; our rename sees it gone.
        actual.renameSync(oldPath, `${oldPath}.thief`);
        const e = new Error('gone') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      }
      actual.renameSync(oldPath, newPath);
      if (fsState.tamperQuarantine && newPath.includes('.quarantine-')) {
        fsState.tamperQuarantine = false;
        // Detached record no longer matches what we observed, and a
        // successor recreates the canonical lock meanwhile.
        actual.writeFileSync(
          newPath,
          JSON.stringify({ pid: 999999, at: Date.now(), token: 'other' }),
        );
        actual.writeFileSync(
          oldPath,
          JSON.stringify({ pid: process.pid, at: Date.now(), token: 'succ' }),
        );
      }
    }) as typeof actual.renameSync,
    readFileSync: ((path: string, ...rest: unknown[]) => {
      if (fsState.quarantineReadFailNext && String(path).includes('.quarantine-')) {
        fsState.quarantineReadFailNext = false;
        const e = new Error('EISDIR') as NodeJS.ErrnoException;
        e.code = 'EISDIR';
        throw e;
      }
      return (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readFileSync,
  };
});

import { withStoreLock } from '../../src/server/store-lock.js';

function deadLock(dir: string) {
  const p = join(dir, 's.json');
  writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
  return p;
}

describe('store-lock quarantine recovery branches', () => {
  beforeEach(() => {
    fsState.detachAndThrow = false;
    fsState.quarantineReadFailNext = false;
    fsState.tamperQuarantine = false;
  });

  it('a rename failure (lock already detached by another contender) retries and acquires', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lkq-'));
    const p = deadLock(dir);
    fsState.detachAndThrow = true;
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });

  it('an unreadable detached record is restored when the canonical path is free', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lkq-'));
    const p = deadLock(dir);
    fsState.quarantineReadFailNext = true;
    // Detach succeeds, quarantine read fails → restore, then retry reclaims.
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });

  it('a mismatched detach with a successor lock present never restores over the successor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lkq-'));
    const p = deadLock(dir);
    fsState.tamperQuarantine = true;
    expect(() => withStoreLock(p, () => 'ok')).toThrow();
    expect(JSON.parse(readFileSync(`${p}.lock`, 'utf8')).token).toBe('succ');
  });
});
