/**
 * F4.6a command approval/execution orchestration integration tests.
 *
 * The command gate (gate.ts) is exercised exhaustively by
 * workspace-commands.test.ts; these tests cover the ORCHESTRATION layer
 * around it (commands/orchestration.ts):
 * - ensureRunWorkspace: provisions the run's materialized workspace once
 *   (capture -> materialize -> record), reuses it, re-provisions when it
 *   vanishes.
 * - buildCommandGateContext: assembles the gate context (workspace +
 *   guard + injected capabilities + adapters).
 * - requestCommandApproval: the command-request trigger — resolves the
 *   pre-approval display + transitions executing ->
 *   awaiting_command_approval; refuses unknown commands, non-executing
 *   runs, and stale versions.
 * - executeRunCommand: the post-grant execution — runs the benign
 *   command through the gate in the materialized workspace; refuses
 *   without a grant; FAILS CLOSED without a verified containment adapter
 *   (the production default — getContainmentAdapter() -> undefined).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getActiveCommandApproval,
  getRun,
  listCommandApprovals,
  listIncompleteRevisionCommands,
  listPendingExecutionCommands,
  listPlanRevisions,
  listReapprovalRequiredCommandIds,
  recordCommandApproval,
  recordDecision,
  resolveCommandApproval,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import { applyDecision } from '../../src/server/runs/planner.js';
import type { ResolvedCommandDisplay } from '../../src/server/commands/gate.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import type { CapabilityReport, CapabilityResult } from '../../src/server/capabilities/index.js';
import type {
  ContainmentAdapter,
  SuspendedStartAdapter,
} from '../../src/server/commands/containment.js';
import {
  getOperation,
  listOperations,
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';
import {
  ensureRunWorkspace,
  buildCommandGateContext,
  requestCommandApproval,
  requestNextCommandApproval,
  submitRunProposal,
  acceptRunProposal,
  executeRunCommand,
  resetCommandOrchestrationCache,
  seedCommandOrchestrationCapabilities,
  type CommandOrchestrationDeps,
} from '../../src/server/commands/orchestration.js';
import { getProposal } from '../../src/server/proposals/store.js';
import { setAccessPolicy } from '../../src/server/access/store.js';
import { reviewExpansion, setTaskOverride } from '../../src/server/access/service.js';
import { gateEffectiveAccess } from '../../src/server/commands/gate.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectRoot: string;
let workspaceBase: string;
let projectId: number;
let cardId: number;
let runId: number;

const CMD_A = randomUUID();

const PROCESS_CAPS = ['process.spawn', 'process.termination', 'process.group-termination'];

/** Test-double containment adapter (wiring only; not a containment claim). */
const FAKE_ADAPTER: ContainmentAdapter = {
  id: 'test-fake-containment',
  verified: true,
  verifiedClaims: {
    filesystemIsolation: 'supported',
    networkRestriction: 'supported',
    writeProof: 'supported',
  },
  description: 'test double (wiring only; not a containment claim)',
  launch: (request) =>
    spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
    }),
};

const FAKE_SUSPENDED_ADAPTER: SuspendedStartAdapter = {
  id: 'test-fake-suspended-start',
  verified: true,
  description: 'test double (wiring only; not a suspension claim)',
  launchSuspended: (request) => ({
    child: spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
    }),
    release: (): void => {},
  }),
};

const DEPS = {
  now: (): Date => new Date('2026-12-07T12:00:00.000Z'),
  actor: 'owner',
  suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER,
};

function fakeCapabilities(
  supportedIds: readonly string[] = [
    ...PROCESS_CAPS,
    'fs.canonical-identity',
    'fs.symlinks',
    'fs.reparse-detection',
  ],
): CapabilityReport {
  const ids = [
    ...PROCESS_CAPS,
    'process.containment',
    'fs.canonical-identity',
    'fs.symlinks',
    'fs.reparse-detection',
  ];
  const results: CapabilityResult[] = ids.map((id) => ({
    id,
    category: id.startsWith('process') ? 'process' : 'filesystem',
    status: supportedIds.includes(id) ? ('supported' as const) : ('unproven' as const),
    detail: 'test fake',
  }));
  return {
    platform: process.platform,
    arch: process.arch,
    probedAt: '2026-12-07T12:00:00.000Z',
    results,
    isSupported: (id: string): boolean => supportedIds.includes(id),
  };
}

function makeOrchDeps(overrides: Partial<CommandOrchestrationDeps> = {}): CommandOrchestrationDeps {
  return {
    workspaceRoot: workspaceBase,
    actor: 'owner',
    now: DEPS.now,
    serviceInstance: 'test-instance',
    ...overrides,
  };
}

/** Deps with a verified adapter double + injected capabilities (execution works). */
function workingDeps(): CommandOrchestrationDeps {
  return makeOrchDeps({
    capabilities: fakeCapabilities(),
    containmentAdapter: FAKE_ADAPTER,
    suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER,
  });
}

async function expectStatusAsync(
  fn: () => Promise<unknown>,
  statusCode: number,
  part?: string,
): Promise<void> {
  try {
    await fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

function basePlan(
  commands: Array<{ id: string; args?: string[]; wd?: string }> = [],
): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/new.txt' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: commands.map((entry) => ({
      id: entry.id,
      executable: process.execPath,
      arguments: entry.args ?? ['-e', 'process.exit(0)'],
      workingDirectory: entry.wd ?? '.',
      purpose: 'test command',
    })),
  };
}

function seedPlan(commands: Array<{ id: string; args?: string[]; wd?: string }> = []): void {
  const revision = savePlanRevision(app, { runId, plan: basePlan(commands) }, DEPS);
  freezePlanRevision(app, runId, revision.revision, DEPS);
}

const CMD_A_DEF = { executable: process.execPath, args: ['-e', 'process.exit(0)'], wd: '.' };

/**
 * A minimal resolved display. The worker's skip logic only reads
 * commandId + status, so the display CONTENT is irrelevant here — but
 * recordCommandApproval persists it, so it must be a well-formed
 * ResolvedCommandDisplay.
 */
function displayFor(commandId: string): ResolvedCommandDisplay {
  return {
    commandId,
    executable: process.execPath,
    plannedExecutable: process.execPath,
    arguments: [],
    workingDirectory: '.',
    plannedWorkingDirectory: '.',
    purpose: null,
    containment: 'contained',
    accessEffects: [],
    containmentStatus: { mode: 'contained', available: false, reason: 'test', capabilities: [] },
  };
}

/**
 * Record an exact-payload grant bound to the MATERIALIZED workspace's
 * canonical root (the gate resolves wd '.' there, so the grant must bind
 * that exact identity).
 */
