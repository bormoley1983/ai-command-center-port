/**
 * F6-1 authorized intent and preflight — integration tests.
 *
 * Covers (plan F6-1; F6-0 baseline docs/dev/f6-0-baseline-fault-model.md
 * §4.1–§4.5; ADR 0013 durable intent storage; ADR 0015 event vocabulary):
 * - the apply-intent route service records the acceptance decision AND
 *   the guarded apply intent in ONE transaction (decision + intent +
 *   per-path journal + causation-chained events), bound to the exact
 *   reviewed digest, frozen plan revision, verified review, held
 *   reservation and owner;
 * - the full three-way preflight runs BEFORE anything is recorded; any
 *   conflict is a typed 409 listing ALL conflicts; no intent, no
 *   decision, no state change and no original patch effect on refusal;
 * - stale expectedRunVersion, wrong run state, missing reservation,
 *   missing/forged/legacy review, stale digest, policy narrowing
 *   (analysis-only proposals refused on this route; the dedicated
 *   acceptance endpoint STAYS analysis-only), unfrozen revision,
 *   duplicate intent and unresolved-evidence duplicates are typed
 *   refusals with no side effects;
 * - the UNIQUE (run_id, proposal_digest) index is the storage backstop;
 * - preflight conflict kinds: base-drift, base-unrecorded, collision,
 *   overlap, missing-content, content-corrupt, unsupported-metadata,
 *   unsafe-path, identity-uncapturable — ALL collected before any write;
 * - Git staged/unstaged/untracked fixtures: recording an intent never
 *   touches the source Git index or worktree bytes;
 * - non-Git fixtures behave identically (no Git dependency);
 * - restart of an intent-only operation: a reopened database still
 *   holds the durable intent, decision, journal and events; a replay
 *   after restart is a typed refusal, never a second operation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  listDecisions,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { acceptRunProposal } from '../../src/server/commands/orchestration.js';
import { listProposalOperations, recordReview } from '../../src/server/proposals/store.js';
import { readEvents } from '../../src/server/board/events.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import {
  policyDigest,
  policySnapshot,
  resolveEffectivePolicy,
} from '../../src/server/workspace/policy.js';
import {
  recordOperationIntent,
  recordOperationPaths,
  listOperations,
  listOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  acquireReservation,
  listHeldReservations,
} from '../../src/server/workspace/reservations.js';
import { applyIntent, FILE_APPLY_OPERATION_KIND } from '../../src/server/runs/apply-intent.js';
import { preflightProposal, type PreflightResult } from '../../src/server/workspace/preflight.js';
import {
  hasUnresolvedEvidence,
  blocksConflictingWork,
} from '../../src/server/workspace/conflicts.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let cardId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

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

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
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

function fileIdentity(content: string): {
  kind: 'file';
  digest: string;
  size: number;
  executable: boolean;
} {
  return {
    kind: 'file',
    digest: sha256Hex(content),
    size: Buffer.byteLength(content),
    executable: false,
  };
}

/** Seed a run to `executing` with a frozen plan; returns ids + revision. */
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
 * A patch-bearing proposal in `awaiting_acceptance` with a verified
 * APPROVED review, a held reservation and a real workspace target file.
 * The proposal operation carries the three-way identities preflight
 * needs (base = the live file, proposed = the intended postimage).
 */
