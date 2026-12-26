import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WindowsApplyBackend } from '../../../src/server/workspace/windows-apply-backend.js';
import type { MutationIdentity } from '../../../src/server/workspace/apply.js';

const digest = (c: string): string => createHash('sha256').update(c).digest('hex');
const idFor = (dev: number, ino: number, nlink: number, d: string | null): MutationIdentity =>
  ({ dev, ino, nlink, digest: d, modeBits: 0o644 }) as MutationIdentity;

/** In-memory koffi fake: files keyed by path, handles keyed by id. */
function makeFakeKoffi(behavior: { fail?: Record<string, boolean>; reparse?: boolean } = {}) {
  const files = new Map<string, { content: Buffer; dev: number; ino: number; nlink: number }>();
  let nextIno = 100;
  let nextHandle = 1;
  const handles = new Map<number, { path: string; ptr: number }>();
  const seed = (path: string, content: string): MutationIdentity => {
    const ino = nextIno++;
    files.set(path, { content: Buffer.from(content), dev: 42, ino, nlink: 1 });
    return idFor(42, ino, 1, digest(content));
  };
  const k32: any = {
    load: () => k32,
    func: (sig: string) => {
      if (sig.startsWith('void* __stdcall CreateFileW')) {
        return (
          _path: string,
          _acc: number,
          _share: number,
          _sec: unknown,
          creation: number,
          _flags: number,
          _tpl: unknown,
        ) => {
          if (behavior.fail?.CreateFileW) {
            return 0;
          }
          const path = _path;
          if (creation === 1 && files.has(path)) {
            return 0;
          } // CREATE_NEW
          if (creation === 3 && !files.has(path)) {
            return 0;
          } // OPEN_EXISTING
          if (!files.has(path)) {
            files.set(path, { content: Buffer.alloc(0), dev: 42, ino: nextIno++, nlink: 1 });
          }
          const h = nextHandle++;
          handles.set(h, { path, ptr: 0 });
          return h;
        };
      }
      if (sig.startsWith('int __stdcall GetFileInformationByHandle')) {
        return (h: number, buf: Buffer) => {
          if (behavior.fail?.GetFileInformationByHandle) {
            return 0;
          }
          const entry = handles.get(h)?.path && files.get(handles.get(h)!.path);
          if (!entry) {
            return 0;
          }
          buf.writeUInt32LE(behavior.reparse ? 0x400 : 0, 0);
          buf.writeUInt32LE(entry.dev, 28);
          buf.writeUInt32LE(entry.nlink, 40);
          buf.writeUInt32LE(Math.floor(entry.ino / 2 ** 32), 44);
          buf.writeUInt32LE(entry.ino >>> 0, 48);
          return 1;
        };
      }
      if (sig.startsWith('int __stdcall CloseHandle')) {
        return () => 1;
      }
      if (sig.startsWith('int __stdcall WriteFile')) {
        return (h: number, data: Buffer, _len: number, written: Buffer, _ov: unknown) => {
          if (behavior.fail?.WriteFile) {
            return 0;
          }
          const hd = handles.get(h)!;
          const f = files.get(hd.path)!;
          const next = Buffer.alloc(Math.max(f.content.length, hd.ptr + data.length));
          f.content.copy(next, 0);
          data.copy(next, hd.ptr);
          f.content = next;
          written.writeUInt32LE(data.length, 0);
          hd.ptr += data.length;
          return 1;
        };
      }
      if (sig.startsWith('int __stdcall ReadFile')) {
        return (h: number, chunk: Buffer, len: number, written: Buffer, _ov: unknown) => {
          if (behavior.fail?.ReadFile) {
            return 0;
          }
          const hd = handles.get(h)!;
          const f = files.get(hd.path)!;
          const n = Math.min(len, Math.max(0, f.content.length - hd.ptr));
          f.content.subarray(hd.ptr, hd.ptr + n).copy(chunk, 0);
          written.writeUInt32LE(n, 0);
          hd.ptr += n;
          return 1;
        };
      }
      if (sig.startsWith('int32 __stdcall SetFilePointer')) {
        return (h: number, off: number, _high: unknown, _method: number) => {
          const hd = handles.get(h)!;
          hd.ptr = off;
          return off;
        };
      }
      if (sig.startsWith('int __stdcall MoveFileExW')) {
        return (from: string, to: string, replace: number) => {
          if (behavior.fail?.MoveFileExW) {
            return 0;
          }
          if (!files.has(from)) {
            return 0;
          }
          if (files.has(to) && replace !== 1) {
            return 0;
          }
          files.set(to, files.get(from)!);
          files.delete(from);
          return 1;
        };
      }
      if (sig.startsWith('int __stdcall SetFileAttributesW')) {
        return () => (behavior.fail?.SetFileAttributes ? 0 : 1);
      }
      throw new Error('unexpected k32 sig ' + sig);
    },
  };
  const ntdll: any = {
    load: () => ntdll,
    func: (sig: string) => {
      if (sig.startsWith('int32 __stdcall NtSetInformationFile')) {
        return (h: number) => {
          if (behavior.fail?.NtSetInformationFile) {
            return 0xc0000001;
          }
          files.delete(handles.get(h)!.path);
          return 0;
        };
      }
      throw new Error('unexpected ntdll sig ' + sig);
    },
  };
  return {
    koffi: { load: (name: string) => (name === 'kernel32.dll' ? k32 : ntdll) },
    files,
    seed,
    behavior,
  };
}

function tmpRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'winbe-')));
}

describe('WindowsApplyBackend with fake koffi', () => {
  it('writeFile creates an absent file and verifies post-image', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    const be = new WindowsApplyBackend(fake.koffi as any);
    be.writeFile({
      rootDir: root,
      relPath: 'sub/new.txt',
      content: Buffer.from('hello'),
      mode: 0o644,
      expectedIdentity: null,
      hooks: {},
    });
    expect(fake.files.get(join(root, 'sub/new.txt'))?.content.toString()).toBe('hello');
  });
  it('writeFile refuses when expected-absent file exists on real fs (lstat)', () => {
    const root = tmpRoot();
    writeFileSync(join(root, 'exists.txt'), 'x');
    const be = new WindowsApplyBackend(makeFakeKoffi().koffi as any);
    expect(() =>
      be.writeFile({
        rootDir: root,
        relPath: 'exists.txt',
        content: Buffer.from('y'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/expected .* to be absent/);
  });
  it('writeFile edits an existing identity-bound file', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    const id = fake.seed(join(root, 'a.txt'), 'old');
    const be = new WindowsApplyBackend(fake.koffi as any);
    be.writeFile({
      rootDir: root,
      relPath: 'a.txt',
      content: Buffer.from('new'),
      mode: 0o444,
      expectedIdentity: id,
      hooks: {},
    });
    expect(fake.files.get(join(root, 'a.txt'))?.content.toString()).toBe('new');
  });
  it('writeFile refuses identity mismatch', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    fake.seed(join(root, 'a.txt'), 'old');
    const be = new WindowsApplyBackend(fake.koffi as any);
    expect(() =>
      be.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: idFor(1, 2, 1, digest('old')),
        hooks: {},
      }),
    ).toThrow(/dev\/ino\/nlink/);
  });
  it('removeFile deletes through handle and re-verifies', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    const id = fake.seed(join(root, 'a.txt'), 'bye');
    new WindowsApplyBackend(fake.koffi as any).removeFile({
      rootDir: root,
      relPath: 'a.txt',
      expectedIdentity: id,
      hooks: {},
    });
    expect(fake.files.has(join(root, 'a.txt'))).toBe(false);
  });
  it('moveFile to absent destination and onto existing destination', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    const src = fake.seed(join(root, 'src.txt'), 'data');
    const dst = fake.seed(join(root, 'dst.txt'), 'old');
    const be = new WindowsApplyBackend(fake.koffi as any);
    be.moveFile({
      rootDir: root,
      fromRelPath: 'src.txt',
      toRelPath: 'moved.txt',
      sourceIdentity: src,
      destIdentity: null,
      hooks: {},
    });
    expect(fake.files.get(join(root, 'moved.txt'))?.content.toString()).toBe('data');
    be.moveFile({
      rootDir: root,
      fromRelPath: 'moved.txt',
      toRelPath: 'dst.txt',
      sourceIdentity: src,
      destIdentity: dst,
      hooks: {},
    });
    expect(fake.files.get(join(root, 'dst.txt'))?.content.toString()).toBe('data');
  });
  it('CreateFileW failure surfaces', () => {
    const be = new WindowsApplyBackend(makeFakeKoffi({ fail: { CreateFileW: true } }).koffi as any);
    expect(() =>
      be.writeFile({
        rootDir: tmpRoot(),
        relPath: 'x.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/CreateFileW failed/);
  });
  it('GetFileInformationByHandle failure and reparse refusal', () => {
    const root = tmpRoot();
    const f1 = makeFakeKoffi({ fail: { GetFileInformationByHandle: true } });
    expect(() =>
      new WindowsApplyBackend(f1.koffi as any).writeFile({
        rootDir: root,
        relPath: 'x.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/GetFileInformationByHandle failed/);
    const root2 = tmpRoot();
    const f2 = makeFakeKoffi({ reparse: true });
    const id = f2.seed(join(root2, 'a.txt'), 'x');
    expect(() =>
      new WindowsApplyBackend(f2.koffi as any).removeFile({
        rootDir: root2,
        relPath: 'a.txt',
        expectedIdentity: id,
        hooks: {},
      }),
    ).toThrow(/reparse/);
  });
  it('ReadFile / WriteFile / MoveFileExW / NtSetInformationFile / SetFileAttributes failures', () => {
    const root = tmpRoot();
    expect(() =>
      new WindowsApplyBackend(makeFakeKoffi({ fail: { WriteFile: true } }).koffi as any).writeFile({
        rootDir: root,
        relPath: 'x.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/WriteFile failed/);
    expect(() =>
      new WindowsApplyBackend(makeFakeKoffi({ fail: { ReadFile: true } }).koffi as any).writeFile({
        rootDir: root,
        relPath: 'x.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/ReadFile failed/);
    expect(() =>
      new WindowsApplyBackend(
        makeFakeKoffi({ fail: { MoveFileExW: true } }).koffi as any,
      ).writeFile({
        rootDir: root,
        relPath: 'x.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/MoveFileExW failed/);
    const f = makeFakeKoffi();
    const id = f.seed(join(root, 'a.txt'), 'x');
    f.behavior.fail = { NtSetInformationFile: true };
    expect(() =>
      new WindowsApplyBackend(f.koffi as any).removeFile({
        rootDir: root,
        relPath: 'a.txt',
        expectedIdentity: id,
        hooks: {},
      }),
    ).toThrow(/NtSetInformationFile failed/);
    const f2 = makeFakeKoffi();
    const id2 = f2.seed(join(root, 'b.txt'), 'x');
    f2.behavior.fail = { SetFileAttributes: true };
    expect(() =>
      new WindowsApplyBackend(f2.koffi as any).writeFile({
        rootDir: root,
        relPath: 'b.txt',
        content: Buffer.from('y'),
        mode: 0o644,
        expectedIdentity: id2,
        hooks: {},
      }),
    ).toThrow(/SetFileAttributes failed/);
  });
  it('digest mismatch through handle refuses', () => {
    const root = tmpRoot();
    const fake = makeFakeKoffi();
    fake.seed(join(root, 'a.txt'), 'old');
    const be = new WindowsApplyBackend(fake.koffi as any);
    expect(() =>
      be.removeFile({
        rootDir: root,
        relPath: 'a.txt',
        expectedIdentity: idFor(
          42,
          fake.files.get(join(root, 'a.txt'))!.ino,
          1,
          digest('different'),
        ),
        hooks: {},
      }),
    ).toThrow(/identity digest/);
  });
});