function seedGrant(
  command: { executable: string; args: string[]; wd: string },
  canonicalWorkspace: string,
  policy: 'contained' | 'unrestricted' = 'contained',
  commandId: string = CMD_A,
): string {
  const revisions = listPlanRevisions(app, runId);
  let currentRevision: number | undefined;
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    if (revisions[index]!.frozen) {
      currentRevision = revisions[index]!.revision;
      break;
    }
  }
  if (currentRevision === undefined) {
    throw new Error('seedGrant: no frozen plan revision to bind');
  }
  const decision = recordDecision(
    app,
    {
      runId,
      kind: 'command',
      decision: 'grant',
      expectedRunVersion: getRun(app, runId)!.stateVersion,
      reason: 'explicit approval',
      targetPlanRevision: currentRevision,
      grant: {
        commandId,
        executable: command.executable,
        arguments: command.args,
        workingDirectory:
          command.wd === '.' ? canonicalWorkspace : join(canonicalWorkspace, command.wd),
        effectivePolicy: policy,
      },
    },
    DEPS,
  );
  return decision.id;
}

/** Drive the run draft -> planning -> awaiting_plan_approval -> executing. */
function driveToExecuting(): number {
  let version = getRun(app, runId)!.stateVersion;
  version = transitionRun(
    app,
    runId,
    { to: 'planning', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  version = transitionRun(
    app,
    runId,
    { to: 'awaiting_plan_approval', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  version = transitionRun(
    app,
    runId,
    { to: 'executing', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  return version;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-orch-')));
  projectRoot = join(sandboxRoot, 'project');
  workspaceBase = join(sandboxRoot, 'workspaces');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  writeFileSync(join(projectRoot, 'file.txt'), 'content');
  writeFileSync(join(projectRoot, 'src', 'new.txt'), 'draft');
  resetCommandOrchestrationCache();
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(projectRoot).lastInsertRowid,
  );
  cardId = Number(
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
  // Bounded retry (repo pattern: workspace-commands.test.ts,
  // crash-recovery.test.ts): real children execute with their CWD
  // inside this sandbox; on Windows a dying child holds its CWD handle
  // briefly after exit and the plain rmSync then fails with EPERM.
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('ensureRunWorkspace — the run materialized workspace', () => {
  it('provisions a private workspace copy + records the snapshot operation', () => {
    const ws = ensureRunWorkspace(app, runId, makeOrchDeps());
    expect(existsSync(ws.root)).toBe(true);
    // The materialized copy carries the project's captured files.
    expect(existsSync(join(ws.root, 'file.txt'))).toBe(true);
    expect(existsSync(join(ws.root, 'src', 'new.txt'))).toBe(true);
    // git_detected = 0 -> a reported private copy (no worktree).
    expect(ws.mode).toBe('copy');
    const operation = getOperation(app, ws.operationId);
    expect(operation.kind).toBe('snapshot');
    expect(operation.status).toBe('completed');
  });

  it('reuses the existing workspace (provisioned once per run)', () => {
    const first = ensureRunWorkspace(app, runId, makeOrchDeps());
    const second = ensureRunWorkspace(app, runId, makeOrchDeps());
    expect(second.root).toBe(first.root);
    expect(second.operationId).toBe(first.operationId);
    const snapshots = listOperations(app, { runId }).filter((op) => op.kind === 'snapshot');
    expect(snapshots).toHaveLength(1);
  });

  it('re-provisions when the workspace directory vanished (cleanup)', () => {
    const first = ensureRunWorkspace(app, runId, makeOrchDeps());
    rmSync(first.root, { recursive: true, force: true });
    const second = ensureRunWorkspace(app, runId, makeOrchDeps());
    expect(existsSync(second.root)).toBe(true);
    // A second snapshot operation recorded the re-provisioning.
    const snapshots = listOperations(app, { runId }).filter((op) => op.kind === 'snapshot');
    expect(snapshots).toHaveLength(2);
  });

  it('refuses an unknown run (404)', () => {
    expect(() => ensureRunWorkspace(app, 999, makeOrchDeps())).toThrowError(
      expect.objectContaining({ statusCode: 404 }),
    );
  });

  it('skips snapshot operations with null or malformed output when locating the workspace', () => {
    // Defensive branches (data-layer simulation): a snapshot operation
    // whose output is NULL or unparseable must be SKIPPED by the workspace
    // lookup (never trusted as a path), forcing a clean re-provision.
    const deps = makeOrchDeps();
    const first = ensureRunWorkspace(app, runId, deps);
    // Malformed JSON -> the catch branch skips it + re-provisions.
    app
      .statement('UPDATE operations SET output_json = ? WHERE id = ?')
      .run('{not-json', first.operationId);
    const second = ensureRunWorkspace(app, runId, deps);
    expect(second.operationId).not.toBe(first.operationId);
    expect(existsSync(second.root)).toBe(true);
    // NULL output -> the null-output continue branch skips it too (the
    // lookup walks newest-first: the NULL row, then the malformed row).
    app.statement('UPDATE operations SET output_json = NULL WHERE id = ?').run(second.operationId);
    const third = ensureRunWorkspace(app, runId, deps);
    expect(third.operationId).not.toBe(second.operationId);
    expect(existsSync(third.root)).toBe(true);
  });
});

describe('buildCommandGateContext', () => {
  it('assembles the gate context from the workspace + injected capabilities/adapters', async () => {
    const deps = workingDeps();
    const ctx = await buildCommandGateContext(app, runId, deps);
    expect(ctx.runId).toBe(runId);
    expect(existsSync(ctx.root)).toBe(true);
    expect(ctx.capabilities.isSupported('process.group-termination')).toBe(true);
    expect(ctx.containmentAdapter?.id).toBe('test-fake-containment');
    expect(ctx.suspendedStartAdapter?.id).toBe('test-fake-suspended-start');
  });

  it('refuses an unknown run (404)', async () => {
    await expectStatusAsync(() => buildCommandGateContext(app, 999, workingDeps()), 404);
  });

  it('defaults the clock + service instance when they are not injected', async () => {
    // No `now` / `serviceInstance`: defaultNow + the service-instance
    // fallback run (and ensureRunWorkspace takes its no-clock path).
    const deps = workingDeps();
    delete (deps as { now?: () => Date }).now;
    delete (deps as { serviceInstance?: string }).serviceInstance;
    const ctx = await buildCommandGateContext(app, runId, deps);
    expect(ctx.now).toBeTypeOf('function');
    expect(ctx.now()).toBeInstanceOf(Date);
    expect(ctx.serviceInstance).toMatch(/^service-\d+$/);
  });

  it('resolves capabilities from the session cache when none are injected', async () => {
    // Seed the once-per-session cache; buildCommandGateContext WITHOUT an
    // injected report takes the getSessionCapabilities cached path (no
    // real probes).
    seedCommandOrchestrationCapabilities(fakeCapabilities());
    const deps = makeOrchDeps({
      containmentAdapter: FAKE_ADAPTER,
      suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER,
    });
    const ctx = await buildCommandGateContext(app, runId, deps);
    expect(ctx.capabilities.isSupported('process.group-termination')).toBe(true);
    // The cached report is reused on the next call.
    const ctx2 = await buildCommandGateContext(app, runId, deps);
    expect(ctx2.capabilities).toBe(ctx.capabilities);
  });
});

describe('M2 access policy — durable tightening after approval', () => {
  it('blocks launch when the stored task policy is tightened to read-only after approval', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    const canonicalWorkspace = realpathSync(ws.root);
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const { display } = await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: getRun(app, runId)!.stateVersion },
      deps,
    );
    expect(display.effectiveAccess?.policy.accessMode).toBe('workspace');
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    // Tighten the durable policy AFTER approval; execution must re-read it.
    setAccessPolicy(
      app,
      'task-override',
      runId,
      { accessMode: 'read-only' },
      new Date('2026-12-07T12:00:00.000Z'),
    );
    const ctx = await buildCommandGateContext(app, runId, deps);
    expect(gateEffectiveAccess(ctx, 'contained').policy.accessMode).toBe('read-only');
    await expectStatusAsync(() => executeRunCommand(app, runId, CMD_A, {}, deps), 409);
  });
});

describe('requestCommandApproval — the command-request trigger', () => {
  it('resolves the pre-approval display + transitions executing -> awaiting_command_approval', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const version = getRun(app, runId)!.stateVersion;
    const { display, run } = await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: version },
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(run.state).toBe('awaiting_command_approval');
    expect(display.commandId).toBe(CMD_A);
    expect(display.executable).toBe(resolve(process.execPath));
    expect(display.arguments).toEqual(['-e', 'process.exit(0)']);
    expect(display.purpose).toBe('test command');
    // The display resolves the working directory inside the workspace.
    expect(display.plannedWorkingDirectory).toBe('.');
  });

  it('validateAuthority refusal inside the transaction leaves no prompt or transition', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const version = getRun(app, runId)!.stateVersion;
    await expectStatusAsync(
      () =>
        requestCommandApproval(
          app,
          runId,
          CMD_A,
          { expectedStateVersion: version },
          makeOrchDeps({
            capabilities: fakeCapabilities(),
            validateAuthority: () => {
              const e = new Error('authority changed during discovery') as Error & {
                statusCode: number;
              };
              e.statusCode = 409;
              throw e;
            },
          }),
        ),
      409,
      'authority changed during discovery',
    );
    expect(getRun(app, runId)!.state).toBe('executing');
    expect(listCommandApprovals(app, runId)).toHaveLength(0);
  });

  it('refuses a command not in the CURRENT approved revision (409)', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const version = getRun(app, runId)!.stateVersion;
    await expectStatusAsync(
      () =>
        requestCommandApproval(
          app,
          runId,
          randomUUID(),
          { expectedStateVersion: version },
          makeOrchDeps({ capabilities: fakeCapabilities() }),
        ),
      409,
      'not in the CURRENT approved',
    );
  });

  it('refuses a run that is not executing (the transition edge refuses)', async () => {
    seedPlan([{ id: CMD_A }]);
    // The run stays in draft: draft -> awaiting_command_approval is not
    // a valid lifecycle edge (an invalid transition is a 400).
    const version = getRun(app, runId)!.stateVersion;
    await expectStatusAsync(
      () =>
        requestCommandApproval(
          app,
          runId,
          CMD_A,
          { expectedStateVersion: version },
          makeOrchDeps({ capabilities: fakeCapabilities() }),
        ),
      400,
    );
    expect(getRun(app, runId)!.state).toBe('draft');
  });

  it('refuses a stale expected state version (409)', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    await expectStatusAsync(
      () =>
        requestCommandApproval(
          app,
          runId,
          CMD_A,
          { expectedStateVersion: 1 },
          makeOrchDeps({ capabilities: fakeCapabilities() }),
        ),
      409,
    );
  });

  it('requests approval without an injected clock (the transition takes its no-clock path)', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const version = getRun(app, runId)!.stateVersion;
    const deps = makeOrchDeps({ capabilities: fakeCapabilities() });
    delete (deps as { now?: () => Date }).now;
    const { run } = await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: version },
      deps,
    );
    expect(run.state).toBe('awaiting_command_approval');
  });

  it('persists the pending command display as the UI display source (Gap 2)', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const version = getRun(app, runId)!.stateVersion;
    await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: version },
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    // The resolved display + containmentStatus are PERSISTED: the run
    // detail exposes them with no extra call and no re-trigger risk, and
    // what the operator approves is the snapshot resolved at request time.
    const pending = getActiveCommandApproval(app, runId);
    expect(pending).toBeDefined();
    expect(pending!.commandId).toBe(CMD_A);
    expect(pending!.status).toBe('pending');
    expect(pending!.display.executable).toBe(resolve(process.execPath));
    expect(pending!.display.containmentStatus.mode).toBe('contained');
    expect(pending!.requestedAt).toBe('2026-12-07T12:00:00.000Z');
    expect(pending!.resolvedAt).toBeNull();
  });
});

