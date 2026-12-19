/**
 * F6-3 conflict and resolution proposals — integration tests.
 *
 * Plan F6-3: "Expose three-way conflicts without modifying originals. Any
 * changed base or bytes require a fresh immutable proposal, verified
 * review and acceptance." Covers:
 * - buildConflictReport is READ-ONLY (writes nothing) and classifies each
 *   source-proposal path: clean-three-way (live==base), content-conflict
 *   (base drift), binary, mode-conflict, structural (delete/move);
 * - per-side byte exposure states (available / not-stored / binary /
 *   too-large / read-error / missing) with bounded digests;
 * - createResolutionProposal: explicit-replace and clean auto-merge
 *   produce a NEW immutable proposal (status 'proposed', its own digest),
 *   supersede the source, and record the INSERT-ONLY f6_resolutions
 *   history — while the workspace originals are NEVER touched;
 * - refusals (no side effects): structural operation, out-of-scope path,
 *   duplicate path, replace without content, binary merge, conflicted
 *   merge, unavailable base, wrong run state, stale run version;
 * - the resolution proposal binds the source digest (prior acceptance is
 *   invalidated by digest binding) and is a fresh proposal requiring its
 *   own verified review + acceptance.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import { acquireReservation } from '../../src/server/workspace/reservations.js';
import {
  proposedContentDir,
  readVerifiedStoredContent,
  storeProposedContent,
  DEFAULT_CONTENT_MAX_BYTES,
} from '../../src/server/workspace/content-store.js';
import {
  buildConflictReport,
  SIDE_PREVIEW_MAX_CHARS,
} from '../../src/server/workspace/conflict-report.js';
import { createResolutionProposal } from '../../src/server/runs/resolution.js';
import { REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES } from '../../src/server/review/dispatch.js';
import { registerRollbackCleanup, withWriteTransaction } from '../../src/server/db/transaction.js';
import { LIVE_READ_MAX_BYTES } from '../../src/server/workspace/safe-read.js';
import { preflightProposal } from '../../src/server/workspace/preflight.js';
import { listProposalOperations } from '../../src/server/proposals/store.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let cardId: number;

let DEPS: { now: () => Date; actor: string; privateDataDir: string };

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

function fileIdentity(
  content: string | Buffer,
  executable = false,
): { kind: 'file'; digest: string; size: number; executable: boolean } {
  return {
    kind: 'file',
    digest: sha256Hex(content),
    size: Buffer.byteLength(content),
    executable,
  };
}

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

function seedExecutingRun(goal = 'feature'): { runId: number; revisionId: number } {
  let run = createRun(app, { cardId, projectId, goal }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  run = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  return { runId: run.id, revisionId: revision.id };
}

/**
 * A patch-carrying proposal in `awaiting_acceptance`. The source operation
 * records base (before) + proposed (after) identities at relPath. When
 * `driftLive` is set, the live file is overwritten AFTER seeding so the
 * recorded base no longer matches the workspace (base drift).
 */
function seedAwaitingAcceptance(
  options: {
    relPath?: string;
    baseContent?: string;
    proposedContent?: string;
    kind?: string;
    driftLive?: string;
    storeBase?: boolean;
    executable?: boolean;
    proposedExecutable?: boolean;
    /** Omit the recorded base identity entirely (a new file / no preimage). */
    noBase?: boolean;
    /** Record a custom before-identity object (e.g. `{ kind: 'file' }` with no digest). */
    beforeIdentityOverride?: unknown;
    /** Record the proposed identity but do NOT store its bytes (proposed side not-stored). */
    noStoreProposed?: boolean;
    /** Record a custom after-identity object (e.g. one WITHOUT size/executable). */
    afterIdentityOverride?: unknown;
  } = {},
): {
  runId: number;
  proposalId: string;
  proposalDigest: string;
  targetFile: string;
  relPath: string;
  stateVersion: number;
  revisionId: number;
} {
  const relPath = options.relPath ?? 'src/x.ts';
  const { runId, revisionId } = seedExecutingRun();
  const baseContent = options.baseContent ?? '// original bytes\nexport const value = 1;\n';
  const proposedContent = options.proposedContent ?? '// proposed bytes\nexport const value = 2;\n';
  const targetFile = join(workspaceRoot, relPath);
  mkdirSync(join(targetFile, '..'), { recursive: true });
  writeFileSync(targetFile, baseContent, 'utf8');

  const intent = recordOperationIntent(app, {
    kind: options.kind ?? 'file_edit',
    runId,
    projectId,
    planRevisionId: revisionId,
  });
  recordOperationPaths(app, intent.id, [
    {
      relPath,
      beforeIdentity: options.noBase
        ? undefined
        : (options.beforeIdentityOverride ??
          fileIdentity(baseContent, options.executable ?? false)),
      afterIdentity:
        options.afterIdentityOverride ??
        fileIdentity(proposedContent, options.proposedExecutable ?? options.executable ?? false),
    },
  ]);
  const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
  transitionRun(
    app,
    runId,
    {
      to: 'awaiting_acceptance',
      expectedStateVersion: getRun(app, runId)!.stateVersion,
      reason: 'review approved',
    },
    DEPS,
  );
  acquireReservation(app, { projectId, runId }, { now: DEPS.now });

  // The proposed postimage is stored by default so the conflict report can
  // expose its bytes and the auto-merge path has a genuine proposed side;
  // `noStoreProposed` records the identity WITHOUT bytes (proposed not-stored).
  if (!options.noStoreProposed) {
    storeProposedContent(app, proposedContent, { privateDataDir: privateDir() });
  }
  if (options.storeBase) {
    // Make the recorded base bytes available as a stored preimage so the
    // auto-merge path has a genuine three-way base.
    storeProposedContent(app, baseContent, { privateDataDir: privateDir() });
  }
  if (options.driftLive !== undefined) {
    writeFileSync(targetFile, options.driftLive, 'utf8');
  }
  return {
    runId,
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    relPath,
    stateVersion: getRun(app, runId)!.stateVersion,
    revisionId,
  };
}

function privateDir(): string {
  return join(sandboxRoot, 'private');
}

function countRows(table: string): number {
  return app.statement<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
}

