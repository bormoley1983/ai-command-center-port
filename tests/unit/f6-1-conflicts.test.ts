/**
 * F6-1 durable blocking predicate — unit tests.
 *
 * Covers the SINGLE-source overlap/blocking predicate (F6-0 baseline
 * §4.4; plan F6-1): `hasUnresolvedEvidence`, `blocksConflictingWork`,
 * `listBlockingOperations` and `findOverlappingClaims` across every
 * path-state and operation-status combination the predicate must
 * distinguish (active claims pending/applied/restoring; unresolved
 * evidence uncertain/recovery_required/failed-with-unverified/
 * reconciled-with-unverified/recovery_required status; verified release
 * completed/restored/unchanged ONLY).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun } from '../../src/server/runs/store.js';
import {
  hasUnresolvedEvidence,
  blocksConflictingWork,
  listBlockingOperations,
  findOverlappingClaims,
  ACTIVE_CLAIM_PATH_STATES,
  UNRESOLVED_EVIDENCE_PATH_STATES,
} from '../../src/server/workspace/conflicts.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let runId: number;
let otherProjectId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

let opCounter = 0;

/** Insert an operation row directly (arbitrary status) for the fixture run. */
function seedOperation(status: string, projectIdOverride?: number): string {
  opCounter += 1;
  const id = `op-${String(opCounter)}`;
  app
    .statement(
      `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
       VALUES (?, 'file_apply', ?, ?, ?, '2026-12-07T12:00:00.000Z')`,
    )
    .run(id, runId, projectIdOverride ?? projectId, status);
  return id;
}

/** Insert one path claim row for an operation. */
function seedPath(operationId: string, relPath: string, state: string): void {
  app
    .statement(`INSERT INTO operation_paths (operation_id, rel_path, state) VALUES (?, ?, ?)`)
    .run(operationId, relPath, state);
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-1-conflicts-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
  otherProjectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('other', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'other')).lastInsertRowid,
  );
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('hasUnresolvedEvidence', () => {
  it('is false for an operation with no paths and no special status', () => {
    const op = seedOperation('completed');
    expect(hasUnresolvedEvidence(app, op)).toBe(false);
  });

  it('is false for an unknown operation id (no rows at all)', () => {
    expect(hasUnresolvedEvidence(app, 'op-does-not-exist')).toBe(false);
  });

  it.each([...UNRESOLVED_EVIDENCE_PATH_STATES])('is true for an %s path', (state) => {
    const op = seedOperation('reconciled');
    seedPath(op, 'src/a.ts', state);
    expect(hasUnresolvedEvidence(app, op)).toBe(true);
  });

  it('is true when the operation status itself is recovery_required', () => {
    const op = seedOperation('recovery_required');
    seedPath(op, 'src/a.ts', 'completed');
    expect(hasUnresolvedEvidence(app, op)).toBe(true);
  });

  it('is true for a failed operation with ANY path lacking a verified outcome', () => {
    const op = seedOperation('failed');
    seedPath(op, 'src/a.ts', 'completed');
    seedPath(op, 'src/b.ts', 'pending');
    expect(hasUnresolvedEvidence(app, op)).toBe(true);
  });

  it('is true for a reconciled operation with an unverified path (skipped is NOT verified)', () => {
    const op = seedOperation('reconciled');
    seedPath(op, 'src/a.ts', 'restored');
    seedPath(op, 'src/b.ts', 'skipped');
    expect(hasUnresolvedEvidence(app, op)).toBe(true);
  });

  it.each(['completed', 'restored', 'unchanged'])(
    'is false for a failed operation whose every path is %s-verified',
    (state) => {
      const op = seedOperation('failed');
      seedPath(op, 'src/a.ts', state);
      expect(hasUnresolvedEvidence(app, op)).toBe(false);
    },
  );

  it('is false for a reconciled operation whose every path is verified', () => {
    const op = seedOperation('reconciled');
    seedPath(op, 'src/a.ts', 'completed');
    seedPath(op, 'src/b.ts', 'unchanged');
    expect(hasUnresolvedEvidence(app, op)).toBe(false);
  });

  it('is false for a pending operation whose paths are all verified (status alone never releases)', () => {
    // A non-failed/non-reconciled status does not consult path verification:
    // release happens ONLY via verified terminal states + no unresolved states.
    const op = seedOperation('completed');
    seedPath(op, 'src/a.ts', 'completed');
    expect(hasUnresolvedEvidence(app, op)).toBe(false);
  });
});

