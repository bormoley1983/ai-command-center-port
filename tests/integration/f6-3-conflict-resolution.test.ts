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
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import { buildConflictReport } from '../../src/server/workspace/conflict-report.js';
import { createResolutionProposal } from '../../src/server/runs/resolution.js';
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

  it('records an undefined before-identity when the live file is absent at resolution time', () => {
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
    // The new intent's path row carries NO before-identity (live was absent).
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
    expect(before.before_identity).toBeNull();
    // Originals still untouched: the deleted live file was NOT recreated on disk.
    expect(existsSync(seed.targetFile)).toBe(false);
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