function proposalStatus(id: string): string {
  return (
    app.statement<{ status: string }>('SELECT status FROM proposals WHERE id = ?').get(id)
      ?.status ?? ''
  );
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-3-conflict-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(privateDir(), { recursive: true });
  DEPS = {
    now: (): Date => new Date('2026-12-07T12:00:00.000Z'),
    actor: 'owner',
    privateDataDir: privateDir(),
  };
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('buildConflictReport — read-only three-way exposure', () => {
  it('classifies an unchanged base as clean-three-way and writes nothing', () => {
    const seed = seedAwaitingAcceptance();
    const before = {
      ops: countRows('operations'),
      props: countRows('proposals'),
      res: countRows('f6_resolutions'),
      paths: countRows('operation_paths'),
    };
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    expect(report.sourceProposalId).toBe(seed.proposalId);
    expect(report.sourceProposalDigest).toBe(seed.proposalDigest);
    expect(report.runState).toBe('awaiting_acceptance');
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0]!;
    expect(path.relPath).toBe('src/x.ts');
    expect(path.operationKind).toBe('file_edit');
    expect(path.conflictClass).toBe('clean-three-way');
    expect(path.live.digest).toBe(path.base.digest);
    expect(path.proposed.digest).toBe(sha256Hex('// proposed bytes\nexport const value = 2;\n'));
    expect(path.live.state).toBe('available');
    // READ-ONLY: no writes of any kind.
    expect(countRows('operations')).toBe(before.ops);
    expect(countRows('proposals')).toBe(before.props);
    expect(countRows('f6_resolutions')).toBe(before.res);
    expect(countRows('operation_paths')).toBe(before.paths);
    // Originals untouched.
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(
      '// original bytes\nexport const value = 1;\n',
    );
  });

  it('classifies base drift as content-conflict with distinct digests', () => {
    const seed = seedAwaitingAcceptance({
      driftLive: '// drifted bytes\nexport const value = 999;\n',
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    const path = report.paths[0]!;
    expect(path.conflictClass).toBe('content-conflict');
    expect(path.live.digest).not.toBe(path.base.digest);
    expect(path.live.state).toBe('available');
  });

  it('classifies a binary proposed side as a binary conflict', () => {
    const seed = seedAwaitingAcceptance({ proposedContent: '\u0000\u0001\u0002binary' });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    expect(report.paths[0]!.conflictClass).toBe('binary');
  });

  it('classifies divergent executable bits as a mode conflict', () => {
    const seed = seedAwaitingAcceptance({ executable: false, proposedExecutable: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    expect(report.paths[0]!.conflictClass).toBe('mode-conflict');
  });

  it('classifies delete/move operations as structural', () => {
    const seed = seedAwaitingAcceptance({ kind: 'file_delete' });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    expect(report.paths[0]!.conflictClass).toBe('structural');
    expect(report.paths[0]!.operationKind).toBe('file_delete');
  });

  it('reports a missing live file as live-missing (read-error state)', () => {
    const seed = seedAwaitingAcceptance();
    rmSync(seed.targetFile, { force: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {
        privateDataDir: privateDir(),
      },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('missing');
    expect(path.live.digest).toBeNull();
    expect(['content-conflict', 'structural']).toContain(path.conflictClass);
  });

  it('throws resolutionNotFoundError for an unknown or foreign source proposal', () => {
    const seed = seedAwaitingAcceptance();
    expectStatus(
      () =>
        buildConflictReport(
          app,
          { runId: seed.runId, sourceProposalId: 'no-such-id' },
          { privateDataDir: privateDir() },
        ),
      404,
    );
  });
});

describe('createResolutionProposal — fresh immutable proposals, originals preserved', () => {
  it('explicit-replace after base drift: new proposal, source superseded, original untouched', () => {
    const drifted = '// drifted bytes\nexport const value = 999;\n';
    const seed = seedAwaitingAcceptance({ driftLive: drifted });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [
          {
            relPath: 'src/x.ts',
            mode: 'replace',
            content: '// resolved bytes\nexport const value = 3;\n',
          },
        ],
      },
      DEPS,
    );
    expect(result.kind).toBe('explicit-replace');
    expect(result.supersededProposalIds).toEqual([seed.proposalId]);
    expect(result.resolutionProposalId).not.toBe(seed.proposalId);
    expect(result.paths[0]!.digest).toBe(sha256Hex('// resolved bytes\nexport const value = 3;\n'));
    // New proposal is a fresh, non-terminal proposal with its OWN digest.
    expect(proposalStatus(result.resolutionProposalId)).toBe('proposed');
    const newDigest = app
      .statement<{ proposal_digest: string }>('SELECT proposal_digest FROM proposals WHERE id = ?')
      .get(result.resolutionProposalId)!.proposal_digest;
    expect(newDigest).not.toBe(seed.proposalDigest);
    // Source is superseded (terminal) — its acceptance is invalidated.
    expect(proposalStatus(seed.proposalId)).toBe('superseded');
    // INSERT-ONLY history row.
    const row = app
      .statement<{ kind: string; source_proposal_id: string; resolution_proposal_id: string }>(
        'SELECT kind, source_proposal_id, resolution_proposal_id FROM f6_resolutions WHERE id = ?',
      )
      .get(result.resolutionId)!;
    expect(row.kind).toBe('explicit-replace');
    expect(row.source_proposal_id).toBe(seed.proposalId);
    expect(row.resolution_proposal_id).toBe(result.resolutionProposalId);
    // The resolved bytes are stored and readable.
    const stored = app
      .statement<{ proposed_identity: string }>(
        `SELECT op.proposed_identity FROM proposal_operations op JOIN proposals p ON p.id = op.proposal_id WHERE p.id = ?`,
      )
      .get(result.resolutionProposalId)!;
    expect(JSON.parse(stored.proposed_identity).digest).toBe(
      sha256Hex('// resolved bytes\nexport const value = 3;\n'),
    );
    // ORIGINALS NEVER MODIFIED: the workspace file still holds the drifted bytes.
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(drifted);
  });

  it('N1: publishes the captured base so the fresh proposal is dispatch-verifiable', () => {
    // Finding 2 (deepened): the review dispatch delivers and verifies the BASE
    // side FROM the content store. When the live base has drifted and its bytes
    // were never published, a base identity referencing an unpublished digest
    // would make the fresh proposal unreachable for verified review. The
    // resolution must PUBLISH the captured (live) base bytes so the base side
    // resolves to a real, digest-verified store object (the exact precondition
    // the dispatch base-side read requires).
    const drifted = '// drifted bytes\nexport const value = 999;\n';
    const seed = seedAwaitingAcceptance({ driftLive: drifted });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: '// resolved bytes\n' }],
      },
      DEPS,
    );
    const resolved = listProposalOperations(app, result.resolutionProposalId).find(
      (op) => op.relPath === 'src/x.ts',
    )!;
    const baseId = JSON.parse(resolved.baseIdentity!) as {
      kind: string;
      digest: string;
      size: number;
      contentStore?: boolean;
    };
    // The base identity is the CAPTURED (drifted) live bytes, marked as a store
    // object — not the stale source base and never an unpublished digest.
    expect(baseId.kind).toBe('file');
    expect(baseId.contentStore).toBe(true);
    expect(baseId.digest).toBe(sha256Hex(drifted));
    expect(baseId.size).toBe(Buffer.byteLength(drifted));
    // The base object EXISTS in the private store and its bytes hash to the
    // recorded digest: readVerifiedStoredContent (the verified, bounded reader)
    // returns them, proving the base side is dispatch-verifiable.
    const storedBytes = readVerifiedStoredContent(app, baseId.digest, {
      privateDataDir: privateDir(),
    });
    expect(storedBytes.toString('utf8')).toBe(drifted);
    // ORIGINALS STILL UNTOUCHED: publishing the base never writes the workspace.
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(drifted);
  });

  it('N2: retains unresolved operations with their original kind and grouping', () => {
    // Finding 5 (deepened): the source proposal is fully superseded, so EVERY
    // unresolved source operation must be carried into the fresh proposal with
    // its ORIGINAL operation kind + grouping. A retained delete stays a delete
    // (it must NOT collapse into the resolution's file_edit), and a multi-path
    // edit stays grouped under ONE retained operation.
    const base = 'shared base\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathA = 'src/a.ts'; // resolved
    const pathB = 'src/b.ts'; // retained, grouped with pathC
    const pathC = 'src/c.ts'; // retained, grouped with pathB
    const pathD = 'src/d.ts'; // retained delete (kind must survive)
    for (const p of [pathA, pathB, pathC, pathD]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('a proposed\n'),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('b proposed\n'),
      },
      {
        relPath: pathC,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('c proposed\n'),
      },
    ]);
    const deleteIntent = recordOperationIntent(app, {
      kind: 'file_delete',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, deleteIntent.id, [
      { relPath: pathD, beforeIdentity: fileIdentity(base), afterIdentity: { kind: 'absent' } },
    ]);
    // F6-3 review 5417278f P1-A: the retained paths' base/postimage bytes are
    // proposal-content objects the delivery contract (verifyCandidateDelivery,
    // copied from dispatch's buildReviewerContext) verifies BY DIGEST. Store the
    // retained bytes so the assembled candidate is dispatch-verifiable, exactly
    // as the real publication path does (tools.ts records contentStore identities
    // against published objects). Content-addressed dedup makes the base store
    // idempotent with the resolution's own recaptured-base store.
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    storeProposedContent(app, 'b proposed\n', { privateDataDir: privateDir() });
    storeProposedContent(app, 'c proposed\n', { privateDataDir: privateDir() });
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    // Resolve ONLY path A. pathB + pathC stay grouped under their source edit
    // operation; pathD stays a delete.
    const result = createResolutionProposal(
      app,
      {
        runId,
        sourceProposalId: proposalId,
        actor: 'owner',
        expectedRunVersion: stateVersion,
        resolutions: [{ relPath: pathA, mode: 'replace', content: '// resolved a\n' }],
      },
      DEPS,
    );

    const retained = listProposalOperations(app, result.resolutionProposalId);
    const byPath = new Map(retained.map((op) => [op.relPath, op]));
    expect([...byPath.keys()].sort()).toEqual([pathA, pathB, pathC, pathD].sort());
    const kindByPath = new Map<string, string>();
    for (const op of retained) {
      const row = app
        .statement<{ kind: string }>('SELECT kind FROM operations WHERE id = ?')
        .get(op.operationId)!;
      kindByPath.set(op.relPath, row.kind);
    }
    // The resolved path carries the fresh resolution identity.
    expect(JSON.parse(byPath.get(pathA)!.proposedIdentity!).digest).toBe(
      sha256Hex('// resolved a\n'),
    );
    // pathA (resolved) + pathB + pathC are ONE multi-path SOURCE operation, so
    // they stay GROUPED under the SAME fresh operation id — the resolved path is
    // NOT split away from its retained siblings (F6-3 finding #2). pathB/pathC
    // keep their original proposed identities; pathA carries the fresh
    // resolution identity (asserted above). The retained delete stays a separate
    // operation.
    expect(byPath.get(pathB)!.operationId).toBe(byPath.get(pathC)!.operationId);
    expect(byPath.get(pathA)!.operationId).toBe(byPath.get(pathB)!.operationId);
    expect(byPath.get(pathD)!.operationId).not.toBe(byPath.get(pathB)!.operationId);
    expect(JSON.parse(byPath.get(pathB)!.proposedIdentity!).digest).toBe(sha256Hex('b proposed\n'));
    expect(JSON.parse(byPath.get(pathC)!.proposedIdentity!).digest).toBe(sha256Hex('c proposed\n'));
    // KINDS are preserved: the retained edit stays file_edit; the retained
    // delete stays file_delete (it did NOT collapse into file_edit).
    expect(kindByPath.get(pathB)).toBe('file_edit');
    expect(kindByPath.get(pathC)).toBe('file_edit');
    expect(kindByPath.get(pathD)).toBe('file_delete');
    // The delete's absent postimage is carried as an EXPLICIT absent marker
    // (F6-3 review 5417278f P1-A): SQL-NULL identities are refused by the
    // delivery contract, so a retained delete records { kind: 'absent' }.
    expect(JSON.parse(byPath.get(pathD)!.proposedIdentity!).kind).toBe('absent');
    expect(JSON.parse(byPath.get(pathD)!.baseIdentity!).digest).toBe(sha256Hex(base));
  });

  it('preserves SOURCE operation order through the assembled proposal (F6-3 finding #2)', () => {
    // Interleaved source operations: three SINGLE-path file_edit ops recorded in
    // source order X, Y, Z. Only the MIDDLE one (Y) is resolved. The fresh
    // proposal must carry the operations in SOURCE order [X, Y, Z] — it must NOT
    // hoist the resolved Y ahead of the retained X/Z (the previous reordering
    // bug placed every resolved path first). Each source op stays its own
    // operation; Y carries the fresh resolution identity, X/Z their originals.
    const base = 'shared base\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathX = 'src/x.ts';
    const pathY = 'src/y.ts';
    const pathZ = 'src/z.ts';
    for (const p of [pathX, pathY, pathZ]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    // Three separate single-path file_edit operations, recorded in source order.
    const ops: Array<[string, string]> = [
      [pathX, 'x proposed\n'],
      [pathY, 'y proposed\n'],
      [pathZ, 'z proposed\n'],
    ];
    for (const [relPath, proposed] of ops) {
      const intent = recordOperationIntent(app, {
        kind: 'file_edit',
        runId,
        projectId,
        planRevisionId: revisionId,
      });
      recordOperationPaths(app, intent.id, [
        { relPath, beforeIdentity: fileIdentity(base), afterIdentity: fileIdentity(proposed) },
      ]);
    }
    // F6-3 review 5417278f P1-A: store the retained paths' (X/Z) bytes so the
    // assembled candidate is dispatch-verifiable (verifyCandidateDelivery reads
    // content BY DIGEST). The resolution stores Y's recaptured base; the base
    // store here is idempotent (content-addressed dedup).
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    storeProposedContent(app, 'x proposed\n', { privateDataDir: privateDir() });
    storeProposedContent(app, 'z proposed\n', { privateDataDir: privateDir() });
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    // Resolve ONLY the middle operation's path.
    const result = createResolutionProposal(
      app,
      {
        runId,
        sourceProposalId: proposalId,
        actor: 'owner',
        expectedRunVersion: stateVersion,
        resolutions: [{ relPath: pathY, mode: 'replace', content: '// resolved y\n' }],
      },
      DEPS,
    );

    const retained = listProposalOperations(app, result.resolutionProposalId);
    // SOURCE order is preserved: X, Y, Z — the resolved Y is NOT hoisted first.
    expect(retained.map((op) => op.relPath)).toEqual([pathX, pathY, pathZ]);
    const byPath = new Map(retained.map((op) => [op.relPath, op]));
    // Each source operation stays its OWN operation (three distinct ids).
    const opIds = retained.map((op) => op.operationId);
    expect(new Set(opIds).size).toBe(3);
    // Y carries the fresh resolution identity; X/Z keep their original proposals.
    expect(JSON.parse(byPath.get(pathY)!.proposedIdentity!).digest).toBe(
      sha256Hex('// resolved y\n'),
    );
    expect(JSON.parse(byPath.get(pathX)!.proposedIdentity!).digest).toBe(sha256Hex('x proposed\n'));
    expect(JSON.parse(byPath.get(pathZ)!.proposedIdentity!).digest).toBe(sha256Hex('z proposed\n'));
    // ORIGINALS untouched: resolving never writes the workspace.
    expect(readFileSync(join(workspaceRoot, pathY), 'utf8')).toBe(base);
  });

  it('clean auto-merge after drift with a stored base produces a merged proposal', () => {
    const base = 'line1\nline2\nline3\n';
    const proposed = 'line1\nline2\nline3 ADDED\n';
    const live = 'line1 CHANGED\nline2\nline3\n';
    const seed = seedAwaitingAcceptance({
      baseContent: base,
      proposedContent: proposed,
      driftLive: live,
      storeBase: true,
    });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
      },
      DEPS,
    );
    expect(result.kind).toBe('auto-merge');
    expect(result.paths[0]!.digest).toBe(sha256Hex('line1 CHANGED\nline2\nline3 ADDED\n'));
    expect(proposalStatus(seed.proposalId)).toBe('superseded');
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(live);
  });

  it('refuses a structural (delete) resolution with no side effects', () => {
    const seed = seedAwaitingAcceptance({ kind: 'file_delete', storeBase: true });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
      'structural',
    );
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an out-of-scope path', () => {
    const seed = seedAwaitingAcceptance();
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/other.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a duplicate path within one resolution', () => {
    const seed = seedAwaitingAcceptance();
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [
              { relPath: 'src/x.ts', mode: 'replace', content: 'a\n' },
              { relPath: 'src/x.ts', mode: 'replace', content: 'b\n' },
            ],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses replace without content', () => {
    const seed = seedAwaitingAcceptance();
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace' }],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an auto-merge when the base is unavailable (drift, no stored preimage)', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n', storeBase: false });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
    );
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an auto-merge that conflicts (overlapping edits)', () => {
    const seed = seedAwaitingAcceptance({
      baseContent: 'same\noverlap\nsame\n',
      proposedContent: 'same\nPROPOSED\nsame\n',
      driftLive: 'same\nLIVE\nsame\n',
      storeBase: true,
    });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an auto-merge of binary content', () => {
    const seed = seedAwaitingAcceptance({ proposedContent: '\u0000binary', storeBase: true });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a stale expectedRunVersion (optimistic concurrency)', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion + 5,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses when the run is not awaiting_acceptance', () => {
    // Seed normally (run lands in awaiting_acceptance), then advance the
    // run onward so the resolution guard sees a non-awaiting state.
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    const run = getRun(app, seed.runId)!;
    // awaiting_acceptance -> applying (the acceptance-bound patch-attempt
    // edge). The run is now NOT awaiting_acceptance, so a resolution must
    // be refused.
    transitionRun(
      app,
      seed.runId,
      { to: 'applying', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: getRun(app, seed.runId)!.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// F6-3 coverage completion — side-state exposure branches (conflict-report)
// and guard/fallback branches (resolution). These exercise the remaining
// per-side states, classification branches and typed refusals so the F6-3
// production modules meet the 90% lines/branches per-module gate.
// ---------------------------------------------------------------------------

describe('buildConflictReport — per-side states and classification branches', () => {
  it('exposes a not-stored base side when the recorded preimage is absent', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n', storeBase: false });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    // The base digest is recorded but its bytes are not in the store.
    expect(path.base.state).toBe('not-stored');
    expect(path.base.digest).not.toBeNull();
    // Live drifted from the recorded base and the preimage is unavailable =>
    // content-conflict with the fresh-proposal reason.
    expect(path.conflictClass).toBe('content-conflict');
  });

  it('exposes a not-stored proposed side when the postimage bytes are absent', () => {
    const seed = seedAwaitingAcceptance({ noStoreProposed: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.proposed.state).toBe('not-stored');
    expect(path.proposed.digest).not.toBeNull();
  });

  it('exposes a read-error live side when the path cannot be read', () => {
    const seed = seedAwaitingAcceptance();
    // Replace the live file with a DIRECTORY so readFileSync throws (EISDIR).
    rmSync(seed.targetFile, { force: true });
    mkdirSync(seed.targetFile, { recursive: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    expect(report.paths[0]!.live.state).toBe('read-error');
  });

  it('classifies a new file that has not been created yet as clean-three-way', () => {
    const seed = seedAwaitingAcceptance({ noBase: true });
    rmSync(seed.targetFile, { force: true }); // live missing
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('missing');
    expect(path.base.state).toBe('missing');
    expect(path.conflictClass).toBe('clean-three-way');
  });

  it('classifies a new file whose live state diverges as content-conflict', () => {
    const seed = seedAwaitingAcceptance({
      noBase: true,
      driftLive: '// divergent new-file bytes\n',
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('available');
    expect(path.base.state).toBe('missing');
    expect(path.conflictClass).toBe('content-conflict');
  });

  it('degrades stored sides to not-stored when no private content directory is supplied', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n', storeBase: true });
    // No privateDataDir => the stored bytes are unreachable => not-stored sides.
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {},
    );
    expect(report.paths[0]!.base.state).toBe('not-stored');
    expect(report.paths[0]!.proposed.state).toBe('not-stored');
  });

  it('treats a recorded identity without a digest as absent', () => {
    const seed = seedAwaitingAcceptance({ beforeIdentityOverride: { kind: 'file' } });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    // base identity carries no digest => parseIdentity null => base side missing.
    expect(report.paths[0]!.base.state).toBe('missing');
  });

  it('flags an oversize side as too-large (binary conflict class)', () => {
    const big = 'x'.repeat(3 * 1024 * 1024); // 3 MiB > MERGE_INPUT_MAX_BYTES
    const seed = seedAwaitingAcceptance({ proposedContent: big });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.proposed.state).toBe('too-large');
    expect(path.conflictClass).toBe('binary');
  });
});

describe('createResolutionProposal — guards, fallbacks and history', () => {
  it('throws resolutionNotFoundError for an unknown source proposal', () => {
    const seed = seedAwaitingAcceptance();
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: 'no-such-id',
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      404,
    );
  });

  it('refuses a terminal source proposal with no side effects', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    // Drive the source proposal to a terminal status; a resolution against a
    // terminal source is a typed conflict (the acceptance it carried is dead).
    app.statement('UPDATE proposals SET status = ? WHERE id = ?').run('rejected', seed.proposalId);
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: getRun(app, seed.runId)!.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an empty resolution set', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a file_move structural resolution', () => {
    const seed = seedAwaitingAcceptance({ kind: 'file_move', storeBase: true });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
      'structural',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // F6-3 review finding 3: an absent live base is recorded as an EXPLICIT
  // `{ kind: 'absent' }` identity (never undefined/null), so the fresh
  // resolution proposal passes the F6-1 acceptance preflight's base check
  // instead of being refused as `base-unrecorded` (preflight.ts:368).
  it('records an explicit absent before-identity and passes the acceptance preflight when the live file is absent', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    rmSync(seed.targetFile, { force: true }); // live file gone => liveBytes null
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: '// recreated\n' }],
      },
      DEPS,
    );
    expect(result.kind).toBe('explicit-replace');
    // The new intent's path row carries an EXPLICIT absent before-identity.
    const before = app
      .statement<{ before_identity: string | null }>(
        `SELECT operation_paths.before_identity AS before_identity
           FROM proposal_operations
           JOIN operation_paths
             ON operation_paths.operation_id = proposal_operations.operation_id
            AND operation_paths.rel_path = proposal_operations.rel_path
          WHERE proposal_operations.proposal_id = ?`,
      )
      .get(result.resolutionProposalId)!;
    expect(before.before_identity).toBe('{"kind":"absent"}');
    // Originals still untouched: the deleted live file was NOT recreated on disk.
    expect(existsSync(seed.targetFile)).toBe(false);
    // THROUGH THE ACTUAL PREFLIGHT: the resolution proposal is no longer
    // refused as base-unrecorded (the pre-fix null base was).
    const run = getRun(app, seed.runId)!;
    const preflight = preflightProposal(app, {
      projectId: run.projectId,
      rootPath: workspaceRoot,
      operations: listProposalOperations(app, result.resolutionProposalId),
      contentOptions: { privateDataDir: privateDir() },
      now: DEPS.now,
    });
    const unrecorded = preflight.conflicts.filter(
      (c) => c.relPath === 'src/x.ts' && c.kind === 'base-unrecorded',
    );
    expect(unrecorded).toHaveLength(0);
  });

  // F6-3 review finding 4: the resolved postimage IS a proposal-content
  // store object, so its identity carries the `contentStore: true`
  // provenance marker — the actual acceptance preflight then verifies the
  // object (claim + existence + size + digest), so a missing or corrupted
  // resolution object cannot pass preflight and authorize an apply intent.
  it('marks the resolved postimage contentStore and the preflight verifies (and refuses) a missing object', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: '// resolved bytes\n' }],
      },
      DEPS,
    );
    const after = app
      .statement<{ after_identity: string | null }>(
        `SELECT operation_paths.after_identity AS after_identity
           FROM proposal_operations
           JOIN operation_paths
             ON operation_paths.operation_id = proposal_operations.operation_id
            AND operation_paths.rel_path = proposal_operations.rel_path
          WHERE proposal_operations.proposal_id = ?`,
      )
      .get(result.resolutionProposalId)!;
    const afterIdentity = JSON.parse(after.after_identity ?? 'null') as {
      digest: string;
      contentStore?: boolean;
    };
    // The provenance marker is present (the publication path writes it too).
    expect(afterIdentity.contentStore).toBe(true);

    const run = getRun(app, seed.runId)!;
    const input = {
      projectId: run.projectId,
      rootPath: workspaceRoot,
      operations: listProposalOperations(app, result.resolutionProposalId),
      contentOptions: { privateDataDir: privateDir() },
      now: DEPS.now,
    };
    // Baseline: with the object present, preflight reports no missing-content.
    const present = preflightProposal(app, input);
    expect(
      present.conflicts.filter((c) => c.relPath === 'src/x.ts' && c.kind === 'missing-content'),
    ).toHaveLength(0);
    // Remove the stored postimage object; the contentStore marker makes the
    // preflight fail closed with missing-content (an unmarked identity would
    // skip verification entirely and wrongly authorize the intent).
    rmSync(join(proposedContentDir(app, { privateDataDir: privateDir() }), afterIdentity.digest), {
      force: true,
    });
    const removed = preflightProposal(app, input);
    const missing = removed.conflicts.filter(
      (c) => c.relPath === 'src/x.ts' && c.kind === 'missing-content',
    );
    expect(missing).toHaveLength(1);
  });

  it('records expectedExecutable on an explicit replacement', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [
          {
            relPath: 'src/x.ts',
            mode: 'replace',
            content: '#!/bin/sh\n',
            expectedExecutable: true,
          },
        ],
      },
      DEPS,
    );
    expect(result.paths[0]!.executable).toBe(true);
  });

  it('records a mixed-kind resolution when paths use different modes', () => {
    // Seed a two-path proposal: one clean-mergeable edit, one explicit-replace.
    const base = 'line1\nline2\nline3\n';
    const proposed = 'line1\nline2\nline3 ADDED\n';
    const live = 'line1 CHANGED\nline2\nline3\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const fileA = join(workspaceRoot, pathA);
    const fileB = join(workspaceRoot, pathB);
    mkdirSync(join(fileA, '..'), { recursive: true });
    mkdirSync(join(fileB, '..'), { recursive: true });
    writeFileSync(fileA, base, 'utf8');
    writeFileSync(fileB, base, 'utf8');
    const intent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, intent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(proposed),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(proposed),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    storeProposedContent(app, proposed, { privateDataDir: privateDir() });
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    writeFileSync(fileA, live, 'utf8'); // drift only path A so the merge is clean
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    const result = createResolutionProposal(
      app,
      {
        runId,
        sourceProposalId: proposalId,
        actor: 'owner',
        expectedRunVersion: stateVersion,
        resolutions: [
          { relPath: pathA, mode: 'merge' },
          { relPath: pathB, mode: 'replace', content: '// replaced b\n' },
        ],
      },
      DEPS,
    );
    expect(result.kind).toBe('mixed');
    const kinds = result.paths.map((p) => p.resolutionKind).sort();
    expect(kinds).toEqual(['auto-merge', 'explicit-replace']);
    const row = app
      .statement<{ kind: string }>('SELECT kind FROM f6_resolutions WHERE id = ?')
      .get(result.resolutionId)!;
    expect(row.kind).toBe('mixed');
  });
});

