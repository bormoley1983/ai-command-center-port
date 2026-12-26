/**
 * Fault-injection coverage for src/server/workspace/posix-apply-backend.ts
 * via an in-memory fake libc (constructor-injected koffi). Covers syscall
 * failure branches real files cannot reach deterministically: fstat/read/
 * write/fchmod/renameat2/unlinkat failures, staged/post-image mismatch,
 * exchange verification failure + restore, and cleanup catch paths.
 * Happy paths stay in the real-file POSIX tests.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PosixApplyBackend } from '../../../src/server/workspace/posix-apply-backend.js';

const digest = (c: string | Buffer) => createHash('sha256').update(c).digest('hex');
interface FakeFile {
  ino: number;
  dev: number;
  nlink: number;
  mode: number;
  content: Buffer;
  isDir: boolean;
  pos: number;
}
interface State {
  files: Map<string, FakeFile>;
  fds: Map<number, string>;
  nextFd: number;
  nextIno: number;
  failFstat: boolean;
  failRead: boolean;
  failWrite: boolean;
  failFchmod: boolean;
  ignoreFchmod: boolean;
  failRename: boolean;
  failPlaceholder: boolean;
  failUnlinkOnce: boolean;
  failUnlinkTrash: boolean;
  failUnlinkPlaceholder: boolean;
}
const ROOT = '/root';

function makeFake(): {
  koffi: any;
  state: State;
  add: (path: string, content: string, mode?: number) => void;
} {
  const state: State = {
    files: new Map(),
    fds: new Map(),
    nextFd: 3,
    nextIno: 100,
    failFstat: false,
    failRead: false,
    failWrite: false,
    failFchmod: false,
    ignoreFchmod: false,
    failRename: false,
    failPlaceholder: false,
    failUnlinkOnce: false,
    failUnlinkTrash: false,
    failUnlinkPlaceholder: false,
  };
  const add = (path: string, content: string, mode = 0o644, isDir = false): FakeFile => {
    const f: FakeFile = {
      ino: state.nextIno++,
      dev: 42,
      nlink: 1,
      mode,
      content: Buffer.from(content),
      isDir,
      pos: 0,
    };
    state.files.set(path, f);
    return f;
  };
  add(ROOT, '', 0o755, true);
  const resolve = (dirfd: number, name: string): string => {
    if (dirfd === -100) {
      return name === ROOT ? ROOT : `${ROOT}/${name}`;
    }
    const dirPath = state.fds.get(dirfd);
    if (!dirPath) {
      return '\0bad';
    }
    return dirPath === ROOT ? `${ROOT}/${name}` : `${dirPath}/${name}`;
  };
  const openFd = (path: string): number => {
    const f = state.files.get(path);
    if (f) {
      f.pos = 0;
    }
    const fd = state.nextFd++;
    state.fds.set(fd, path);
    return fd;
  };
  const libc: any = {
    func: (sig: string) => {
      if (sig.startsWith('int openat')) {
        return (dirfd: number, name: string, flags: number, mode: number) => {
          const path = resolve(dirfd, name);
          if (flags & 0o100 && flags & 0o200) {
            // O_CREAT|O_EXCL
            if (state.failPlaceholder || state.files.has(path)) {
              return -1;
            }
            add(path, '', mode & 0o7777);
            return openFd(path);
          }
          const f = state.files.get(path);
          if (!f) {
            return -1;
          }
          if (flags & 0o200000 && !f.isDir) {
            return -1;
          }
          return openFd(path);
        };
      }
      if (sig.startsWith('int fstat')) {
        return (fd: number, buf: Buffer) => {
          if (state.failFstat) {
            return -1;
          }
          const f = state.files.get(state.fds.get(fd)!);
          if (!f) {
            return -1;
          }
          buf.writeBigUInt64LE(BigInt(f.dev), 0);
          buf.writeBigUInt64LE(BigInt(f.ino), 8);
          buf.writeBigUInt64LE(BigInt(f.nlink), 16);
          buf.writeUInt32LE(f.mode, 24);
          buf.writeBigUInt64LE(BigInt(f.content.length), 48);
          return 0;
        };
      }
      if (sig.startsWith('int close')) {
        return (fd: number) => {
          state.fds.delete(fd);
          return 0;
        };
      }
      if (sig.startsWith('int64 write')) {
        return (fd: number, data: Buffer, len: number) => {
          if (state.failWrite) {
            return -1;
          }
          const path = state.fds.get(fd)!;
          let f = state.files.get(path) ?? add(path, '', 0o600); // placeholder created lazily on first write
          const chunk = data.subarray(0, len);
          const next = Buffer.alloc(Math.max(f.content.length, f.pos + chunk.length));
          f.content.copy(next, 0);
          chunk.copy(next, f.pos);
          f.content = next;
          f.pos += chunk.length;
          return chunk.length;
        };
      }
      if (sig.startsWith('int64 read')) {
        return (fd: number, buf: Buffer, len: number) => {
          if (state.failRead) {
            return -1;
          }
          const f = state.files.get(state.fds.get(fd)!);
          if (!f) {
            return -1;
          }
          const n = Math.min(len, Math.max(0, f.content.length - f.pos));
          f.content.subarray(f.pos, f.pos + n).copy(buf, 0);
          f.pos += n;
          return n;
        };
      }
      if (sig.startsWith('int renameat2')) {
        return (srcFd: number, from: string, dstFd: number, to: string, flags: number) => {
          if (state.failRename) {
            return -1;
          }
          const sp = resolve(srcFd, from),
            dp = resolve(dstFd, to);
          const sf = state.files.get(sp);
          if (!sf) {
            return -1;
          }
          if (flags === 1 && state.files.has(dp)) {
            return -1;
          } // NOREPLACE
          if (flags === 2) {
            const df = state.files.get(dp);
            if (!df) {
              return -1;
            }
            state.files.set(dp, sf);
            state.files.set(sp, df);
            return 0;
          }
          state.files.delete(sp);
          state.files.set(dp, sf);
          return 0;
        };
      }
      if (sig.startsWith('int unlinkat')) {
        return (dirfd: number, name: string, _flags: number) => {
          const path = resolve(dirfd, name);
          if (state.failUnlinkOnce) {
            state.failUnlinkOnce = false;
            return -1;
          }
          if (state.failUnlinkTrash && name.startsWith('.f6-trash-')) {
            return -1;
          }
          if (state.failUnlinkPlaceholder && !name.startsWith('.f6-') && !state.files.has(path)) {
            return -1;
          }
          if (state.failUnlinkPlaceholder && !name.startsWith('.f6-')) {
            return -1;
          }
          return state.files.delete(path) ? 0 : -1;
        };
      }
      if (sig.startsWith('int fchmod')) {
        return (fd: number, mode: number) => {
          if (state.failFchmod) {
            return -1;
          }
          const f = state.files.get(state.fds.get(fd)!);
          if (f && !state.ignoreFchmod) {
            f.mode = mode;
          }
          return 0;
        };
      }
      throw new Error('unexpected libc sig ' + sig);
    },
  };
  return {
    koffi: {
      load: (n: string) => {
        if (n !== 'libc.so.6') {
          throw new Error('bad lib ' + n);
        }
        return libc;
      },
    },
    state,
    add,
  };
}

const ident = (f: FakeFile, content?: string) => ({
  dev: f.dev,
  ino: f.ino,
  nlink: f.nlink,
  digest: content === undefined ? null : digest(content),
  modeBits: f.mode,
});
const seed = () => {
  const fake = makeFake();
  fake.add(`${ROOT}/a.txt`, 'old\n');
  fake.add(`${ROOT}/b.txt`, 'B\n');
  return fake;
};

describe('PosixApplyBackend fault injection (fake koffi)', () => {
  it('throws on fstat failure, read failure, placeholder failure, and rename failure', () => {
    let f = seed();
    f.state.failFstat = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!, 'old\n'),
        hooks: {},
      }),
    ).toThrow('fstat failed');
    f = seed();
    f.state.failRead = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!, 'old\n'),
        hooks: {},
      }),
    ).toThrow('read failed');
    f = seed();
    f.state.failPlaceholder = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/openat placeholder/);
    f = seed();
    f.state.failRename = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/renameat2 failed/);
  });

  it('throws on write failure (with cleanup unlink failure swallowed) and fchmod failure', () => {
    let f = seed();
    f.state.failWrite = true;
    f.state.failUnlinkOnce = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/write failed/);
    f = seed();
    f.state.failFchmod = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/fchmod failed/);
    f = seed();
    f.state.ignoreFchmod = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/staged size\/mode mismatch/);
  });

  it('accepts an identity with digest null', () => {
    const f = seed();
    new PosixApplyBackend(f.koffi).writeFile({
      rootDir: ROOT,
      relPath: 'a.txt',
      content: Buffer.from('new\n'),
      mode: 0o644,
      expectedIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!),
      hooks: {},
    });
    expect(f.state.files.get(`${ROOT}/a.txt`)!.content.toString()).toBe('new\n');
  });

  it('restores the pre-image when the exchange verification fails', () => {
    const f = seed();
    const orig = f.state.files.get(`${ROOT}/a.txt`)!;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: ident(orig, 'old\n'),
        hooks: {
          beforeMutation: () => {
            f.state.files.set(`${ROOT}/a.txt`, {
              ...orig,
              ino: orig.ino + 999,
              content: Buffer.from('attacker\n'),
            });
          },
        },
      }),
    ).toThrow(/changed during exchange; restored pre-image/);
    expect(f.state.files.get(`${ROOT}/a.txt`)!.content.toString()).toBe('attacker\n');
  });

  it('throws when unlinking the swapped pre-image fails', () => {
    const f = seed();
    const orig = f.state.files.get(`${ROOT}/a.txt`)!;
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: ident(orig, 'old\n'),
        hooks: {
          beforeMutation: () => {
            f.state.failUnlinkOnce = true;
          },
        },
      }),
    ).toThrow(/unlinkat of swapped pre-image failed/);
  });

  it('post-image: absent, digest mismatch, and mode mismatch via afterMutation tampering', () => {
    let f = seed();
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: { afterMutation: () => f.state.files.delete(`${ROOT}/c.txt`) },
      }),
    ).toThrow(/post-image absent/);
    f = seed();
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {
          afterMutation: () =>
            (f.state.files.get(`${ROOT}/c.txt`)!.content = Buffer.from('tampered')),
        },
      }),
    ).toThrow(/post-image digest mismatch/);
    f = seed();
    expect(() =>
      new PosixApplyBackend(f.koffi).writeFile({
        rootDir: ROOT,
        relPath: 'c.txt',
        content: Buffer.from('x'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {
          afterMutation: () => {
            f.state.files.get(`${ROOT}/c.txt`)!.mode = 0o777;
          },
        },
      }),
    ).toThrow(/post-image mode mismatch/);
  });

  it('removeFile: exchange restore on substitution, unlink trash / placeholder failures', () => {
    let f = seed();
    const orig = f.state.files.get(`${ROOT}/a.txt`)!;
    expect(() =>
      new PosixApplyBackend(f.koffi).removeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        expectedIdentity: ident(orig, 'old\n'),
        hooks: {
          beforeMutation: () =>
            f.state.files.set(`${ROOT}/a.txt`, { ...orig, ino: orig.ino + 999 }),
        },
      }),
    ).toThrow(/changed during exchange; restored/);
    f = seed();
    f.state.failUnlinkTrash = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).removeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        expectedIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!, 'old\n'),
        hooks: {},
      }),
    ).toThrow(/unlinkat of verified trash failed/);
    f = seed();
    f.state.failUnlinkPlaceholder = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).removeFile({
        rootDir: ROOT,
        relPath: 'a.txt',
        expectedIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!, 'old\n'),
        hooks: {},
      }),
    ).toThrow(/unlinkat of placeholder failed/);
  });

  it('moveFile exchange: restores on substitution and throws when unlinking the swapped destination fails', () => {
    let f = seed();
    const a = f.state.files.get(`${ROOT}/a.txt`)!;
    const b = f.state.files.get(`${ROOT}/b.txt`)!;
    expect(() =>
      new PosixApplyBackend(f.koffi).moveFile({
        rootDir: ROOT,
        fromRelPath: 'a.txt',
        toRelPath: 'b.txt',
        sourceIdentity: ident(a, 'old\n'),
        destIdentity: ident(b, 'B\n'),
        hooks: {
          beforeMutation: () => f.state.files.set(`${ROOT}/a.txt`, { ...a, ino: a.ino + 999 }),
        },
      }),
    ).toThrow(/identity changed during move exchange; restored/);
    f = seed();
    f.state.failUnlinkPlaceholder = true;
    expect(() =>
      new PosixApplyBackend(f.koffi).moveFile({
        rootDir: ROOT,
        fromRelPath: 'a.txt',
        toRelPath: 'b.txt',
        sourceIdentity: ident(f.state.files.get(`${ROOT}/a.txt`)!, 'old\n'),
        destIdentity: ident(f.state.files.get(`${ROOT}/b.txt`)!, 'B\n'),
        hooks: {},
      }),
    ).toThrow(/unlinkat of swapped destination failed/);
  });
});
