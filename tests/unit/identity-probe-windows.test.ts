import { describe, expect, it } from 'vitest';
import { WindowsHandleIdentity } from '../../src/server/workspace/identity-probe.js';

/** Fake koffi whose kernel32 funcs record calls and behave per script. */
function fakeKoffi(script: {
  createFile?: unknown;
  getInfo?: number;
  attributes?: number;
  throwOnClose?: boolean;
}): any {
  const make = (name: string): ((...args: unknown[]) => unknown) => {
    return (...args: unknown[]): unknown => {
      if (name.includes('CreateFileW')) {
        return script.createFile === undefined ? 0x1234n : script.createFile;
      }
      if (name.includes('GetFileInformationByHandle')) {
        const buf = args[1] as Buffer;
        if (script.getInfo !== undefined && script.getInfo !== 1) {
          return script.getInfo;
        }
        buf.writeUInt32LE(script.attributes ?? 0, 0);
        buf.writeUInt32LE(0x11223344, 28); // volumeSerial
        buf.writeUInt32LE(2, 40); // numberOfLinks
        buf.writeUInt32LE(1, 44); // fileIndexHigh
        buf.writeUInt32LE(7, 48); // fileIndexLow
        return 1;
      }
      if (name.includes('CloseHandle')) {
        if (script.throwOnClose) {
          throw new Error('close boom');
        }
        return 1;
      }
      return 0;
    };
  };
  return {
    load: (_lib: string) => ({ func: (sig: string) => make(sig) }),
  };
}

describe('WindowsHandleIdentity with fake koffi', () => {
  it('returns handle identity decoded from BY_HANDLE_FILE_INFORMATION', () => {
    const probe = new WindowsHandleIdentity(fakeKoffi({}), 'C:\\probe');
    const id = probe.openAndVerify('C:\\probe');
    expect(id).toEqual({ dev: 0x11223344, ino: 4294967303, nlink: 2 });
    expect(probe.id).toBe('windows-handle-identity');
    expect(() => probe.close()).not.toThrow();
  });

  it('throws when CreateFileW fails', () => {
    const probe = new WindowsHandleIdentity(fakeKoffi({ createFile: 0 }), 'C:\\probe');
    expect(() => probe.openAndVerify('C:\\probe')).toThrow(/CreateFileW failed/);
  });

  it('throws when GetFileInformationByHandle fails and closes the handle', () => {
    const probe = new WindowsHandleIdentity(fakeKoffi({ getInfo: 0 }), 'C:\\probe');
    expect(() => probe.openAndVerify('C:\\probe')).toThrow(/GetFileInformationByHandle failed/);
    expect(() => probe.close()).not.toThrow();
  });

  it('refuses reparse points', () => {
    const probe = new WindowsHandleIdentity(fakeKoffi({ attributes: 0x400 }), 'C:\\probe');
    expect(() => probe.openAndVerify('C:\\probe')).toThrow(/refusing reparse point/);
  });

  it('close() is best-effort when CloseHandle throws', () => {
    const probe = new WindowsHandleIdentity(fakeKoffi({ throwOnClose: true }), 'C:\\probe');
    probe.openAndVerify('C:\\probe');
    expect(() => probe.close()).not.toThrow();
    expect(() => probe.close()).not.toThrow();
  });
});