// ---------------------------------------------------------------------------
// F6-3 review efc9fd61 (P1): a resolved path must carry the OPERATION kind
// that matches the base it RECORDS, not the source kind it was proposed with.
// The recaptured live base decides: an absent base (deleted original) is a
// create, a present base (appeared or unchanged original) is an edit. A
// carried intent adopts the re-derived kind so an apply plan derived from it
// never invokes create-on-existing or edit-on-absent (which the engine
// refuses). Conflicting kinds within one source operation are refused.
// ---------------------------------------------------------------------------
describe('createResolutionProposal — re-derived operation kind (F6-3 review efc9fd61)', () => {
  // The apply plan's per-path operation type is derived from the operation
  // kind; this is the mapping the apply engine honors (operations.ts
  // APPLY_OPERATION_TYPES / apply.ts applyPlanEntry). Asserting the derived
  // type is what ties the re-derived kind to a NON-refusing apply plan.
  const OPERATION_TYPE_BY_KIND: Record<string, string> = {
    file_create: 'create',
    file_edit: 'edit',
    file_delete: 'delete',
    file_move: 'move',
  };

  const operationKindOf = (proposalId: string, relPath: string): string => {
    const ops = listProposalOperations(app, proposalId);
    const op = ops.find((candidate) => candidate.relPath === relPath)!;
    return app
      .statement<{ kind: string }>('SELECT kind FROM operations WHERE id = ?')
      .get(op.operationId)!.kind;
  };

  const beforeIdentityOf = (proposalId: string, relPath: string): unknown => {
    const row = app
      .statement<{ before_identity: string | null }>(
        `SELECT operation_paths.before_identity AS before_identity
           FROM proposal_operations
           JOIN operation_paths
             ON operation_paths.operation_id = proposal_operations.operation_id
            AND operation_paths.rel_path = proposal_operations.rel_path
          WHERE proposal_operations.proposal_id = ? AND proposal_operations.rel_path = ?`,
      )
      .get(proposalId, relPath)!;
    return JSON.parse(row.before_identity ?? 'null');
  };

  it('a file_create source whose target APPEARED re-derives to file_edit (edit, not create-on-existing)', () => {
    // Source is a CREATE (no recorded base) but the target now EXISTS live: it
    // appeared after the proposal was recorded.
    const seed = seedAwaitingAcceptance({ kind: 'file_create', noBase: true });
    expect(existsSync(seed.targetFile)).toBe(true);

    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
      },
      DEPS,
    );

    // The fresh intent is an EDIT (matches the recorded file base), NOT the
    // source file_create. The apply plan derived from it is 'edit', which the
    // engine accepts for an existing file — a 'create' here would be refused
    // with "target already exists with different content".
    expect(operationKindOf(result.resolutionProposalId, seed.relPath)).toBe('file_edit');
    expect(OPERATION_TYPE_BY_KIND.file_edit).toBe('edit');
    // The recorded base is the appeared live file (a file identity), not absent.
    expect(beforeIdentityOf(result.resolutionProposalId, seed.relPath)).toMatchObject({
      kind: 'file',
      digest: sha256Hex('// original bytes\nexport const value = 1;\n'),
    });

    // THROUGH THE ACTUAL PREFLIGHT: the resolution proposal is acceptable.
    const run = getRun(app, seed.runId)!;
    const preflight = preflightProposal(app, {
      projectId: run.projectId,
      rootPath: workspaceRoot,
      operations: listProposalOperations(app, result.resolutionProposalId),
      contentOptions: { privateDataDir: privateDir() },
      now: DEPS.now,
    });
    expect(
      preflight.conflicts.filter((c) => c.relPath === seed.relPath && c.kind === 'base-unrecorded'),
    ).toHaveLength(0);
  });

  it('a file_edit source whose target was DELETED re-derives to file_create (create, not edit-on-absent)', () => {
    // Source is an EDIT (recorded base) but the live file is now GONE.
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    rmSync(seed.targetFile, { force: true });

    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// recreated\n' }],
      },
      DEPS,
    );

    // The fresh intent is a CREATE (matches the recorded absent base), NOT the
    // source file_edit. The apply plan derived from it is 'create', which the
    // engine accepts for an absent file — an 'edit' here would be refused.
    expect(operationKindOf(result.resolutionProposalId, seed.relPath)).toBe('file_create');
    expect(OPERATION_TYPE_BY_KIND.file_create).toBe('create');
    // The recorded base is explicitly absent.
    expect(beforeIdentityOf(result.resolutionProposalId, seed.relPath)).toEqual({ kind: 'absent' });
  });

  it('refuses a source operation whose resolved paths recapture to conflicting kinds', () => {
    // ONE source file_edit operation over two paths; path A stays present, path
    // B is deleted. Resolving BOTH recaptures to file_edit (A) and file_create
    // (B) — a single operation cannot both edit and create, so the resolution is
    // refused with an actionable conflict and NO side effects.
    const base = 'shared base\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    for (const p of [pathA, pathB]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('a proposed\n'),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('b proposed\n'),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    rmSync(join(workspaceRoot, pathB), { force: true }); // B's live base disappears

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: '// resolved a\n' },
              { relPath: pathB, mode: 'replace', content: '// recreated b\n' },
            ],
          },
          DEPS,
        ),
      409,
      'conflicting operation kinds',
    );
    // No side effects: the source proposal is untouched and no history row.
    expect(proposalStatus(proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// F6-3 coverage completion (round 2) — reachable guard branches and identity
// fallback arms that the first slice left below the 90% branch gate. Each test
// drives ONE additional branch path through the public command surface.
// ---------------------------------------------------------------------------

describe('createResolutionProposal — guard branches (coverage completion)', () => {
  it('refuses a stale run version (optimistic concurrency)', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion + 999,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses when the run is not awaiting_acceptance', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    // Drive the run out of awaiting_acceptance while the source proposal stays live.
    app.statement('UPDATE runs SET state = ? WHERE id = ?').run('executing', seed.runId);
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: getRun(app, seed.runId)!.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a resolution path outside the source proposal', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/not-in-proposal.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a duplicate resolution path', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [
              { relPath: 'src/x.ts', mode: 'replace', content: 'a\n' },
              { relPath: 'src/x.ts', mode: 'replace', content: 'b\n' },
            ],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses a file_delete structural resolution', () => {
    const seed = seedAwaitingAcceptance({ kind: 'file_delete', storeBase: true });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          DEPS,
        ),
      409,
      'structural',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an explicit replacement without content', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace' }],
          },
          DEPS,
        ),
      400,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses an auto-merge whose three-way merge conflicts', () => {
    const base = 'line1\nline2\nline3\n';
    const proposed = 'line1\nPROPOSED\nline3\n';
    const live = 'line1\nLIVE\nline3\n';
    const seed = seedAwaitingAcceptance({
      baseContent: base,
      proposedContent: proposed,
      driftLive: live,
      storeBase: true,
    });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
      'three-way merge',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('records a replacement for a new file with no recorded base', () => {
    const seed = seedAwaitingAcceptance({ noBase: true });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: '// new file\n' }],
      },
      DEPS,
    );
    expect(result.kind).toBe('explicit-replace');
    expect(countRows('f6_resolutions')).toBe(1);
  });

  it('stamps history with the wall clock when no now is supplied', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
      },
      { privateDataDir: privateDir() }, // no `now` => wall-clock fallback
    );
    expect(result.kind).toBe('explicit-replace');
    expect(countRows('f6_resolutions')).toBe(1);
  });

  it('treats a digestless proposed identity as absent and falls back to the live executable bit', () => {
    // The recorded after-identity carries no digest => parseIdentity null =>
    // the proposed side is absent for the merge, and the replacement executable
    // bit falls all the way through to the LIVE observation.
    const seed = seedAwaitingAcceptance({
      driftLive: '// drifted\n',
      afterIdentityOverride: { kind: 'file' },
    });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: '// resolved\n' }],
      },
      DEPS,
    );
    expect(result.kind).toBe('explicit-replace');
    // live file exists (drifted) and is not executable => executable false via
    // the liveExecutable fallback (proposedId?.executable is undefined).
    expect(result.paths[0]!.executable).toBe(false);
    expect(countRows('f6_resolutions')).toBe(1);
  });

  it('requires a private content directory (typed refusal when none is reachable)', () => {
    // deps WITHOUT privateDataDir => contentOptions={} => the content store
    // falls back to privateDataDirFor(app), which is null for an in-memory DB
    // => a typed 409 refusal before any history is written. Covers the
    // `deps.privateDataDir ? … : {}` empty-options branch.
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'replace', content: 'x\n' }],
          },
          { now: DEPS.now }, // no privateDataDir
        ),
      409,
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });
});

