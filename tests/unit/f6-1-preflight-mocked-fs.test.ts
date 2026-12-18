/**
 * F6-1 preflight defensive-branch coverage (mocked node:fs lstat).
 *
 * The path guard refuses symlinks, hard links and special files BEFORE
 * preflight captures the live identity, and lstat failures on an existing
 * path cannot be produced with real fixtures — so liveIdentity's refused
 * identities and its fail-closed catch, and the content presence check's
 * catch, are only reachable with a controlled lstatSync. This suite
 * simulates the TOCTOU window: the guard's lstat succeeds (real file),
 * the later live capture sees a refused/uncapturable identity.
 *
 * Everything else (DB, guard canonicalization, digests, real reads)
 * stays real; only lstatSync is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import type { ProposalOperationRecord } from '../../src/server/proposals/store.js';
import { preflightProposal, type PreflightResult } from '../../src/server/workspace/preflight.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

const lstatMock = vi.mocked(lstatSync);

interface FakeStats {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
  size: number;
  mode: number;
  nlink: number;
}

function fakeStats(overrides: Partial<FakeStats> = {}): FakeStats {
  return {
    isSymbolicLink: () => false,
    isFile: () => false,
    isDirectory: () => false,
    size: 0,
    mode: 0o100644,
    nlink: 1,
    ...overrides,
  };
}

/** The guard's view of the real fixture file (exists, nlink 1). */
const guardFileStats = (): FakeStats => fakeStats({ isFile: () => true, size: 9, nlink: 1 });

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

const ORIGINAL = 'original\n'; // 9 bytes, matches guardFileStats size

beforeEach(() => {
  vi.clearAllMocks();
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

describe('preflight live-identity defensive branches (mocked lstat)', () => {
  it('records identity-uncapturable when the live capture fails closed', () => {
    // Guard lstat (call 1) sees the real file; the live capture
    // (call 2) throws — TOCTOU: the guard passed, lstat failed after.
    let calls = 0;
    lstatMock.mockImplementation((() => {
      calls += 1;
      if (calls === 1) {
        return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
      }
      throw new Error('simulated lstat failure (TOCTOU)');
    }) as never);

    const result = run([
      op({
        relPath: 'src/target.ts',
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

  it('refuses a live identity that resolves to a link after the guard passed', () => {
    let calls = 0;
    lstatMock.mockImplementation((() => {
      calls += 1;
      if (calls === 1) {
        return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
      }
      return fakeStats({ isSymbolicLink: () => true }) as unknown as ReturnType<typeof lstatSync>;
    }) as never);

    const result = run([
      op({
        relPath: 'src/target.ts',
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

  it('refuses a live identity that is a special file after the guard passed', () => {
    let calls = 0;
    lstatMock.mockImplementation((() => {
      calls += 1;
      if (calls === 1) {
        return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
      }
      // Not a link, not a file, not a directory: special-file identity.
      return fakeStats() as unknown as ReturnType<typeof lstatSync>;
    }) as never);

    const result = run([
      op({
        relPath: 'src/target.ts',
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

  it('reports missing-content when the content presence check throws', () => {
    const digest = sha256('stored bytes\n');
    app
      .statement(
        "INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(digest);

    lstatMock.mockImplementation(((path: Parameters<typeof lstatMock>[0]) => {
      if (String(path).endsWith(digest)) {
        throw new Error('simulated content presence failure');
      }
      return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
    }) as never);

    const result = run(
      [
        op({
          relPath: 'src/target.ts',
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
    // mocked lstat: the live capture (call 2) reports mode 0o100755 while
    // the saved base identity says executable:false. identitiesMatch must
    // compare the executable bit, not just digest+size.
    let calls = 0;
    lstatMock.mockImplementation((() => {
      calls += 1;
      if (calls === 1) {
        return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
      }
      return fakeStats({ isFile: () => true, size: 9, mode: 0o100755 }) as never;
    }) as never);

    const result = run([
      op({
        relPath: 'src/target.ts',
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    const drift = result.conflicts.filter(
      (c) => c.kind === 'base-drift' && c.relPath === 'src/target.ts',
    );
    expect(drift).toHaveLength(1);
    expect(drift[0]?.detail).toContain('differs from live state');
  });

  it('reports base-drift when the live file lost the executable bit (finding 2)', () => {
    let calls = 0;
    lstatMock.mockImplementation((() => {
      calls += 1;
      if (calls === 1) {
        return guardFileStats() as unknown as ReturnType<typeof lstatSync>;
      }
      return fakeStats({ isFile: () => true, size: 9, mode: 0o100644 }) as never;
    }) as never);

    const base = JSON.stringify({
      kind: 'file',
      digest: sha256(ORIGINAL),
      size: 9,
      executable: true,
    });
    const result = run([
      op({
        relPath: 'src/target.ts',
        baseIdentity: base,
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(
      result.conflicts.filter((c) => c.kind === 'base-drift' && c.relPath === 'src/target.ts'),
    ).toHaveLength(1);
  });

  it('defaults checkedAt to the current time when no clock is injected', () => {
    lstatMock.mockImplementation((() => guardFileStats()) as never);

    const before = Date.now();
    const result = run([
      op({
        relPath: 'src/target.ts',
        baseIdentity: fileIdentity(ORIGINAL),
        proposedIdentity: fileIdentity('updated\n'),
      }),
    ]);
    const after = Date.now();
    const checkedAt = Date.parse(result.checkedAt);
    expect(Number.isNaN(checkedAt)).toBe(false);
    expect(checkedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(checkedAt).toBeLessThanOrEqual(after + 1000);
  });
});