describe('blocksConflictingWork', () => {
  it.each([...ACTIVE_CLAIM_PATH_STATES])('is true for an active claim in state %s', (state) => {
    const op = seedOperation('intent');
    seedPath(op, 'src/a.ts', state);
    expect(blocksConflictingWork(app, op)).toBe(true);
  });

  it('retains the claim while a path is restoring (rollback still mutates)', () => {
    const op = seedOperation('started');
    seedPath(op, 'src/a.ts', 'restoring');
    expect(blocksConflictingWork(app, op)).toBe(true);
  });

  it('is false once every path has a verified outcome and no evidence is open', () => {
    const op = seedOperation('completed');
    seedPath(op, 'src/a.ts', 'completed');
    seedPath(op, 'src/b.ts', 'restored');
    expect(blocksConflictingWork(app, op)).toBe(false);
  });

  it('is true for a reconciled operation that still carries uncertain evidence', () => {
    const op = seedOperation('reconciled');
    seedPath(op, 'src/a.ts', 'completed');
    seedPath(op, 'src/b.ts', 'uncertain');
    expect(blocksConflictingWork(app, op)).toBe(true);
  });

  it('is false for an operation with no paths (nothing claimed, nothing unresolved)', () => {
    const op = seedOperation('completed');
    expect(blocksConflictingWork(app, op)).toBe(false);
  });
});

describe('listBlockingOperations', () => {
  it('returns only the blocking operations of the project, with normalized claims', () => {
    const blocking = seedOperation('intent');
    seedPath(blocking, 'src\\a.ts', 'pending');
    const released = seedOperation('completed');
    seedPath(released, 'src/b.ts', 'completed');
    const evidence = seedOperation('reconciled');
    seedPath(evidence, 'src/c.ts', 'uncertain');

    const blockingOps = listBlockingOperations(app, projectId);
    expect(blockingOps.map((entry) => entry.operationId).sort()).toEqual(
      [blocking, evidence].sort(),
    );
    const blocked = blockingOps.find((entry) => entry.operationId === blocking);
    expect(blocked?.status).toBe('intent');
    // Backslash spelling is normalized to forward slashes.
    expect(blocked?.claims).toEqual([
      { operationId: blocking, relPath: 'src/a.ts', state: 'pending' },
    ]);
    const evidenceEntry = blockingOps.find((entry) => entry.operationId === evidence);
    expect(evidenceEntry?.status).toBe('reconciled');
    expect(evidenceEntry?.claims).toEqual([
      { operationId: evidence, relPath: 'src/c.ts', state: 'uncertain' },
    ]);
  });

  it('never lists operations of another project', () => {
    const foreign = seedOperation('intent', otherProjectId);
    seedPath(foreign, 'src/a.ts', 'pending');
    expect(listBlockingOperations(app, projectId)).toEqual([]);
    expect(listBlockingOperations(app, otherProjectId)).toHaveLength(1);
  });

  it('is empty for a project without operations', () => {
    expect(listBlockingOperations(app, projectId)).toEqual([]);
  });
});