describe('buildConflictReport — classification + identity fallbacks (coverage completion)', () => {
  it('stamps the report with the wall clock when no now is supplied', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n' });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      {},
    );
    expect(report.generatedAt).toBeTruthy();
  });

  it('classifies a missing live file with a recorded base as content-conflict', () => {
    const seed = seedAwaitingAcceptance();
    rmSync(seed.targetFile, { force: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('missing');
    expect(path.conflictClass).toBe('content-conflict');
  });

  it('classifies base drift with a stored preimage as merge-required', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted\n', storeBase: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.base.state).toBe('available');
    expect(path.conflictClass).toBe('content-conflict');
    expect(path.reason).toContain('three-way merge');
  });

  it('exposes base size/executable fallbacks when the recorded identity omits them', () => {
    const base = '// original bytes\n';
    const seed = seedAwaitingAcceptance({
      baseContent: base,
      beforeIdentityOverride: { kind: 'file', digest: sha256Hex(base) },
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    // live == base (no drift) => base served from the live side; size/executable
    // fall back because the recorded identity omits them.
    expect(path.base.state).toBe('available');
    expect(path.base.size).toBe(Buffer.byteLength(base));
    expect(path.base.executable).toBeNull();
  });

  it('exposes base size/executable fallbacks on the stored-preimage branch', () => {
    const base = '// original bytes\n';
    const seed = seedAwaitingAcceptance({
      baseContent: base,
      driftLive: '// drifted\n',
      storeBase: true,
      beforeIdentityOverride: { kind: 'file', digest: sha256Hex(base) },
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.base.state).toBe('available');
    expect(path.base.size).toBe(Buffer.byteLength(base));
    expect(path.base.executable).toBeNull();
  });

  it('exposes proposed size/executable fallbacks when the recorded identity omits them', () => {
    const proposed = '// proposed bytes\n';
    const seed = seedAwaitingAcceptance({
      proposedContent: proposed,
      afterIdentityOverride: { kind: 'file', digest: sha256Hex(proposed) },
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.proposed.state).toBe('available');
    expect(path.proposed.size).toBe(Buffer.byteLength(proposed));
    expect(path.proposed.executable).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// F6-3 review remediation (Codex request b1207384-0c0c-40af-893a-75570a71e21a
// @ 245d5e0) — findings 1, 2, 5 and 6a. Each test drives ONE remediated
// guarantee through the public command surface and asserts the fail-closed /
// state / retention / bounded-exposure behaviour the reviewer required.
// ---------------------------------------------------------------------------

describe('F6-3 review remediation — findings 1, 2, 5, 6a', () => {
  it('finding 2: transitions the run back to reviewing and bumps the decision version', () => {
    const seed = seedAwaitingAcceptance({ driftLive: '// drifted live\n' });
    const before = getRun(app, seed.runId)!;
    expect(before.state).toBe('awaiting_acceptance');

    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: before.stateVersion,
        resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
      },
      DEPS,
    );

    const after = getRun(app, seed.runId)!;
    // The fresh proposal requires verified review, and the reviewer dispatch is
    // gated on `reviewing` — so the run MUST land back in review.
    expect(after.state).toBe('reviewing');
    expect(result.decisionVersionAfter).toBe(after.stateVersion);
    expect(after.stateVersion).toBe(before.stateVersion + 1);
    // The transition is recorded as a run.transitioned event (audit trail).
    const events = app
      .statement<{ payload: string }>(
        `SELECT payload FROM events WHERE run_id = ? AND type = 'run.transitioned' ORDER BY seq`,
      )
      .all(seed.runId);
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events[events.length - 1]!.payload)).toContain('reviewing');
    // The resolution proposal is a fresh, non-terminal proposal (still needs
    // its own verified review + acceptance).
    expect(proposalStatus(result.resolutionProposalId)).not.toBe('superseded');
    expect(proposalStatus(result.resolutionProposalId)).not.toBe('accepted');
    expect(proposalStatus(result.resolutionProposalId)).not.toBe('rejected');
  });

  it('finding 1: refuses resolution when the live target is not a regular file', () => {
    const seed = seedAwaitingAcceptance();
    // Swap the live file for a DIRECTORY: the guarded capture refuses it, so
    // the resolution never reads unverified bytes and fails closed.
    rmSync(seed.targetFile, { force: true });
    mkdirSync(seed.targetFile, { recursive: true });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
          },
          DEPS,
        ),
      409,
      'could not be safely captured',
    );
    // Fail-closed: no history row, the source proposal is NOT superseded.
    expect(countRows('f6_resolutions')).toBe(0);
    expect(proposalStatus(seed.proposalId)).not.toBe('superseded');
  });

  it('finding 1: refuses resolution when the live target exceeds the safe-read bound', () => {
    const seed = seedAwaitingAcceptance();
    // An oversized live target is refused BEFORE its bytes are read.
    writeFileSync(seed.targetFile, Buffer.alloc(LIVE_READ_MAX_BYTES + 1, 'x'));
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
          },
          DEPS,
        ),
      409,
      'safe-read bound',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('finding 1: exposes an oversized live side as too-large without reading it', () => {
    const seed = seedAwaitingAcceptance();
    writeFileSync(seed.targetFile, Buffer.alloc(LIVE_READ_MAX_BYTES + 1, 'x'));
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('too-large');
    expect(path.live.size).toBe(LIVE_READ_MAX_BYTES + 1);
    expect(path.live.preview).toBeNull();
    expect(path.conflictClass).toBe('binary');
  });

  it('finding 5: retains unresolved source operations with their original identities', () => {
    const base = 'shared base\n';
    const proposed = 'shared proposed\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const fileA = join(workspaceRoot, pathA);
    const fileB = join(workspaceRoot, pathB);
    mkdirSync(join(fileA, '..'), { recursive: true });
    mkdirSync(join(fileB, '..'), { recursive: true });
    writeFileSync(fileA, base, 'utf8');
    writeFileSync(fileB, base, 'utf8');
    const intent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, intent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(proposed),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(proposed),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    storeProposedContent(app, proposed, { privateDataDir: privateDir() });
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    // Resolve ONLY path A; path B must be RETAINED with its original identity
    // (the source proposal is superseded, so an unresolved path that vanishes
    // would silently drop an operation from the current artifact).
    const result = createResolutionProposal(
      app,
      {
        runId,
        sourceProposalId: proposalId,
        actor: 'owner',
        expectedRunVersion: stateVersion,
        resolutions: [{ relPath: pathA, mode: 'replace', content: '// resolved a\n' }],
      },
      DEPS,
    );

    const retained = listProposalOperations(app, result.resolutionProposalId);
    const retainedPaths = retained.map((op) => op.relPath).sort();
    expect(retainedPaths).toEqual([pathA, pathB]);
    const pathBRecord = retained.find((op) => op.relPath === pathB)!;
    // The retained path carries the SOURCE's own recorded identity (unchanged).
    expect(JSON.parse(pathBRecord.proposedIdentity!).digest).toBe(sha256Hex(proposed));
    expect(JSON.parse(pathBRecord.baseIdentity!).digest).toBe(sha256Hex(base));
    // The resolved path carries a FRESH identity (the resolved postimage).
    const pathARecord = retained.find((op) => op.relPath === pathA)!;
    expect(JSON.parse(pathARecord.proposedIdentity!).digest).toBe(sha256Hex('// resolved a\n'));
  });

  it('finding 6a: exposes a bounded truncated preview for an available side', () => {
    const long = 'a'.repeat(SIDE_PREVIEW_MAX_CHARS + 500);
    const seed = seedAwaitingAcceptance({ baseContent: long });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.live.state).toBe('available');
    expect(path.live.preview).not.toBeNull();
    expect(path.live.preview).toContain(`…[truncated 500 chars]`);
    // The preview is bounded: at most the cap plus the explicit marker.
    expect(path.live.preview!.length).toBeLessThanOrEqual(SIDE_PREVIEW_MAX_CHARS + 40);
    // The unchanged base side is exposed through the live bytes, also bounded.
    expect(path.base.preview).toContain(`…[truncated 500 chars]`);
  });

  it('finding 6a: withholds the preview (null) for unavailable sides', () => {
    const seed = seedAwaitingAcceptance({
      driftLive: '// drifted\n',
      storeBase: true,
      noStoreProposed: true,
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    // The proposed side is not-stored => its preview is withheld (null).
    expect(path.proposed.state).toBe('not-stored');
    expect(path.proposed.preview).toBeNull();
  });

  it('refuses a source proposal that carries no file paths to resolve', () => {
    // An analysis-only proposal (empty patch) is legitimate, but resolving
    // it is a typed refusal: there is no path to resolve. The guard fires
    // BEFORE any side effect — no intent, no fresh proposal, no history row.
    const { runId } = seedExecutingRun();
    const emptyProposal = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'analysis-only acceptance' } },
      DEPS,
    ).proposal;
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const historyBefore = countRows('f6_resolutions');
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: emptyProposal.id,
            actor: 'owner',
            expectedRunVersion: getRun(app, runId)!.stateVersion,
            resolutions: [{ relPath: 'src/anything.ts', mode: 'replace', content: 'x' }],
          },
          DEPS,
        ),
      400,
      'no file paths',
    );
    expect(countRows('f6_resolutions')).toBe(historyBefore);
  });

  it('retains unresolved create/delete operations with explicit absent identities', () => {
    // F6-3 review 5417278f P1-A: a retained CREATE records an EXPLICIT
    // { kind: 'absent' } base and a retained DELETE an EXPLICIT { kind:
    // 'absent' } postimage — the SAME representation the real publication path
    // writes (tools.ts:800 / :955). SQL-NULL identities are incomplete identity
    // combinations the delivery contract REFUSES (fail closed), so retention
    // must carry the explicit absent markers verbatim — never a crash, never a
    // fabricated identity — so the source's recorded shape survives into the
    // fresh proposal dispatch-verifiably.
    const base = 'shared base\n';
    const { runId, revisionId } = seedExecutingRun();
    const pathA = 'src/a.ts'; // resolved edit
    const pathB = 'src/b.ts'; // retained create: absent base
    const pathC = 'src/c.ts'; // retained delete: absent postimage
    for (const p of [pathA, pathB, pathC]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity('a proposed\n'),
      },
    ]);
    const createIntent = recordOperationIntent(app, {
      kind: 'file_create',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, createIntent.id, [
      {
        relPath: pathB,
        beforeIdentity: { kind: 'absent' },
        afterIdentity: fileIdentity('b proposed\n'),
      },
    ]);
    const deleteIntent = recordOperationIntent(app, {
      kind: 'file_delete',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, deleteIntent.id, [
      { relPath: pathC, beforeIdentity: fileIdentity(base), afterIdentity: { kind: 'absent' } },
    ]);
    // F6-3 review 5417278f P1-A: store the retained bytes so the assembled
    // candidate is dispatch-verifiable (verifyCandidateDelivery reads content BY
    // DIGEST). The resolution stores pathA's recaptured base; the base store
    // here is idempotent (content-addressed dedup).
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    storeProposedContent(app, 'b proposed\n', { privateDataDir: privateDir() });
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    const stateVersion = getRun(app, runId)!.stateVersion;

    // Resolve ONLY path A; path B (create) and path C (delete) are retained with
    // their explicit absent markers carried verbatim.
    const result = createResolutionProposal(
      app,
      {
        runId,
        sourceProposalId: proposalId,
        actor: 'owner',
        expectedRunVersion: stateVersion,
        resolutions: [{ relPath: pathA, mode: 'replace', content: '// resolved a\n' }],
      },
      DEPS,
    );

    const byPath = new Map(
      listProposalOperations(app, result.resolutionProposalId).map((op) => [op.relPath, op]),
    );
    expect([...byPath.keys()].sort()).toEqual([pathA, pathB, pathC]);
    // pathB (create): explicit absent base carried, proposed preserved.
    const b = byPath.get(pathB)!;
    expect(JSON.parse(b.baseIdentity!).kind).toBe('absent');
    expect(JSON.parse(b.proposedIdentity!).digest).toBe(sha256Hex('b proposed\n'));
    // pathC (delete): base preserved, explicit absent postimage carried.
    const c = byPath.get(pathC)!;
    expect(JSON.parse(c.baseIdentity!).digest).toBe(sha256Hex(base));
    expect(JSON.parse(c.proposedIdentity!).kind).toBe('absent');
  });

  it('exposes null size/executable for not-stored sides whose identity omits them', () => {
    // A minimal but valid identity carries a digest WITHOUT size/executable.
    // When the side's bytes are not stored, the bounded report exposes the
    // missing facts as explicit nulls (the `?? null` guards) — never a crash
    // and never a fabricated size.
    const baseContent = '// original bytes\n';
    const proposedContent = '// proposed bytes\n';
    const seed = seedAwaitingAcceptance({
      baseContent,
      proposedContent,
      driftLive: '// drifted live\n',
      beforeIdentityOverride: { kind: 'file', digest: sha256Hex(baseContent) },
      afterIdentityOverride: { kind: 'file', digest: sha256Hex(proposedContent) },
      noStoreProposed: true,
      // no storeBase: the base preimage is not stored either.
    });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    // Base side: live drifted, base bytes not stored => not-stored with the
    // identity's missing size/executable exposed as explicit nulls.
    expect(path.base.state).toBe('not-stored');
    expect(path.base.size).toBeNull();
    expect(path.base.executable).toBeNull();
    // Proposed side: bytes not stored => not-stored with null size/executable.
    expect(path.proposed.state).toBe('not-stored');
    expect(path.proposed.size).toBeNull();
    expect(path.proposed.executable).toBeNull();
  });
});