describe('requestNextCommandApproval — the worker command step (Gap 3)', () => {
  it('requests approval for the first unresolved command in plan order', async () => {
    const CMD_B = randomUUID();
    seedPlan([{ id: CMD_A }, { id: CMD_B }]);
    driveToExecuting();
    const result = await requestNextCommandApproval(
      app,
      runId,
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(result.requested).toBe(true);
    expect(result.commandId).toBe(CMD_A);
    expect(result.approval).toBeDefined();
    expect(result.approval?.display.commandId).toBe(CMD_A);
    // The run moved to awaiting_command_approval + the pending display
    // (the CommandApprovals UI's source) is persisted.
    expect(getRun(app, runId)!.state).toBe('awaiting_command_approval');
    const pending = getActiveCommandApproval(app, runId);
    expect(pending?.commandId).toBe(CMD_A);
    expect(pending?.status).toBe('pending');
  });

  it('requests nothing when the approved plan carries no commands', async () => {
    seedPlan([]);
    driveToExecuting();
    const result = await requestNextCommandApproval(
      app,
      runId,
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(result).toEqual({ requested: false });
    // The run is untouched (still executing).
    expect(getRun(app, runId)!.state).toBe('executing');
  });

  it('skips commands that are already resolved (granted OR denied) and requests the next', async () => {
    const CMD_B = randomUUID();
    const CMD_C = randomUUID();
    seedPlan([{ id: CMD_A }, { id: CMD_B }, { id: CMD_C }]);
    driveToExecuting();
    // CMD_A granted + CMD_B denied — both resolved, exactly as real
    // decisions leave them when they return the run to executing. The
    // worker skips both + requests the next unresolved command.
    // Approvals are revision-scoped (F4 review finding #4): they bind to
    // the CURRENT frozen revision (as requestCommandApproval does), so the
    // walk recognizes them as resolved for THIS plan — and a revised plan
    // reusing the same ids would NOT inherit these decisions.
    const currentRevision = listPlanRevisions(app, runId).find(
      (revision) => revision.frozen,
    )!.revision;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: currentRevision },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'granted', DEPS);
    recordCommandApproval(
      app,
      { runId, commandId: CMD_B, display: displayFor(CMD_B), targetPlanRevision: currentRevision },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'denied', DEPS);
    const result = await requestNextCommandApproval(
      app,
      runId,
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(result.requested).toBe(true);
    expect(result.commandId).toBe(CMD_C);
  });

  it('re-requests a command a REVISED plan reuses, even when an older revision resolved the same id (finding #4)', async () => {
    // Revision 1: CMD_A resolved (granted) FOR revision 1.
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const rev1 = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: rev1.revision },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'granted', DEPS);
    // Revision 2: a revised plan REUSING CMD_A's id (fresh, unresolved).
    const rev2 = savePlanRevision(app, { runId, plan: basePlan([{ id: CMD_A }]) }, DEPS);
    freezePlanRevision(app, runId, rev2.revision, DEPS);
    // The walk must NOT skip CMD_A: revision 1's decision is scoped to
    // revision 1 (command_approvals.target_plan_revision) and does not
    // suppress revision 2's command — the worker requests it afresh.
    const result = await requestNextCommandApproval(
      app,
      runId,
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(result.requested).toBe(true);
    expect(result.commandId).toBe(CMD_A);
    // The fresh approval is bound to the CURRENT revision (2).
    const pending = getActiveCommandApproval(app, runId);
    expect(pending?.commandId).toBe(CMD_A);
    expect(pending?.targetPlanRevision).toBe(rev2.revision);
  });

  it('refuses a run with no approved (frozen) plan revision (400)', async () => {
    // Executing, but no plan was ever saved/frozen.
    driveToExecuting();
    await expectStatusAsync(
      () =>
        requestNextCommandApproval(app, runId, makeOrchDeps({ capabilities: fakeCapabilities() })),
      400,
      'no approved (frozen) plan revision',
    );
  });

  it('refuses a run that is not executing (400)', async () => {
    seedPlan([{ id: CMD_A }]);
    // The run is still in draft.
    await expectStatusAsync(
      () =>
        requestNextCommandApproval(app, runId, makeOrchDeps({ capabilities: fakeCapabilities() })),
      400,
      'requires the run to be in executing',
    );
  });

  it('refuses an unknown run (404)', async () => {
    await expectStatusAsync(
      () =>
        requestNextCommandApproval(app, 999, makeOrchDeps({ capabilities: fakeCapabilities() })),
      404,
    );
  });

  it('recovers a FAILED command through the worker flow: re-approval -> clean execution -> proposal submission (Codex P2 round 3)', async () => {
    // The normal worker flow: request CMD_A's approval, the operator grants
    // it, and the execution attempt FAILS AT LAUNCH — the grant is
    // single-use claimed by a failed operation (the command never ran). The
    // launch failure itself is seeded at the data layer (a real spawn
    // failure is not reproducible on demand); the claim + failed operation
    // are exactly what the gate durably records.
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    const canonicalWorkspace = realpathSync(ws.root);
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: getRun(app, runId)!.stateVersion },
      deps,
    );
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(getRun(app, runId)!.state).toBe('executing');
    const failedDecisionId = listCommandApprovals(app, runId).find(
      (approval) => approval.status === 'granted',
    )!.grantedDecisionId!;
    // The execution's single-use claim is consumed by a LAUNCH FAILURE: the
    // operation records 'failed' (the command NEVER RAN), so the attempt is
    // not a completion.
    const failedOp = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: frozen.id,
    });
    app
      .statement('UPDATE operations SET status = ?, reconciliation_status = ? WHERE id = ?')
      .run('failed', 'failed', failedOp.id);
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        failedDecisionId,
        failedOp.id,
        runId,
        frozen.id,
        'payload-digest',
        '2026-12-07T12:00:00.000Z',
      );

    // The dead-lock Codex found: the Execute control is gone (the claim
    // consumed it) AND the proposal gate blocks — and before the fix the
    // walk would also skip the command (a granted approval = "resolved").
    expect(listPendingExecutionCommands(app, runId)).toEqual([]);
    expect(() =>
      submitRunProposal(
        app,
        runId,
        { analysisResult: { summary: 'done' } },
        { actor: 'owner', now: DEPS.now },
      ),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));

    // THE FIX: the worker walk RE-REQUESTS CMD_A through the normal worker
    // flow — a failed/interrupted attempt is not a completion, so the command
    // is not "resolved". This is the recovery path that was unreachable.
    const result = await requestNextCommandApproval(app, runId, deps);
    expect(result.requested).toBe(true);
    expect(result.commandId).toBe(CMD_A);
    expect(getRun(app, runId)!.state).toBe('awaiting_command_approval');
    const freshApproval = getActiveCommandApproval(app, runId);
    expect(freshApproval?.commandId).toBe(CMD_A);
    expect(freshApproval?.status).toBe('pending');

    // The operator grants the FRESH approval through the decision path (the
    // production flow: recordDecision + resolveCommandApproval linked to the
    // grant decision + awaiting_command_approval -> executing).
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval (recovery)',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(getRun(app, runId)!.state).toBe('executing');

    // Clean execution through the gate (the real workspace + the verified
    // adapter double): the fresh grant is single-use claimed + the command
    // operation reaches 'completed' + 'observed' — the durable "executed
    // with a recorded outcome" evidence.
    const execResult = await executeRunCommand(app, runId, CMD_A, {}, deps);
    expect(execResult.process.exitCode).toBe(0);
    expect(getOperation(app, execResult.operation.id).status).toBe('completed');

    // The proposal gate now PASSES (the command is executed with a recorded
    // outcome): the worker submits the proposal.
    const proposalResult = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'done' } },
      { actor: 'owner', now: DEPS.now },
    );
    expect(proposalResult.run.state).toBe('reviewing');
    expect(getRun(app, runId)!.state).toBe('reviewing');
  });

  it('does NOT re-approve a command whose execution is still LIVE (started/intent) — a concurrent worker request must not start a second execution (Codex P1 round 4)', async () => {
    // CMD_A is granted + its execution is LIVE: the operation is 'started'
    // (the command is still running) + the grant is single-use claimed. A
    // concurrent worker request must NOT re-approve it — that would allow a
    // SECOND execution before the first outcome is known. Only DEFINITIVELY
    // FINISHED attempts (completed/failed/reconciled) trigger reapproval.
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: frozen.revision },
      DEPS,
    );
    const liveDecision = recordDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: process.execPath,
          arguments: [],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'granted', DEPS, liveDecision.id);
    // The execution is LIVE: the operation is 'started' (not finished) + the
    // grant is single-use claimed.
    const liveOp = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: frozen.id,
    });
    app
      .statement('UPDATE operations SET status = ?, started_at = ? WHERE id = ?')
      .run('started', '2026-12-07T12:00:00.000Z', liveOp.id);
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        liveDecision.id,
        liveOp.id,
        runId,
        frozen.id,
        'payload-digest',
        '2026-12-07T12:00:00.000Z',
      );

    // The live operation is NOT re-approvable (Codex P1 round 4): a live
    // (intent/started) command must not get a second execution while its
    // outcome is unknown. (Contrast: a finished failed attempt IS
    // re-approvable — the round-3 recovery test.)
    expect(listReapprovalRequiredCommandIds(app, runId, frozen.revision)).toEqual([]);
    // The worker walk does not re-request the live command either — the
    // concurrent worker request is a no-op for this command.
    const result = await requestNextCommandApproval(
      app,
      runId,
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    expect(result).toEqual({ requested: false });
    expect(getRun(app, runId)!.state).toBe('executing');
  });

  it('re-approves a command whose operation COMPLETED but recorded NO reconciliation status, and recovers it through the worker (Codex P2 round 4, SQL NULL)', async () => {
    // A completed operation with reconciliation_status NULL: the old
    // NOT(status='completed' AND reconciliation_status='observed') evaluated
    // to SQL NULL (not TRUE), so the row was NOT selected for reapproval —
    // while the proposal gate (which requires ='observed') still called it
    // incomplete: a dead-lock. The NULL-safe test now selects it, and the
    // worker recovers it through the normal flow.
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    const canonicalWorkspace = realpathSync(ws.root);
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: getRun(app, runId)!.stateVersion },
      deps,
    );
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(getRun(app, runId)!.state).toBe('executing');
    const stuckDecisionId = listCommandApprovals(app, runId).find(
      (approval) => approval.status === 'granted',
    )!.grantedDecisionId!;
    // The operation COMPLETED but recorded NO reconciliation status (NULL):
    // the gate treats it as incomplete (not 'observed'), and the NULL-safe
    // reapproval read now selects it (the old test yielded SQL NULL here).
    const completedOp = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: frozen.id,
    });
    app
      .statement('UPDATE operations SET status = ?, reconciliation_status = NULL WHERE id = ?')
      .run('completed', completedOp.id);
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        stuckDecisionId,
        completedOp.id,
        runId,
        frozen.id,
        'payload-digest',
        '2026-12-07T12:00:00.000Z',
      );

    // The proposal gate still blocks (completed+NULL is not an observed
    // completion) — but the worker can now recover it.
    expect(() =>
      submitRunProposal(
        app,
        runId,
        { analysisResult: { summary: 'done' } },
        { actor: 'owner', now: DEPS.now },
      ),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));

    // THE FIX: the worker walk RE-REQUESTS CMD_A (the NULL-safe test selects
    // the completed+NULL operation as "finished but not observed").
    const result = await requestNextCommandApproval(app, runId, deps);
    expect(result.requested).toBe(true);
    expect(result.commandId).toBe(CMD_A);
    expect(getRun(app, runId)!.state).toBe('awaiting_command_approval');

    // Grant the fresh approval through the decision path + clean execution.
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval (recovery)',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(getRun(app, runId)!.state).toBe('executing');
    const execResult = await executeRunCommand(app, runId, CMD_A, {}, deps);
    expect(execResult.process.exitCode).toBe(0);
    expect(getOperation(app, execResult.operation.id).status).toBe('completed');

    // The proposal gate now PASSES.
    const proposalResult = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'done' } },
      { actor: 'owner', now: DEPS.now },
    );
    expect(proposalResult.run.state).toBe('reviewing');
    expect(getRun(app, runId)!.state).toBe('reviewing');
  });
});