function seedPatchCarryingAwaitingAcceptance(
  options: {
    verifiedReview?: 'approved' | 'changes_requested' | 'rejected' | 'unverified' | 'none';
    withReservation?: boolean;
    targetFile?: string;
    targetContent?: string;
    proposedContent?: string;
    baseContent?: string;
    /** false: the caller manages the target file itself (Git fixtures). */
    writeTarget?: boolean;
  } = {},
): {
  runId: number;
  proposalId: string;
  proposalDigest: string;
  targetFile: string;
  targetContent: string;
  stateVersion: number;
} {
  const { runId, revisionId } = seedExecutingRun();
  const targetContent = options.targetContent ?? '// original bytes\nexport const value = 1;\n';
  const proposedContent = options.proposedContent ?? '// proposed bytes\nexport const value = 2;\n';
  const baseContent = options.baseContent ?? targetContent;
  const targetFile = options.targetFile ?? join(workspaceRoot, 'src', 'x.ts');
  // The proposal operation's relPath MUST name the REAL workspace target
  // (three-way preflight compares saved base vs LIVE state at relPath).
  const relPath = relative(workspaceRoot, targetFile).replace(/\\/g, '/');
  if (options.writeTarget !== false) {
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(targetFile, baseContent, 'utf8');
  }

  // A real file-operation intent (the proposal_operations link is
  // FK-enforced), so the proposal CARRIES a patch with three-way ids.
  const intent = recordOperationIntent(app, {
    kind: 'file_create',
    runId,
    projectId,
    // F4 review #9 (P2): the proposal only assembles intents authorized
    // by THIS proposal's plan revision.
    planRevisionId: revisionId,
  });
  recordOperationPaths(app, intent.id, [
    {
      relPath,
      beforeIdentity: fileIdentity(baseContent),
      afterIdentity: fileIdentity(proposedContent),
    },
  ]);
  const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;

  const reviewKind = options.verifiedReview ?? 'approved';
  if (
    reviewKind === 'approved' ||
    reviewKind === 'changes_requested' ||
    reviewKind === 'rejected'
  ) {
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: reviewKind }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId: proposal.id,
        invocationId: invocation.id,
        outcome: reviewKind,
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
  } else if (reviewKind === 'unverified') {
    // A LEGACY unverified review: recorded but never verified — it must
    // never authorize an apply intent (F5-1 G-seam rule).
    recordReview(
      app,
      {
        proposalId: proposal.id,
        reviewerModel: 'fake-model',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
  }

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

  if (options.withReservation !== false) {
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
  }

  return {
    runId,
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    targetContent,
    stateVersion: getRun(app, runId)!.stateVersion,
  };
}

function countRows(table: string): number {
  const row = app.statement<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return row?.n ?? 0;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-1-apply-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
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

describe('applyIntent — the authorized intent (ONE transaction)', () => {
  it('records decision + intent + journal + causation-chained events and advances to applying', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;

    const result = applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );

    // Run advanced awaiting_acceptance -> applying (exactly one step).
    expect(result.run.state).toBe('applying');
    expect(result.run.stateVersion).toBe(seed.stateVersion + 1);

    // The acceptance decision binds the exact reviewed digest + revision.
    expect(result.decision.kind).toBe('acceptance');
    expect(result.decision.decision).toBe('accept');
    expect(result.decision.targetDigest).toBe(seed.proposalDigest);
    expect(result.decision.targetPlanRevision).toBe(result.proposal.planRevisionId);

    // The intent carries the extension fields (migration 34, ADR 0013).
    expect(result.operation.kind).toBe(FILE_APPLY_OPERATION_KIND);
    expect(result.operation.proposalDigest).toBe(seed.proposalDigest);
    expect(result.operation.decisionId).toBe(result.decision.id);
    // recordOperationIntent persists the INTENT status; F6-2 moves it
    // through pending -> applied under the durable journal.
    expect(result.operation.status).toBe('intent');
    const preflightStored = JSON.parse(result.operation.preflightResult ?? 'null') as {
      ok: boolean;
      conflicts: unknown[];
      policyDigest?: string;
    };
    expect(preflightStored.ok).toBe(true);
    expect(preflightStored.conflicts).toEqual([]);
    // authorizedInputIdentity persists as a JSON document (the row
    // column is TEXT); the test asserts on the parsed evidence.
    const authorized = JSON.parse(result.operation.authorizedInputIdentity ?? 'null') as {
      flow: string;
      kind: string;
      runId: number;
      proposalId: string;
      proposalDigest: string;
      verifiedReviewId: number;
      decisionId: string;
      planRevisionId: number;
      reservationId: number;
      reservationOwnerPid: number;
      policy: string;
      policyDigest: string;
      policySnapshot: { digest: string; caseSensitive: boolean; exclusions: string[] };
    };
    expect(authorized.flow).toBe('F6');
    expect(authorized.kind).toBe(FILE_APPLY_OPERATION_KIND);
    expect(authorized.proposalDigest).toBe(seed.proposalDigest);
    expect(authorized.decisionId).toBe(result.decision.id);
    expect(authorized.reservationId).toBe(result.reservation.id);
    expect(authorized.policy).toBe('f6-1-acceptance');
    // Round-7 finding 2: the ACTUAL effective policy is bound by identity
    // and snapshot — not just a constant label.
    const effective = resolveEffectivePolicy(app);
    expect(authorized.policyDigest).toBe(effective.digest);
    expect(authorized.policySnapshot).toEqual(policySnapshot(effective));
    expect(preflightStored).toMatchObject({ policyDigest: effective.digest });
    expect(result.operation.projectId).toBe(projectId);
    expect(result.operation.runId).toBe(seed.runId);

    // Per-path journal: expected preimage/postimage for EVERY proposal path.
    const proposalOps = listProposalOperations(app, seed.proposalId);
    expect(result.paths.length).toBe(proposalOps.length);
    for (const op of proposalOps) {
      const journaled = result.paths.find((p) => p.relPath === op.relPath);
      expect(journaled).toBeDefined();
      // Both sides persist identities as JSON documents; compare parsed.
      expect(JSON.parse(journaled?.beforeIdentity ?? 'null')).toEqual(
        JSON.parse(op.baseIdentity ?? 'null'),
      );
      expect(JSON.parse(journaled?.afterIdentity ?? 'null')).toEqual(
        JSON.parse(op.proposedIdentity ?? 'null'),
      );
    }

    // Causation chain (ADR 0015): decision.recorded ->
    // operation.preflight.passed -> operation.intent.recorded.
    const events = readEvents(app, { runId: seed.runId }).events;
    // FOUR events: decision.recorded, run.transitioned (the state move to
    // applying), operation.preflight.passed, operation.intent.recorded.
    expect(events.length).toBe(eventsBefore + 4);
    const transitionEvent = events.find((e) => e.type === 'run.transitioned');
    expect(transitionEvent).toBeDefined();
    const decisionEvent = events.find((e) => e.type === 'decision.recorded');
    const preflightEvent = events.find((e) => e.type === 'operation.preflight.passed');
    const intentEvent = events.find((e) => e.type === 'operation.intent.recorded');
    expect(decisionEvent).toBeDefined();
    expect(preflightEvent).toBeDefined();
    expect(intentEvent).toBeDefined();
    expect(preflightEvent?.causationId).toBe(decisionEvent?.eventId);
    expect(intentEvent?.causationId).toBe(preflightEvent?.eventId);
    expect((intentEvent?.payload as { operationId: string }).operationId).toBe(result.operation.id);

    // The reservation stays HELD (baseline §4.4 release rule).
    const held = listHeldReservations(app).find((r) => r.runId === seed.runId);
    expect(held).toBeDefined();
    expect(held?.id).toBe(result.reservation.id);

    // NO original patch effect: the worktree bytes are untouched.
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(seed.targetContent);
  });

  it('binds the RESOLVED effective policy: a narrowed rule set changes the bound digest (round-7 finding 2)', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const narrowedRules = [{ component: 'node_modules', reason: 'narrowed test policy' }];
    const result = applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      { ...DEPS, policy: { exclusionRules: narrowedRules, caseSensitive: true } },
    );
    const authorized = JSON.parse(result.operation.authorizedInputIdentity ?? 'null') as {
      policyDigest: string;
      policySnapshot: { digest: string; caseSensitive: boolean; exclusions: string[] };
    };
    // The binding follows the RESOLVED policy, not the platform default:
    // the digest equals the canonical form of exactly the enforced rules.
    expect(authorized.policyDigest).toBe(policyDigest(narrowedRules, true));
    expect(authorized.policySnapshot).toEqual({
      digest: policyDigest(narrowedRules, true),
      caseSensitive: true,
      exclusions: ['node_modules'],
    });
    // And it DIFFERS from the default-policy digest — a policy narrowed
    // after review can never masquerade as the reviewed binding.
    expect(authorized.policyDigest).not.toBe(resolveEffectivePolicy(app).digest);
    // The persisted preflight evidence carries the same identity.
    const preflightStored = JSON.parse(result.operation.preflightResult ?? 'null') as {
      policyDigest?: string;
    };
    expect(preflightStored.policyDigest).toBe(authorized.policyDigest);
  });

  it('enforces the resolved policy BEFORE acceptance: a path protected by narrowing refuses with typed 409 and persists nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const operationsBefore = countRows('operations');
    // Narrow the policy so the patch target's own directory component
    // becomes protected: the guard must refuse the reviewed path.
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          {
            ...DEPS,
            policy: {
              exclusionRules: [{ component: 'src', reason: 'narrowed test policy' }],
              caseSensitive: true,
            },
          },
        ),
      409,
      'protected',
    );
    // NOTHING persisted: no operation row, run state unchanged.
    expect(countRows('operations')).toBe(operationsBefore);
    expect(getRun(app, seed.runId)!.state).toBe('awaiting_acceptance');
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(seed.targetContent);
  });

  it('persists exactly one operation row per accepted digest (UNIQUE backstop)', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    // The storage-level UNIQUE index exists (migration 34).
    const index = app
      .statement<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_operations_run_proposal_digest'",
      )
      .get();
    expect(index).toBeDefined();
    // A second recordOperationIntent with the same (run_id, proposal_digest)
    // is refused by STORAGE, not only by the service guard.
    expect(() =>
      recordOperationIntent(app, {
        kind: FILE_APPLY_OPERATION_KIND,
        runId: seed.runId,
        projectId,
        proposalDigest: seed.proposalDigest,
      }),
    ).toThrow();
    expect(
      listOperations(app, { runId: seed.runId }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND)
        .length,
    ).toBe(1);
  });
});

