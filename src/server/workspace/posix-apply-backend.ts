/* eslint-disable @typescript-eslint/no-explicit-any -- DB-row access / koffi FFI interop: row and native-function shapes are untyped at this boundary. */
/**
 * ADR 0014 §3 POSIX identity-bound backend (koffi -> libc.so.6).
 *
 * Ancestors and targets are opened by relative openat(O_DIRECTORY|
 * O_NOFOLLOW) / openat(O_NOFOLLOW) and identity is checked with fstat()
 * on the fd — never pathname re-resolution. Mutations bind identity
 * at the syscall via renameat2(RENAME_EXCHANGE): the checked inode is
 * atomically swapped with a uniquely-created staged file (edit) or a
 * unique empty trash file (delete), then the swapped inode is re-verified
 * through a fresh O_NOFOLLOW fd before the destructive step (unlinking
 * the trash). If verification fails, the exchange is undone and the
 * operation throws — a substituted target is never destroyed. Creates
 * and moves to an absent destination use renameat2(RENAME_NOREPLACE)
 * from an O_EXCL staged file, so absence is enforced atomically.
 * Mode is set with fchmod() on the staged fd (umask-independent).
 * If koffi/libc/openat is unavailable the probe reports false and
 * this backend must not be used.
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
const RENAME_EXCHANGE = 2;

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
  private openat: any;
  private fstat: any;
  private closeFd: any;
  private writeFd: any;
  private renameat2: any;
  private unlinkat: any;
  private readFd: any;
  private fchmod: any;

  constructor(koffi?: any) {
    const k = koffi ?? require('koffi');
    this.libc = k.load('libc.so.6');
    this.openat = this.libc.func('int openat(int, str, int, uint32)');
    this.fstat = this.libc.func('int fstat(int, void*)');
    this.closeFd = this.libc.func('int close(int)');
    this.writeFd = this.libc.func('int64 write(int, void*, uint64)');
    this.readFd = this.libc.func('int64 read(int, void*, uint64)');
    this.renameat2 = this.libc.func('int renameat2(int, str, int, str, uint32)');
    this.unlinkat = this.libc.func('int unlinkat(int, str, int)');
    this.fchmod = this.libc.func('int fchmod(int, uint32)');
  }

  private statFd(fd: number): PosixIdentity {
    const buf = Buffer.alloc(144);
    if (this.fstat(fd, buf) !== 0) {
      throw new Error('fstat failed');
    }
    return {
      dev: Number(buf.readBigUInt64LE(0)),
      ino: Number(buf.readBigUInt64LE(8)),
      nlink: Number(buf.readBigUInt64LE(16)),
      modeBits: buf.readUInt32LE(24) & 0o7777,
      size: Number(buf.readBigUInt64LE(48)),
    };
  }

  private identityMatches(st: PosixIdentity, expected: MutationIdentity): boolean {
    return (
      st.dev === expected.dev &&
      st.ino === expected.ino &&
      st.nlink === expected.nlink &&
      st.modeBits === expected.modeBits
    );
  }

  private assertIdentityFd(fd: number, expected: MutationIdentity, label: string): void {
    if (!this.identityMatches(this.statFd(fd), expected)) {
      throw new Error(`identity ${label} dev/ino/nlink/mode changed since preflight`);
    }
    if (expected.digest !== null && this.digestFd(fd) !== expected.digest) {
      throw new Error(`identity ${label} digest changed since preflight`);
    }
  }

  private digestFd(fd: number): string {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65536);
    let n: number;
    do {
      n = this.readFd(fd, chunk, chunk.length);
      if (n < 0) {
        throw new Error('read failed');
      }
      hash.update(chunk.subarray(0, n));
    } while (n > 0);
    return hash.digest('hex');
  }

  private openDir(rootDir: string): number {
    const fd = this.openat(AT_FDCWD, rootDir, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (fd < 0) {
      throw new Error(`openat root directory failed: ${rootDir}`);
    }
    return fd;
  }

  private openParent(rootDir: string, relPath: string): { parentFd: number; parts: string[] } {
    const parts = relPath.split('/').filter(Boolean);
    let fd = this.openDir(rootDir);
    for (const part of parts.slice(0, -1)) {
      const next = this.openat(fd, part, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
      if (next < 0) {
        this.closeFd(fd);
        throw new Error(`openat ancestor ${part} failed`);
      }
      this.closeFd(fd);
      fd = next;
    }
    return { parentFd: fd, parts };
  }

  private openTarget(parentFd: number, name: string): number | null {
    const fd = this.openat(parentFd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC, 0);
    return fd < 0 ? null : fd;
  }

  /** renameat2 only (no renameat fallback: exchange/noreplace are required). */
  private rename2(srcFd: number, from: string, dstFd: number, to: string, flags: number): void {
    if (this.renameat2(srcFd, from, dstFd, to, flags) !== 0) {
      throw new Error(`renameat2 failed: ${from} -> ${to} (flags ${flags})`);
    }
  }

  /** Create a unique empty placeholder (O_EXCL) used as the exchange partner. */
  private createPlaceholder(parentFd: number, prefix: string): { name: string; fd: number } {
    const name = `.f6-${prefix}-${randomUUID()}`;
    const fd = this.openat(parentFd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    if (fd < 0) {
      throw new Error(`openat placeholder ${name} failed`);
    }
    return { name, fd };
  }

  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    const { parentFd, parts } = this.openParent(input.rootDir, input.relPath);
    const name = parts[parts.length - 1];
    try {
      const existing = this.openTarget(parentFd, name);
      if (input.expectedIdentity === null) {
        if (existing !== null) {
          this.closeFd(existing);
          throw new Error(`expected ${input.relPath} to be absent but it exists`);
        }
      } else {
        if (existing === null) {
          throw new Error(`expected ${input.relPath} to exist but it is absent`);
        }
        this.assertIdentityFd(existing, input.expectedIdentity, input.relPath);
        this.closeFd(existing);
      }
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      // Stage via O_EXCL + fchmod (exact mode, umask-independent).
      // Any failure before the mutation is committed removes the staged
      // placeholder (ADR 0014 C10: no orphaned artifacts).
      const staged = this.createPlaceholder(parentFd, 'temp');
      let committed = false;
      try {
        try {
          let off = 0;
          while (off < input.content.length) {
            const n = this.writeFd(
              staged.fd,
              input.content.subarray(off),
              input.content.length - off,
            );
            if (n <= 0) {
              throw new Error(`write failed for ${input.relPath}`);
            }
            off += n;
          }
          if (this.fchmod(staged.fd, input.mode & 0o7777) !== 0) {
            throw new Error(`fchmod failed for ${input.relPath}`);
          }
          const st = this.statFd(staged.fd);
          if (st.size !== input.content.length || st.modeBits !== (input.mode & 0o7777)) {
            throw new Error(`staged size/mode mismatch for ${input.relPath}`);
          }
        } finally {
          this.closeFd(staged.fd);
        }
        if (input.expectedIdentity === null) {
          // Absence enforced atomically; a racing creator makes this fail.
          this.rename2(parentFd, staged.name, parentFd, name, RENAME_NOREPLACE);
          committed = true;
        } else {
          // Atomic exchange: whichever inode is at `name` now is swapped
          // with the staged file. Verify the swapped inode (now at
          // staged.name) is the preflight identity; restore on mismatch.
          this.rename2(parentFd, staged.name, parentFd, name, RENAME_EXCHANGE);
          const swapped = this.openTarget(parentFd, staged.name);
          let ok = false;
          if (swapped !== null) {
            try {
              this.assertIdentityFd(swapped, input.expectedIdentity, input.relPath);
              ok = true;
            } catch {
              ok = false;
            }
            this.closeFd(swapped);
          }
          if (!ok) {
            this.rename2(parentFd, staged.name, parentFd, name, RENAME_EXCHANGE); // restore
            throw new Error(
              `identity ${input.relPath} changed during exchange; restored pre-image`,
            );
          }
          if (this.unlinkat(parentFd, staged.name, 0) !== 0) {
            throw new Error(`unlinkat of swapped pre-image failed for ${input.relPath}`);
          }
          committed = true;
        }
        input.hooks.afterMutation?.({ relPath: input.relPath } as never);
        const post = this.openTarget(parentFd, name);
        if (post === null) {
          throw new Error(`post-image absent for ${input.relPath}`);
        }
        try {
          if (this.digestFd(post) !== createHash('sha256').update(input.content).digest('hex')) {
            throw new Error(`post-image digest mismatch for ${input.relPath}`);
          }
          if ((this.statFd(post).modeBits & 0o7777) !== (input.mode & 0o7777)) {
            throw new Error(`post-image mode mismatch for ${input.relPath}`);
          }
        } finally {
          this.closeFd(post);
        }
      } catch (e) {
        if (!committed) {
          try {
            this.unlinkat(parentFd, staged.name, 0);
          } catch {
            /* already gone */
          }
        }
        throw e;
      }
    } finally {
      this.closeFd(parentFd);
    }
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    const { parentFd, parts } = this.openParent(input.rootDir, input.relPath);
    const name = parts[parts.length - 1];
    try {
      const fd = this.openTarget(parentFd, name);
      if (fd === null) {
        throw new Error(`expected ${input.relPath} to exist but it is absent`);
      }
      try {
        this.assertIdentityFd(fd, input.expectedIdentity, input.relPath);
      } finally {
        this.closeFd(fd);
      }
      input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
      // No unlink-by-fd exists; exchange target with a unique trash
      // file, verify the trashed inode is the checked identity, then
      // unlink the trash. A substitution is swapped back untouched.
      const trash = this.createPlaceholder(parentFd, 'trash');
      try {
        this.closeFd(trash.fd);
        this.rename2(parentFd, name, parentFd, trash.name, RENAME_EXCHANGE);
        const trashed = this.openTarget(parentFd, trash.name);
        let ok = false;
        if (trashed !== null) {
          try {
            this.assertIdentityFd(trashed, input.expectedIdentity, input.relPath);
            ok = true;
          } catch {
            ok = false;
          }
          this.closeFd(trashed);
        }
        if (!ok) {
          this.rename2(parentFd, trash.name, parentFd, name, RENAME_EXCHANGE);
          throw new Error(`identity ${input.relPath} changed during exchange; restored`);
        }
        if (this.unlinkat(parentFd, trash.name, 0) !== 0) {
          throw new Error(`unlinkat of verified trash failed for ${input.relPath}`);
        }
        // The target name now holds the empty placeholder; remove it too.
        if (this.unlinkat(parentFd, name, 0) !== 0) {
          throw new Error(`unlinkat of placeholder failed for ${input.relPath}`);
        }
      } finally {
        // Best-effort cleanup of a leftover trash placeholder.
        try {
          this.unlinkat(parentFd, trash.name, 0);
        } catch {
          /* already removed */
        }
      }
      input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    } finally {
      this.closeFd(parentFd);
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
    const src = this.openParent(input.rootDir, input.fromRelPath);
    const dst = this.openParent(input.rootDir, input.toRelPath);
    try {
      const srcName = src.parts[src.parts.length - 1];
      const dstName = dst.parts[dst.parts.length - 1];
      const srcFd = this.openTarget(src.parentFd, srcName);
      if (srcFd === null) {
        throw new Error(`move source ${input.fromRelPath} absent`);
      }
      try {
        this.assertIdentityFd(srcFd, input.sourceIdentity, input.fromRelPath);
      } finally {
        this.closeFd(srcFd);
      }
      const dstFd = this.openTarget(dst.parentFd, dstName);
      if (input.destIdentity === null) {
        if (dstFd !== null) {
          this.closeFd(dstFd);
          throw new Error(`move destination ${input.toRelPath} must be absent`);
        }
      } else {
        if (dstFd === null) {
          throw new Error(`move destination ${input.toRelPath} absent`);
        }
        try {
          this.assertIdentityFd(dstFd, input.destIdentity, input.toRelPath);
        } finally {
          this.closeFd(dstFd);
        }
      }
      input.hooks.beforeMutation?.({
        relPath: input.fromRelPath,
        fromRelPath: input.fromRelPath,
        toRelPath: input.toRelPath,
      } as never);
      if (input.destIdentity === null) {
        this.rename2(src.parentFd, srcName, dst.parentFd, dstName, RENAME_NOREPLACE);
      } else {
        this.rename2(src.parentFd, srcName, dst.parentFd, dstName, RENAME_EXCHANGE);
        const nowDst = this.openTarget(dst.parentFd, dstName);
        const nowSrc = this.openTarget(src.parentFd, srcName);
        let ok = false;
        try {
          if (nowDst !== null && nowSrc !== null) {
            this.assertIdentityFd(nowDst, input.sourceIdentity, input.fromRelPath);
            this.assertIdentityFd(nowSrc, input.destIdentity, input.toRelPath);
            ok = true;
          }
        } catch {
          ok = false;
        } finally {
          if (nowDst !== null) {
            this.closeFd(nowDst);
          }
          if (nowSrc !== null) {
            this.closeFd(nowSrc);
          }
        }
        if (!ok) {
          this.rename2(src.parentFd, srcName, dst.parentFd, dstName, RENAME_EXCHANGE); // restore
          throw new Error('identity changed during move exchange; restored');
        }
        // Exchange swapped inodes; the source name now holds the
        // verified old destination inode — remove it (identity-bound
        // via the post-exchange verification above).
        if (this.unlinkat(src.parentFd, srcName, 0) !== 0) {
          throw new Error(`unlinkat of swapped destination failed for ${input.toRelPath}`);
        }
      }
      input.hooks.afterMutation?.({
        relPath: input.toRelPath,
        fromRelPath: input.fromRelPath,
        toRelPath: input.toRelPath,
      } as never);
    } finally {
      this.closeFd(src.parentFd);
      this.closeFd(dst.parentFd);
    }
  }
}