describe('submitRunProposal — the worker proposal step', () => {
  it('assembles the proposal + moves the executing run to reviewing', () => {
    // Command-less plan: this test exercises the proposal step itself; the
    // command-completion gate (finding #2) has its own tests below.
    seedPlan();
    driveToExecuting();
    const result = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'analysis only' } },
      { actor: 'worker', now: DEPS.now },
    );
    expect(result.proposal.status).toBe('proposed');
    expect(result.proposal.runId).toBe(runId);
    expect(result.run.state).toBe('reviewing');
    // The run actually moved (the "worker finished" edge).
    expect(getRun(app, runId)!.state).toBe('reviewing');
  });

  it('refuses an unknown run (404) — the internal guard, called standalone', () => {
    // The route resource-checks first, so this internal guard is only
    // reachable when the step is called directly (as a worker loop would).
    expect(() => submitRunProposal(app, 999, {}, { actor: 'worker' })).toThrowError(
      expect.objectContaining({ statusCode: 404 }),
    );
  });

  // F4 review finding #2 (P1): the SERVER enforces the command completion
  // condition before the worker may assemble a proposal. Every command of
  // the current frozen revision must be DENIED or EXECUTED with its outcome
  // recorded — a GRANT ALONE is insufficient (and a pending/unapproved
  // command blocks too). These tests close the bypass where a caller went
  // plan-approval -> proposal -> review -> acceptance, skipping commands.
  it('refuses when a planned command is GRANTED but NOT executed (a grant alone is insufficient)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const currentRevision = listPlanRevisions(app, runId).find(
      (revision) => revision.frozen,
    )!.revision;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: currentRevision },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'granted', DEPS);
    // The grant was resolved but the command was NEVER executed (no claim,
    // no operation) — incomplete. The refusal is atomic: the run never moved.
    expect(() =>
      submitRunProposal(
        app,
        runId,
        { analysisResult: { summary: 'done' } },
        { actor: 'owner', now: DEPS.now },
      ),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 400,
        message: expect.stringContaining('not denied or executed'),
      }),
    );
    expect(getRun(app, runId)!.state).toBe('executing');
  });

  it('refuses when a planned command is still PENDING / never approved', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    // CMD_A recorded but left PENDING (never resolved) — incomplete.
    const currentRevision = listPlanRevisions(app, runId).find(
      (revision) => revision.frozen,
    )!.revision;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: currentRevision },
      DEPS,
    );
    expect(() =>
      submitRunProposal(
        app,
        runId,
        { analysisResult: { summary: 'done' } },
        { actor: 'owner', now: DEPS.now },
      ),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 400,
        message: expect.stringContaining('not denied or executed'),
      }),
    );
    expect(getRun(app, runId)!.state).toBe('executing');
  });

  it('succeeds once every planned command is DENIED (a complete outcome)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const currentRevision = listPlanRevisions(app, runId).find(
      (revision) => revision.frozen,
    )!.revision;
    recordCommandApproval(
      app,
      { runId, commandId: CMD_A, display: displayFor(CMD_A), targetPlanRevision: currentRevision },
      DEPS,
    );
    resolveCommandApproval(app, runId, 'denied', DEPS);
    const result = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'done' } },
      { actor: 'owner', now: DEPS.now },
    );
    expect(result.run.state).toBe('reviewing');
    expect(getRun(app, runId)!.state).toBe('reviewing');
  });

  it('succeeds once every planned command is EXECUTED with its outcome recorded', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    // Execute CMD_A through the gate (verified adapter double): the grant is
    // single-use claimed + the command operation reaches 'completed' — the
    // durable "executed with outcome recorded" evidence the gate reads.
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    seedGrant(CMD_A_DEF, realpathSync(ws.root));
    await executeRunCommand(app, runId, CMD_A, {}, deps);
    const result = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'done' } },
      { actor: 'owner', now: DEPS.now },
    );
    expect(result.run.state).toBe('reviewing');
    expect(getRun(app, runId)!.state).toBe('reviewing');
  });

  it('refuses when a command was executed in an OLDER revision but the CURRENT revision reuses the id (finding #4)', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    // Execute CMD_A for revision 1 (real execution: the grant is claimed +
    // the command operation reaches 'completed', bound to revision 1).
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    seedGrant(CMD_A_DEF, realpathSync(ws.root));
    await executeRunCommand(app, runId, CMD_A, {}, deps);
    // Revision 2: a revised plan REUSING CMD_A's id.
    const rev2 = savePlanRevision(app, { runId, plan: basePlan([{ id: CMD_A }]) }, DEPS);
    freezePlanRevision(app, runId, rev2.revision, DEPS);
    // Revision 1's execution is scoped to revision 1 — it must NOT satisfy
    // revision 2's gate (the revised command is fresh). Atomic refusal.
    expect(() =>
      submitRunProposal(
        app,
        runId,
        { analysisResult: { summary: 'done' } },
        { actor: 'owner', now: DEPS.now },
      ),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 400,
        message: expect.stringContaining('not denied or executed'),
      }),
    );
    expect(getRun(app, runId)!.state).toBe('executing');
  });
});