describe('readVerifiedStoredContent — verified bounded reads (F6-3 N3)', () => {
  // Finding 1 (deepened): the bytes a conflict report EXPOSES (preview) or a
  // merge FEDS are read through readVerifiedStoredContent — a bounded reader
  // that verifies the delivered bytes hash to the recorded digest and REFUSES
  // oversized / corrupted / linked objects instead of leaking them. These tests
  // exercise the verified reader's fail-closed branches directly.
  it('returns the stored bytes when the object matches its digest', () => {
    const content = '// verified bytes\n';
    const stored = storeProposedContent(app, content, { privateDataDir: privateDir() });
    const bytes = readVerifiedStoredContent(app, stored.digest, {
      privateDataDir: privateDir(),
    });
    expect(bytes.toString('utf8')).toBe(content);
  });

  it('REFUSES an oversized stored object instead of returning a truncated prefix', () => {
    const content = 'x'.repeat(2048);
    const stored = storeProposedContent(app, content, { privateDataDir: privateDir() });
    // A bound below the object size must REFUSE (never return a prefix that
    // would be mistaken for the whole object).
    expect(() =>
      readVerifiedStoredContent(app, stored.digest, { privateDataDir: privateDir() }, 1024),
    ).toThrow(/exceeds the 1024-byte verified-read bound/);
  });

  it('REFUSES a corrupted object whose bytes no longer hash to the recorded digest', () => {
    const content = '// original stored bytes\n';
    const stored = storeProposedContent(app, content, { privateDataDir: privateDir() });
    // Corrupt the store object in place (same digest path, different bytes):
    // the delivered bytes must fail the digest verification, not be exposed.
    const objectPath = join(
      proposedContentDir(app, { privateDataDir: privateDir() }),
      stored.digest,
    );
    writeFileSync(objectPath, '// CORRUPTED bytes\n', 'utf8');
    expect(() =>
      readVerifiedStoredContent(app, stored.digest, { privateDataDir: privateDir() }),
    ).toThrow(/does not match its recorded digest/);
  });

  it('REFUSES an invalid (non-sha256) digest before touching the store', () => {
    expect(() =>
      readVerifiedStoredContent(app, 'not-a-digest', { privateDataDir: privateDir() }),
    ).toThrow(/not a sha256 hex string/);
  });

  it('exposes the default verified-read bound as 8 MiB', () => {
    expect(DEFAULT_CONTENT_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// F6-3 review c03fdf6e remediation — the four findings from the fresh
// independent review of the complete slice:
//   P1-1 operation kind derived only from selected paths (partial multi-path);
//   P1-2 filesystem content objects orphaned when a resolution is refused;
//   P1-3 oversize / non-UTF-8 / base+replacement content supersedes a source
//         but is then rejected by reviewer delivery (unreviewable fresh proposal);
//   P2-4 clean-three-way ignores an unavailable (missing / not-stored) postimage.
// ---------------------------------------------------------------------------
describe('createResolutionProposal — c03fdf6e remediation', () => {
  // Seed ONE two-path file_edit SOURCE operation (pathA + pathB) over a shared
  // base, in awaiting_acceptance. The caller manipulates the live files (e.g.
  // deletes one path) before resolving, so the recaptured kinds can diverge.
  const seedTwoPathEdit = (
    pathA: string,
    pathB: string,
    base: string,
  ): { runId: number; proposalId: string; stateVersion: number } => {
    const { runId, revisionId } = seedExecutingRun();
    for (const p of [pathA, pathB]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(`${pathA} proposed\n`),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(`${pathB} proposed\n`),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    return { runId, proposalId, stateVersion: getRun(app, runId)!.stateVersion };
  };

  const contentStoreDir = (): string => proposedContentDir(app, { privateDataDir: privateDir() });
  const listContentDir = (): string[] =>
    existsSync(contentStoreDir()) ? readdirSync(contentStoreDir()).sort() : [];

  // P1-1: a PARTIALLY resolved multi-path operation. Resolve ONLY the deleted
  // path (recaptures to file_create) while RETAINING a sibling whose recorded
  // file base is still present (source kind file_edit). The emitted intent kind
  // is validated against the COMPLETE operation — including retained identities
  // — so the contradictory {file_create, file_edit} set is REFUSED rather than
  // collapsing both paths into file_create (the prior contradiction).
  it('P1-1: refuses a partial resolution whose deleted path recaptures to file_create while a retained sibling keeps file_edit', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts'; // retained, live base stays present => file_edit
    const pathB = 'src/b.ts'; // resolved, live base deleted => recaptures file_create
    const { runId, proposalId, stateVersion } = seedTwoPathEdit(pathA, pathB, base);
    rmSync(join(workspaceRoot, pathB), { force: true });

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [{ relPath: pathB, mode: 'replace', content: '// recreated b\n' }],
          },
          DEPS,
        ),
      409,
      'conflicting operation kinds',
    );
    // No side effects: the source proposal is untouched and no history row.
    expect(proposalStatus(proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // P1-2: the conflicting-kind refusal happens AFTER the replacement and
  // recaptured-base objects are published to the content store. SQLite rolls
  // back the claims/history, so the filesystem objects must be
  // compensating-cleaned — a refusal leaves NO orphaned digest bytes.
  it('P1-2: rolls back content-store objects when a resolution is refused after publishing (kind conflict)', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const { runId, proposalId, stateVersion } = seedTwoPathEdit(pathA, pathB, base);
    rmSync(join(workspaceRoot, pathB), { force: true });

    const dir = contentStoreDir();
    const beforeFiles = listContentDir();

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: '// resolved a\n' },
              { relPath: pathB, mode: 'replace', content: '// recreated b\n' },
            ],
          },
          DEPS,
        ),
      409,
      'conflicting operation kinds',
    );

    // Full filesystem rollback: the published postimages and the recaptured
    // base leave no orphaned digest files behind the rolled-back transaction.
    expect(listContentDir()).toEqual(beforeFiles);
    expect(existsSync(join(dir, sha256Hex('// resolved a\n')))).toBe(false);
    expect(existsSync(join(dir, sha256Hex('// recreated b\n')))).toBe(false);
    expect(existsSync(join(dir, sha256Hex(base)))).toBe(false);
  });

  // P1-2 (invariant): compensating cleanup must delete ONLY objects THIS call
  // newly created. A content-addressed dedup REUSE (created=false) is never
  // tracked, so a shared object another committed proposal references is not
  // stranded by a rollback here.
  it('P1-2: preserves a dedup-reused content object when a later path is refused', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const { runId, proposalId, stateVersion } = seedTwoPathEdit(pathA, pathB, base);
    rmSync(join(workspaceRoot, pathB), { force: true });

    // Pre-publish the shared postimage so pathA's resolution REUSES it.
    const shared = '// pre-stored shared bytes\n';
    storeProposedContent(app, shared, { privateDataDir: privateDir() });
    const dir = contentStoreDir();
    const sharedDigest = sha256Hex(shared);
    expect(existsSync(join(dir, sharedDigest))).toBe(true);

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: shared },
              { relPath: pathB, mode: 'replace', content: '// recreated b\n' },
            ],
          },
          DEPS,
        ),
      409,
      'conflicting operation kinds',
    );

    // The reused (created=false) object survives; the freshly created one is
    // cleaned up.
    expect(existsSync(join(dir, sharedDigest))).toBe(true);
    expect(existsSync(join(dir, sha256Hex('// recreated b\n')))).toBe(false);
  });

  // P1-3: an explicit replacement above the reviewer delivery bound is refused
  // BEFORE the source is superseded, so the reviewable source stays intact and
  // no unreviewable fresh proposal is created.
  it('P1-3: refuses an oversize replacement above the reviewer delivery bound before superseding', () => {
    const seed = seedAwaitingAcceptance();
    const oversize = 'x'.repeat(REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES + 1);

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: oversize }],
          },
          DEPS,
        ),
      409,
      'reviewer delivery bound',
    );
    // Source NOT superseded, no history row.
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // P1-3: a recaptured base and replacement whose COMBINED size exceeds the
  // bound (each individually under it) is refused before superseding.
  it('P1-3: refuses a base+replacement pair above the reviewer delivery bound before superseding', () => {
    const base = 'b'.repeat(150 * 1024); // recaptured live base, under the bound
    const seed = seedAwaitingAcceptance({ baseContent: base });
    const replacement = 'r'.repeat(100 * 1024); // under the bound alone

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: replacement }],
          },
          DEPS,
        ),
      409,
      'together are',
    );
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // P1-3: a binary (non-UTF-8) recaptured base cannot be delivered to the
  // reviewer (dispatch requires valid UTF-8), so it is refused before it can
  // supersede the source and strand an unreviewable fresh proposal.
  it('P1-3: refuses a binary recaptured base before superseding', () => {
    const seed = seedAwaitingAcceptance();
    // Overwrite the live file with invalid UTF-8 bytes; the recaptured base is
    // then not deliverable text.
    writeFileSync(seed.targetFile, Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc0, 0x0a]));

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
          },
          DEPS,
        ),
      409,
      'not valid UTF-8 text (binary)',
    );
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // P1-3 (5417278f coverage): a recaptured live base ABOVE the reviewer delivery
  // bound cannot be delivered to the reviewer (dispatch charges the base bytes
  // against the same bound), so it is refused before superseding — the fresh
  // proposal would be unreviewable. Mirrors the binary-base guard, for size.
  it('P1-3: refuses an oversize recaptured live base above the reviewer delivery bound before superseding', () => {
    const seed = seedAwaitingAcceptance();
    // Grow the live file past the reviewer delivery bound (still under the 8 MiB
    // safe-read bound, so captureLiveFile succeeds and the BASE side is what
    // assertReviewableResolvedContent rejects).
    writeFileSync(seed.targetFile, 'y'.repeat(REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES + 4096), 'utf8');

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: seed.relPath, mode: 'replace', content: '// resolved\n' }],
          },
          DEPS,
        ),
      409,
      'recaptured live base is',
    );
    expect(proposalStatus(seed.proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
  });

  // P2-4: an unchanged live base with a MISSING / not-stored proposed postimage
  // must NOT report clean-three-way ("the proposal applies cleanly"). The report
  // surfaces the unavailable postimage as a content-conflict so the operator
  // knows to re-record before deciding.
  it('P2-4: reports a content-conflict (not clean-three-way) when the live base is unchanged but the postimage is not stored', () => {
    const seed = seedAwaitingAcceptance({ noStoreProposed: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0]!;
    expect(path.conflictClass).toBe('content-conflict');
    expect(path.reason).toMatch(/postimage is unavailable/);
    expect(path.proposed.state).toBe('not-stored');
    // The live file is genuinely unchanged from the recorded base.
    expect(path.live.digest).toBe(path.base.digest);
  });

  // P2-4 (control): when the postimage IS stored and the live base is unchanged,
  // the report still classifies clean-three-way (the fix is narrow).
  it('P2-4: still classifies clean-three-way when the live base is unchanged and the postimage is stored', () => {
    const seed = seedAwaitingAcceptance(); // stores the postimage by default
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.conflictClass).toBe('clean-three-way');
    expect(path.proposed.state).toBe('available');
  });
});

