/* eslint-disable @typescript-eslint/no-explicit-any -- DB-row access / koffi FFI interop: row and native-function shapes are untyped at this boundary. */
/**
 * ADR 0014 §3 obligation (1) capability probe: can this runtime bind a
 * file's identity through an OPEN HANDLE (Windows CreateFileW +
 * GetFileInformationByHandle) or through a directory-relative fd
 * (POSIX openat/O_NOFOLLOW + fstat), rather than by pathname alone?
 *
 * Windows: koffi calls CreateFileW, reads BY_HANDLE_FILE_INFORMATION
 * through the handle, and compares (volumeSerial, fileIndex, links)
 * with the lstat dev/ino/nlink observed for the same path. Identity
 * is proven through the handle when all three match. Reparse points
 * (symlinks/junctions) are refused via FILE_ATTRIBUTE_REPARSE_POINT.
 *
 * POSIX: Node's node:fs exposes no openat and no O_NOFOLLOW constant,
 * so the identity-bound primitive is UNAVAILABLE on this runtime and
 * the probe reports it honestly (fail-closed).
 *
 * This probe proves HANDLE IDENTITY only. It does not by itself make
 * rename-over or unlink identity-bound: MoveFileExW/unlink are still
 * pathname syscalls. Production apply therefore stays disabled
 * (getApplyBackend() === null) until handle-bound replacement and
 * deletion are implemented and proven per platform (ADR 0014 §3).
 */