describe('applyIntent — duplicate-intent guards', () => {
  it('refuses a second intent for the same digest with typed 409 (resolved evidence)', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    // Reset the run to awaiting_acceptance (the state a retry after a
    // process restart would present) WITHOUT clearing the operation.
    app.statement("UPDATE runs SET state = 'awaiting_acceptance' WHERE id = ?").run(seed.runId);
    const current = getRun(app, seed.runId)!;

    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: current.stateVersion,
          },
          DEPS,
        ),
      409,
      'already',
    );
  });

  it('refuses a duplicate whose evidence is UNRESOLVED with recovery-required', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    // Crash mid-apply leaves UNCERTAIN path evidence.
    const operation = listOperations(app, { runId: seed.runId }).find(
      (o) => o.kind === FILE_APPLY_OPERATION_KIND,
    )!;
    app
      .statement("UPDATE operation_paths SET state = 'uncertain' WHERE operation_id = ?")
      .run(operation.id);
    expect(hasUnresolvedEvidence(app, operation.id)).toBe(true);
    app.statement("UPDATE runs SET state = 'awaiting_acceptance' WHERE id = ?").run(seed.runId);
    const current = getRun(app, seed.runId)!;

    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: current.stateVersion,
          },
          DEPS,
        ),
      409,
      'unresolved',
    );
    // The reservation and content holds stay INTACT (baseline §4.4).
    expect(listHeldReservations(app).some((r) => r.runId === seed.runId)).toBe(true);
  });

  it('a replay in the advanced state is refused as a stale/invalid state, not a duplicate', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    // The run is now `applying`; the old version is stale AND the state
    // no longer authorizes an intent (both refusals, typed).
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      400,
      'awaiting_acceptance',
    );
  });
});