describe('acceptRunProposal — the worker acceptance step (analysis-only)', () => {
  /** F5-1: build the VERIFIED approved-review chain at the store level —
   *  exactly what the service-owned dispatch module produces (claim ->
   *  complete -> record with the link) — then apply the approved run
   *  transition. awaiting_acceptance is only reachable through a verified
   *  approved review now (ADR 0007 outcome-aware gate). */
  function verifiedApprovedReview(proposalId: string): void {
    const proposal = getProposal(app, proposalId);
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId,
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
      { result: JSON.stringify({ outcome: 'approved' }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    const run = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: run.stateVersion,
        reason: 'verified review approved',
      },
      DEPS,
    );
  }

  /** Drive a run to `awaiting_acceptance` (analysis-only) + return the proposal digest. */
  function driveToAccepting(): string {
    // Command-less plan: the acceptance step is what this tests; the
    // command-completion gate (finding #2) has its own tests.
    seedPlan();
    driveToExecuting();
    const proposal = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'done' } },
      { actor: 'owner', now: DEPS.now },
    ).proposal;
    verifiedApprovedReview(proposal.id);
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    return proposal.proposalDigest;
  }

  it('analysis-only acceptance moves the run to accepted', () => {
    const digest = driveToAccepting();
    const result = acceptRunProposal(
      app,
      runId,
      { proposalDigest: digest },
      {
        actor: 'owner',
        now: DEPS.now,
      },
    );
    expect(result.run.state).toBe('accepted');
    expect(result.proposal.proposalDigest).toBe(digest);
    expect(getRun(app, runId)!.state).toBe('accepted');
    // F4 review finding #5: the proposal's OWN status transitions to
    // `accepted` alongside the run — an accepted run must not leave a
    // `proposed` proposal in its durable history / detail API.
    expect(result.proposal.status).toBe('accepted');
    expect(getProposal(app, result.proposal.id).status).toBe('accepted');
  });

  it('refuses a stale/mismatched proposal digest (409) + leaves the run awaiting_acceptance', () => {
    driveToAccepting();
    expect(() =>
      acceptRunProposal(app, runId, { proposalDigest: 'stale-digest' }, { actor: 'owner' }),
    ).toThrowError(expect.objectContaining({ statusCode: 409 }));
    // Atomic refusal: the run never moved.
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
  });

  it('refuses a run that is not awaiting_acceptance (400)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    // Executing (no proposal/review) — the acceptance step needs awaiting_acceptance.
    expect(() =>
      acceptRunProposal(app, runId, { proposalDigest: 'any' }, { actor: 'owner' }),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
  });

  it('refuses a proposal that carries file operations (patch application not implemented — 400)', () => {
    // Command-less plan: the file-operation refusal is what this tests; the
    // command-completion gate (finding #2) has its own tests.
    seedPlan();
    driveToExecuting();
    // Record a file-operation intent so the assembled proposal carries an
    // operation — the patch path, which acceptance refuses until patch
    // application exists (fail closed: never accept an unapplied patch).
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const intent = recordOperationIntent(app, {
      kind: 'file_create',
      runId,
      projectId,
      planRevisionId: frozen.id,
    });
    recordOperationPaths(app, intent.id, [{ relPath: 'src/feature.ts' }]);
    // The proposal now carries the operation (no analysisResult needed).
    const proposal = submitRunProposal(app, runId, {}, { actor: 'owner', now: DEPS.now }).proposal;
    verifiedApprovedReview(proposal.id);
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    expect(() =>
      acceptRunProposal(
        app,
        runId,
        { proposalDigest: proposal.proposalDigest },
        { actor: 'owner' },
      ),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
    // Atomic refusal: the run never moved.
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
  });

  it('refuses an unknown run (404)', () => {
    expect(() =>
      acceptRunProposal(app, 999, { proposalDigest: 'any' }, { actor: 'owner' }),
    ).toThrowError(expect.objectContaining({ statusCode: 404 }));
  });
});