describe('findOverlappingClaims', () => {
  it('is empty for an empty path list (no query at all)', () => {
    expect(findOverlappingClaims(app, projectId, [])).toEqual([]);
  });

  it('is empty when no operation claims any of the paths', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src/other.ts', 'pending');
    expect(findOverlappingClaims(app, projectId, ['src/a.ts'])).toEqual([]);
  });

  it('reports an active claim overlap with reason active-claim', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src/a.ts', 'pending');
    seedPath(op, 'src/b.ts', 'applied');
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts']);
    expect(claims).toEqual([
      {
        operationId: op,
        relPath: 'src/a.ts',
        state: 'pending',
        blocking: 'active-claim',
        requestedPath: 'src/a.ts',
      },
    ]);
  });

  it('reports an unresolved-evidence overlap when the colliding path is not itself an active claim', () => {
    // The operation blocks via uncertain evidence on ANOTHER path; the
    // colliding path itself is verified — the overlap still refuses
    // (the evidence is open) and the reason is unresolved-evidence.
    const op = seedOperation('reconciled');
    seedPath(op, 'src/a.ts', 'completed');
    seedPath(op, 'src/b.ts', 'uncertain');
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts']);
    expect(claims).toEqual([
      {
        operationId: op,
        relPath: 'src/a.ts',
        state: 'completed',
        blocking: 'unresolved-evidence',
        requestedPath: 'src/a.ts',
      },
    ]);
  });

  it('skips overlapping paths of operations that do NOT block (verified release)', () => {
    const op = seedOperation('completed');
    seedPath(op, 'src/a.ts', 'completed');
    expect(findOverlappingClaims(app, projectId, ['src/a.ts'])).toEqual([]);
  });

  it('normalizes backslashes on both sides before matching', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src\\a.ts', 'pending');
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts']);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.relPath).toBe('src/a.ts');
  });

  it('never reports claims of another project', () => {
    const foreign = seedOperation('intent', otherProjectId);
    seedPath(foreign, 'src/a.ts', 'pending');
    expect(findOverlappingClaims(app, projectId, ['src/a.ts'])).toEqual([]);
    expect(findOverlappingClaims(app, otherProjectId, ['src/a.ts'])).toHaveLength(1);
    expect(foreign).toBeTruthy();
  });

  it('collects overlaps across several operations and paths at once', () => {
    const first = seedOperation('intent');
    seedPath(first, 'src/a.ts', 'pending');
    const second = seedOperation('reconciled');
    seedPath(second, 'src/b.ts', 'uncertain');
    const third = seedOperation('completed');
    seedPath(third, 'src/c.ts', 'completed');
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(claims).toEqual([
      {
        operationId: first,
        relPath: 'src/a.ts',
        state: 'pending',
        blocking: 'active-claim',
        requestedPath: 'src/a.ts',
      },
      {
        operationId: second,
        relPath: 'src/b.ts',
        state: 'uncertain',
        blocking: 'unresolved-evidence',
        requestedPath: 'src/b.ts',
      },
    ]);
  });

  // --- Round-6 finding 1: collision semantics (ancestor/descendant/case) ---

  it('blocks an incoming file under a claimed directory (ancestor claim)', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src', 'pending');
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts', 'src/deep/b.ts']);
    expect(claims).toEqual([
      {
        operationId: op,
        relPath: 'src',
        state: 'pending',
        blocking: 'active-claim',
        requestedPath: 'src/a.ts',
      },
      {
        operationId: op,
        relPath: 'src',
        state: 'pending',
        blocking: 'active-claim',
        requestedPath: 'src/deep/b.ts',
      },
    ]);
  });

  it('blocks an incoming ancestor directory of a claimed file (descendant claim)', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src/a.ts', 'pending');
    const claims = findOverlappingClaims(app, projectId, ['src']);
    expect(claims).toEqual([
      {
        operationId: op,
        relPath: 'src/a.ts',
        state: 'pending',
        blocking: 'active-claim',
        requestedPath: 'src',
      },
    ]);
  });

  it('does not overlap sibling paths under a common directory', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src/a.ts', 'pending');
    expect(findOverlappingClaims(app, projectId, ['src/b.ts'])).toEqual([]);
  });

  it('folds case per the platform rule: Foo vs foo overlaps only where case is not significant', () => {
    const op = seedOperation('intent');
    seedPath(op, 'Foo', 'pending');
    const claims = findOverlappingClaims(app, projectId, ['foo']);
    const caseSignificant = process.platform !== 'win32';
    if (caseSignificant) {
      // POSIX: 'Foo' and 'foo' are distinct paths — no overlap.
      expect(claims).toEqual([]);
    } else {
      // Windows: case-insensitive — the claim blocks the differently-cased
      // incoming path, and the conflict names the REQUESTED path.
      expect(claims).toEqual([
        {
          operationId: op,
          relPath: 'Foo',
          state: 'pending',
          blocking: 'active-claim',
          requestedPath: 'foo',
        },
      ]);
    }
  });

  it('reports one claim per overlapping (claim, requested) pair', () => {
    const op = seedOperation('intent');
    seedPath(op, 'src', 'applied');
    // The claim 'src' overlaps BOTH requested paths — one entry each,
    // each naming its own requestedPath.
    const claims = findOverlappingClaims(app, projectId, ['src/a.ts', 'src']);
    expect(claims).toHaveLength(2);
    expect(claims.map((c) => c.requestedPath).sort()).toEqual(['src', 'src/a.ts']);
    expect(claims.every((c) => c.relPath === 'src' && c.state === 'applied')).toBe(true);
  });
});