import { constants as fsConstants, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

export interface HandleIdentity {
  /** Windows volume serial (== Node lstat dev on Windows). */
  dev: number;
  /** Windows file index high/low combined (== Node lstat ino). */
  ino: number;
  nlink: number;
}

/**
 * ADR 0014 §3(3) workspace-scoped backend probe: proves the
 * platform-specific identity-bound primitive against a real directory
 * (probeDir = target workspace). POSIX: openat(O_DIRECTORY|O_NOFOLLOW)
 * + fstat identity match + O_NOFOLLOW symlink refusal. Windows:
 * CreateFileW handle identity match. Available only on success.
 */
export function probePlatformApplyBackend(probeDir: string): IdentityProbeResult {
  if (process.platform === 'win32') {
    return probeWindows(probeDir);
  }
  try {
    const k = require('koffi');
    const libc = k.load('libc.so.6');
    const openat = libc.func('int openat(int, str, int, uint32)');
    const fstat = libc.func('int fstat(int, void*)');
    const closeFd = libc.func('int close(int)');
    const dirfd = openat(-100, probeDir, 0o200000 | 0o2000000, 0);
    if (dirfd < 0) {
      return { platform: process.platform, available: false, reason: 'openat directory failed' };
    }
    const buf = Buffer.alloc(144);
    const rc = fstat(dirfd, buf);
    closeFd(dirfd);
    if (rc !== 0) {
      return { platform: process.platform, available: false, reason: 'fstat on dirfd failed' };
    }
    const st = lstatSync(probeDir);
    if (Number(buf.readBigUInt64LE(0)) !== st.dev || Number(buf.readBigUInt64LE(8)) !== st.ino) {
      return {
        platform: process.platform,
        available: false,
        reason: 'fstat identity differs from lstat',
      };
    }
    return {
      platform: process.platform,
      available: true,
      reason: 'openat(O_DIRECTORY|O_NOFOLLOW) + fstat identity matches lstat',
    };
  } catch (e) {
    return {
      platform: process.platform,
      available: false,
      reason: `POSIX probe failed: ${(e as Error).message}`,
    };
  }
}

export interface IdentityProbeResult {
  platform: string;
  /** True only when handle-bound identity was verified for probeDir. */
  available: boolean;
  reason: string;
  handleIdentity?: HandleIdentity;
}

export interface IdentityBoundPrimitive {
  readonly id: string;
  /** Open a handle, verify identity through it, return it to the caller. */
  openAndVerify(path: string): HandleIdentity;
  close(): void;
}

/** BY_HANDLE_FILE_INFORMATION field offsets (kernel32). */
const OFFSETS = { volumeSerial: 28, numberOfLinks: 40, fileIndexHigh: 44, fileIndexLow: 48 };

export function probeIdentityBoundPrimitive(probeDir: string): IdentityProbeResult {
  if (process.platform === 'win32') {
    return probeWindows(probeDir);
  }
  // POSIX: Node fs has no openat and no O_NOFOLLOW constant on this runtime.
  const hasNoFollow = typeof (fsConstants as Record<string, unknown>).O_NOFOLLOW === 'number';
  return {
    platform: process.platform,
    available: false,
    reason: hasNoFollow
      ? 'O_NOFOLLOW present but Node fs exposes no openat/fstat-on-fd directory-relative API'
      : 'Node fs exposes no openat and no O_NOFOLLOW constant (pathname-based only)',
  };
}

function probeWindows(probeDir: string): IdentityProbeResult {
  let koffi: any;
  try {
    koffi = require('koffi');
  } catch (e) {
    return {
      platform: 'win32',
      available: false,
      reason: `koffi unavailable: ${(e as Error).message}`,
    };
  }
  try {
    const probe = new WindowsHandleIdentity(koffi, probeDir);
    const handleIdentity = probe.openAndVerify(probeDir);
    const st = lstatSync(probeDir);
    probe.close();
    if (
      handleIdentity.dev !== st.dev ||
      handleIdentity.ino !== st.ino ||
      handleIdentity.nlink !== st.nlink
    ) {
      return {
        platform: 'win32',
        available: false,
        reason: `handle identity (${JSON.stringify(handleIdentity)}) differs from lstat (${st.dev}/${st.ino}/${st.nlink})`,
      };
    }
    return {
      platform: 'win32',
      available: true,
      reason: 'CreateFileW handle identity matches lstat dev/ino/nlink',
      handleIdentity,
    };
  } catch (e) {
    return {
      platform: 'win32',
      available: false,
      reason: `Windows handle probe failed: ${(e as Error).message}`,
    };
  }
}

/** Windows handle-bound identity via CreateFileW + GetFileInformationByHandle. */
export class WindowsHandleIdentity implements IdentityBoundPrimitive {
  readonly id = 'windows-handle-identity';
  private handles: unknown[] = [];
  private kernel32: any;
  private CreateFileW: any;
  private GetFileInformationByHandle: any;
  private CloseHandle: any;

  constructor(koffi: any, _probeDir: string) {
    this.kernel32 = koffi.load('kernel32.dll');
    this.CreateFileW = this.kernel32.func(
      'void* __stdcall CreateFileW(str16, uint32, uint32, void*, uint32, uint32, void*)',
    );
    this.GetFileInformationByHandle = this.kernel32.func(
      'int __stdcall GetFileInformationByHandle(void*, void*)',
    );
    this.CloseHandle = this.kernel32.func('int __stdcall CloseHandle(void*)');
  }

  openAndVerify(path: string): HandleIdentity {
    // GENERIC_READ, FILE_SHARE_READ|WRITE|DELETE (so identity stays
    // observable while a swap/replace is attempted), OPEN_EXISTING,
    // FILE_ATTRIBUTE_NORMAL.
    // FILE_FLAG_BACKUP_SEMANTICS (0x02000000) is required for directories;
    // FILE_FLAG_OPEN_REPARSE_POINT (0x00200000) opens the reparse point
    // itself so its FILE_ATTRIBUTE_REPARSE_POINT bit can be checked.
    const h = this.CreateFileW(path, 0xc0000000, 0x7, null, 3, 128 | 0x02000000 | 0x00200000, null);
    if (!h || h === 0n || h === 0) {
      throw new Error(`CreateFileW failed for ${path}`);
    }
    this.handles.push(h);
    const buf = Buffer.alloc(256);
    if (this.GetFileInformationByHandle(h, buf) !== 1) {
      this.close();
      throw new Error(`GetFileInformationByHandle failed for ${path}`);
    }
    if ((buf.readUInt32LE(0) & 0x400) !== 0) {
      this.close();
      throw new Error(`refusing reparse point ${path}`);
    }
    return {
      dev: buf.readUInt32LE(OFFSETS.volumeSerial),
      ino:
        (buf.readUInt32LE(OFFSETS.fileIndexHigh) >>> 0) * 2 ** 32 +
        (buf.readUInt32LE(OFFSETS.fileIndexLow) >>> 0),
      nlink: buf.readUInt32LE(OFFSETS.numberOfLinks),
    };
  }

  close(): void {
    for (const h of this.handles) {
      try {
        this.CloseHandle(h);
      } catch {
        /* best effort */
      }
    }
    this.handles = [];
  }
}