describe('listCommandApprovals — the worker read', () => {
  it('lists a run command approvals across statuses, in insertion order', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: getRun(app, runId)!.stateVersion },
      makeOrchDeps({ capabilities: fakeCapabilities() }),
    );
    resolveCommandApproval(app, runId, 'granted', DEPS);
    const approvals = listCommandApprovals(app, runId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.commandId).toBe(CMD_A);
    expect(approvals[0]!.status).toBe('granted');
  });

  it('returns an empty list when the run has no command approvals', () => {
    expect(listCommandApprovals(app, runId)).toEqual([]);
  });
});

describe('listPendingExecutionCommands — the post-grant Execute read', () => {
  /**
   * Grant a command at the DATA layer exactly as the decision path does:
   * the approval resolves to `granted` AND a command grant decision is
   * recorded. Returns the grant decision id — the thing execution
   * single-use claims. No workspace is needed: the read only joins the
   * decision to its claim, it never verifies the payload (the gate does
   * that at execute time).
   */
  function grantAtDataLayer(commandId: string): string {
    // The approval is bound to the CURRENT (LATEST) frozen revision — exactly
    // as requestCommandApproval does in production — so the revision-scoped
    // pending-execution read matches it to the grant decision. (listPlanRevisions
    // is ascending; the LAST frozen entry is the current plan.)
    const frozenRevisions = listPlanRevisions(app, runId).filter((revision) => revision.frozen);
    const frozen = frozenRevisions[frozenRevisions.length - 1]!;
    recordCommandApproval(
      app,
      { runId, commandId, display: displayFor(commandId), targetPlanRevision: frozen.revision },
      DEPS,
    );
    const decision = recordDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId,
          executable: process.execPath,
          arguments: [],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    // v14 (Codex P2): link the approval to THIS specific grant decision,
    // exactly as applyDecision does, so the pending-execution exclusion
    // matches the single-use claim to this grant — not to any claim on this
    // command id + revision (a stale claim on an earlier failed grant must
    // not hide this fresh grant's Execute control).
    resolveCommandApproval(app, runId, 'granted', DEPS, decision.id);
    return decision.id;
  }

  /** Seed the single-use claim execution creates for a grant decision. */
  function claimGrant(decisionId: string): void {
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(decisionId, randomUUID(), runId, 1, 'payload-digest', '2026-12-07T12:00:00.000Z');
  }

  it('returns granted-but-unclaimed commands in insertion (plan) order', () => {
    const CMD_B = randomUUID();
    seedPlan([{ id: CMD_A }, { id: CMD_B }]);
    driveToExecuting();
    grantAtDataLayer(CMD_A);
    grantAtDataLayer(CMD_B);
    const pending = listPendingExecutionCommands(app, runId);
    expect(pending.map((approval) => approval.commandId)).toEqual([CMD_A, CMD_B]);
    expect(pending.every((approval) => approval.status === 'granted')).toBe(true);
    // The resolved display rides along (the Execute surface renders it).
    expect(pending[0]!.display.commandId).toBe(CMD_A);
  });

  it('excludes a command whose grant is claimed (executed)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const decisionId = grantAtDataLayer(CMD_A);
    claimGrant(decisionId);
    expect(listPendingExecutionCommands(app, runId)).toEqual([]);
  });

  it('excludes commands that are not granted (pending is not executable)', () => {
    const CMD_B = randomUUID();
    seedPlan([{ id: CMD_A }, { id: CMD_B }]);
    driveToExecuting();
    grantAtDataLayer(CMD_A);
    // CMD_B recorded but left PENDING (never resolved) — not executable.
    recordCommandApproval(app, { runId, commandId: CMD_B, display: displayFor(CMD_B) }, DEPS);
    expect(listPendingExecutionCommands(app, runId).map((a) => a.commandId)).toEqual([CMD_A]);
  });

  it('returns an empty list when nothing is granted', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(listPendingExecutionCommands(app, runId)).toEqual([]);
  });

  it("keeps a REVISED plan's granted command Execute-able when an OLDER revision executed the same id (Codex P2)", () => {
    // Revision 1: CMD_A granted + EXECUTED (claim + completed operation).
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const rev1 = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const rev1Decision = grantAtDataLayer(CMD_A);
    const rev1Op = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: rev1.id,
    });
    app
      .statement('UPDATE operations SET status = ?, reconciliation_status = ? WHERE id = ?')
      .run('completed', 'observed', rev1Op.id);
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(rev1Decision, rev1Op.id, runId, rev1.id, 'payload-digest', '2026-12-07T12:00:00.000Z');
    // Revision 2: a revised plan REUSING CMD_A's id, granted FRESH (unclaimed).
    const rev2 = savePlanRevision(app, { runId, plan: basePlan([{ id: CMD_A }]) }, DEPS);
    freezePlanRevision(app, runId, rev2.revision, DEPS);
    grantAtDataLayer(CMD_A);
    // rev1's claim is scoped to rev1 — it must NOT hide rev2's Execute
    // control. rev2's CMD_A is granted + unclaimed for rev2 -> Execute-able.
    const pending = listPendingExecutionCommands(app, runId);
    expect(pending.map((approval) => approval.commandId)).toEqual([CMD_A]);
    // The Execute-able approval is rev2's (bound to the current revision).
    expect(pending[0]!.targetPlanRevision).toBe(rev2.revision);
  });

  it("a FAILED execution in the SAME revision does not hide a FRESH approval's Execute control — recovery through execution (Codex P2)", () => {
    // Revision 1: CMD_A granted + an execution attempt that FAILED AT LAUNCH.
    // The single-use claim REMAINS (execution claimed it), but the operation
    // never recorded a natural exit — the attempt is not a clean resolution.
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const rev1 = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const failedDecision = grantAtDataLayer(CMD_A);
    const failedOp = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: rev1.id,
    });
    app
      .statement('UPDATE operations SET status = ?, reconciliation_status = ? WHERE id = ?')
      .run('failed', 'failed', failedOp.id);
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        failedDecision,
        failedOp.id,
        runId,
        rev1.id,
        'payload-digest',
        '2026-12-07T12:00:00.000Z',
      );
    // The failed attempt's approval is granted + claimed -> NOT Execute-able.
    expect(listPendingExecutionCommands(app, runId)).toEqual([]);
    // The command is approved AGAIN in the SAME revision (a fresh grant).
    const freshDecision = grantAtDataLayer(CMD_A);
    // The stale claim (on the FAILED grant) must NOT hide the fresh approval's
    // Execute control — recovery through execution stays possible. This is
    // the Codex P2 fix: the exclusion matches the fresh grant's OWN decision.
    const pending = listPendingExecutionCommands(app, runId);
    expect(pending.map((approval) => approval.commandId)).toEqual([CMD_A]);
    expect(pending[0]!.grantedDecisionId).toBe(freshDecision);
    // Recovery through execution: once the fresh grant is single-use claimed,
    // the Execute control clears.
    claimGrant(freshDecision);
    expect(listPendingExecutionCommands(app, runId)).toEqual([]);
  });
});