// ---------------------------------------------------------------------------
// F6-3 review 24e225af remediation (attempt-5): aggregate reviewer-delivery
// budget (F1), transaction-scoped content-store compensation (F2), and the
// create-branch unavailable-postimage classification (F3). Red-first.
// ---------------------------------------------------------------------------
describe('createResolutionProposal + buildConflictReport — 24e225af remediation', () => {
  // Seed ONE two-path file_edit SOURCE operation (pathA + pathB) over a shared
  // base, in awaiting_acceptance. Mirrors the c03fdf6e helper (local to keep
  // this describe self-contained).
  const seedTwoPath = (
    pathA: string,
    pathB: string,
    base: string,
  ): { runId: number; proposalId: string; stateVersion: number } => {
    const { runId, revisionId } = seedExecutingRun();
    for (const p of [pathA, pathB]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathA,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(`${pathA} proposed\n`),
      },
      {
        relPath: pathB,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(`${pathB} proposed\n`),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    return { runId, proposalId, stateVersion: getRun(app, runId)!.stateVersion };
  };

  const contentStoreDir = (): string => proposedContentDir(app, { privateDataDir: privateDir() });
  const listContentDir = (): string[] =>
    existsSync(contentStoreDir()) ? readdirSync(contentStoreDir()).sort() : [];

  // F1 (P1): the aggregate reviewer-delivery budget. Each replacement is under
  // the 192 KiB bound individually, but TWO of them in one proposal exceed the
  // bound dispatch enforces ACROSS the whole proposal (base + proposed bytes,
  // every operation). The resolution must refuse BEFORE superseding — the
  // per-path check alone let this through and would strand an unreviewable
  // proposal that verified delivery rejects.
  it('F1: refuses two within-bound replacements whose AGGREGATE exceeds the delivery bound, before superseding', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const { runId, proposalId, stateVersion } = seedTwoPath(pathA, pathB, base);
    const beforeFiles = listContentDir();
    // 100 KiB each: individually < 192 KiB; 200 KiB combined > 192 KiB.
    const contentA = 'a'.repeat(100 * 1024);
    const contentB = 'b'.repeat(100 * 1024);

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: contentA },
              { relPath: pathB, mode: 'replace', content: contentB },
            ],
          },
          DEPS,
        ),
      409,
      'delivery bound',
    );
    // Source NOT superseded, no history row, no orphaned bytes.
    expect(proposalStatus(proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
    expect(listContentDir()).toEqual(beforeFiles);
  });

  // F2 (P1): compensation tied to the OWNING transaction. A resolution nested
  // in an outer write transaction that succeeds but is later rolled back must
  // still have its published content-store objects cleaned up — the prior
  // resolution-call catch never ran on a nested success, orphaning the bytes.
  it('F2: cleans up content-store objects when an OUTER transaction rolls back after a nested resolution succeeds', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const { runId, proposalId, stateVersion } = seedTwoPath(pathA, pathB, base);
    const dir = contentStoreDir();
    const beforeFiles = listContentDir();

    expect(() =>
      withWriteTransaction(app, () => {
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: '// resolved a\n' },
              { relPath: pathB, mode: 'replace', content: '// resolved b\n' },
            ],
          },
          DEPS,
        );
        throw new Error('outer abort after nested resolution');
      }),
    ).toThrow('outer abort after nested resolution');

    // The resolution's published postimages AND the recaptured base leave no
    // orphaned digest bytes behind the rolled-back outer transaction.
    expect(listContentDir()).toEqual(beforeFiles);
    expect(existsSync(join(dir, sha256Hex('// resolved a\n')))).toBe(false);
    expect(existsSync(join(dir, sha256Hex('// resolved b\n')))).toBe(false);
    expect(existsSync(join(dir, sha256Hex(base)))).toBe(false);
  });

  // F3 (P2): a CREATE (recorded base absent) whose live file is missing AND
  // whose proposed postimage is unavailable must NOT report clean-three-way.
  // The prior guard covered only an unchanged EXISTING base; the create branch
  // claimed "applies cleanly" with no postimage to apply.
  it('F3: reports a content-conflict (not clean-three-way) when a CREATE has an unavailable postimage', () => {
    const seed = seedAwaitingAcceptance({ noBase: true, noStoreProposed: true });
    rmSync(seed.targetFile, { force: true }); // live file missing => create scenario
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0]!;
    expect(path.conflictClass).toBe('content-conflict');
    expect(path.reason).toMatch(/postimage is unavailable/);
    expect(path.proposed.state).toBe('not-stored');
    expect(path.live.state).toBe('missing');
  });

  // F3 (control): the fix is narrow — a CREATE with a STORED postimage and a
  // missing live file is still a clean three-way (the new file simply has not
  // been created in the workspace yet).
  it('F3: still classifies clean-three-way when a CREATE has a stored postimage', () => {
    const seed = seedAwaitingAcceptance({ noBase: true }); // postimage stored by default
    rmSync(seed.targetFile, { force: true });
    const report = buildConflictReport(
      app,
      { runId: seed.runId, sourceProposalId: seed.proposalId },
      { privateDataDir: privateDir() },
    );
    const path = report.paths[0]!;
    expect(path.conflictClass).toBe('clean-three-way');
    expect(path.proposed.state).toBe('available');
    expect(path.live.state).toBe('missing');
  });
});

