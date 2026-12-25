/**
 * ADR 0014 §3 POSIX identity-bound backend: every filesystem access is
 * relative to a directory fd obtained with openat(O_DIRECTORY|O_NOFOLLOW),
 * and every identity check is fstat() on an open fd — never a pathname
 * re-resolution. Replacement is renameat2() between directory fds;
 * deletion is unlinkat() on a directory fd; moves are renameat2().
 * Node's node:fs cannot do this (pathname-based, no openat), so the
 * primitive is reached through koffi -> libc. If koffi/libc/openat is
 * unavailable the probe reports false and this backend must not be used.
 *
 * Race-freedom argument: ancestor and target identities are pinned via
 * fstat on fds opened with O_NOFOLLOW; a pathname swap between the
 * check and the mutation cannot redirect the mutation because the
 * mutation syscalls address the pinned directory fd, not a pathname.
 * The remaining window is between the last fstat verification and the
 * mutation syscall itself — hooks (beforeMutation/afterMutation) run
 * at exactly that boundary so injected failures exercise it.
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { ApplyBackend, MutationBoundaryHooks, MutationIdentity } from './apply.js';

const require = createRequire(import.meta.url);

const O_RDONLY = 0;
const O_WRONLY = 1;
const O_CREAT = 0o100;
const O_EXCL = 0o200;
const O_DIRECTORY = 0o200000;
const O_NOFOLLOW = 0o400000;
const O_CLOEXEC = 0o2000000;
const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;

export interface PosixIdentity {
  dev: number;
  ino: number;
  nlink: number;
  modeBits: number;
  size: number;
}

export class PosixApplyBackend implements ApplyBackend {
  readonly id = 'posix-openat-backend';
  private libc: any;
  private openat: any; private fstat: any; private closeFd: any; private writeFd: any;
  private renameat2: any; private renameat: any; private unlinkat: any; private readFd: any;

  constructor(koffi?: any) {
    const k = koffi ?? require('koffi');
    this.libc = k.load('libc.so.6');
    this.openat = this.libc.func('int openat(int, str, int, uint32)');
    this.fstat = this.libc.func('int fstat(int, void*)');
    this.closeFd = this.libc.func('int close(int)');
    this.writeFd = this.libc.func('int64 write(int, void*, uint64)');
    this.readFd = this.libc.func('int64 read(int, void*, uint64)');
    this.renameat2 = this.libc.func('int renameat2(int, str, int, str, uint32)');
    this.renameat = this.libc.func('int renameat(int, str, int, str)');
    this.unlinkat = this.libc.func('int unlinkat(int, str, int)');
  }

  private statFd(fd: number): PosixIdentity {
    const buf = Buffer.alloc(144);
    if (this.fstat(fd, buf) !== 0) {throw new Error('fstat failed');}
    return {
      dev: Number(buf.readBigUInt64LE(0)),
      ino: Number(buf.readBigUInt64LE(8)),
      nlink: Number(buf.readBigUInt64LE(16)),
      modeBits: buf.readUInt32LE(24) & 0o7777,
      size: Number(buf.readBigUInt64LE(48)),
    };
  }

  private assertIdentity(fd: number, expected: MutationIdentity | null, label: string): void {
    if (expected === null) {return;}
    const st = this.statFd(fd);
    if (st.dev !== expected.dev || st.ino !== expected.ino || st.nlink !== expected.nlink) {
      throw new Error(`identity ${label} dev/ino/nlink changed since preflight`);
    }
    if (st.modeBits !== expected.modeBits) {throw new Error(`identity ${label} mode changed since preflight`);}
    if (expected.digest !== null && this.digestFd(fd) !== expected.digest) {
      throw new Error(`identity ${label} digest changed since preflight`);
    }
  }

  private digestFd(fd: number): string {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65536);
    // Rewind: fd was opened O_RDONLY for verification; use pread-free loop
    // assuming offset 0 (fresh opens only).
    let n: number;
    do { n = this.readFd(fd, chunk, chunk.length); if (n < 0) {throw new Error('read failed');} hash.update(chunk.subarray(0, n)); } while (n > 0);
    return hash.digest('hex');
  }

  private openDir(rootDir: string): number {
    const fd = this.openat(AT_FDCWD, rootDir, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (fd < 0) {throw new Error(`openat root directory failed: ${rootDir}`);}
    return fd;
  }

  /** Open each ancestor component with O_NOFOLLOW, pinning fds along the way. */
  private openParent(rootDir: string, relPath: string): { parentFd: number; parts: string[] } {
    const parts = relPath.split('/').filter(Boolean);
    let fd = this.openDir(rootDir);
    for (const part of parts.slice(0, -1)) {
      const next = this.openat(fd, part, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
      if (next < 0) { this.closeFd(fd); throw new Error(`openat ancestor ${part} failed`); }
      this.closeFd(fd); fd = next;
    }
    return { parentFd: fd, parts };
  }

  private openTarget(parentFd: number, name: string): number | null {
    const fd = this.openat(parentFd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC, 0);
    return fd < 0 ? null : fd;
  }

  private rename(srcFd: number, from: string, dstFd: number, to: string, flags: number): void {
    let rc: number;
    try { rc = this.renameat2(srcFd, from, dstFd, to, flags); } catch { rc = -1; }
    if (rc !== 0) {
      // renameat2 unavailable (ENOSYS) — fall back to renameat (atomic,
      // but no RENAME_NOREPLACE; callers re-check absence beforehand).
      if (flags !== 0) {throw new Error('renameat2 unavailable; RENAME_NOREPLACE required');}
      rc = this.renameat(srcFd, from, dstFd, to);
    }
    if (rc !== 0) {throw new Error(`rename failed: ${from} -> ${to}`);}
  }

  writeFile(input: { rootDir: string; relPath: string; content: Buffer; mode: number; expectedIdentity: MutationIdentity | null; hooks: MutationBoundaryHooks }): void {
    const { parentFd, parts } = this.openParent(input.rootDir, input.relPath);
    const name = parts[parts.length - 1];
    try {
      const existing = this.openTarget(parentFd, name);
      if (input.expectedIdentity === null) {
        if (existing !== null) { this.closeFd(existing); throw new Error(`expected ${input.relPath} to be absent but it exists`); }
      } else {
        if (existing === null) {throw new Error(`expected ${input.relPath} to exist but it is absent`);}
        this.assertIdentity(existing, input.expectedIdentity, input.relPath);
        this.closeFd(existing);
      }
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      const tempName = `.f6-temp-${randomUUID()}`;
      const fd = this.openat(parentFd, tempName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, input.mode & 0o7777);
      if (fd < 0) {throw new Error(`openat temp failed for ${input.relPath}`);}
      try {
        let off = 0;
        while (off < input.content.length) {
          const n = this.writeFd(fd, input.content.subarray(off), input.content.length - off);
          if (n <= 0) {throw new Error(`write failed for ${input.relPath}`);}
          off += n;
        }
        const st = this.statFd(fd);
        if (st.size !== input.content.length) {throw new Error(`staged size mismatch for ${input.relPath}`);}
      } finally { this.closeFd(fd); }
      this.rename(parentFd, tempName, parentFd, name, input.expectedIdentity === null ? RENAME_NOREPLACE : 0);
      input.hooks.afterMutation?.({ relPath: input.relPath } as never);
      const post = this.openTarget(parentFd, name);
      if (post === null) {throw new Error(`post-image absent for ${input.relPath}`);}
      try {
        if (this.digestFd(post) !== createHash('sha256').update(input.content).digest('hex')) {
          throw new Error(`post-image digest mismatch for ${input.relPath}`);
        }
      } finally { this.closeFd(post); }
    } finally { this.closeFd(parentFd); }
  }

  removeFile(input: { rootDir: string; relPath: string; expectedIdentity: MutationIdentity; hooks: MutationBoundaryHooks }): void {
    const { parentFd, parts } = this.openParent(input.rootDir, input.relPath);
    const name = parts[parts.length - 1];
    try {
      const fd = this.openTarget(parentFd, name);
      if (fd === null) {throw new Error(`expected ${input.relPath} to exist but it is absent`);}
      try { this.assertIdentity(fd, input.expectedIdentity, input.relPath); } finally { this.closeFd(fd); }
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      if (this.unlinkat(parentFd, name, 0) !== 0) {throw new Error(`unlinkat failed for ${input.relPath}`);}
      input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    } finally { this.closeFd(parentFd); }
  }

  moveFile(input: { rootDir: string; fromRelPath: string; toRelPath: string; sourceIdentity: MutationIdentity; destIdentity: MutationIdentity | null; hooks: MutationBoundaryHooks }): void {
    const src = this.openParent(input.rootDir, input.fromRelPath);
    const dst = this.openParent(input.rootDir, input.toRelPath);
    try {
      const srcFd = this.openTarget(src.parentFd, src.parts[src.parts.length - 1]);
      if (srcFd === null) {throw new Error(`move source ${input.fromRelPath} absent`);}
      try { this.assertIdentity(srcFd, input.sourceIdentity, input.fromRelPath); } finally { this.closeFd(srcFd); }
      const dstFd = this.openTarget(dst.parentFd, dst.parts[dst.parts.length - 1]);
      if (input.destIdentity === null) {
        if (dstFd !== null) { this.closeFd(dstFd); throw new Error(`move destination ${input.toRelPath} must be absent`); }
      } else {
        if (dstFd === null) {throw new Error(`move destination ${input.toRelPath} absent`);}
        try { this.assertIdentity(dstFd, input.destIdentity, input.toRelPath); } finally { this.closeFd(dstFd); }
      }
      input.hooks.beforeMutation?.({ relPath: input.fromRelPath, fromRelPath: input.fromRelPath, toRelPath: input.toRelPath } as never);
      this.rename(src.parentFd, src.parts[src.parts.length - 1], dst.parentFd, dst.parts[dst.parts.length - 1], input.destIdentity === null ? RENAME_NOREPLACE : 0);
      input.hooks.afterMutation?.({ relPath: input.toRelPath, fromRelPath: input.fromRelPath, toRelPath: input.toRelPath } as never);
    } finally { this.closeFd(src.parentFd); this.closeFd(dst.parentFd); }
  }
}