describe('applyIntent — typed refusals with NO side effects', () => {
  function assertNoSideEffects(runId: number, eventsBefore: number, decisionsBefore: number): void {
    expect(readEvents(app, { runId }).events.length).toBe(eventsBefore);
    expect(listDecisions(app, runId).length).toBe(decisionsBefore);
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    expect(
      listOperations(app, { runId }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND).length,
    ).toBe(0);
  }

  it('refuses a stale expectedRunVersion (409) and changes nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion - 1,
          },
          DEPS,
        ),
      409,
      'state version',
    );
    assertNoSideEffects(seed.runId, eventsBefore, 0);
  });

  it('refuses an unknown run (404)', () => {
    expectStatus(
      () =>
        applyIntent(
          app,
          { runId: 999_999, proposalDigest: 'x'.repeat(64), expectedRunVersion: 1 },
          DEPS,
        ),
      404,
    );
  });

  it('refuses a run that is NOT awaiting_acceptance (400)', () => {
    const { runId } = seedExecutingRun();
    acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId,
            proposalDigest: 'x'.repeat(64),
            expectedRunVersion: getRun(app, runId)!.stateVersion,
          },
          DEPS,
        ),
      400,
      'awaiting_acceptance',
    );
    expect(
      listOperations(app, { runId }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND).length,
    ).toBe(0);
  });

  it('refuses with NO verified review (409) and changes nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance({ verifiedReview: 'none' });
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
      'verified review',
    );
    assertNoSideEffects(seed.runId, eventsBefore, 0);
  });

  it('refuses a LEGACY UNVERIFIED review (409) and changes nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance({ verifiedReview: 'unverified' });
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
      'verified review',
    );
    assertNoSideEffects(seed.runId, eventsBefore, 0);
  });

  it('refuses a changes_requested review (409) — only approved authorizes', () => {
    const seed = seedPatchCarryingAwaitingAcceptance({ verifiedReview: 'changes_requested' });
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
    );
    expect(getRun(app, seed.runId)!.state).toBe('awaiting_acceptance');
  });

  it('refuses a FORGED/STALE digest (409) and changes nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    // A well-formed but WRONG digest (not the reviewed revision).
    const forged = sha256Hex('not-the-reviewed-proposal');
    expect(forged).not.toBe(seed.proposalDigest);
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: forged,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
      're-review the current proposal',
    );
    assertNoSideEffects(seed.runId, eventsBefore, 0);
  });

  it('refuses when the run holds NO reservation (400) and changes nothing', () => {
    const seed = seedPatchCarryingAwaitingAcceptance({ withReservation: false });
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      400,
      'held reservation',
    );
    assertNoSideEffects(seed.runId, eventsBefore, 0);
  });

  it('refuses an ANALYSIS-ONLY proposal on this route (400) — patchRequired inversion', () => {
    const { runId } = seedExecutingRun();
    const proposal = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'analysis only' } },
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
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId,
            proposalDigest: proposal.proposalDigest,
            expectedRunVersion: getRun(app, runId)!.stateVersion,
          },
          DEPS,
        ),
      400,
      'patch-bearing',
    );
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    expect(
      listOperations(app, { runId }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND).length,
    ).toBe(0);
  });

  it('refuses a proposal bound to an UNFROZEN plan revision (400)', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    // Un-freeze the revision behind the service's back (a tampered store
    // must fail closed, not authorize an intent).
    app.statement('UPDATE plan_revisions SET frozen = 0 WHERE run_id = ?').run(seed.runId);
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      400,
      'frozen',
    );
    expect(getRun(app, seed.runId)!.state).toBe('awaiting_acceptance');
  });

  it('the DEDICATED acceptance endpoint STAYS analysis-only (seam regression)', () => {
    // The patchRequired inversion is SCOPED to the apply-intent route:
    // acceptRunProposal must still REFUSE a patch-bearing proposal.
    const seed = seedPatchCarryingAwaitingAcceptance();
    expectStatus(
      () => acceptRunProposal(app, seed.runId, { proposalDigest: seed.proposalDigest }, DEPS),
      400,
    );
    expect(getRun(app, seed.runId)!.state).toBe('awaiting_acceptance');
  });
});

