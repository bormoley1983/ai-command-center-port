/**
 * F6-1 preflight defensive-branch coverage (mocked node:fs handle calls).
 *
 * The path guard refuses symlinks, hard links and special files BEFORE
 * preflight captures the live identity, and a swap between guard
 * resolution and capture cannot be produced with real fixtures — so
 * liveIdentity's refused identities, its verified-handle dev/ino check
 * and its fail-closed catch, and the content presence check's catch,
 * are only reachable with controlled openSync/fstatSync/closeSync.
 *
 * This suite simulates the TOCTOU window: the guard's lstat succeeds
 * (real file), then the VERIFIED-HANDLE capture (open once with
 * O_NOFOLLOW + fstat + read through the fd) sees a swapped/refused/
 * uncapturable identity (round-7 finding 1).
 *
 * Everything else (DB, guard canonicalization, digests, real reads)
 * stays real; only openSync/fstatSync/closeSync are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  constants,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import type { ProposalOperationRecord } from '../../src/server/proposals/store.js';
import { preflightProposal, type PreflightResult } from '../../src/server/workspace/preflight.js';

/** Holder so tests can delegate back to the REAL fs functions. */
const fsActual = vi.hoisted(() => ({
  current: undefined as undefined | typeof import('node:fs'),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsActual.current = actual;
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    closeSync: vi.fn(actual.closeSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const openMock = vi.mocked((await import('node:fs')).openSync);
const fstatMock = vi.mocked((await import('node:fs')).fstatSync);
const closeMock = vi.mocked((await import('node:fs')).closeSync);
const readMock = vi.mocked((await import('node:fs')).readFileSync);

interface FakeStats {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
  isCharacterDevice(): boolean;
  isBlockDevice(): boolean;
  size: number;
  mode: number;
  nlink: number;
  dev: number;
  ino: number;
}

function fakeStats(overrides: Partial<FakeStats> = {}): FakeStats {
  return {
    isSymbolicLink: () => false,
    isFile: () => false,
    isDirectory: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isCharacterDevice: () => false,
    isBlockDevice: () => false,
    size: 0,
    mode: 0o100644,
    nlink: 1,
    dev: 0,
    ino: 0,
    ...overrides,
  };
}

function errno(code: string): Error {
  const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function op(
  overrides: Partial<ProposalOperationRecord> & { relPath: string },
): ProposalOperationRecord {
  return {
    id: 1,
    proposalId: 'proposal-1',
    ordinal: 0,
    operationId: 'op-1',
    baseIdentity: null,
    proposedIdentity: null,
    ...overrides,
  };
}

function fileIdentity(content: string): string {
  return JSON.stringify({
    kind: 'file',
    digest: sha256(content),
    size: Buffer.byteLength(content),
    executable: false,
  });
}

function run(
  operations: readonly ProposalOperationRecord[],
  contentOptions?: { privateDataDir?: string },
): PreflightResult {
  return preflightProposal(app, {
    projectId,
    rootPath: workspaceRoot,
    operations,
    contentOptions,
  });
}

const ORIGINAL = 'original\n'; // 9 bytes
// Proposal relPaths are normalized to forward slashes by preflight;
// the filesystem fixture lives at join(workspaceRoot, 'src', 'target.ts').
const TARGET = 'src/target.ts';

beforeEach(() => {
  vi.clearAllMocks();
  // Restore the REAL defaults for every mocked handle call (a previous
  // test's mockImplementation must never leak into the next test).
  openMock.mockImplementation(fsActual.current!.openSync as never);
  fstatMock.mockImplementation(fsActual.current!.fstatSync as never);
  closeMock.mockImplementation(fsActual.current!.closeSync as never);
  readMock.mockImplementation(fsActual.current!.readFileSync as never);
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-1-preflight-mock-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'src', 'target.ts'), ORIGINAL);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('preflight verified-handle live capture (mocked open/fstat/close)', () => {
  it('records identity-uncapturable when the verified handle cannot be opened', () => {
    // TOCTOU: the guard resolved the real path; the capture open fails.
    openMock.mockImplementation(() => {
      throw new Error('simulated open failure (TOCTOU)');
    });

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const uncapturable = result.conflicts.filter((c) => c.kind === 'identity-uncapturable');
    expect(uncapturable).toHaveLength(1);
    expect(uncapturable[0]?.detail).toContain('could not be captured');
    expect(result.identities[0]?.live).toBeNull();
  });

  it('refuses a symlink substitution observed through the handle (ELOOP)', () => {
    // O_NOFOLLOW on a path that became a symlink after guard resolution:
    // open fails with ELOOP -> refused identity 'other', never absent.
    openMock.mockImplementation(() => {
      throw errno('ELOOP');
    });

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const refused = result.conflicts.filter(
      (c) => c.kind === 'unsafe-path' && c.detail.includes('special file or link identity'),
    );
    expect(refused).toHaveLength(1);
    expect(result.identities[0]?.live).toEqual({ kind: 'other' });
  });

  it('fails closed when the opened object differs from the guard-resolved dev/ino (deterministic swap)', () => {
    // The guard's lstat saw the REAL file (real dev/ino). The handle's
    // fstat reports a DIFFERENT dev/ino: the target was replaced between
    // guard resolution and capture (replace-by-rename / symlink swap).
    // The capture must fail closed instead of reading through the swap.
    const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(() => 987654); // fake fd
    fstatMock.mockImplementation((() =>
      fakeStats({
        isFile: () => true,
        size: 9,
        mode: 0o100644,
        dev: real.dev + 1,
        ino: real.ino,
      })) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const uncapturable = result.conflicts.filter((c) => c.kind === 'identity-uncapturable');
    expect(uncapturable).toHaveLength(1);
    expect(result.identities[0]?.live).toBeNull();
  });

  it('refuses a live identity that is a special file observed through the handle', () => {
    // Not a link, not a file, not a directory: special-file identity.
    // The fake stats must carry the guard-resolved dev/ino so the swap
    // check passes and the refused-identity branch is what fails.
    const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(() => 987654); // fake fd
    fstatMock.mockImplementation((() => fakeStats({ dev: real.dev, ino: real.ino })) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(
      result.conflicts.filter(
        (c) => c.kind === 'unsafe-path' && c.detail.includes('special file or link identity'),
      ),
    ).toHaveLength(1);
  });

  it('reports missing-content when the content presence check fails through the handle', () => {
    const digest = sha256('stored bytes\n');
    app
      .statement(
        "INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(digest);

    // Live capture stays REAL (the file matches the base); only the
    // content-object open fails -> fail-closed missing-content.
    openMock.mockImplementation(((path: unknown) => {
      if (String(path).endsWith(digest)) {
        throw new Error('simulated content presence failure');
      }
      return fsActual.current!.openSync(path as never, constants.O_RDONLY);
    }) as never);

    const result = run(
      [
        op({
          relPath: TARGET,
          baseIdentity: fileIdentity(ORIGINAL),
          proposedIdentity: JSON.stringify({ kind: 'file', digest, size: 13, contentStore: true }),
        }),
      ],
      { privateDataDir: join(sandboxRoot, 'private') },
    );
    expect(result.ok).toBe(false);
    const missing = result.conflicts.filter(
      (c) =>
        c.kind === 'missing-content' && c.detail.includes('not present in the content directory'),
    );
    expect(missing).toHaveLength(1);
  });

  it('reports base-drift when the live file gained the executable bit (finding 2)', () => {
    // Windows cannot set the exec bit, so the drift is simulated via the
    // mocked fstat THROUGH THE VERIFIED HANDLE: the handle's fstat
    // reports mode 0o100755 (with the guard-matching dev/ino, so the
    // swap check passes) while the saved base identity says
    // executable:false. identitiesMatch must compare the executable
    // bit, not just digest+size.
    const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
    fstatMock.mockImplementation((() =>
      fakeStats({
        isFile: () => true,
        size: 9,
        mode: 0o100755,
        dev: real.dev,
        ino: real.ino,
      })) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const drift = result.conflicts.filter((c) => c.kind === 'base-drift' && c.relPath === TARGET);
    expect(drift).toHaveLength(1);
    expect(drift[0]?.detail).toContain('differs from live state');
  });

  it('reports base-drift when the live file lost the executable bit (finding 2)', () => {
    const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
    fstatMock.mockImplementation((() =>
      fakeStats({
        isFile: () => true,
        size: 9,
        mode: 0o100644,
        dev: real.dev,
        ino: real.ino,
      })) as never);

    const base = JSON.stringify({
      kind: 'file',
      digest: sha256(ORIGINAL),
      size: 9,
      executable: true,
    });
    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: base,
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(
      result.conflicts.filter((c) => c.kind === 'base-drift' && c.relPath === TARGET),
    ).toHaveLength(1);
  });

  it('defaults checkedAt to the current time when no clock is injected', () => {
    // No mock overrides: the REAL verified-handle capture runs against
    // the real fixture (matches the base) -> preflight passes.
    const before = Date.now();
    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    const after = Date.now();
    const checkedAt = Date.parse(result.checkedAt);
    expect(Number.isNaN(checkedAt)).toBe(false);
    expect(checkedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(checkedAt).toBeLessThanOrEqual(after + 1000);
    expect(result.ok).toBe(true);
  });

  it('fails closed when the guard observed an existing target but the handle open returns ENOENT (round-8)', () => {
    // The guard resolved the REAL fixture file (exists:true, dev/ino
    // present), but the capture open reports ENOENT: the object was
    // deleted or an ancestor swapped between resolution and capture.
    // This must fail closed as identity-uncapturable — never as a
    // benign 'absent' that could be accepted against a base.
    openMock.mockImplementation(() => {
      throw errno('ENOENT');
    });

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const uncapturable = result.conflicts.filter(
      (conflict) => conflict.kind === 'identity-uncapturable',
    );
    expect(uncapturable).toHaveLength(1);
    expect(uncapturable[0]?.detail).toContain('could not be captured');
    // The removal must NOT surface as an absent live identity.
    expect(result.identities[0]?.live).toBeNull();
  });

  it('fails closed without reading bytes when a guard-absent target opens through a swapped ancestor (round-8)', () => {
    // Deterministic ancestor swap: remove the fixture so the guard
    // observes exists:false, then make the pathname "open" (a swapped
    // ancestor links to an outside directory whose file matches the
    // saved base). O_NOFOLLOW protects only the final component, so
    // containment of the opened object cannot be established:
    // preflight must fail closed as identity-uncapturable and must NOT
    // read the outside bytes through the uncontained handle.
    rmSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(() => 987654); // fake handle
    fstatMock.mockImplementation((() =>
      fakeStats({ isFile: () => true, size: 9, mode: 0o100644, dev: 1, ino: 2 })) as never);
    // Simulate the outside bytes matching the saved base IF anything
    // reads through the handle; the fix must never get there.
    readMock.mockImplementation(((fd: unknown) => {
      if (fd === 987654) {
        return Buffer.from(ORIGINAL, 'utf8');
      }
      return fsActual.current!.readFileSync(fd as never);
    }) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const uncapturable = result.conflicts.filter(
      (conflict) => conflict.kind === 'identity-uncapturable',
    );
    expect(uncapturable).toHaveLength(1);
    expect(result.identities[0]?.live).toBeNull();
    // No bytes were read through the uncontained handle.
    expect(readMock).not.toHaveBeenCalledWith(987654);
  });

  it('refuses a FIFO substituted for a guard-absent target without blocking (round-9)', () => {
    // The guard observed the target absent; a FIFO was substituted at
    // the path before capture. O_NONBLOCK makes the open return
    // immediately instead of waiting for a writer; the fstat special-file
    // check then refuses the identity as uncapturable — it must NOT be
    // reported as 'other' (which could match a base of 'other') and no
    // bytes may be read.
    rmSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(() => 987654); // fake handle
    fstatMock.mockImplementation((() =>
      fakeStats({ isFIFO: () => true, dev: 3, ino: 4 })) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: JSON.stringify({ kind: 'absent' }),
        proposedIdentity: fileIdentity('created\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const uncapturable = result.conflicts.filter(
      (conflict) => conflict.kind === 'identity-uncapturable',
    );
    expect(uncapturable).toHaveLength(1);
    expect(result.identities[0]?.live).toBeNull();
    expect(readMock).not.toHaveBeenCalledWith(987654);
  });

  it.each([
    ['FIFO', { isFIFO: (): boolean => true }],
    ['socket', { isSocket: (): boolean => true }],
    ['character device', { isCharacterDevice: (): boolean => true }],
    ['block device', { isBlockDevice: (): boolean => true }],
  ])(
    'refuses a %s swapped in over an existing file target (round-9)',
    (_label, special: Partial<FakeStats>) => {
      // Guard resolved the REAL fixture file; a special file replaced it
      // before capture. The handle opens with O_NONBLOCK (no writer
      // needed), the fake stats carry the guard-resolved dev/ino so the
      // swap check passes, and the special-file branch refuses the
      // identity as uncapturable. It must NOT be reported as 'other'
      // (which could match a base of 'other'), and no bytes may be read.
      const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
      openMock.mockImplementation(() => 987654); // fake handle
      fstatMock.mockImplementation((() =>
        fakeStats({ ...special, dev: real.dev, ino: real.ino })) as never);

      const result = run([
        op({
          relPath: TARGET,
          baseIdentity: fileIdentity(ORIGINAL),
          proposedIdentity: fileIdentity('updated\n'),
        }),
      ]);
      expect(result.ok).toBe(false);
      const uncapturable = result.conflicts.filter(
        (conflict) => conflict.kind === 'identity-uncapturable',
      );
      expect(uncapturable).toHaveLength(1);
      expect(result.identities[0]?.live).toBeNull();
      expect(readMock).not.toHaveBeenCalledWith(987654);
    },
  );

  it('reports a symlinked capture identity as refused "other", failing closed against any base (round-9)', () => {
    // The guard refuses links before capture in real flows; this belt-and-
    // braces branch covers a symlink observed THROUGH the capture handle:
    // the identity is reported as 'other' (never a file digest), so the
    // comparison fails closed against any recorded file/directory base and
    // no bytes are read through the unrefused handle.
    const real = lstatSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(() => 987654); // fake handle
    fstatMock.mockImplementation((() =>
      fakeStats({ isSymbolicLink: () => true, dev: real.dev, ino: real.ino })) as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.identities[0]?.live).toEqual({ kind: 'other' });
    expect(result.conflicts.some((conflict) => conflict.kind === 'identity-uncapturable')).toBe(
      false,
    );
    expect(readMock).not.toHaveBeenCalledWith(987654);
  });

  it('opens the capture handle with O_NONBLOCK on POSIX (round-9)', () => {
    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(true);
    const flags = openMock.mock.calls
      .map((call) => call[1])
      .filter((flag): flag is number => typeof flag === 'number');
    expect(flags.length).toBeGreaterThan(0);
    for (const flag of flags) {
      if (process.platform === 'win32') {
        // Windows has no FIFOs; the flag is intentionally POSIX-only.
        expect(flag & constants.O_NONBLOCK).toBe(0);
      } else {
        expect(flag & constants.O_NONBLOCK).not.toBe(0);
      }
    }
  });

  it('keeps the legitimate creation flow: guard-absent target with ENOENT stays absent (round-8)', () => {
    // The mirror of the unit suite's creation-proposal case, driven
    // through the mocked handle layer: the guard observes the target
    // absent and the handle open reports ENOENT -> live absent, and a
    // creation proposal against an absent base passes. The ENOENT ->
    // absent transition must fire ONLY for a guard-absent target.
    rmSync(join(workspaceRoot, 'src', 'target.ts'));
    openMock.mockImplementation(fsActual.current!.openSync as never);

    const result = run([
      op({
        relPath: TARGET,
        baseIdentity: JSON.stringify({ kind: 'absent' }),
        proposedIdentity: fileIdentity('new file\n'),
      }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.identities[0]?.live).toEqual({ kind: 'absent' });
    expect(result.conflicts).toHaveLength(0);
  });
});
