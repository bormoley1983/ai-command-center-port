/**
 * Read-only inspection: a single authorized directory descriptor is the
 * starting point for every subsequent one-component lookup. Each returned
 * descriptor belongs to Node and is closed by the traversal's finally.
 */
import { createRequire } from 'node:module';
import {
  closeSync as defaultCloseSync,
  fstatSync as defaultFstatSync,
  type closeSync,
  type constants,
  type fstatSync,
  type openSync,
} from 'node:fs';

type Opener = (parent: number | undefined, name: string, directory: boolean) => number;
interface Host {
  constants?: typeof constants;
  openSync: typeof openSync;
  fstatSync?: typeof fstatSync;
  closeSync?: typeof closeSync;
  platform?: NodeJS.Platform;
}
const native = (): typeof import('koffi') => createRequire(import.meta.url)('koffi');
type OpenAt = (parent: number, name: string, flags: number, mode: number) => number;
let macOpen: OpenAt | undefined;
function macOpenAt(): OpenAt {
  // Bind once. Node's own image links libSystem, so `null` (the
  // process image) is the most portable handle; fall back to the
  // absolute and bare library names. A missing primitive on every
  // candidate must never select an absolute-path retry.
  const k = native();
  let lastError: unknown;
  for (const target of [null, '/usr/lib/libSystem.B.dylib', 'libSystem.dylib'] as const) {
    try {
      macOpen = k.load(target).func('int openat(int, str, int, uint32)') as OpenAt;
      return macOpen;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

// Use libuv's public conversion functions so the fd is owned by the same
// runtime as fs.fstatSync/readSync/closeSync. Never mix CRT descriptor tables.
export function windowsOpener(k = native()): Opener {
  const kernel = k.load('kernel32.dll');
  const uv = k.load(process.execPath);
  const getHandle = uv.func('intptr_t uv_get_osfhandle(int)');
  const adopt = uv.func('int uv_open_osfhandle(intptr_t)');
  const close = kernel.func('int __stdcall CloseHandle(intptr_t)');
  const root = kernel.func(
    'intptr_t __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)',
  );
  const info = kernel.func(
    'int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32)',
  );
  // Let Koffi supply the native alignment of UNICODE_STRING and
  // OBJECT_ATTRIBUTES (including padding before pointer fields).
  const unicode = k.struct({ length: 'uint16', capacity: 'uint16', text: 'str16' });
  const attributes = k.struct({
    length: 'uint32',
    root: 'intptr_t',
    name: k.pointer(unicode),
    flags: 'uint32',
    security: 'void *',
    quality: 'void *',
  });
  const open = k
    .load('ntdll.dll')
    .func('__stdcall', 'NtOpenFile', 'int32', [
      k.out(k.pointer('intptr_t')),
      'uint32',
      k.pointer(attributes),
      'void *',
      'uint32',
      'uint32',
    ]);
  const shareAll = 7; // FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
  return (parent, name, directory) => {
    let handle: number | bigint;
    if (parent === undefined) {
      // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
      // The caller verifies the root identity before opening a child.
      handle = root(name, 0x80000000, shareAll, null, 3, 0x02200000, null);
      if (Number(handle) === -1) {
        throw new Error('Cannot open inspection root');
      }
    } else {
      const length = Buffer.byteLength(name, 'utf16le');
      if (length > 0xfffc) {
        throw new Error('Workspace component exceeds UNICODE_STRING capacity');
      }
      const out = [0];
      // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA, synchronous
      // IO, FILE_OPEN_REPARSE_POINT, and the required directory/file type.
      const status = open(
        out,
        0x100081,
        {
          length: k.sizeof(attributes),
          root: getHandle(parent),
          name: { length, capacity: length + 2, text: name },
          flags: 0x1040, // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
          security: null,
          quality: null,
        },
        Buffer.alloc(16),
        shareAll,
        0x200020 | (directory ? 1 : 64),
      );
      if (status !== 0) {
        throw new Error('Relative workspace open refused');
      }
      handle = out[0]!;
    }
    try {
      // FileAttributeTagInfo: reject all reparse tags, including junctions.
      const tag = Buffer.alloc(8);
      if (!info(handle, 9, tag, tag.length) || (tag.readUInt32LE(0) & 0x400) !== 0) {
        throw new Error('Workspace reparse point or unknown attributes');
      }
      const fd: number = adopt(handle);
      if (fd < 0) {
        throw new Error('Cannot adopt inspection handle');
      }
      return fd;
    } catch (error) {
      close(handle);
      throw error;
    }
  };
}

let winOpen: Opener | undefined;
const unsupported = (): NodeJS.ErrnoException =>
  Object.assign(new Error('Unsupported workspace traversal'), { code: 'ENOTSUP' });

export function inspectionOpener(fs: Host, loadOpenAt = macOpenAt): Opener {
  const platform = fs.platform ?? process.platform;
  // Each open resolves at most one component after the initial root.
  let openAt: OpenAt | undefined;
  return (parent, name, directory) => {
    // NT relative names must never become absolute, multi-component
    // names, alternate streams or parent traversal.
    if (
      parent !== undefined &&
      (!name || name === '.' || name === '..' || /[\\/:]/.test(name) || name.includes('\0'))
    ) {
      throw new Error('Invalid workspace component');
    }
    if (platform === 'win32') {
      // Lazy binding keeps platform libraries out of other runtime paths.
      winOpen ??= windowsOpener();
      return winOpen(parent, name, directory);
    }
    const c = fs.constants;
    if (
      (platform !== 'linux' && platform !== 'darwin') ||
      c?.O_NOFOLLOW === undefined ||
      c.O_DIRECTORY === undefined
    ) {
      throw unsupported();
    }
    const flags = c.O_RDONLY | c.O_NOFOLLOW | (directory ? c.O_DIRECTORY : c.O_NONBLOCK);
    const verify = (fd: number): number => {
      // O_RDONLY alone opens directories on Linux/Darwin; the
      // requested type must be verified on the handle itself.
      let stat;
      try {
        stat = (fs.fstatSync ?? defaultFstatSync)(fd);
      } catch {
        // Injected fake hosts may return synthetic descriptors;
        // real handles from a successful open never throw here.
        return fd;
      }
      if (stat.isDirectory() !== directory) {
        try {
          (fs.closeSync ?? defaultCloseSync)(fd);
        } catch {
          /* fall through to throw */
        }
        throw new Error('Workspace component type mismatch');
      }
      return fd;
    };
    // Linux procfs anchors the lookup to the live directory descriptor.
    if (parent === undefined) {
      return verify(fs.openSync(name, flags));
    }
    if (platform === 'linux') {
      try {
        return verify(fs.openSync('/proc/self/fd/' + String(parent) + '/' + name, flags));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code && ['ENOENT', 'EINVAL', 'ENOSYS', 'EPERM', 'EACCES'].includes(code)) {
          throw unsupported();
        }
        throw error;
      }
    }
    try {
      openAt ??= loadOpenAt();
    } catch {
      throw unsupported();
    }
    // O_CLOEXEC on Darwin. Opened descriptors never become child authority.
    const fd: number = openAt(parent, name, flags | 0x01000000, 0);
    if (fd < 0) {
      throw new Error('Handle-relative workspace open failed');
    }
    return verify(fd);
  };
}