describe('listIncompleteRevisionCommands — the completion gate (Codex P1: explicit recorded resolution)', () => {
  /**
   * Seed the durable evidence a claimed execution leaves (grant decision +
   * single-use claim + command operation) with a SPECIFIC terminal operation
   * outcome, then report which candidate commands the completion gate still
   * considers incomplete. Mirrors what executeRunCommand durably records, but
   * each test pins the operation's status / reconciliation_status so the
   * explicit-resolution rule is exercised directly (a real launch failure /
   * timeout / kill is not reproducible on demand).
   */
  function completionGateVerdict(
    commandId: string,
    operation: { status: string; reconciliationStatus: string | null; output?: unknown },
  ): string[] {
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const decision = recordDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId,
          executable: process.execPath,
          arguments: [],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    const intent = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
      planRevisionId: frozen.id,
    });
    app
      .statement(
        'UPDATE operations SET status = ?, reconciliation_status = ?, output_json = ?, completed_at = ? WHERE id = ?',
      )
      .run(
        operation.status,
        operation.reconciliationStatus,
        operation.output === undefined ? null : JSON.stringify(operation.output),
        '2026-12-07T12:00:00.000Z',
        intent.id,
      );
    app
      .statement(
        'INSERT INTO command_grant_claims (decision_id, operation_id, run_id, plan_revision_id, payload_digest, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(decision.id, intent.id, runId, frozen.id, 'payload-digest', '2026-12-07T12:00:00.000Z');
    return listIncompleteRevisionCommands(app, runId, frozen.revision, [commandId]);
  }

  it('counts a CLEAN natural-exit execution as complete', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(
      completionGateVerdict(CMD_A, {
        status: 'completed',
        reconciliationStatus: 'observed',
        output: { exitCode: 0, timedOut: false, killed: false },
      }),
    ).toEqual([]);
  });

  it('does NOT count a LAUNCH FAILURE — the command never ran (Codex P1)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(
      completionGateVerdict(CMD_A, {
        status: 'failed',
        reconciliationStatus: 'failed',
        output: { error: 'spawn ENOENT' },
      }),
    ).toEqual([CMD_A]);
  });

  it('does NOT count a TIMEOUT — interrupted, not a natural exit (Codex P1)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(
      completionGateVerdict(CMD_A, {
        status: 'completed',
        reconciliationStatus: 'terminated',
        output: { exitCode: null, timedOut: true, killed: true },
      }),
    ).toEqual([CMD_A]);
  });

  it('does NOT count a TERMINATION/KILL — interrupted, not a natural exit (Codex P1)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(
      completionGateVerdict(CMD_A, {
        status: 'completed',
        reconciliationStatus: 'terminated',
        output: { exitCode: null, timedOut: false, killed: true },
      }),
    ).toEqual([CMD_A]);
  });

  it('does NOT count an execution with NO recorded reconciliation outcome (Codex P1)', () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    expect(
      completionGateVerdict(CMD_A, { status: 'completed', reconciliationStatus: null }),
    ).toEqual([CMD_A]);
  });
});

