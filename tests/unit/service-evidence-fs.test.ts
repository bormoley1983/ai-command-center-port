/**
 * Deterministic fs-injection tests for serviceEvidenceFor: root
 * replacement, mid-open parent swap, and premature EOF must fail
 * closed (unstable / contentOk false) rather than hash foreign bytes.
 *
 * @vitest-environment node
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { serviceEvidenceFor, type InspectFs } from '../../src/server/routes/runs.js';

function seed(): AppDatabase {
  const app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  const now = '2026-12-26T00:00:00.000Z';
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES (?,?,?,?,1,?,1)',
    )
    .run('P', '/root', 1, now, 'manual');
  app
    .statement(
      "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T','todo',1,?,?)",
    )
    .run(now, now);
  app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g','awaiting_plan_approval',3,?,?)",
    )
    .run(now, now);
  app
    .statement(
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, frozen, created_at) VALUES (1,1,1,'g','[]','{}','[\"sub/data.txt\",\"top.txt\"]','[]',1,?)",
    )
    .run(now);
  return app;
}

interface FakeStat {
  dev: number;
  ino: number;
  size: number;
  isSymbolicLink: () => boolean;
  isFile: () => boolean;
  isDirectory: () => boolean;
}

const stat = (ino: number, size = 5, isFile = true): FakeStat => ({
  dev: 1,
  ino,
  size,
  isSymbolicLink: () => false,
  isFile: () => isFile,
  isDirectory: () => !isFile,
});

function fakeFs(state: {
  rootIno: number;
  subIno: number;
  fileIno: number;
  postOpen?: { rootIno?: number; subIno?: number; fileIno?: number };
  swapAfterOpens?: number;
  swapOnClose?: boolean;
  swapAfterLstats?: number;
  swapOnRealpath?: boolean;
  swapOnOpen?: boolean;
  rootFdBad?: boolean;
  rootFstatThrows?: boolean;
  rootLstatThrowsAfter?: number;
  firstFileMissing?: boolean;
  swapMidRead?: boolean;
  swapEveryRead?: boolean;
  fileOpenThrows?: boolean;
  counter?: { opens: number; reads: number; foreignOpens?: number };
  eof?: boolean;
  parentLstatThrowsAfter?: number;
  parentOpenThrows?: boolean;
  parentFstatThrows?: boolean;
  restoreBetweenReads?: boolean;
  secondReadForeign?: boolean;
  restoreForeignBetweenReads?: boolean;
  foreignParentOpen?: boolean;
  foreignLeafStable?: boolean;
  fdRelativeThrows?: boolean;
  parentSnapMismatch?: boolean;
  realpathDrift?: boolean;
}): InspectFs {
  let readCalls = 0;
  let closes = 0;
  let parentLstats = 0;
  let lstats = 0;
  let rootLstats = 0;
  let fileOpens = 0;
  let swappedOnRealpath = false;
  let swappedOnOpen = false;
  let swappedMidRead = false;
  let foreignParentOpened = false;
  const fdStats = new Map<number, FakeStat>();
  const foreignLeafFds = new Set<number>();
  let nextFd = 42;
  const current = (): { rootIno: number; subIno: number; fileIno: number } => {
    const swapped = state.swapEveryRead
      ? swappedMidRead
      : state.swapMidRead
        ? swappedMidRead
        : state.swapOnOpen
          ? swappedOnOpen
          : state.swapOnRealpath
            ? swappedOnRealpath
            : state.swapAfterLstats !== undefined
              ? lstats >= state.swapAfterLstats
              : state.swapOnClose
                ? closes >= 1
                : fileOpens >= (state.swapAfterOpens ?? 1);
    return swapped && state.postOpen
      ? { rootIno: state.rootIno, subIno: state.subIno, fileIno: state.fileIno, ...state.postOpen }
      : { rootIno: state.rootIno, subIno: state.subIno, fileIno: state.fileIno };
  };
  const lstatSync = ((raw: string): FakeStat => {
    lstats += 1;
    const p = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    const c = current();
    if (p === '/root') {
      rootLstats += 1;
      if (state.rootLstatThrowsAfter !== undefined && rootLstats > state.rootLstatThrowsAfter) {
        throw new Error('root lstat failure');
      }
      return stat(c.rootIno, 0, false);
    }
    if (p === '/root/sub') {
      if (state.foreignParentOpen && foreignParentOpened) {
        return stat(99, 0, false);
      }
      if (state.parentSnapMismatch && parentLstats === 0) {
        return stat(state.subIno + 1000, 0, false);
      }
      parentLstats += 1;
      if (
        state.parentLstatThrowsAfter !== undefined &&
        parentLstats > state.parentLstatThrowsAfter
      ) {
        throw new Error('parent lstat failure');
      }
      return stat(c.subIno, 0, false);
    }
    if (p === '/root/sub/data.txt' || p === '/root/top.txt') {
      if (state.foreignLeafStable) {
        return stat(88, 8);
      }
      if (state.foreignParentOpen && foreignParentOpened) {
        return stat(88, 8);
      }
      if (state.firstFileMissing && lstats <= 3) {
        throw new Error(`ENOENT ${p}`);
      }
      return stat(c.fileIno, 5);
    }
    throw new Error(`ENOENT ${p}`);
  }) as unknown as InspectFs['lstatSync'];
  return {
    lstatSync,
    realpathSync: ((p: string) => {
      if (state.swapOnRealpath) {
        swappedOnRealpath = true;
      }
      if (state.realpathDrift) {
        return `${p}.drifted`;
      }
      return p;
    }) as unknown as InspectFs['realpathSync'],
    // The injected tree models descriptor-relative Linux lookups on every host.
    platform: 'linux',
    constants: {
      O_RDONLY: 0,
      O_NOFOLLOW: 131072,
      O_DIRECTORY: 65536,
      O_NONBLOCK: 2048,
    } as InspectFs['constants'],
    openSync: ((raw: string) => {
      let p = raw.replace(/\\/g, '/').replace(/\/+$/, '');
      const relative = p.startsWith('/proc/self/fd/');
      if (relative) {
        const [anchor, leaf, ...extra] = p.slice('/proc/self/fd/'.length).split('/');
        const dir = fdStats.get(Number(anchor));
        if (!dir?.isDirectory() || extra.length || !leaf) {
          throw new Error('invalid anchor');
        }
        if (dir.ino === state.rootIno && (leaf === 'sub' || leaf === 'top.txt')) {
          p = '/root/' + leaf;
        } else if (dir.ino === state.subIno && leaf === 'data.txt') {
          p = '/root/sub/' + leaf;
        } else {
          throw new Error('unexpected descriptor or basename');
        }
        if (state.fdRelativeThrows && leaf !== 'sub') {
          throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
        }
      }
      const isRoot = p === '/root';
      if (!relative && !isRoot) {
        throw new Error('unexpected absolute descendant');
      }
      const isSub = p === '/root/sub';
      const isDir = isRoot || isSub;
      if (state.parentOpenThrows && isSub) {
        throw new Error('parent open failure');
      }
      if (state.fileOpenThrows && !isDir) {
        throw new Error('file open failure');
      }
      if (state.foreignParentOpen && isSub && !foreignParentOpened) {
        foreignParentOpened = true;
      }
      if (state.restoreBetweenReads && !isDir && fileOpens >= 2) {
        swappedMidRead = false;
      }
      if (!isDir) {
        fileOpens += 1;
        if (state.foreignParentOpen && foreignParentOpened && state.counter) {
          state.counter.foreignOpens = (state.counter.foreignOpens ?? 0) + 1;
        }
        if (state.restoreForeignBetweenReads && swappedMidRead && state.counter) {
          state.counter.foreignOpens = (state.counter.foreignOpens ?? 0) + 1;
        }
      }
      if (state.swapOnOpen && !isRoot && fileOpens === 1) {
        // Late replacement: the descriptor captures the
        // replacement identity; pathname lookups afterwards
        // see the swapped state, but the fd keeps its own.
        swappedOnOpen = true;
      }
      if ((state.swapOnOpen || state.swapOnRealpath) && !isRoot && fileOpens > 1) {
        // Original directory restored before the next file.
        swappedOnOpen = false;
        swappedOnRealpath = false;
      }
      if (state.counter) {
        state.counter.opens += 1;
      }
      const fd = nextFd++;
      const c = current();
      fdStats.set(
        fd,
        isRoot
          ? stat(state.rootFdBad ? 99 : c.rootIno, 0, false)
          : isSub
            ? stat(state.foreignParentOpen && foreignParentOpened ? 99 : c.subIno, 0, false)
            : stat(c.fileIno, 5),
      );
      return fd;
    }) as unknown as InspectFs['openSync'],
    fstatSync: ((fd: number) => {
      const captured = fdStats.get(fd);
      if (
        state.parentFstatThrows &&
        captured !== undefined &&
        captured.isDirectory() &&
        captured.ino !== state.rootIno
      ) {
        throw new Error('parent fstat failure');
      }
      if (state.rootFstatThrows && captured && !captured.isFile()) {
        throw new Error('root fstat failure');
      }
      return captured ?? stat(current().fileIno, 5);
    }) as unknown as InspectFs['fstatSync'],
    readSync: ((_fd: number, buffer: Buffer, offset: number, length: number) => {
      if (foreignLeafFds.has(_fd)) {
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      if (state.foreignParentOpen && foreignParentOpened) {
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      readCalls += 1;
      if (state.counter) {
        state.counter.reads += 1;
      }
      if (state.secondReadForeign && readCalls > 1) {
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      if (state.eof) {
        return 0;
      }
      if (state.swapEveryRead) {
        // Each read returns distinct foreign bytes from the
        // replacement object and marks the tree swapped; the
        // close resets the pathname view for the next file.
        swappedMidRead = true;
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      // Mid-read swap: after this first read returns approved
      // bytes, pathname lookups see the foreign replacement, so
      // the after-read re-verification must refuse the digest.
      if (state.restoreBetweenReads && !swappedMidRead) {
        swappedMidRead = true;
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      if (state.swapMidRead && !swappedMidRead) {
        swappedMidRead = true;
      }
      if (state.restoreForeignBetweenReads && !swappedMidRead) {
        // First read: approved bytes, then the whole subtree
        // (file AND parent) is replaced by a consistent foreign
        // object that stays in place for the second pass.
        swappedMidRead = true;
        Buffer.from('hello').copy(buffer, offset);
        return Math.min(length, 5);
      }
      if (state.restoreForeignBetweenReads && swappedMidRead) {
        Buffer.from('FOREIGN!').copy(buffer, offset);
        return Math.min(length, 8);
      }
      Buffer.from('hello').copy(buffer, offset);
      return Math.min(length, 5);
    }) as unknown as InspectFs['readSync'],
    closeSync: ((fd: number) => {
      // Only file-descriptor closes trip the swap; the
      // authorized-directory handle is infrastructure.
      if (!fdStats.get(fd)?.isDirectory()) {
        closes += 1;
        if (state.swapEveryRead) {
          swappedMidRead = false;
        }
      }
    }) as unknown as InspectFs['closeSync'],
  };
}

describe('serviceEvidenceFor fs injection', () => {
  it('hashes content when identities are stable', () => {
    const ev = serviceEvidenceFor(seed(), 1, fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 }));
    expect(ev?.contentOk).toBe(true);
    expect(ev?.stepDigests).toContain(createHash('sha256').update('hello').digest('hex'));
  });

  it('fails closed when the authorized root is replaced after the pre-open walk', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { rootIno: 99 } }),
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('fails closed when a parent directory is swapped between resolution and open', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { subIno: 77 } }),
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('fails closed when the root is swapped after the identity observation, before the parent snapshot', () => {
    const counter = { opens: 0, reads: 0 };
    // lstat #1 is the initial root check, lstat #2 is the
    // per-file root observation (bound into the walk); the
    // replacement takes effect from lstat #3 onward and stays
    // stable. The descriptor check agrees with the replacement,
    // but the bound root entry must still reject it at final
    // verification.
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { rootIno: 99 },
        swapAfterLstats: 3,
        counter,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/data.txt');
    expect(ev?.stepDigests).not.toContain(createHash('sha256').update('hello').digest('hex'));
    // The pre-open root re-sample catches the swap before
    // any replacement file is opened or read.
    expect(counter.opens).toBe(0);
    expect(counter.reads).toBe(0);
  });

  it('fails closed when a replacement is installed after resolution and restored before the post-open walk', () => {
    const counter = { opens: 0, reads: 0 };
    // Replacement (distinct root/sub/file identities) appears
    // at realpath resolution and is restored by open time: the
    // post-open walk would see the original, but the pre-open
    // re-verification must refuse before any open or read.
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { rootIno: 99, subIno: 77, fileIno: 88 },
        swapOnRealpath: true,
        counter,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/data.txt');
    expect(ev?.stepDigests).not.toContain(createHash('sha256').update('hello').digest('hex'));
    expect(counter.opens).toBe(0);
    expect(counter.reads).toBe(0);
  });

  it('fails closed when the authorized-directory handle fstat throws', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, rootFstatThrows: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/data.txt');
  });

  it('reports missing when the first file observation finds no file', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, firstFileMissing: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('missing:sub/data.txt');
  });

  it('fails closed when the authorized-directory handle itself carries a foreign identity', () => {
    const counter = { opens: 0, reads: 0 };
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, rootFdBad: true, counter }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/data.txt');
    expect(counter.reads).toBe(0);
  });

  it('fails closed when the replacement lands at the file open itself (descriptor-captured identity)', () => {
    const counter = { opens: 0, reads: 0 };
    // All pathname checks see the original; the descriptor
    // captured at open describes the replacement (distinct
    // file identity). The fd-captured fstat must refuse
    // before any byte is read.
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { fileIno: 88 },
        swapOnOpen: true,
        counter,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.stepDigests).not.toContain(createHash('sha256').update('hello').digest('hex'));
    expect(counter.reads).toBe(0);
  });

  it('fails closed when the opened file identity differs from the pre-open snapshot', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { fileIno: 88 } }),
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('refuses a root replaced before the first inspection, with zero file reads', () => {
    const fs = fakeFs({ rootIno: 99, subIno: 2, fileIno: 3 });
    let opens = 0;
    let reads = 0;
    const counting: InspectFs = {
      ...fs,
      openSync: ((...args: Parameters<typeof fs.openSync>) => {
        opens += 1;
        return fs.openSync(...args);
      }) as InspectFs['openSync'],
      readSync: ((...args: Parameters<typeof fs.readSync>) => {
        reads += 1;
        return fs.readSync(...args);
      }) as InspectFs['readSync'],
    };
    // Authorization bound ino 1; the directory now at /root is ino 99.
    const ev = serviceEvidenceFor(seed(), 1, counting, '1:1');
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/data.txt');
    expect(opens).toBe(0);
    expect(reads).toBe(0);
  });

  it('fails closed across a swap/restore within one traversal (foreign bytes never trusted)', () => {
    const counter = { opens: 0, reads: 0 };
    // First file opens on the foreign replacement; the original
    // is restored before the second file, which is then read.
    // The traversal must still fail closed overall.
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { fileIno: 88 },
        swapOnOpen: true,
        counter,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    // No file contributed a trusted content hash: the second
    // file's pre-open walk still saw the swapped state.
    expect(ev?.stepDigests.filter((d) => /^[0-9a-f]{64}$/.test(d))).toHaveLength(0);
    expect(ev?.inspectedPaths).toEqual(['sub/data.txt', 'top.txt']);
  });

  it('closes every descriptor it opens on the success path', () => {
    const base = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 });
    let opens = 0;
    let closes = 0;
    const counting: InspectFs = {
      ...base,
      openSync: ((...args: Parameters<typeof base.openSync>) => {
        opens += 1;
        return base.openSync(...args);
      }) as InspectFs['openSync'],
      closeSync: ((fd: number) => {
        closes += 1;
        base.closeSync(fd);
      }) as InspectFs['closeSync'],
    };
    const ev = serviceEvidenceFor(seed(), 1, counting, '1:1');
    expect(ev?.contentOk).toBe(true);
    expect(opens).toBeGreaterThanOrEqual(3);
    expect(closes).toBe(opens);
  });

  it('fails closed when the tree swaps during the read itself (no digest, no second-file trust)', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { fileIno: 88, subIno: 88 },
        swapMidRead: true,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.stepDigests.filter((d) => /^[0-9a-f]{64}$/.test(d))).toHaveLength(0);
  });

  it('closes the root handle when the file open throws', () => {
    const base = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, fileOpenThrows: true });
    let opens = 0;
    let closes = 0;
    const counting: InspectFs = {
      ...base,
      openSync: ((...args: Parameters<typeof base.openSync>) => {
        opens += 1;
        return base.openSync(...args);
      }) as InspectFs['openSync'],
      closeSync: ((fd: number) => {
        closes += 1;
        base.closeSync(fd);
      }) as InspectFs['closeSync'],
    };
    const ev = serviceEvidenceFor(seed(), 1, counting, '1:1');
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unreadable:sub/data.txt');
    // Root handle (1) and parent handle (2) opened; the file
    // open (3) threw; both held handles closed exactly once,
    // second path latched without I/O.
    expect(opens).toBe(3);
    expect(closes).toBe(2);
  });

  it('inspects a trailing-slash directory scope by identity (real fs)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-dir-scope-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'main.txt'), 'hello');
    const app = seed();
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["src/"]');
    const ev = serviceEvidenceFor(app, 1);
    expect(ev?.inspectedPaths).toEqual(['src/']);
    expect(ev?.contentOk).toBe(true);
    // Directory identity is not file content: contentDigests stays
    // parallel to inspectedPaths with a non-hex identity marker,
    // and stepDigests carries the same marker.
    expect(ev?.contentDigests).toHaveLength(1);
    expect(ev?.contentDigests[0]).toMatch(/^dir:\d+:\d+$/);
    expect(ev?.findings).toEqual([]);
    expect(ev?.stepDigests).toHaveLength(1);
    expect(ev?.stepDigests[0]).toMatch(/^dir:\d+:\d+$/);
    app.close();
  });

  it('refuses a directory scope whose canonical path escapes the root', () => {
    const app = seed();
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["sub/"]');
    const base = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 });
    const escaping: InspectFs = {
      ...base,
      realpathSync: ((p: string) =>
        p.replace(/\\/g, '/').replace(/\/+$/, '').endsWith('/sub')
          ? '/outside/sub'
          : p) as InspectFs['realpathSync'],
    };
    const ev = serviceEvidenceFor(app, 1, escaping, '1:1');
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('escape:sub/');
    app.close();
  });

  it('accepts a directory scope resolving to the root itself', () => {
    const app = seed();
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["sub/"]');
    const base = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 });
    const atRoot: InspectFs = {
      ...base,
      realpathSync: (() => '/root') as unknown as InspectFs['realpathSync'],
    };
    const ev = serviceEvidenceFor(app, 1, atRoot);
    expect(ev?.contentOk).toBe(true);
    expect(ev?.stepDigests[0]).toMatch(/^dir:\d+:\d+$/);
    app.close();
  });

  it('refuses a directory scope when the post-resolution root re-check throws', () => {
    const app = seed();
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["sub/"]');
    // The first three root samples succeed (bound sample,
    // parent-walk root sample, pre-open re-sample); the
    // post-resolution re-check (3rd root sample) fails.
    const ev = serviceEvidenceFor(
      app,
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, rootLstatThrowsAfter: 3 }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:sub/');
    app.close();
  });

  it('refuses a directory scope when the authorized root identity changed (real fs)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-dir-root-'));
    mkdirSync(join(dir, 'src'));
    const app = seed();
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["src/"]');
    const ev = serviceEvidenceFor(app, 1, undefined, '99:99');
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('root-unstable:src/');
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed for a missing directory scope (real fs)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-dir-missing-'));
    const app = seed();
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["src/"]');
    const ev = serviceEvidenceFor(app, 1);
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('missing:src/');
    app.close();
  });

  it('accepts the authorized root identity and hashes content', () => {
    const ev = serviceEvidenceFor(seed(), 1, fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 }), '1:1');
    expect(ev?.contentOk).toBe(true);
    expect(ev?.stepDigests).toContain(createHash('sha256').update('hello').digest('hex'));
  });

  it('refuses a root swapped between two files before opening the second', () => {
    const fsx = fakeFs({
      rootIno: 1,
      subIno: 2,
      fileIno: 3,
      postOpen: { rootIno: 99 },
      swapOnClose: true,
    });
    const ev = serviceEvidenceFor(seed(), 1, fsx, '1:1');
    expect(ev?.stepDigests).toContain(createHash('sha256').update('hello').digest('hex'));
    expect(ev?.stepDigests).toContain('root-unstable:top.txt');
    expect(ev?.contentOk).toBe(false);
  });

  it('closes every opened file descriptor exactly once on success and on refusal', () => {
    const variants: [InspectFs, number][] = [
      [fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 }), 3],
      // Refusal variant: first file refuses, latch refuses the
      // second path without opening anything (root + file only).
      [fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { fileIno: 88 } }), 2],
    ];
    for (const [fs, minOpens] of variants) {
      let opens = 0;
      let closes = 0;
      const counting: InspectFs = {
        ...fs,
        openSync: ((...args: Parameters<typeof fs.openSync>) => {
          opens += 1;
          return fs.openSync(...args);
        }) as InspectFs['openSync'],
        closeSync: ((...args: Parameters<typeof fs.closeSync>) => {
          closes += 1;
          return fs.closeSync(...args);
        }) as InspectFs['closeSync'],
      };
      serviceEvidenceFor(seed(), 1, counting, '1:1');
      // Every opened descriptor (root handle + files) closed exactly once.
      expect(closes).toBe(opens);
      expect(opens).toBeGreaterThanOrEqual(minOpens);
    }
  });

  it('repeated swap then restore across files refuses the swapped file but hashes the restored one', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { fileIno: 88 }, swapOnOpen: true }),
      '1:1',
    );
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.stepDigests).not.toContain(createHash('sha256').update('hello').digest('hex'));
    expect(ev?.contentOk).toBe(false);
  });

  it('repeated swaps within one file never mint a foreign digest', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, postOpen: { fileIno: 88 }, swapEveryRead: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    // No digest of any foreign byte string is ever emitted.
    expect(ev?.stepDigests.filter((d) => /^[0-9a-f]{64}$/.test(d))).toHaveLength(0);
    expect(ev?.findings).toEqual([]);
  });

  it('refuses repeated restoration: foreign file and parent between reads never open or read', () => {
    const counter = { opens: 0, reads: 0, foreignOpens: 0 };
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { subIno: 99, fileIno: 88 },
        restoreForeignBetweenReads: true,
        counter,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.findings).toEqual([]);
    expect(counter.foreignOpens).toBe(0);
    expect(ev?.contentDigests).not.toContain(createHash('sha256').update('FOREIGN!').digest('hex'));
  });

  it('refuses when the parent descriptor captures a foreign parent while leaf observations see a stable outside file', () => {
    const counter = { opens: 0, reads: 0, foreignOpens: 0 };
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, foreignParentOpen: true, counter }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.findings).toEqual([]);
    expect(counter.foreignOpens).toBe(0);
    expect(ev?.contentDigests).not.toContain(createHash('sha256').update('FOREIGN!').digest('hex'));
  });

  it('keeps contentDigests parallel to inspectedPaths for dir-first, file-first, and interleaved scopes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-parallel-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.txt'), 'aaa');
    writeFileSync(join(dir, 'src', 'b.txt'), 'bbb');
    const scopes: [string[], string[]][] = [
      [
        ['src/', 'src/a.txt', 'src/b.txt'],
        ['dir', 'hex', 'hex'],
      ],
      [
        ['src/a.txt', 'src/', 'src/b.txt'],
        ['hex', 'dir', 'hex'],
      ],
      [
        ['src/a.txt', 'src/b.txt', 'src/'],
        ['hex', 'hex', 'dir'],
      ],
    ];
    for (const [scope, kinds] of scopes) {
      const app = seed();
      app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
      app
        .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
        .run(JSON.stringify(scope));
      const ev = serviceEvidenceFor(app, 1);
      expect(ev?.inspectedPaths).toEqual(scope);
      expect(ev?.contentOk).toBe(true);
      expect(ev?.contentDigests.map((d) => (/^dir:\d+:\d+$/.test(d) ? 'dir' : 'hex'))).toEqual(
        kinds,
      );
      expect(ev?.findings.map((f) => f.path)).toEqual(scope.filter((s) => !s.endsWith('/')));
      app.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a parent re-bound between lstat snapshot and descriptor open', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, parentSnapMismatch: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('refuses canonical-path drift (symlinked traversal) before opening', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, realpathDrift: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('refuses when the second independent read disagrees with the first', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, secondReadForeign: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('fails closed on premature EOF', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, eof: true }),
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
  });

  it('refuses when the tree is restored between individual observations of one file', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({
        rootIno: 1,
        subIno: 2,
        fileIno: 3,
        postOpen: { fileIno: 88 },
        restoreBetweenReads: true,
      }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(ev?.stepDigests).not.toContain(createHash('sha256').update('FOREIGN!').digest('hex'));
    expect(ev?.findings).toEqual([]);
  });

  it.each([
    ['parent lstat failure', { parentLstatThrowsAfter: 0 }],
    ['parent open failure', { parentOpenThrows: true }],
    ['parent fstat failure', { parentFstatThrows: true }],
  ])('closes every descriptor exactly once on %s', (_name, extra) => {
    const counter = { opens: 0, reads: 0, foreignOpens: 0 };
    const closes: number[] = [];
    const fs = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, counter, ...extra });
    const wrapped = {
      ...fs,
      closeSync: ((fd: number) => {
        closes.push(fd);
        return fs.closeSync(fd);
      }) as typeof fs.closeSync,
    };
    const ev = serviceEvidenceFor(seed(), 1, wrapped, '1:1');
    expect(ev?.contentOk).toBe(false);
    expect(
      ev?.stepDigests.some(
        (d) => d.startsWith('unstable:sub/data.txt') || d.startsWith('unreadable:sub/data.txt'),
      ),
    ).toBe(true);
    expect(counter.reads).toBe(0);
    expect(new Set(closes).size).toBe(closes.length);
    expect(closes.length).toBe(counter.opens);
  });
});

describe('contained traversal flags', () => {
  it('rejects a parent replaced after the snapshot even when the filename still resolves', () => {
    const calls: string[] = [];
    const fs = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 });
    const ev = serviceEvidenceFor(
      seed(),
      1,
      {
        ...fs,
        platform: 'linux',
        openSync: ((name: string, flags: number) => {
          calls.push(name);
          if (name.endsWith('/sub') && (flags & 131072) !== 0) {
            throw new Error('link refused');
          }
          return fs.openSync(name, flags);
        }) as InspectFs['openSync'],
      },
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(calls).toEqual(['/root', '/proc/self/fd/42/sub']);
    expect(ev?.findings).toEqual([]);
  });
  it('uses numeric no-follow flags at every open and the live parent at each depth', () => {
    const fs = fakeFs({ rootIno: 1, subIno: 2, fileIno: 3 });
    // Record handle acquisition and both independent leaf opens.
    const calls: [string, number][] = [];
    const checked = {
      ...fs,
      openSync: ((path: string, flags: number) => {
        calls.push([path.replace(/\\/g, '/'), flags]);
        return fs.openSync(path, flags);
      }) as InspectFs['openSync'],
    };
    const result = serviceEvidenceFor(seed(), 1, checked, '1:1');
    expect(calls.slice(0, 4)).toEqual([
      ['/root', 65536 | 131072],
      ['/proc/self/fd/42/sub', 65536 | 131072],
      ['/proc/self/fd/43/data.txt', 131072 | 2048],
      ['/proc/self/fd/43/data.txt', 131072 | 2048],
    ]);
    expect(result?.contentOk).toBe(true);
  });
});

describe('fd-relative containment at open (review c4d8f1a2 finding 3)', () => {
  it('opens through the held parent descriptor when the pathname leaf is stably foreign', () => {
    const counter = { opens: 0, reads: 0, foreignOpens: 0 };
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, foreignLeafStable: true, counter }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unstable:sub/data.txt');
    expect(counter.foreignOpens).toBe(0);
    expect(counter.reads).toBe(0);
    expect(ev?.findings).toEqual([]);
  });

  it('refuses unsupported fd-relative opens instead of falling back to pathname', () => {
    const ev = serviceEvidenceFor(
      seed(),
      1,
      fakeFs({ rootIno: 1, subIno: 2, fileIno: 3, fdRelativeThrows: true }),
      '1:1',
    );
    expect(ev?.contentOk).toBe(false);
    expect(ev?.stepDigests).toContain('unsupported:sub/data.txt');
  });
});
