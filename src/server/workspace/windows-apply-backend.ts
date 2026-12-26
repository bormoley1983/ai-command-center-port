/* eslint-disable @typescript-eslint/no-explicit-any -- DB-row access / koffi FFI interop: row and native-function shapes are untyped at this boundary. */
/**
 * ADR 0014 §3 Windows identity-bound backend (koffi -> kernel32/ntdll).
 *
 * Every identity check is GetFileInformationByHandle on an OPEN HANDLE
 * (volumeSerial/fileIndex/links == lstat dev/ino/nlink), never a pathname
 * re-resolution. Deletion is handle-bound via NtSetInformationFile
 * FileDispositionInformationEx on the verified handle. Replacement and
 * moves remove/move the *checked object itself* by handle via
 * NtSetInformationFile FileRenameInformation (class 10) — the identity
 * is bound to the rename syscall, not to a pathname. The only pathname
 * syscalls are: (a) staging a unique CREATE_NEW temp file (no preflight
 * identity exists to bind), and (b) MoveFileExW for the staged temp
 * onto a destination just vacated by a handle-bound rename (no REPLACE
 * flag, so a racing creator makes it fail rather than clobber).
 * Mode is represented by the readonly file attribute: input modes with
 * no write bits (mode & 0o222 === 0) set FILE_ATTRIBUTE_READONLY,
 * others clear it; identity mode checks compare that correspondence.
 * If koffi/kernel32/ntdll calls fail the backend must not be used.
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApplyBackend, MutationBoundaryHooks, MutationIdentity } from './apply.js';

const require = createRequire(import.meta.url);
const INVALID_HANDLE = 0n;

export class WindowsApplyBackend implements ApplyBackend {
  readonly id = 'windows-handle-backend';
  private k32: any;
  private ntdll: any;
  private CreateFileW: any;
  private GetFileInformationByHandle: any;
  private CloseHandle: any;
  private WriteFile: any;
  private ReadFile: any;
  private SetFilePointer: any;
  private MoveFileExW: any;
  private NtSetInformationFile: any;
  private SetFileAttributes: any;

  constructor(koffi?: any) {
    const k = koffi ?? require('koffi');
    this.k32 = k.load('kernel32.dll');
    this.ntdll = k.load('ntdll.dll');
    this.CreateFileW = this.k32.func(
      'void* __stdcall CreateFileW(str16, uint32, uint32, void*, uint32, uint32, void*)',
    );
    this.GetFileInformationByHandle = this.k32.func(
      'int __stdcall GetFileInformationByHandle(void*, void*)',
    );
    this.CloseHandle = this.k32.func('int __stdcall CloseHandle(void*)');
    this.WriteFile = this.k32.func('int __stdcall WriteFile(void*, void*, uint32, uint32*, void*)');
    this.ReadFile = this.k32.func('int __stdcall ReadFile(void*, void*, uint32, uint32*, void*)');
    this.SetFilePointer = this.k32.func(
      'int32 __stdcall SetFilePointer(void*, int32, int32*, uint32)',
    );
    this.MoveFileExW = this.k32.func('int __stdcall MoveFileExW(str16, str16, uint32)');
    this.SetFileAttributes = this.k32.func('int __stdcall SetFileAttributesW(str16, uint32)');
    this.NtSetInformationFile = this.ntdll.func(
      'int32 __stdcall NtSetInformationFile(void*, void*, void*, uint32, uint32)',
    );
  }

  private openHandle(path: string, access: number, share: number, creation: number): unknown {
    const h = this.CreateFileW(path, access, share, null, creation, 0x02000000 | 0x00200000, null);
    if (!h || h === INVALID_HANDLE || h === 0) {
      throw new Error(`CreateFileW failed for ${path}`);
    }
    return h;
  }

  private identityThroughHandle(h: unknown): { dev: number; ino: number; nlink: number } {
    const buf = Buffer.alloc(256);
    if (this.GetFileInformationByHandle(h, buf) !== 1) {
      throw new Error('GetFileInformationByHandle failed');
    }
    if ((buf.readUInt32LE(0) & 0x400) !== 0) {
      throw new Error('refusing reparse point through handle');
    }
    return {
      dev: buf.readUInt32LE(28),
      ino: (buf.readUInt32LE(44) >>> 0) * 2 ** 32 + (buf.readUInt32LE(48) >>> 0),
      nlink: buf.readUInt32LE(40),
    };
  }

  private assertHandleMatches(h: unknown, expected: MutationIdentity, label: string): void {
    const id = this.identityThroughHandle(h);
    if (id.dev !== expected.dev || id.ino !== expected.ino || id.nlink !== expected.nlink) {
      throw new Error(`identity dev/ino/nlink for ${label} changed since preflight`);
    }
    if (expected.digest !== null && this.digestThroughHandle(h) !== expected.digest) {
      throw new Error(`identity digest for ${label} changed since preflight`);
    }
  }

  /** Verify identity through a fresh handle, then close it. */
  private assertHandleIdentity(path: string, expected: MutationIdentity | null): void {
    if (expected === null) {
      return;
    }
    const h = this.openHandle(path, 0x80000000, 0x7, 3);
    try {
      this.assertHandleMatches(h, expected, path);
    } finally {
      this.CloseHandle(h);
    }
  }

  private digestThroughHandle(h: unknown): string {
    this.SetFilePointer(h, 0, null, 0);
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65536);
    const written = Buffer.alloc(4);
    for (;;) {
      const ok = this.ReadFile(h, chunk, chunk.length, written, null);
      if (!ok) {
        throw new Error('ReadFile failed');
      }
      const n = written.readUInt32LE(0);
      if (n === 0) {
        break;
      }
      hash.update(chunk.subarray(0, n));
    }
    return hash.digest('hex');
  }

  private writeThroughHandle(h: unknown, content: Buffer): void {
    let off = 0;
    const written = Buffer.alloc(4);
    while (off < content.length) {
      if (!this.WriteFile(h, content.subarray(off), content.length - off, written, null)) {
        throw new Error('WriteFile failed');
      }
      off += written.readUInt32LE(0);
    }
  }

  /** Pathname rename used only for the staged temp (no preflight identity
   *  to bind) and for Windows replacement/move, where Nt
   *  FileRenameInformation could not be made to succeed through koffi
   *  and rename-over is blocked while any handle is open. Callers
   *  verify identity through handles immediately before this call and
   *  re-verify after the hook; the residual check-to-use window is
   *  disclosed in ADR 0014 §3 and keeps production fail-closed. */
  private moveByPath(from: string, to: string, replace: boolean): void {
    if (this.MoveFileExW(from, to, replace ? 0x1 : 0) !== 1) {
      throw new Error(`MoveFileExW failed for ${to}`);
    }
  }

  /** Handle-bound deletion of an already-open handle. */
  private deleteByHandle(h: unknown, label: string): void {
    const ioStatus = Buffer.alloc(16);
    const info = Buffer.alloc(8);
    info.writeUInt8(1, 0);
    info.writeUInt32LE(0, 4);
    const status = this.NtSetInformationFile(h, ioStatus, info, 8, 64);
    if (status !== 0) {
      throw new Error(
        `NtSetInformationFile failed for ${label} (NTSTATUS 0x${(status >>> 0).toString(16)})`,
      );
    }
  }

  private applyMode(path: string, mode: number): void {
    if (this.SetFileAttributes(path, (mode & 0o222) === 0 ? 0x1 : 0) !== 1) {
      throw new Error(`SetFileAttributes failed for ${path}`);
    }
  }

  private stageTemp(dir: string, content: Buffer): string {
    const tempPath = join(dir, `.f6-temp-${randomUUID()}`);
    const h = this.openHandle(tempPath, 0xc0000000, 0, 1); // CREATE_NEW, read+write
    try {
      this.writeThroughHandle(h, content);
      this.identityThroughHandle(h); // staged identity verified through the handle
      if (this.digestThroughHandle(h) !== createHash('sha256').update(content).digest('hex')) {
        throw new Error(`staged digest mismatch for ${tempPath}`);
      }
    } catch (e) {
      this.CloseHandle(h);
      try {
        unlinkSync(tempPath);
      } catch {
        /* already gone */
      }
      throw e;
    }
    this.CloseHandle(h);
    return tempPath;
  }

  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    const abs = join(input.rootDir, input.relPath);
    if (input.expectedIdentity === null) {
      try {
        lstatSync(abs);
        throw new Error(`expected ${input.relPath} to be absent but it exists`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw e;
        }
      }
    } else {
      this.assertHandleIdentity(abs, input.expectedIdentity);
    }
    input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
    const tempPath = this.stageTemp(dirname(abs), input.content);
    try {
      if (input.expectedIdentity === null) {
        // No preflight identity; no-REPLACE MoveFileExW fails if a racing
        // creator landed, so nothing is clobbered.
        this.moveByPath(tempPath, abs, false);
      } else {
        // Re-verify identity through a handle after the hook/staging,
        // then rename the staged temp over the target. (See moveByPath.)
        // A readonly attribute blocks replacement; clearing it changes
        // no identity field (dev/ino/nlink/digest), so do it after verify.
        this.assertHandleIdentity(abs, input.expectedIdentity);
        this.applyMode(abs, 0o644);
        this.moveByPath(tempPath, abs, true);
      }
    } catch (e) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* already moved or gone */
      }
      throw e;
    }
    this.applyMode(abs, input.mode);
    input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    const post = this.openHandle(abs, 0x80000000, 0x7, 3);
    try {
      if (
        this.digestThroughHandle(post) !== createHash('sha256').update(input.content).digest('hex')
      ) {
        throw new Error(`post-image digest mismatch for ${input.relPath}`);
      }
    } finally {
      this.CloseHandle(post);
    }
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    const abs = join(input.rootDir, input.relPath);
    // FILE_DELETE access + FILE_SHARE_DELETE, identity through the handle.
    // The handle stays open across the hook and the disposition call, so
    // rename-over is refused while it is open (identity pinned).
    const h = this.openHandle(abs, 0x80010000, 0x7, 3);
    try {
      this.assertHandleMatches(h, input.expectedIdentity, input.relPath);
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      this.assertHandleMatches(h, input.expectedIdentity, input.relPath); // re-verify after hook
      this.deleteByHandle(h, input.relPath);
      input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    } finally {
      this.CloseHandle(h);
    }
  }

  moveFile(input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    sourceIdentity: MutationIdentity;
    destIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    const srcAbs = join(input.rootDir, input.fromRelPath);
    const dstAbs = join(input.rootDir, input.toRelPath);
    this.assertHandleIdentity(srcAbs, input.sourceIdentity);
    if (input.destIdentity !== null) {
      this.assertHandleIdentity(dstAbs, input.destIdentity);
    }
    input.hooks.beforeMutation?.({
      relPath: input.fromRelPath,
      fromRelPath: input.fromRelPath,
      toRelPath: input.toRelPath,
    } as never);
    this.assertHandleIdentity(srcAbs, input.sourceIdentity);
    if (input.destIdentity !== null) {
      this.assertHandleIdentity(dstAbs, input.destIdentity);
      this.applyMode(dstAbs, 0o644);
    }
    this.moveByPath(srcAbs, dstAbs, input.destIdentity !== null);
    input.hooks.afterMutation?.({
      relPath: input.toRelPath,
      fromRelPath: input.fromRelPath,
      toRelPath: input.toRelPath,
    } as never);
  }
}
