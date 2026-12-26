/**
 * Branch coverage for src/server/workspace/identity-probe.ts that real
 * files cannot reach on any single platform: POSIX fstat failure,
 * fstat/lstat identity mismatch and probe throw (via a fake libc), the
 * Windows probe paths (via a fake kernel32 + platform spoofing — Node
 * exposes process.platform as configurable), and WindowsHandleIdentity
 * success / failure / reparse / close paths.
 * Test-only: no production code is changed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lstatSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probeIdentityBoundPrimitive,
  probePlatformApplyBackend,
  WindowsHandleIdentity,
} from '../../../src/server/workspace/identity-probe.js';

const state = vi.hoisted(() => ({
  loadError: null as Error | null,
  posixOpenatFd: 7,
  posixFstatRc: 0,
  posixDev: -1, // -1: derive from real lstat of the probed path (set by openat)
  posixIno: -1,
  lastPath: '',
  k32CreateOk: true,
  k32InfoOk: true,
  k32Reparse: false,
  k32Dev: 42,
  k32Ino: 12345678901234,
  k32Nlink: 3,
  closeHandleCalls: 0,
}));

// createRequire bypasses Vitest's module mocking for 'koffi', so mock
// node:module's createRequire itself and hand back the fake koffi.
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: () => () => fakeKoffi,
  };
});

const fakeKoffi = (() => {
  const libc: any = {
    func: (sig: string) => {
      if (sig.startsWith('int openat')) {
        return (_dirfd: number, path: string, _flags: number, _mode: number) => {
          state.lastPath = path;
          return state.posixOpenatFd;
        };
      }
      if (sig.startsWith('int fstat')) {
        return (_fd: number, buf: Buffer) => {
          if (state.posixFstatRc !== 0) {
            return state.posixFstatRc;
          }
          const st = lstatSync(state.lastPath);
          buf.writeBigUInt64LE(BigInt(state.posixDev < 0 ? st.dev : state.posixDev), 0);
          buf.writeBigUInt64LE(BigInt(state.posixIno < 0 ? st.ino : state.posixIno), 8);
          return 0;
        };
      }
      if (sig.startsWith('int close')) {
        return () => 0;
      }
      throw new Error('unexpected libc sig ' + sig);
    },
  };
  const kernel32: any = {
    func: (sig: string) => {
      if (sig.startsWith('void* __stdcall CreateFileW')) {
        return () => (state.k32CreateOk ? 99 : 0);
      }
      if (sig.startsWith('int __stdcall GetFileInformationByHandle')) {
        return (_h: number, buf: Buffer) => {
          if (!state.k32InfoOk) {
            return 0;
          }
          buf.writeUInt32LE(state.k32Reparse ? 0x400 : 0, 0);
          buf.writeUInt32LE(state.k32Dev, 28);
          buf.writeUInt32LE(state.k32Nlink, 40);
          buf.writeUInt32LE(Math.floor(state.k32Ino / 2 ** 32), 44);
          buf.writeUInt32LE(state.k32Ino >>> 0, 48);
          return 1;
        };
      }
      if (sig.startsWith('int __stdcall CloseHandle')) {
        return () => {
          state.closeHandleCalls++;
          return 1;
        };
      }
      throw new Error('unexpected kernel32 sig ' + sig);
    },
  };
  return {
    load: (name: string) => {
      if (state.loadError) {
        throw state.loadError;
      }
      if (name === 'libc.so.6') {
        return libc;
      }
      if (name === 'kernel32.dll') {
        return kernel32;
      }
      throw new Error('unknown library ' + name);
    },
  };
})();

const origPlatform = process.platform;
function setPlatform(p: string) {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}
afterEach(() => {
  setPlatform(origPlatform);
  state.loadError = null;
  state.posixOpenatFd = 7;
  state.posixFstatRc = 0;
  state.posixDev = -1;
  state.posixIno = -1;
  state.k32CreateOk = true;
  state.k32InfoOk = true;
  state.k32Reparse = false;
  state.k32Dev = 42;
  state.k32Ino = 12345678901234;
  state.k32Nlink = 3;
  state.closeHandleCalls = 0;
});
const tmpDir = () => mkdtempSync(join(tmpdir(), 'identity-probe-mocked-'));

describe.skipIf(process.platform === 'win32')(
  'identity-probe POSIX branch coverage (fake libc)',
  () => {
    it('reports available when fstat identity matches lstat', () => {
      expect(probePlatformApplyBackend(tmpDir())).toMatchObject({ available: true });
    });
    it('refuses when openat returns a negative fd', () => {
      state.posixOpenatFd = -1;
      expect(probePlatformApplyBackend(tmpDir())).toMatchObject({
        available: false,
        reason: 'openat directory failed',
      });
    });
    it('refuses when fstat fails', () => {
      state.posixFstatRc = -1;
      expect(probePlatformApplyBackend(tmpDir())).toMatchObject({
        available: false,
        reason: 'fstat on dirfd failed',
      });
    });
    it('refuses when fstat identity differs from lstat (dev)', () => {
      const dir = tmpDir();
      state.posixDev = Number(lstatSync(dir).dev) + 1;
      expect(probePlatformApplyBackend(dir)).toMatchObject({
        available: false,
        reason: 'fstat identity differs from lstat',
      });
    });
    it('refuses when fstat identity differs from lstat (ino)', () => {
      const dir = tmpDir();
      state.posixIno = Number(lstatSync(dir).ino) + 1;
      expect(probePlatformApplyBackend(dir)).toMatchObject({
        available: false,
        reason: 'fstat identity differs from lstat',
      });
    });
    it('fails closed when koffi/libc load throws', () => {
      state.loadError = new Error('no libc');
      const r = probePlatformApplyBackend(tmpDir());
      expect(r).toMatchObject({ available: false });
      expect(r.reason).toContain('POSIX probe failed: no libc');
    });
  },
);

describe('identity-probe WindowsHandleIdentity (fake kernel32)', () => {
  it('returns handle identity and closes handles', () => {
    const hi = new WindowsHandleIdentity(
      {
        load: (n: string) => {
          if (n !== 'kernel32.dll') {
            throw new Error('bad lib');
          }
          return {
            func: (s: string) => {
              if (s.startsWith('void*')) {
                return () => 99;
              }
              if (s.startsWith('int __stdcall Get')) {
                return (_h: number, buf: Buffer) => {
                  buf.writeUInt32LE(0, 0);
                  buf.writeUInt32LE(42, 28);
                  buf.writeUInt32LE(3, 40);
                  buf.writeUInt32LE(Math.floor(12345678901234 / 2 ** 32), 44);
                  buf.writeUInt32LE(12345678901234 >>> 0, 48);
                  return 1;
                };
              }
              if (s.startsWith('int __stdcall Close')) {
                return () => 1;
              }
              throw new Error('unexpected ' + s);
            },
          };
        },
      },
      tmpDir(),
    );
    expect(hi.id).toBe('windows-handle-identity');
    expect(hi.openAndVerify(tmpDir())).toEqual({ dev: 42, ino: 12345678901234, nlink: 3 });
    hi.close();
    hi.close(); // second close is a no-op on an empty handle list
  });
  it('throws when CreateFileW fails, GetFileInformationByHandle fails, and on reparse points', () => {
    const mk = () =>
      new WindowsHandleIdentity(
        {
          load: () => ({
            func: (s: string) => {
              if (s.startsWith('void*')) {
                return () => (state.k32CreateOk ? 99 : 0);
              }
              if (s.startsWith('int __stdcall Get')) {
                return (_h: number, buf: Buffer) =>
                  state.k32InfoOk
                    ? (buf.writeUInt32LE(state.k32Reparse ? 0x400 : 0, 0),
                      buf.writeUInt32LE(42, 28),
                      buf.writeUInt32LE(3, 40),
                      buf.writeUInt32LE(0, 44),
                      buf.writeUInt32LE(7, 48),
                      1)
                    : 0;
              }
              if (s.startsWith('int __stdcall Close')) {
                return () => 1;
              }
              throw new Error('unexpected ' + s);
            },
          }),
        },
        tmpDir(),
      );
    state.k32CreateOk = false;
    expect(() => mk().openAndVerify(tmpDir())).toThrow(/CreateFileW failed/);
    state.k32CreateOk = true;
    state.k32InfoOk = false;
    expect(() => mk().openAndVerify(tmpDir())).toThrow(/GetFileInformationByHandle failed/);
    state.k32InfoOk = true;
    state.k32Reparse = true;
    expect(() => mk().openAndVerify(tmpDir())).toThrow(/reparse/);
  });
});

describe('identity-probe probeWindows (platform spoof + fake koffi)', () => {
  it('reports available when handle identity matches lstat', () => {
    setPlatform('win32');
    const dir = tmpDir();
    const st = lstatSync(dir);
    state.k32Dev = st.dev;
    state.k32Ino = st.ino;
    state.k32Nlink = st.nlink;
    const r = probePlatformApplyBackend(dir);
    expect(r).toMatchObject({
      platform: 'win32',
      available: true,
      handleIdentity: { dev: st.dev, ino: st.ino, nlink: st.nlink },
    });
  });
  it('reports unavailable when handle identity differs from lstat', () => {
    setPlatform('win32');
    state.k32Dev = Number(lstatSync(tmpDir()).dev) + 1;
    expect(probePlatformApplyBackend(tmpDir())).toMatchObject({
      platform: 'win32',
      available: false,
    });
  });
  it('fails closed when koffi load throws, and via probeIdentityBoundPrimitive', () => {
    setPlatform('win32');
    state.loadError = new Error('no koffi');
    // require('koffi') itself succeeds under the mock; the load() throw
    // lands in the inner try, so the reason is the handle-probe failure.
    expect(probePlatformApplyBackend(tmpDir())).toMatchObject({
      platform: 'win32',
      available: false,
      reason: expect.stringContaining('Windows handle probe failed: no koffi'),
    });
    expect(probeIdentityBoundPrimitive(tmpDir())).toMatchObject({
      platform: 'win32',
      available: false,
    });
  });
  it('fails closed when the Windows handle probe throws', () => {
    setPlatform('win32');
    state.k32CreateOk = false;
    expect(probePlatformApplyBackend(tmpDir())).toMatchObject({
      platform: 'win32',
      available: false,
      reason: expect.stringContaining('Windows handle probe failed'),
    });
  });
});
