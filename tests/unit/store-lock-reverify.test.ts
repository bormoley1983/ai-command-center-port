import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

// In-memory fs: the lock record changes between the ownership observation
// and the re-verify, so the contender must not remove the replacement.
const path = join(tmpdir(), randomUUID());
const files = new Map<string, string>();
let lockReads = 0;
vi.mock('node:fs', () => ({
  openSync: (path: string, flags?: string) => {
    if (flags === 'wx' && files.has(path)) {
      const e = new Error('EEXIST') as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
    files.set(path, '');
    return 1;
  },
  writeFileSync: (path: string, data: string, options?: { flag?: string }) => {
    if (options?.flag === 'wx' && files.has(path)) {
      const e = new Error('EEXIST') as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
    files.set(path, data);
  },
  closeSync: () => undefined,
  readFileSync: (path: string) => {
    if (path.endsWith('.lock') && !path.includes('.claim')) {
      lockReads += 1;
      // First read: stale dead owner. Second read (re-verify): live owner.
      return lockReads === 1
        ? JSON.stringify({ pid: 99999999, at: 1, token: 'stale' })
        : JSON.stringify({ pid: process.pid, at: 2, token: 'live' });
    }
    const v = files.get(path);
    if (v === undefined) {
      const e = new Error('ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    }
    return v;
  },
  statSync: () => ({ mtimeMs: Date.now() - 120000 }),
  linkSync: (src: string, dest: string) => {
    if (files.has(dest)) {
      const e = new Error('EEXIST') as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
    files.set(dest, files.get(src) ?? '');
  },
  rmSync: (path: string) => {
    files.delete(path);
  },
  unlinkSync: (path: string) => {
    files.delete(path);
  },
  mkdirSync: () => undefined,
}));

import { withStoreLock, StoreLockedError } from '../../src/server/store-lock.js';

describe('store-lock re-verify', () => {
  it('does not remove a replacement lock when the record changed', () => {
    files.clear();
    lockReads = 0;
    files.set(path + '.lock', '');
    // First attempt: observes stale, wins claim, re-verify sees live
    // record -> keeps the lock, retries -> locked by live owner.
    expect(() => withStoreLock(path, () => 'x')).toThrow(StoreLockedError);
  });
});