describe('preflightProposal — three-way preflight (all conflicts collected)', () => {
  function preflightFor(
    operations: Array<{
      relPath: string;
      baseIdentity?: unknown;
      proposedIdentity?: unknown;
      operationId?: string;
    }>,
    preflightPolicy?: import('../../src/server/workspace/policy.js').EffectivePolicy,
  ): PreflightResult {
    return preflightProposal(app, {
      projectId,
      rootPath: workspaceRoot,
      operations: operations.map((op, i) => ({
        id: i + 1,
        proposalId: 'synthetic',
        ordinal: i,
        operationId: op.operationId ?? `synthetic-op-${String(i)}`,
        relPath: op.relPath,
        baseIdentity:
          op.baseIdentity === undefined || op.baseIdentity === null
            ? null
            : JSON.stringify(op.baseIdentity),
        proposedIdentity:
          op.proposedIdentity === undefined || op.proposedIdentity === null
            ? null
            : JSON.stringify(op.proposedIdentity),
      })),
      now: DEPS.now,
      ...(preflightPolicy !== undefined ? { policy: preflightPolicy } : {}),
    });
  }

  it('passes a clean three-way identity set and captures base/live/proposed', () => {
    const base = '// original bytes\n';
    const proposed = '// proposed bytes\n';
    const target = join(workspaceRoot, 'src', 'y.ts');
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(target, base, 'utf8');

    const result = preflightFor([
      {
        relPath: 'src/y.ts',
        baseIdentity: fileIdentity(base),
        proposedIdentity: fileIdentity(proposed),
      },
    ]);
    expect(result.ok).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.results[0]?.ok).toBe(true);
    const identity = result.identities[0];
    expect(identity?.base).toMatchObject({ kind: 'file', digest: sha256Hex(base) });
    expect(identity?.live).toMatchObject({ kind: 'file', digest: sha256Hex(base) });
    expect(identity?.proposed).toMatchObject({ kind: 'file', digest: sha256Hex(proposed) });
  });

  it('collects ALL conflicts before any write (base-drift + collision + unsafe-path together)', () => {
    // Pin a case-insensitive policy so the src/a.ts + src/A.ts pair is a
    // collision on case-sensitive hosts too (collision semantics follow
    // the policy, not the host platform alone).
    // Drifted target: the live bytes no longer match the saved base.
    const target = join(workspaceRoot, 'drift.ts');
    writeFileSync(target, '// LIVE drift bytes\n', 'utf8');
    // Collision pair + an escaping path in the SAME proposal.
    const result = preflightFor(
      [
        {
          relPath: 'drift.ts',
          baseIdentity: fileIdentity('// original\n'),
          proposedIdentity: fileIdentity('// new\n'),
        },
        {
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('a'),
          proposedIdentity: fileIdentity('A2'),
        },
        {
          relPath: 'src/A.ts',
          baseIdentity: fileIdentity('a'),
          proposedIdentity: fileIdentity('A2'),
        },
        {
          relPath: '../escape.ts',
          baseIdentity: null,
          proposedIdentity: fileIdentity('x'),
        },
      ],
      {
        exclusionRules: [],
        caseSensitive: false,
        digest: sha256Hex('case-insensitive-policy-fixture'),
      },
    );
    expect(result.ok).toBe(false);
    const kinds = result.conflicts.map((c) => c.kind);
    expect(kinds).toContain('base-drift');
    expect(kinds).toContain('collision');
    expect(kinds).toContain('unsafe-path');
    // The unsafe path also lacks a base identity.
    expect(kinds).toContain('base-unrecorded');
    // Nothing was written: the drift target still holds the drifted bytes.
    expect(readFileSync(target, 'utf8')).toBe('// LIVE drift bytes\n');
  });

  it('refuses a base identity that was never recorded (base-unrecorded)', () => {
    const target = join(workspaceRoot, 'nobase.ts');
    writeFileSync(target, 'bytes\n', 'utf8');
    const result = preflightFor([
      { relPath: 'nobase.ts', baseIdentity: null, proposedIdentity: fileIdentity('new') },
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts.map((c) => c.kind)).toContain('base-unrecorded');
  });

  it('refuses an overlap with ANOTHER blocking operation (§4.4) but never with its own', () => {
    const target = join(workspaceRoot, 'src', 'z.ts');
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(target, 'z\n', 'utf8');
    // Another (unlinked) operation holds a PENDING claim on the same path.
    // recordOperationIntent requires a REAL run (FK + project match).
    const { runId: otherRunId } = seedExecutingRun();
    const other = recordOperationIntent(app, { kind: 'file_modify', runId: otherRunId, projectId });
    recordOperationPaths(app, other.id, [{ relPath: 'src/z.ts' }]);
    expect(blocksConflictingWork(app, other.id)).toBe(true);

    const result = preflightFor([
      {
        relPath: 'src/z.ts',
        baseIdentity: fileIdentity('z\n'),
        proposedIdentity: fileIdentity('z2\n'),
        operationId: other.id,
      },
    ]);
    // The proposal's OWN operation id is excluded — no self-overlap.
    expect(result.ok).toBe(true);

    const result2 = preflightFor([
      {
        relPath: 'src/z.ts',
        baseIdentity: fileIdentity('z\n'),
        proposedIdentity: fileIdentity('z2\n'),
        operationId: 'a-different-operation',
      },
    ]);
    expect(result2.ok).toBe(false);
    expect(result2.conflicts.map((c) => c.kind)).toContain('overlap');
  });

  it('refuses a store reference whose bytes are missing (missing-content)', () => {
    const target = join(workspaceRoot, 'store.ts');
    writeFileSync(target, 'base\n', 'utf8');
    const digest = sha256Hex('store bytes');
    const result = preflightFor([
      {
        relPath: 'store.ts',
        baseIdentity: fileIdentity('base\n'),
        proposedIdentity: {
          kind: 'file',
          digest,
          size: Buffer.byteLength('store bytes'),
          executable: false,
          contentStore: true,
        },
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts.map((c) => c.kind)).toContain('missing-content');
  });

  it('refuses unsupported proposed metadata (link identities are F6-2/ADR 0014)', () => {
    const target = join(workspaceRoot, 'link-target.ts');
    writeFileSync(target, 'base\n', 'utf8');
    const result = preflightFor([
      {
        relPath: 'link-target.ts',
        baseIdentity: fileIdentity('base\n'),
        proposedIdentity: { kind: 'link', target: 'somewhere' },
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts.map((c) => c.kind)).toContain('unsupported-metadata');
  });

  it('fails closed when the live state cannot be captured (identity-uncapturable)', () => {
    // `blocker` is a FILE, so `blocker/inner.ts` cannot be lstat'd
    // (ENOTDIR) — the live identity is uncapturable and preflight must
    // refuse rather than guess.
    writeFileSync(join(workspaceRoot, 'blocker'), 'not a directory\n', 'utf8');
    const result = preflightFor([
      {
        relPath: 'blocker/inner.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('x'),
      },
    ]);
    expect(result.ok).toBe(false);
    const kinds = result.conflicts.map((c) => c.kind);
    // Fail-closed: the saved base can NEVER be verified against a live
    // state that cannot be captured — whichever refusal fires (the
    // uncapturable conflict on POSIX ENOTDIR, or base-drift against the
    // absent live identity where the platform reports ENOENT), the
    // intent must be refused and nothing written.
    expect(kinds.some((k) => k === 'identity-uncapturable' || k === 'base-drift')).toBe(true);
  });

  it('refuses a hard-linked target (unsafe-path)', () => {
    const a = join(workspaceRoot, 'hard-a.ts');
    const b = join(workspaceRoot, 'hard-b.ts');
    writeFileSync(a, 'hard\n', 'utf8');
    try {
      execFileSync('cmd', ['/c', 'mklink', '/H', b, a], { stdio: 'ignore' });
    } catch {
      // Hard links may be unavailable on this filesystem — the guard
      // test is then covered by the symlink-free environment contract;
      // skip the assertion rather than fake it.
      return;
    }
    const result = preflightFor([
      {
        relPath: 'hard-a.ts',
        baseIdentity: fileIdentity('hard\n'),
        proposedIdentity: fileIdentity('h2\n'),
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts.map((c) => c.kind)).toContain('unsafe-path');
    rmSync(b, { force: true });
  });
});

describe('applyIntent — Git fixtures (index + worktree stay untouched)', () => {
  function git(args: string[], cwd: string): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' });
  }

  function initGitRepo(): void {
    git(['init', '-b', 'main'], workspaceRoot);
    git(['config', 'user.email', 'test@example.com'], workspaceRoot);
    git(['config', 'user.name', 'Test'], workspaceRoot);
  }

  it('a Git repo with staged/unstaged/untracked changes: the intent records WITHOUT touching Git state', () => {
    initGitRepo();
    // A committed file (the patch target) + staged + unstaged + untracked.
    writeFileSync(join(workspaceRoot, 'tracked.ts'), 'committed\n', 'utf8');
    git(['add', 'tracked.ts'], workspaceRoot);
    git(['commit', '-m', 'init'], workspaceRoot);
    // Staged change: a new file in the index.
    writeFileSync(join(workspaceRoot, 'staged.ts'), 'staged\n', 'utf8');
    git(['add', 'staged.ts'], workspaceRoot);
    // Unstaged change to the tracked file.
    writeFileSync(join(workspaceRoot, 'tracked.ts'), 'committed + unstaged\n', 'utf8');
    // Untracked file.
    writeFileSync(join(workspaceRoot, 'untracked.ts'), 'untracked\n', 'utf8');

    const beforeStatus = git(['status', '--porcelain'], workspaceRoot);
    const beforeIndex = git(['diff', '--cached'], workspaceRoot);
    const beforeWorktree = git(['diff'], workspaceRoot);

    // The patch target's BASE identity is the COMMITTED bytes (preimage
    // recorded at proposal time), while the worktree has drifted — the
    // base-drift refusal proves preflight compares against LIVE state.
    const seed = seedPatchCarryingAwaitingAcceptance({
      targetFile: join(workspaceRoot, 'tracked.ts'),
      targetContent: 'committed\n',
      baseContent: 'committed\n',
      // The fixture must NOT overwrite the deliberately dirty worktree.
      writeTarget: false,
    });

    // Live drifted bytes => base-drift refusal (typed 409), and the Git
    // state is untouched by the attempt.
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
      'base-drift',
    );
    expect(git(['status', '--porcelain'], workspaceRoot)).toBe(beforeStatus);
    expect(git(['diff', '--cached'], workspaceRoot)).toBe(beforeIndex);
    expect(git(['diff'], workspaceRoot)).toBe(beforeWorktree);
    expect(existsSync(join(workspaceRoot, '.git'))).toBe(true);

    // Now the target matches its recorded base: the intent records and
    // STILL leaves every Git reference untouched.
    writeFileSync(join(workspaceRoot, 'tracked.ts'), 'committed\n', 'utf8');
    const beforeStatus2 = git(['status', '--porcelain'], workspaceRoot);
    const beforeIndex2 = git(['diff', '--cached'], workspaceRoot);
    const headBefore = git(['rev-parse', 'HEAD'], workspaceRoot);

    const result = applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    expect(result.operation.kind).toBe(FILE_APPLY_OPERATION_KIND);
    expect(readFileSync(join(workspaceRoot, 'tracked.ts'), 'utf8')).toBe('committed\n');
    expect(git(['status', '--porcelain'], workspaceRoot)).toBe(beforeStatus2);
    expect(git(['diff', '--cached'], workspaceRoot)).toBe(beforeIndex2);
    expect(git(['rev-parse', 'HEAD'], workspaceRoot)).toBe(headBefore);
    expect(git(['branch', '--show-current'], workspaceRoot).trim()).toBe('main');
  });

  it('a NON-Git workspace behaves identically (no Git dependency)', () => {
    expect(existsSync(join(workspaceRoot, '.git'))).toBe(false);
    const seed = seedPatchCarryingAwaitingAcceptance();
    const result = applyIntent(
      app,
      {
        runId: seed.runId,
        proposalDigest: seed.proposalDigest,
        expectedRunVersion: seed.stateVersion,
      },
      DEPS,
    );
    expect(result.run.state).toBe('applying');
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(seed.targetContent);
  });
});

describe('applyIntent — restart of an intent-only operation', () => {
  it('a reopened database holds the durable intent; replay is a typed refusal', () => {
    const dbPath = join(sandboxRoot, 'f6-1-restart.db');
    const first = openDatabase({ path: dbPath });
    try {
      runMigrations(first, allMigrations);
      const pid = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(workspaceRoot).lastInsertRowid,
      );
      const card = Number(
        first
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(pid).lastInsertRowid,
      );
      let run = createRun(first, { cardId: card, projectId: pid, goal: 'feature' }, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(first, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(first, run.id, revision.revision, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        first,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const intent = recordOperationIntent(first, {
        kind: 'file_create',
        runId: run.id,
        projectId: pid,
        planRevisionId: revision.id,
      });
      recordOperationPaths(first, intent.id, [
        {
          relPath: 'src/r.ts',
          beforeIdentity: fileIdentity('r1\n'),
          afterIdentity: fileIdentity('r2\n'),
        },
      ]);
      // The REAL workspace target the preimage describes (three-way
      // preflight compares saved base vs LIVE state).
      mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
      writeFileSync(join(workspaceRoot, 'src', 'r.ts'), 'r1\n', 'utf8');
      const proposal = submitRunProposal(first, run.id, {}, DEPS).proposal;
      const invocation = claimReviewerInvocation(
        first,
        {
          runId: run.id,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          planRevisionId: proposal.planRevisionId,
          role: 'reviewer',
          routeAlias: 'fake-local',
          routeModel: 'fake-model',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          serviceInstance: 'test-instance',
        },
        DEPS,
      );
      completeReviewerInvocation(
        first,
        invocation.id,
        { result: JSON.stringify({ outcome: 'approved' }) },
        DEPS,
      );
      recordVerifiedReview(
        first,
        {
          proposalId: proposal.id,
          invocationId: invocation.id,
          outcome: 'approved',
          findings: [],
          observedCheckIds: [],
        },
        DEPS,
      );
      transitionRun(
        first,
        run.id,
        {
          to: 'awaiting_acceptance',
          expectedStateVersion: getRun(first, run.id)!.stateVersion,
          reason: 'review approved',
        },
        DEPS,
      );
      acquireReservation(first, { projectId: pid, runId: run.id }, { now: DEPS.now });
      const stateVersion = getRun(first, run.id)!.stateVersion;

      applyIntent(
        first,
        {
          runId: run.id,
          proposalDigest: proposal.proposalDigest,
          expectedRunVersion: stateVersion,
        },
        DEPS,
      );
    } finally {
      first.close();
    }

    // --- RESTART: a brand-new handle on the same database file. ---------
    const second = openDatabase({ path: dbPath });
    try {
      const runRow = getRun(second, 1)!;
      expect(runRow.state).toBe('applying');
      const operations = listOperations(second, { runId: 1 }).filter(
        (o) => o.kind === FILE_APPLY_OPERATION_KIND,
      );
      expect(operations.length).toBe(1);
      const operation = operations[0]!;
      expect(operation.proposalDigest).not.toBeNull();
      expect(operation.decisionId).not.toBeNull();
      expect(JSON.parse(operation.preflightResult ?? '{}')).toMatchObject({ ok: true });
      expect(listOperationPaths(second, operation.id).length).toBe(1);
      expect(
        listDecisions(second, 1).some((d) => d.kind === 'acceptance' && d.decision === 'accept'),
      ).toBe(true);
      const events = readEvents(second, { runId: 1 }).events;
      expect(events.some((e) => e.type === 'operation.intent.recorded')).toBe(true);
      expect(listHeldReservations(second).some((r) => r.runId === 1)).toBe(true);

      // A replay after restart (state reset as a crash-retry would show)
      // is the DUPLICATE guard, never a second operation.
      second.statement("UPDATE runs SET state = 'awaiting_acceptance' WHERE id = 1").run();
      const replayVersion = getRun(second, 1)!.stateVersion;
      const digest = operation.proposalDigest ?? '';
      expectStatus(
        () =>
          applyIntent(
            second,
            { runId: 1, proposalDigest: digest, expectedRunVersion: replayVersion },
            DEPS,
          ),
        409,
      );
      expect(
        listOperations(second, { runId: 1 }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND)
          .length,
      ).toBe(1);
    } finally {
      second.close();
    }
  }, 30_000);
});

describe('applyIntent — event atomicity on refusal', () => {
  it('a preflight-conflict refusal appends NO events at all', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    // Drift the target AFTER the proposal recorded its base.
    writeFileSync(seed.targetFile, '// drifted behind the scenes\n', 'utf8');
    const eventsBefore = readEvents(app, { runId: seed.runId }).events.length;
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      409,
      'base-drift',
    );
    expect(readEvents(app, { runId: seed.runId }).events.length).toBe(eventsBefore);
    expect(countRows('operations')).toBe(1); // only the fixture's file_create intent
    expect(listDecisions(app, seed.runId).length).toBe(0);
    expect(statSync(seed.targetFile).size).toBe(
      Buffer.byteLength('// drifted behind the scenes\n'),
    );
  });
});

describe('applyIntent — defensive binding refusals', () => {
  it('refuses a proposal that belongs to a different project', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    const otherProjectId = Number(
      app
        .statement(
          "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('other', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
        )
        .run(join(sandboxRoot, 'other')).lastInsertRowid,
    );
    // Rebind the proposal to the other project (FK-valid); the run stays
    // on its own project — the intent must refuse the mismatch.
    app
      .statement('UPDATE proposals SET project_id = ? WHERE id = ?')
      .run(otherProjectId, seed.proposalId);
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      400,
      'belongs to project',
    );
    // No intent recorded for the mismatched proposal.
    expect(
      app
        .statement<{ n: number }>("SELECT COUNT(*) AS n FROM operations WHERE kind = 'file_apply'")
        .get()?.n,
    ).toBe(0);
  });

  it('refuses a run whose project row is missing (defensive)', () => {
    const seed = seedPatchCarryingAwaitingAcceptance();
    // runs.project_id is FK-enforced, so a missing project row can only
    // be produced by temporarily suspending FK enforcement — this drives
    // the defensive getProject-undefined refusal (step 6).
    app.exec('PRAGMA foreign_keys = OFF');
    app.statement('DELETE FROM projects WHERE id = ?').run(projectId);
    app.exec('PRAGMA foreign_keys = ON');
    expectStatus(
      () =>
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        ),
      400,
      'unknown project',
    );
  });
});
