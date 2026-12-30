import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const state = { failNextLockRead: false, failNextClaimRead: false };
vi.mock('node:fs', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...real,
    readFileSync: (p: Parameters<typeof real.readFileSync>[0], ...args: unknown[]) => {
      if (
        state.failNextClaimRead &&
        String(p).includes('.claim') &&
        !String(p).includes('quarantine')
      ) {
        state.failNextClaimRead = false;
        const e = new Error('ENOENT: injected claim') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      }
      if (state.failNextLockRead && String(p).endsWith('.lock') && !String(p).includes('.claim')) {
        state.failNextLockRead = false;
        const e = new Error('ENOENT: injected') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...args);
    },
  };
});
import { StoreLockedError, withStoreLock } from '../../src/server/store-lock.js';

describe('store-lock injected ENOENT on lock read', () => {
  it('treats a vanished lock read as absent and recovers via reclaim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk12-io-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    state.failNextLockRead = true;
    expect(withStoreLock(p, () => 'recovered')).toBe('recovered');
  });
});

describe('store-lock injected ENOENT on claim read', () => {
  it('treats a vanished claim read as absent and stays locked while the claim owner is live', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk12-io-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    writeFileSync(
      `${p}.lock.claim`,
      JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live' }),
    );
    state.failNextClaimRead = true;
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
  });
});