describe('executeRunCommand — the post-grant execution', () => {
  it('executes the approved command in the materialized workspace + records the operation', async () => {
    seedPlan([{ id: CMD_A }]);
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    seedGrant(CMD_A_DEF, realpathSync(ws.root));
    const result = await executeRunCommand(app, runId, CMD_A, {}, deps);
    expect(result.process.exitCode).toBe(0);
    expect(result.containment).toBe('contained');
    const operation = getOperation(app, result.operation.id);
    expect(operation.kind).toBe('command');
    expect(operation.status).toBe('completed');
  });

  it('refuses execution without a grant (plan inclusion is not approval)', async () => {
    seedPlan([{ id: CMD_A }]);
    await expectStatusAsync(() => executeRunCommand(app, runId, CMD_A, {}, workingDeps()), 409);
  });

  it('FAILS CLOSED without a verified containment adapter (the production default)', async () => {
    seedPlan([{ id: CMD_A }]);
    const deps = makeOrchDeps({ capabilities: fakeCapabilities() });
    const ws = ensureRunWorkspace(app, runId, deps);
    seedGrant(CMD_A_DEF, realpathSync(ws.root));
    // No containment adapter injected: getContainmentAdapter() -> undefined
    // (no verified adapter ships in this milestone) -> contained mode is
    // UNAVAILABLE; the command is refused BEFORE launch.
    await expectStatusAsync(
      () => executeRunCommand(app, runId, CMD_A, {}, deps),
      409,
      'unavailable',
    );
    expect(listOperations(app, { runId }).filter((op) => op.kind === 'command')).toHaveLength(0);
  });

  it('refuses an unknown run (404)', async () => {
    await expectStatusAsync(() => executeRunCommand(app, 999, CMD_A, {}, workingDeps()), 404);
  });

  it('executes the unrestricted path (opt-in + separate grant + acknowledgment)', async () => {
    seedPlan([{ id: CMD_A }]);
    // Unrestricted works WITHOUT the tree-kill capability (spawn +
    // termination only) — the escape hatch where containment is
    // unavailable (M0-04).
    const deps = makeOrchDeps({
      capabilities: fakeCapabilities(['process.spawn', 'process.termination']),
      containmentAdapter: FAKE_ADAPTER,
      suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER,
    });
    const ws = ensureRunWorkspace(app, runId, deps);
    seedGrant(CMD_A_DEF, realpathSync(ws.root), 'unrestricted');
    // Unrestricted expands the stored workspace default: a recorded
    // review bound to the exact effective policy is required.
    const ctx = await buildCommandGateContext(app, runId, deps);
    reviewExpansion(
      app,
      runId,
      gateEffectiveAccess(ctx, 'unrestricted').policy,
      'owner',
      new Date('2026-12-07T12:00:00.000Z'),
      projectId,
    );
    const result = await executeRunCommand(
      app,
      runId,
      CMD_A,
      {
        unrestricted: true,
        riskAcknowledgment: 'I understand unrestricted execution has no workspace containment',
      },
      deps,
    );
    expect(result.containment).toBe('unrestricted');
    expect(result.process.exitCode).toBe(0);
  });
});

describe('M2 access policy — production service path', () => {
  it('override -> preview flags expansion -> launch blocked -> review -> launch succeeds', async () => {
    seedPlan([{ id: CMD_A }]);
    driveToExecuting();
    const deps = workingDeps();
    const ws = ensureRunWorkspace(app, runId, deps);
    const canonicalWorkspace = realpathSync(ws.root);
    const frozen = listPlanRevisions(app, runId).find((revision) => revision.frozen)!;
    const { display } = await requestCommandApproval(
      app,
      runId,
      CMD_A,
      { expectedStateVersion: getRun(app, runId)!.stateVersion },
      deps,
    );
    expect(display.effectiveAccess?.requiresReview).toBe(false);
    applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: getRun(app, runId)!.stateVersion,
        reason: 'explicit approval',
        targetPlanRevision: frozen.revision,
        grant: {
          commandId: CMD_A,
          executable: CMD_A_DEF.executable,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalWorkspace,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    // Production write path: task override expands scope.
    setTaskOverride(
      app,
      runId,
      { accessMode: 'full-access' },
      'owner',
      new Date('2026-12-07T12:00:00.000Z'),
    );
    const ctx = await buildCommandGateContext(app, runId, deps);
    expect(gateEffectiveAccess(ctx, 'contained').requiresReview).toBe(true);
    await expectStatusAsync(() => executeRunCommand(app, runId, CMD_A, {}, deps), 409);
    // Recorded review bound to the exact effective policy unblocks launch.
    const effective = gateEffectiveAccess(ctx, 'contained');
    reviewExpansion(
      app,
      runId,
      effective.policy,
      'reviewer-1',
      new Date('2026-12-07T12:00:00.000Z'),
      projectId,
    );
    const result = await executeRunCommand(app, runId, CMD_A, {}, deps);
    expect(result.process.exitCode).toBe(0);
  });
});
