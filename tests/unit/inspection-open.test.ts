// @vitest-environment node
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { inspectionOpener, windowsOpener } from '../../src/server/workspace/inspection-open.js';

it('reads nested files through the approved directory after pathname replacement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p03-relative-'));
  const original = join(dir, 'src');
  mkdirSync(original);
  writeFileSync(join(original, 'data.txt'), 'approved');
  const held: number[] = [];
  try {
    const open = inspectionOpener({ openSync, constants });
    const root = open(undefined, dir, true);
    held.push(root);
    const sub = open(root, 'src', true);
    held.push(sub);
    expect(fstatSync(sub).isDirectory()).toBe(true);
    renameSync(original, join(dir, 'held'));
    mkdirSync(original);
    writeFileSync(join(original, 'data.txt'), 'foreign');
    const fd = open(sub, 'data.txt', false);
    held.push(fd);
    expect(readFileSync(fd, 'utf8')).toBe('approved');
    expect(() => open(root, '..', true)).toThrow();
    expect(() => open(root, 'src/data.txt', false)).toThrow();
    expect(() => open(root, 'lost', false)).toThrow();
    const link = join(dir, 'outside-link');
    symlinkSync(original, link, 'junction');
    expect(() => open(root, 'outside-link', true)).toThrow();
    if (process.platform !== 'win32') {
      symlinkSync(join(original, 'data.txt'), join(dir, 'held', 'leaf-link'));
      expect(() => open(sub, 'leaf-link', false)).toThrow();
    }
    expect(() => open(undefined, link, true)).toThrow();
    expect(() => open(root, 'held', false)).toThrow();
  } finally {
    for (const fd of held.reverse()) {
      closeSync(fd);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux').each(['parent', 'first read', 'second read'])(
  'rejects a Linux link substituted at %s with numeric flags on real opens',
  (point) => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-nofollow-'));
    const held: number[] = [];
    const original = join(dir, 'sub');
    const outside = join(dir, 'outside');
    mkdirSync(original);
    mkdirSync(outside);
    writeFileSync(join(original, 'data'), 'approved');
    writeFileSync(join(outside, 'data'), 'foreign');
    try {
      const open = inspectionOpener({ openSync, constants });
      const root = open(undefined, dir, true);
      held.push(root);
      if (point === 'parent') {
        renameSync(original, join(dir, 'was-sub'));
        symlinkSync(outside, original, 'dir');
        expect(() => open(root, 'sub', true)).toThrow();
      } else {
        const sub = open(root, 'sub', true);
        held.push(sub);
        if (point === 'second read') {
          const first = open(sub, 'data', false);
          held.push(first);
          expect(readFileSync(first, 'utf8')).toBe('approved');
        }
        renameSync(join(original, 'data'), join(original, 'previous'));
        symlinkSync(join(outside, 'data'), join(original, 'data'));
        expect(() => open(sub, 'data', false)).toThrow();
      }
    } finally {
      for (const fd of held.reverse()) {
        closeSync(fd);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'darwin')(
  'loads only the Darwin system library for openat and refuses when the native symbol is absent',
  () => {
    const ffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
    const load = vi.spyOn(ffi, 'load').mockImplementation(() => {
      throw new Error('missing libc');
    });
    try {
      const open = inspectionOpener({
        platform: 'darwin',
        constants: { O_NOFOLLOW: 256, O_DIRECTORY: 1048576, O_RDONLY: 0 } as typeof constants,
        openSync,
      });
      expect(() => open(5, 'sub', true)).toThrow(/Unsupported/);
      expect(load).toHaveBeenCalledWith(null);
      expect(load).toHaveBeenCalledWith('/usr/lib/libSystem.B.dylib');
      expect(load).toHaveBeenCalledWith('libSystem.dylib');
    } finally {
      load.mockRestore();
    }
  },
);

it('uses openat on Darwin and refuses unsupported platforms without a pathname retry', () => {
  const calls: unknown[][] = [];
  const flags = {
    O_NOFOLLOW: 256,
    O_RDONLY: 0,
    O_NONBLOCK: 4,
    O_DIRECTORY: 1048576,
  } as typeof constants;
  const darwin = inspectionOpener(
    { platform: 'darwin', constants: flags, openSync },
    () =>
      (...args: unknown[]) => {
        calls.push(args);
        return calls.length === 1 ? 77 : -1;
      },
  );
  expect(darwin(3, 'sub', true)).toBe(77);
  expect(calls).toEqual([[3, 'sub', 256 | 1048576 | 0x01000000, 0]]);
  expect(() => darwin(77, 'data.txt', false)).toThrow();
  expect(() =>
    inspectionOpener({ platform: 'freebsd', constants, openSync })(5, 'a', false),
  ).toThrow();
  expect(() => inspectionOpener({ platform: 'linux', openSync })(5, 'a', false)).toThrow();
});

it.skipIf(process.platform !== 'darwin')(
  'opens real directories and files through Darwin openat (diagnostic: surfaces the native error)',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-darwin-openat-'));
    try {
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'sub', 'data.txt'), 'hello');
      const open = inspectionOpener({ openSync });
      const rootFd = open(undefined, dir, true);
      expect(() => fstatSync(rootFd).isDirectory()).not.toThrow();
      const subFd = open(rootFd, 'sub', true);
      expect(fstatSync(subFd).isDirectory()).toBe(true);
      const fileFd = open(subFd, 'data.txt', false);
      expect(fstatSync(fileFd).isFile()).toBe(true);
      closeSync(fileFd);
      closeSync(subFd);
      closeSync(rootFd);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('refuses procfs failures and malformed components without opening the original path', () => {
  const c = { O_NOFOLLOW: 1, O_DIRECTORY: 2, O_RDONLY: 0, O_NONBLOCK: 4 } as typeof constants;
  for (const code of ['ENOENT', 'ELOOP']) {
    const linux = inspectionOpener({
      platform: 'linux',
      constants: c,
      openSync: ((path: string) => {
        expect(path).toBe('/proc/self/fd/9/leaf');
        throw Object.assign(new Error('test'), { code });
      }) as typeof openSync,
    });
    expect(() => linux(9, 'leaf', false)).toThrow(code === 'ENOENT' ? /Unsupported/ : /test/);
  }
  const mac = inspectionOpener({ platform: 'darwin', constants: c, openSync });
  for (const invalid of ['', '.', '..', 'name:stream', '\\other', 'a/b', 'a\0b']) {
    expect(() => mac(8, invalid, false)).toThrow(/component/);
  }
});

it('rejects unsupported or unadoptable Windows handles and closes unowned handles exactly once', () => {
  const k = createRequire(import.meta.url)('koffi') as typeof import('koffi');
  const closed: number[] = [];
  let rootHandle = -1;
  let tag = 0;
  let childStatus = 0;
  const functions: Record<string, (...args: never[]) => unknown> = {
    CreateFileW: () => rootHandle,
    CloseHandle: (h: number) => {
      closed.push(h);
    },
    GetFileInformationByHandleEx: (_h: number, _class: number, buf: Buffer) => {
      buf.writeUInt32LE(tag);
      return 1;
    },
    uv_get_osfhandle: (fd: number) => fd + 100,
    uv_open_osfhandle: (handle: number) => (handle === 90 ? -1 : handle - 100),
    NtOpenFile: (
      out: number[],
      _access: number,
      attrs: { root: number; name: { text: string } },
    ) => {
      expect(attrs.root).toBe(103);
      expect(attrs.name.text).toBe('sub');
      out[0] = 104;
      return childStatus;
    },
  };
  const api = {
    ...k,
    load: () => ({
      func: (desc: string, name?: string) =>
        functions[name ?? desc.slice(0, desc.indexOf('(')).split(' ').at(-1)!],
    }),
  };
  const open = windowsOpener(api as unknown as typeof k);
  expect(() => open(undefined, 'root', true)).toThrow(/root/);
  expect(() => open(3, 'x'.repeat(32768), false)).toThrow(/capacity/);
  rootHandle = 90;
  expect(() => open(undefined, 'root', true)).toThrow(/adopt/);
  rootHandle = 103;
  expect(open(undefined, 'root', true)).toBe(3);
  expect(open(3, 'sub', true)).toBe(4);
  tag = 0x400;
  expect(() => open(3, 'sub', false)).toThrow(/reparse/);
  childStatus = -1;
  expect(() => open(3, 'sub', false)).toThrow(/refused/);
  expect(closed).toEqual([90, 104]);
});
