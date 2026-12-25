/**
 * ADR 0014 §3 Windows identity-bound backend (koffi -> kernel32/ntdll).
 *
 * Every identity check is GetFileInformationByHandle on an OPEN HANDLE
 * (volumeSerial/fileIndex/links == lstat dev/ino/nlink), never a pathname
 * re-resolution. Deletion is fully handle-bound: NtSetInformationFile
 * with FileDispositionInformationEx on the verified handle — no pathname
 * unlink. Replacement stages via CreateFileW(CREATE_NEW) + WriteFile
 * through the handle, verifies the staged identity through the handle,
 * verifies the target identity through a handle immediately before
 * MoveFileExW, then renames. MoveFileExW itself is a pathname syscall
 * (the one remaining boundary on Windows); both endpoints are
 * handle-verified around it. If koffi/kernel32/ntdll calls fail, the
 * probe reports unavailable and this backend must not be used.
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApplyBackend, MutationBoundaryHooks, MutationIdentity } from './apply.js';

const require = createRequire(import.meta.url);
const INVALID_HANDLE = 0n;

export class WindowsApplyBackend implements ApplyBackend {
  readonly id = 'windows-handle-backend';
  private k32: any; private ntdll: any;
  private CreateFileW: any; private GetFileInformationByHandle: any; private CloseHandle: any;
  private WriteFile: any; private ReadFile: any; private SetFilePointer: any;
  private MoveFileExW: any; private NtSetInformationFile: any;

  constructor(koffi?: any) {
    const k = koffi ?? require('koffi');
    this.k32 = k.load('kernel32.dll');
    this.ntdll = k.load('ntdll.dll');
    this.CreateFileW = this.k32.func('void* __stdcall CreateFileW(str16, uint32, uint32, void*, uint32, uint32, void*)');
    this.GetFileInformationByHandle = this.k32.func('int __stdcall GetFileInformationByHandle(void*, void*)');
    this.CloseHandle = this.k32.func('int __stdcall CloseHandle(void*)');
    this.WriteFile = this.k32.func('int __stdcall WriteFile(void*, void*, uint32, uint32*, void*)');
    this.ReadFile = this.k32.func('int __stdcall ReadFile(void*, void*, uint32, uint32*, void*)');
    this.SetFilePointer = this.k32.func('int32 __stdcall SetFilePointer(void*, int32, int32*, uint32)');
    this.MoveFileExW = this.k32.func('int __stdcall MoveFileExW(str16, str16, uint32)');
    this.NtSetInformationFile = this.ntdll.func('int32 __stdcall NtSetInformationFile(void*, void*, void*, uint32, uint32)');
  }

  private openHandle(path: string, access: number, share: number, creation: number): unknown {
    const h = this.CreateFileW(path, access, share, null, creation, 0x02000000 | 0x00200000, null);
    if (!h || h === INVALID_HANDLE || h === 0) {throw new Error(`CreateFileW failed for ${path}`);}
    return h;
  }

  private identityThroughHandle(h: unknown): { dev: number; ino: number; nlink: number } {
    const buf = Buffer.alloc(256);
    if (this.GetFileInformationByHandle(h, buf) !== 1) {throw new Error('GetFileInformationByHandle failed');}
    if ((buf.readUInt32LE(0) & 0x400) !== 0) {throw new Error('refusing reparse point through handle');}
    return {
      dev: buf.readUInt32LE(28),
      ino: (buf.readUInt32LE(44) >>> 0) * 2 ** 32 + (buf.readUInt32LE(48) >>> 0),
      nlink: buf.readUInt32LE(40),
    };
  }

  private assertHandleIdentity(path: string, expected: MutationIdentity | null): void {
    if (expected === null) {return;}
    const h = this.openHandle(path, 0x80000000, 0x7, 3);
    try {
      const id = this.identityThroughHandle(h);
      if (id.dev !== expected.dev || id.ino !== expected.ino || id.nlink !== expected.nlink) {
        throw new Error(`identity dev/ino/nlink for ${path} changed since preflight`);
      }
      if (((expected.modeBits & 0o222) !== 0) !== ((lstatSync(path).mode & 0o222) !== 0)) {
        throw new Error(`identity mode for ${path} changed since preflight`);
      }
    } finally { this.CloseHandle(h); }
  }

  private digestThroughHandle(h: unknown): string {
    this.SetFilePointer(h, 0, null, 0);
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65536);
    const written = Buffer.alloc(4);
    for (;;) {
      const ok = this.ReadFile(h, chunk, chunk.length, written, null);
      if (!ok) {throw new Error('ReadFile failed');}
      const n = written.readUInt32LE(0);
      if (n === 0) {break;}
      hash.update(chunk.subarray(0, n));
    }
    return hash.digest('hex');
  }

  private writeThroughHandle(h: unknown, content: Buffer): void {
    let off = 0;
    const written = Buffer.alloc(4);
    while (off < content.length) {
      if (!this.WriteFile(h, content.subarray(off), content.length - off, written, null)) {throw new Error('WriteFile failed');}
      off += written.readUInt32LE(0);
    }
  }

  writeFile(input: { rootDir: string; relPath: string; content: Buffer; mode: number; expectedIdentity: MutationIdentity | null; hooks: MutationBoundaryHooks }): void {
    const abs = join(input.rootDir, input.relPath);
    if (input.expectedIdentity === null) {
      try { lstatSync(abs); throw new Error(`expected ${input.relPath} to be absent but it exists`); } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {throw e;}
      }
    } else {
      this.assertHandleIdentity(abs, input.expectedIdentity);
      if (input.expectedIdentity.digest !== null) {
        const h = this.openHandle(abs, 0x80000000, 0x7, 3);
        try { if (this.digestThroughHandle(h) !== input.expectedIdentity.digest) {throw new Error(`identity digest for ${input.relPath} changed since preflight`);} } finally { this.CloseHandle(h); }
      }
    }
    input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
    const tempPath = join(dirname(abs), `.f6-temp-${randomUUID()}`);
    const h = this.openHandle(tempPath, 0xc0000000, 0, 1); // CREATE_NEW, read+write
    try {
      this.writeThroughHandle(h, input.content);
      this.identityThroughHandle(h); // staged identity verified through the handle
      if (this.digestThroughHandle(h) !== createHash('sha256').update(input.content).digest('hex')) {
        throw new Error(`staged digest mismatch for ${input.relPath}`);
      }
    } finally { this.CloseHandle(h); }
    if (input.expectedIdentity !== null) {this.assertHandleIdentity(abs, input.expectedIdentity);}
    if (this.MoveFileExW(tempPath, abs, 0x1 /* MOVEFILE_REPLACE_EXISTING */) !== 1) {
      throw new Error(`MoveFileExW failed for ${input.relPath}`);
    }
    input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    const post = this.openHandle(abs, 0x80000000, 0x7, 3);
    try {
      if (this.digestThroughHandle(post) !== createHash('sha256').update(input.content).digest('hex')) {
        throw new Error(`post-image digest mismatch for ${input.relPath}`);
      }
    } finally { this.CloseHandle(post); }
  }

  removeFile(input: { rootDir: string; relPath: string; expectedIdentity: MutationIdentity; hooks: MutationBoundaryHooks }): void {
    const abs = join(input.rootDir, input.relPath);
    // FILE_DELETE access + FILE_SHARE_DELETE, identity through the handle.
    const h = this.openHandle(abs, 0x80010000, 0x7, 3);
    try {
      const id = this.identityThroughHandle(h);
      if (id.dev !== input.expectedIdentity.dev || id.ino !== input.expectedIdentity.ino || id.nlink !== input.expectedIdentity.nlink) {
        throw new Error(`identity dev/ino/nlink for ${input.relPath} changed since preflight`);
      }
      if (input.expectedIdentity.digest !== null && this.digestThroughHandle(h) !== input.expectedIdentity.digest) {
        throw new Error(`identity digest for ${input.relPath} changed since preflight`);
      }
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      // NtSetInformationFile(Handle, IoStatusBlock, FileInformation,
      // Length, FileInformationClass). FileDispositionInformationEx (64):
      // { BOOLEAN DeleteFile; ULONG Flags; }
      const ioStatus = Buffer.alloc(16);
      const info = Buffer.alloc(8); info.writeUInt8(1, 0); info.writeUInt32LE(0, 4);
      const status = this.NtSetInformationFile(h, ioStatus, info, 8, 64);
      if (status !== 0) {throw new Error(`NtSetInformationFile failed for ${input.relPath} (NTSTATUS 0x${(status >>> 0).toString(16)})`);}
      input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    } finally { this.CloseHandle(h); }
  }

  moveFile(input: { rootDir: string; fromRelPath: string; toRelPath: string; sourceIdentity: MutationIdentity; destIdentity: MutationIdentity | null; hooks: MutationBoundaryHooks }): void {
    const srcAbs = join(input.rootDir, input.fromRelPath);
    const dstAbs = join(input.rootDir, input.toRelPath);
    this.assertHandleIdentity(srcAbs, input.sourceIdentity);
    if (input.destIdentity !== null) {this.assertHandleIdentity(dstAbs, input.destIdentity);}
    else { try { lstatSync(dstAbs); throw new Error(`move destination ${input.toRelPath} must be absent`); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {throw e;} } }
    input.hooks.beforeMutation?.({ relPath: input.fromRelPath, fromRelPath: input.fromRelPath, toRelPath: input.toRelPath } as never);
    if (this.MoveFileExW(srcAbs, dstAbs, input.destIdentity !== null ? 0x1 : 0) !== 1) {throw new Error(`MoveFileExW failed for ${input.toRelPath}`);}
    input.hooks.afterMutation?.({ relPath: input.toRelPath, fromRelPath: input.fromRelPath, toRelPath: input.toRelPath } as never);
  }
}