describe('createResolutionProposal — 5417278f remediation (P1-A candidate delivery, P1-B rollback compensation)', () => {
  // Seed ONE two-path file_edit SOURCE (pathKeep retained + pathResolve
  // resolved) over a shared base, in awaiting_acceptance, and STORE the base
  // plus both proposed postimages in the content store so the assembled
  // candidate's delivery verification reads real bytes (mirrors the reviewer
  // 5417278f P1-A probe, which stores both paths' content). Local to keep this
  // describe self-contained.
  const seedTwoPathStored = (
    pathKeep: string,
    pathResolve: string,
    base: string,
    keepProposed: string,
    resolveProposed: string,
  ): { runId: number; proposalId: string; stateVersion: number } => {
    const { runId, revisionId } = seedExecutingRun();
    for (const p of [pathKeep, pathResolve]) {
      mkdirSync(join(workspaceRoot, p, '..'), { recursive: true });
      writeFileSync(join(workspaceRoot, p), base, 'utf8');
    }
    const editIntent = recordOperationIntent(app, {
      kind: 'file_edit',
      runId,
      projectId,
      planRevisionId: revisionId,
    });
    recordOperationPaths(app, editIntent.id, [
      {
        relPath: pathKeep,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(keepProposed),
      },
      {
        relPath: pathResolve,
        beforeIdentity: fileIdentity(base),
        afterIdentity: fileIdentity(resolveProposed),
      },
    ]);
    submitRunProposal(app, runId, {}, DEPS);
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        reason: 'review approved',
      },
      DEPS,
    );
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    // Store the base and both proposed postimages so the delivery validator
    // reads real bytes (the reviewer probe stores both paths' content).
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    storeProposedContent(app, keepProposed, { privateDataDir: privateDir() });
    storeProposedContent(app, resolveProposed, { privateDataDir: privateDir() });
    const proposalId = app
      .statement<{ id: string }>(
        'SELECT id FROM proposals WHERE run_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(runId)!.id;
    return { runId, proposalId, stateVersion: getRun(app, runId)!.stateVersion };
  };

  const contentStoreDir = (): string => proposedContentDir(app, { privateDataDir: privateDir() });
  const proposalCount = (runId: number): number =>
    app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = ?').get(runId)!
      .n;

  // P1-A (review 5417278f): reproduce the reviewer probe EXACTLY — store both
  // paths' content, remove the RETAINED path's postimage content object, then
  // resolve the other path. The assembled candidate (retained path included) is
  // validated with dispatch's ACTUAL fail-closed delivery validator
  // (verifyCandidateDelivery) BEFORE the source is superseded, so the resolution
  // must REFUSE: the source proposal is NOT superseded, no f6_resolutions row is
  // written, and no new proposal persists (the whole transaction rolls back).
  // Before the fix, the budget-only charge skipped unreadable objects, so this
  // returned success and superseded a reviewable source into a candidate that
  // verified delivery would reject.
  it('P1-A: refuses a resolution whose RETAINED path postimage is missing, before superseding the source', () => {
    const base = 'shared base\n';
    const pathKeep = 'src/keep.ts';
    const pathResolve = 'src/resolve.ts';
    const { runId, proposalId, stateVersion } = seedTwoPathStored(
      pathKeep,
      pathResolve,
      base,
      'keep proposed\n',
      'resolve proposed\n',
    );
    // The retained path's postimage IS stored, then removed (a race/corruption
    // where the stored bytes disappear before the resolution reads them).
    const keepPostimage = join(contentStoreDir(), sha256Hex('keep proposed\n'));
    expect(existsSync(keepPostimage)).toBe(true);
    rmSync(keepPostimage);
    const beforeProposals = proposalCount(runId);

    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [{ relPath: pathResolve, mode: 'replace', content: '// resolved\n' }],
          },
          DEPS,
        ),
      409,
      'no content object is stored',
    );

    // Source NOT superseded (still 'proposed'), no history row, no new proposal
    // — the whole transaction rolled back, preserving the reviewable source.
    expect(proposalStatus(proposalId)).toBe('proposed');
    expect(countRows('f6_resolutions')).toBe(0);
    expect(proposalCount(runId)).toBe(beforeProposals);
  });

  // P1-B (review 5417278f): compensating cleanup is tied to the OWNING
  // transaction's rollback hook (the SOLE cleanup site, run BEFORE ROLLBACK
  // while the BEGIN IMMEDIATE lock is held). The earlier SECOND
  // cleanupPublishedContent pass ran AFTER ROLLBACK released the lock on this
  // same never-cleared map, so a separate-connection publisher could
  // recreate+register the same digest in that window and the stale second
  // unlink would delete the publisher's object. That pass (and the whole catch
  // wrapper) is removed, so the race window no longer exists.
  //
  // This test locks in the two guarantees the hook-only design rests on:
  //   (1) the rollback hook ALONE compensates — a resolution rolled back by an
  //       outer transaction has its NEWLY published objects cleaned up; and
  //   (2) the resolution NEVER deletes an object it did not newly create — a
  //       publisher's pre-existing object (which the resolution dedups against,
  //       created=false) SURVIVES the rollback, so a publisher's bytes are never
  //       deleted by resolution cleanup.
  // NOTE: the full multi-connection publisher-recreate race (interleaving a
  // separate-connection publisher between the hook pass and the removed catch
  // pass) is a concurrency window a deterministic single-threaded integration
  // test cannot reproduce — both passes were synchronous inside
  // createResolutionProposal. The fix removes the second pass entirely (no
  // window); this test guards the dedup-tracking + compensation guarantees that
  // make a publisher's object safe from resolution cleanup.
  it('P1-B: rollback hook compensates newly published objects and never deletes a publisher pre-existing object', () => {
    const base = 'shared base\n';
    const pathA = 'src/a.ts';
    const pathB = 'src/b.ts';
    const dir = contentStoreDir();
    // A publisher pre-publishes object X (the digest the resolution will dedup
    // against for pathA) and the base. The publisher OWNS X.
    const xContent = 'publisher pre-existing content\n';
    storeProposedContent(app, xContent, { privateDataDir: privateDir() });
    storeProposedContent(app, base, { privateDataDir: privateDir() });
    const xPath = join(dir, sha256Hex(xContent));
    expect(existsSync(xPath)).toBe(true);

    const { runId, proposalId, stateVersion } = seedTwoPathStored(
      pathA,
      pathB,
      base,
      'a proposed\n',
      'b proposed\n',
    );
    // pathA resolves to the publisher's X (dedup → created=false → NOT tracked);
    // pathB resolves to a NEW object Y (created=true → tracked).
    const yContent = '// resolved b\n';
    const yPath = join(dir, sha256Hex(yContent));

    expect(() =>
      withWriteTransaction(app, () => {
        createResolutionProposal(
          app,
          {
            runId,
            sourceProposalId: proposalId,
            actor: 'owner',
            expectedRunVersion: stateVersion,
            resolutions: [
              { relPath: pathA, mode: 'replace', content: xContent },
              { relPath: pathB, mode: 'replace', content: yContent },
            ],
          },
          DEPS,
        );
        throw new Error('outer abort after nested resolution');
      }),
    ).toThrow('outer abort after nested resolution');

    // (1) The rollback hook compensated: the resolution's NEW object Y is gone.
    expect(existsSync(yPath)).toBe(false);
    // (2) The publisher's pre-existing X SURVIVES — resolution cleanup never
    //     deletes an object it did not newly create (dedup reuse is untracked).
    expect(existsSync(xPath)).toBe(true);
    // The seed-stored base also survives (dedup, not newly created by the
    // resolution's base re-capture).
    expect(existsSync(join(dir, sha256Hex(base)))).toBe(true);
  });

  // P1 (review 1d8aba8d): transaction reentrancy. createResolutionProposal is a
  // NESTED withWriteTransaction participant. When an OWNING transaction CATCHES
  // its 409 refusal and returns normally, the reentrant helper must NOT COMMIT
  // the failed command's partial writes (an orphan candidate proposal + orphan
  // published bytes) nor discard the rollback compensation. The owning
  // transaction is marked rollback-only, so the outermost ROLLBACKs (compensating
  // the freshly published postimage while the BEGIN IMMEDIATE lock is still held)
  // and re-throws the participant's error. Before the fix the outermost COMMITted,
  // persisting TWO proposals instead of one and leaving the refused candidate's
  // new digest on disk outside the resolution history.
  it('P1: a caught nested refusal cannot commit partial writes or orphan published bytes', () => {
    const base = 'shared base\n';
    const pathKeep = 'src/keep.ts';
    const pathResolve = 'src/resolve.ts';
    const { runId, proposalId, stateVersion } = seedTwoPathStored(
      pathKeep,
      pathResolve,
      base,
      'keep proposed\n',
      'resolve proposed\n',
    );
    // Remove the RETAINED path's postimage so verifyCandidateDelivery refuses the
    // assembled candidate AFTER the resolution has published pathResolve's content.
    const keepPostimage = join(contentStoreDir(), sha256Hex('keep proposed\n'));
    expect(existsSync(keepPostimage)).toBe(true);
    rmSync(keepPostimage);
    // The resolved postimage the nested resolution publishes before refusing.
    const resolvedPostimage = join(contentStoreDir(), sha256Hex('// resolved\n'));
    const beforeProposals = proposalCount(runId);
    const statusBefore = proposalStatus(proposalId);

    // The OWNING transaction swallows the nested refusal and returns normally.
    let innerRefusal: unknown = null;
    let outerError: unknown = null;
    let outerReturnedNormally = false;
    try {
      withWriteTransaction(app, () => {
        try {
          createResolutionProposal(
            app,
            {
              runId,
              sourceProposalId: proposalId,
              actor: 'owner',
              expectedRunVersion: stateVersion,
              resolutions: [{ relPath: pathResolve, mode: 'replace', content: '// resolved\n' }],
            },
            DEPS,
          );
        } catch (err) {
          innerRefusal = err; // swallow the nested 409 — fn() continues
        }
        outerReturnedNormally = true;
      });
    } catch (err) {
      outerError = err; // the fix: the outermost re-throws after ROLLBACK
    }

    // The nested refusal was raised (missing retained postimage) with a 409.
    expect(innerRefusal).not.toBeNull();
    expect((innerRefusal as WorkspaceError).statusCode).toBe(409);
    // fn() ran to completion (the caller swallowed the refusal)...
    expect(outerReturnedNormally).toBe(true);
    // ...but the owning transaction is rollback-only, so the outermost does NOT
    // return normally — it re-throws the participant's error after ROLLBACK.
    expect(outerError).toBe(innerRefusal);

    // No orphan candidate proposal: only the source proposal exists.
    expect(proposalCount(runId)).toBe(beforeProposals);
    // The source is NOT superseded and no partial history row was committed.
    expect(proposalStatus(proposalId)).toBe(statusBefore);
    expect(countRows('f6_resolutions')).toBe(0);
    // No orphan published bytes: the resolution's freshly published postimage was
    // compensated on the rollback (cleanup ran while the lock was held).
    expect(existsSync(resolvedPostimage)).toBe(false);
    // The seed-stored base survives (dedup reuse is never tracked/deleted).
    expect(existsSync(join(contentStoreDir(), sha256Hex(base)))).toBe(true);
  });
});

