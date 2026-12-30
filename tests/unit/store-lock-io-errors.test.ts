import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

// In-memory fs where exclusive writes fail with a non-contention error
// (EACCES) to prove such errors propagate instead of being treated as
// a contended lock.
const path = join(tmpdir(), randomUUID());
const files = new Map<string, string>();
vi.mock('node:fs', () => ({
  writeFileSync: (path: string, data: string, options?: { flag?: string }) => {
    if (options?.flag === 'wx' && files.has(path)) {
      const e = new Error('EEXIST') as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
    if (options?.flag === 'wx' && path.endsWith('.lock')) {
      const e = new Error('EACCES') as NodeJS.ErrnoException;
      e.code = 'EACCES';
      throw e;
    }
    files.set(path, data);
  },
  readFileSync: (path: string) => {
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
    if (dest.endsWith('.lock') || dest.includes('.lock.claim')) {
      const e = new Error('EACCES') as NodeJS.ErrnoException;
      e.code = 'EACCES';
      throw e;
    }
    files.set(dest, files.get(src) ?? '');
  },
  renameSync: (src: string, dest: string) => {
    if (!files.has(src)) {
      const e = new Error('ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    }
    files.set(dest, files.get(src)!);
    files.delete(src);
  },
  rmSync: (path: string) => {
    files.delete(path);
  },
  unlinkSync: (path: string) => {
    files.delete(path);
  },
  mkdirSync: () => undefined,
}));

import { withStoreLock } from '../../src/server/store-lock.js';

describe('store-lock non-contention errors', () => {
  it('propagates EACCES from the lock acquisition write', () => {
    files.clear();
    expect(() => withStoreLock(path, () => 'x')).toThrow(/EACCES/);
  });

  it('propagates EACCES from the reclaim claim write', () => {
    files.clear();
    // Pre-existing lock with a dead owner: acquisition contends, the
    // reclaim claim write then fails with a non-contention error.
    files.set(path + '.lock', JSON.stringify({ pid: 99999999, token: 'stale' }));
    expect(() => withStoreLock(path, () => 'x')).toThrow(/EACCES/);
  });
});