// F6-3 review d38f5048 P1: the rollback-only marker must be detected by
// PRESENCE (WeakMap.has), not by the thrown value's truthiness. A nested
// participant may throw `undefined` (or null/0) — a falsy value. Before the fix
// the owner's check `get() !== undefined` mistook a stored falsy value for "no
// failure" and COMMITted the failed participant's partial writes — the content
// claim row plus its published object — while discarding the registered
// compensating cleanup. The owner must ROLLBACK the whole unit (running the
// cleanup while the BEGIN IMMEDIATE lock is still held, and rolling back the
// claim) and re-throw the falsy error. This mirrors the reviewer's independent
// integration probe ("the owner return normally and commit both a content claim
// and its published file after the nested failure was caught").
describe('withWriteTransaction — d38f5048 falsy nested throw cannot commit partial writes', () => {
  it('rolls back a content claim and compensates published bytes when a nested participant throws undefined', () => {
    const published = '// probe published\n';
    const claimsBefore = countRows('retention_content_claims');
    let publishedPath = '';
    let ownerReturnedNormally = false;
    let ownerError: unknown = null;

    try {
      withWriteTransaction(app, () => {
        try {
          // A NESTED participant publishes a content object (DB claim + file),
          // registers a compensating cleanup, then throws `undefined` (falsy).
          withWriteTransaction(app, () => {
            const stored = storeProposedContent(app, published, { privateDataDir: privateDir() });
            publishedPath = stored.path;
            registerRollbackCleanup(app, () => rmSync(stored.path, { force: true }));
            throw undefined; // a falsy nested failure
          });
        } catch {
          // an intermediate caller swallows the falsy throw and continues
        }
        ownerReturnedNormally = true;
      });
    } catch (err) {
      ownerError = err; // the fix: the outermost re-throws after ROLLBACK
    }

    // The intermediate caller swallowed the nested `undefined` and fn() ran to
    // completion...
    expect(ownerReturnedNormally).toBe(true);
    // ...but the owning transaction is rollback-only (marker PRESENCE, not the
    // thrown value's truthiness), so the outermost does NOT return normally — it
    // re-throws the `undefined` it caught. (Before the fix the owner COMMITted
    // and returned normally, leaving ownerError === null.)
    expect(ownerError).toBe(undefined);
    // No orphan published bytes: the compensating cleanup ran while the lock was
    // held (before the fix the owner COMMITted and discarded it).
    expect(publishedPath).not.toBe('');
    expect(existsSync(publishedPath)).toBe(false);
    // The content claim was rolled back with the transaction, not committed.
    expect(countRows('retention_content_claims')).toBe(claimsBefore);
  });
});
