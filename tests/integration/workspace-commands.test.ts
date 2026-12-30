/**
 * F4.4 command execution + process launch gate integration tests
 * (M0-04 acceptance).
 *
 * Development plan M0-04: "propose an allowed edit, attempt a scope
 * expansion, reject a command then explicitly approve a different
 * current command. Verify exact payload identity, absence of credential
 * inheritance and clear containment status. Surface a pause when
 * containment is unavailable and exercise a separately granted
 * unrestricted path where supported."
 *
 * Covers:
 * - DISPLAY before approval (resolved executable/arguments/wd/
 *   containment/access effects; unknown + unfrozen commands refused).
 * - FRESH EXPLICIT APPROVAL: no grant / superseded grant / mismatched
 *   payload all refused; exact-payload grant executes; the M0-04
 *   deny-then-approve-different scenario.
 * - CONTAINMENT FAILS CLOSED: missing group-termination capability ->
 *   409 (the orchestration's pause trigger), even with a valid grant.
 * - UNRESTRICTED: opt-in + separate 'unrestricted' grant + persisted
 *   risk acknowledgment; works without tree-kill (spawn+termination
 *   only).
 * - ADAPTER: bounded output (overflow terminates), timeout (terminates),
 *   credential NON-inheritance (minimal env), spawn failure rejects,
 *   handle-based ownership (terminate/registry).
 * - DURABLE OPERATION: kind 'command', intent+owner evidence before
 *   launch, completed output; failed operation on launch error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  listPlanRevisions,
  recordDecision,
  savePlanRevision,
  supersedeDecision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import type { CapabilityReport, CapabilityResult } from '../../src/server/capabilities/index.js';
import type {
  ContainmentAdapter,
  SuspendedStartAdapter,
} from '../../src/server/commands/containment.js';
import { claimCommandGrant, getClaim, listClaims } from '../../src/server/commands/grant-claims.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import {
  getOperation,
  listOperations,
  recordOperationChildIdentity,
  recordOperationIntent,
} from '../../src/server/workspace/operations.js';
import {
  containmentStatus,
  executeApprovedCommand,
  gateEffectiveAccess,
  payloadDigest,
  resolveCommandDisplay,
  resolveCommandExecutable,
  type CommandGateContext,
} from '../../src/server/commands/gate.js';
import { recordExpansionReview } from '../../src/server/access/store.js';
import {
  clearOwnershipRegistry,
  getOwnership,
  killChildTree,
  minimalCommandEnv,
  registerOwnership,
  releaseBarrier,
  runCommandProcess,
  terminateCommand,
} from '../../src/server/commands/process.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
let canonicalRoot: string;

const CMD_A = randomUUID();
const CMD_B = randomUUID();
const CMD_C = randomUUID();

// Conditional node:child_process mock: drives the adapter's late-chunk
// early-return branches deterministically (real pipe chunk timing is
// racy). Fake children carry pid 0 so killChildTree's guard never
// issues a real kill; spawnSync is stubbed in fake mode as a second
// safety net. Everything else passes through to the real module.
const cmdMockState = vi.hoisted(() => ({
  useFake: false,
  fakeChild: undefined as EventEmitter | undefined,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: unknown[]) => {
      if (cmdMockState.useFake) {
        return cmdMockState.fakeChild;
      }
      return (actual.spawn as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.spawn,
    spawnSync: ((...args: unknown[]) => {
      if (cmdMockState.useFake) {
        return { status: 0, stdout: '', stderr: '' };
      }
      return (actual.spawnSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.spawnSync,
  };
});

interface FakeChild extends EventEmitter {
  pid: number;
  kill: (signal: string) => boolean;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  // pid 0: killChildTree's guard (pid <= 0) returns before any kill.
  child.pid = 0;
  child.kill = (): boolean => true;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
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

const PROCESS_CAPS = ['process.spawn', 'process.termination', 'process.group-termination'];

/**
 * A test-double containment adapter (F4 review #1): it exercises the
 * contained-launch WIRING (gate -> adapter seam -> process adapter).
 * It is NOT a containment claim — the real product ships no verified
 * OS-backed adapter, so contained mode fails closed in production
 * (getContainmentAdapter() -> undefined).
 */
const FAKE_ADAPTER: ContainmentAdapter = {
  id: 'test-fake-containment',
  verified: true,
  verifiedClaims: {
    filesystemIsolation: 'supported',
    networkRestriction: 'supported',
    writeProof: 'supported',
  },
  description: 'test double (wiring only; not a containment claim)',
  // The imported spawn is the conditionally-mocked module spawn: fake
  // mode returns the fake child; real mode spawns for real.
  launch: (request) =>
    spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
    }),
};

/**
 * Test double for the suspended-start adapter (F4 review #3): stands in
 * for the platform's suspended-spawn primitive (Windows launch requires
 * a VERIFIED adapter — fail closed otherwise). `launchSuspended` uses
 * the conditionally-mocked module spawn (fake mode -> fake child; real
 * mode -> real spawn); `release()` is a no-op here — the governance
 * flow (persist-then-release) is what these tests exercise, not the OS
 * suspension itself.
 */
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

// Declared AFTER the adapter test doubles (TDZ): the process deps carry
// the suspended-start double so the Windows launch branch (which
// requires a verified adapter) is exercisable on every platform.
const DEPS = {
  now: (): Date => new Date('2026-12-07T12:00:00.000Z'),
  actor: 'owner',
  suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER,
};

/** A fake capability report (tests inject support sets; the real probes
 *  are exercised by tests/unit/capabilities.test.ts). */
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

function makeCtx(
  overrides: {
    capabilities?: CapabilityReport;
    root?: string;
    runId?: number;
    /** Override the containment adapter (default: the verified test double). */
    containmentAdapter?: ContainmentAdapter;
    /** Override the suspended-start adapter (default: the verified test double). */
    suspendedStartAdapter?: SuspendedStartAdapter;
  } = {},
): CommandGateContext {
  const root = overrides.root ?? workspaceRoot;
  return {
    app,
    root,
    guard: createPathGuard(root),
    runId: overrides.runId ?? runId,
    actor: 'tester',
    now: DEPS.now,
    serviceInstance: 'test-instance',
    capabilities: overrides.capabilities ?? fakeCapabilities(),
    // F4 review #1: contained mode requires a VERIFIED adapter. The
    // default test double stands in for one; production supplies none
    // (contained mode fails closed there).
    containmentAdapter:
      'containmentAdapter' in overrides ? overrides.containmentAdapter : FAKE_ADAPTER,
    // F4 review #3: Windows launch requires a VERIFIED suspended-start
    // adapter; production supplies none (Windows launch fails closed
    // there). The default test double stands in for one.
    suspendedStartAdapter:
      'suspendedStartAdapter' in overrides
        ? overrides.suspendedStartAdapter
        : FAKE_SUSPENDED_ADAPTER,
  };
}

/** Sync platform stub (for synchronous functions only — async probes
 *  must hold the stub across the await; see the capabilities suite). */
function withPlatformSync<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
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

/** Save + freeze a plan revision carrying the given commands. */
function seedPlan(commands: Array<{ id: string; args?: string[]; wd?: string }> = []): void {
  const revision = savePlanRevision(app, { runId, plan: basePlan(commands) }, DEPS);
  freezePlanRevision(app, runId, revision.revision, DEPS);
}

/** Record an exact-payload grant for a planned command. */
function seedGrant(
  command: { executable: string; args: string[]; wd: string },
  policy: 'contained' | 'unrestricted' = 'contained',
  commandId: string = CMD_A,
): string {
  // F4 review #2 (P1): the grant binds the CURRENT approved revision
  // and the planned command it authorizes — not just the payload
  // fields. (Every gate test seeds the plan first, so the frozen
  // revision exists at grant time.)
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
      expectedRunVersion: 1,
      reason: 'explicit approval',
      targetPlanRevision: currentRevision,
      grant: {
        commandId,
        executable: command.executable,
        arguments: command.args,
        workingDirectory: command.wd === '.' ? canonicalRoot : join(canonicalRoot, command.wd),
        effectivePolicy: policy,
      },
    },
    DEPS,
  );
  return decision.id;
}

const CMD_A_DEF = {
  executable: process.execPath,
  args: ['-e', 'process.exit(0)'],
  wd: '.',
};

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-cmds-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'file.txt'), 'content');
  canonicalRoot = realpathSync(workspaceRoot);
  clearOwnershipRegistry();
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
  runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
});

afterEach(() => {
  app.close();
  clearOwnershipRegistry();
  // Bounded retry (repo pattern: crash-recovery.test.ts, e2e global
  // teardown): on Windows a DYING child still holds its CWD handle
  // (inside this sandbox) for a short, load-dependent window after the
  // tree kill, and the plain rmSync then fails with EPERM (observed
  // under full-suite coverage load). The retry rides out the handle
  // release; a genuinely locked sandbox still fails loudly after the
  // bounded budget.
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env.MYAPP_PARENT_ONLY;
});

describe('resolveCommandDisplay — the pre-approval payload', () => {
  it('shows the resolved executable, arguments, wd, containment and access effects', () => {
    seedPlan([{ id: CMD_A }]);
    const display = resolveCommandDisplay(makeCtx(), CMD_A);
    expect(display.commandId).toBe(CMD_A);
    expect(display.executable).toBe(process.execPath);
    expect(display.arguments).toEqual(['-e', 'process.exit(0)']);
    expect(display.workingDirectory).toBe(canonicalRoot);
    expect(display.plannedWorkingDirectory).toBe('.');
    expect(display.purpose).toBe('test command');
    expect(display.containment).toBe('contained');
    expect(display.containmentStatus.available).toBe(true);
    // Access effects state the credential isolation + bounds.
    const effects = display.accessEffects.join('\n');
    expect(effects).toContain('inherits NO credentials');
    expect(effects).toContain('output bounded');
    // F4 review #1: contained mode now requires a VERIFIED OS-backed
    // containment adapter (tree-kill alone never enabled it).
    expect(effects).toContain('containment adapter REQUIRED');
    expect(effects).toContain('process tree terminated');
  });

  it('reports unavailable containment when the tree-kill capability is missing', () => {
    seedPlan([{ id: CMD_A }]);
    const display = resolveCommandDisplay(
      makeCtx({ capabilities: fakeCapabilities(['process.spawn', 'process.termination']) }),
      CMD_A,
    );
    expect(display.containmentStatus.available).toBe(false);
    expect(display.containmentStatus.reason).toContain('process.group-termination=unproven');
  });

  it('resolves a subdirectory working directory through the guard', () => {
    seedPlan([{ id: CMD_A, wd: 'src' }]);
    const display = resolveCommandDisplay(makeCtx(), CMD_A);
    expect(display.workingDirectory).toBe(join(canonicalRoot, 'src'));
  });

  it('refuses unknown commands and commands outside frozen revisions', () => {
    expectStatus(
      () => resolveCommandDisplay(makeCtx(), randomUUID()),
      409,
      'not in the CURRENT approved',
    );
    // An UNFROZEN revision does not approve anything.
    savePlanRevision(app, { runId, plan: basePlan([{ id: CMD_A }]) }, DEPS);
    expectStatus(() => resolveCommandDisplay(makeCtx(), CMD_A), 409, 'not in the CURRENT approved');
  });
});

describe('executeApprovedCommand — fresh explicit approval (M0-04)', () => {
  it('refuses execution without a grant (plan inclusion is not approval)', async () => {
    seedPlan([{ id: CMD_A }]);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'fresh explicit approval',
    );
  });

  it('refuses a grant that does not bind the EXACT payload (payload identity)', async () => {
    seedPlan([{ id: CMD_A }]);
    // A grant for DIFFERENT arguments never authorizes this command.
    seedGrant({ ...CMD_A_DEF, args: ['-e', 'process.exit(1)'] });
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'do not bind the exact resolved payload',
    );
    // A grant for a different working directory too.
    seedGrant({ ...CMD_A_DEF, wd: 'src' });
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('refuses a superseded grant (denial/expiry/supersession are explicit)', async () => {
    seedPlan([{ id: CMD_A }]);
    const grantId = seedGrant(CMD_A_DEF);
    supersedeDecision(app, grantId, DEPS);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'fresh explicit approval',
    );
  });

  it('executes with an exact-payload grant and records the durable operation', async () => {
    seedPlan([{ id: CMD_A }]);
    const grantId = seedGrant(CMD_A_DEF);
    const result = await executeApprovedCommand(makeCtx(), { commandId: CMD_A });

    expect(result.containment).toBe('contained');
    expect(result.authorization.decisionId).toBe(grantId);
    expect(result.process.exitCode).toBe(0);
    expect(result.process.killed).toBe(false);

    // The durable operation: kind 'command', completed, with the grant
    // binding + owner evidence + observed output.
    const operation = getOperation(app, result.operation.id);
    expect(operation.kind).toBe('command');
    expect(operation.status).toBe('completed');
    const identity = JSON.parse(operation.authorizedInputIdentity ?? '{}') as {
      kind: string;
      decisionId: string;
      payloadDigest: string;
      containment: string;
    };
    expect(identity.kind).toBe('command_grant');
    expect(identity.decisionId).toBe(grantId);
    expect(identity.containment).toBe('contained');
    expect(identity.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
    const owner = JSON.parse(operation.ownerEvidence ?? '{}') as {
      kind: string;
      serviceInstance: string;
      launchToken: string;
      child?: { pid: number; serviceInstance: string; launchToken: string; verifiedAt: string };
    };
    expect(owner.kind).toBe('service_instance');
    expect(owner.serviceInstance).toBe('test-instance');
    expect(owner.launchToken).toMatch(/^[0-9a-f-]{36}$/);
    // F4 review #3 (P1): the VERIFIED CHILD identity is persisted on
    // the operation (merged into the owner evidence between spawn and
    // release) — a running child always has a durable identity.
    expect(owner.child).toBeDefined();
    expect(typeof owner.child?.pid).toBe('number');
    expect(owner.child?.serviceInstance).toBe('test-instance');
    expect(owner.child?.launchToken).toBe(owner.launchToken);
    expect(new Date(owner.child?.verifiedAt ?? '').toISOString()).toBe(owner.child?.verifiedAt);
    const output = JSON.parse(operation.output ?? '{}') as {
      exitCode: number;
      containment: string;
    };
    expect(output.exitCode).toBe(0);
    expect(output.containment).toBe('contained');
  });

  it('M0-04: rejects a command, then explicitly approves a DIFFERENT current command', async () => {
    // CMD_B carries a DIFFERENT payload (different args) so CMD_A's
    // grant can never match it.
    seedPlan([{ id: CMD_A }, { id: CMD_B, args: ['-e', 'process.exit(3)'] }]);
    // Reject CMD_B (a deny decision)...
    recordDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'deny',
        expectedRunVersion: 1,
        reason: 'not needed',
      },
      DEPS,
    );
    // ...then explicitly approve CMD_A (exact-payload grant).
    seedGrant(CMD_A_DEF);
    const result = await executeApprovedCommand(makeCtx(), { commandId: CMD_A });
    expect(result.process.exitCode).toBe(0);

    // CMD_B stays unapproved: denied + no matching grant (the recorded
    // CMD_A grant does not bind CMD_B's different payload).
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_B }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('fails closed when containment capabilities are unavailable', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    // Drop the tree-kill capability: contained mode FAILS CLOSED even
    // with a valid grant (the orchestration turns this into a pause).
    const ctx = makeCtx({
      capabilities: fakeCapabilities(['process.spawn', 'process.termination']),
    });
    await expectStatusAsync(
      () => executeApprovedCommand(ctx, { commandId: CMD_A }),
      409,
      'blocked by effective-access enforcement',
    );
    // No operation was recorded (the gate refused BEFORE launch).
    expect(listOperations(app, { runId })).toHaveLength(0);
  });

  it.each(['missing', 'directory'])('refuses a %s executable before approval', async (kind) => {
    // F4 review #2 (P1): the executable is resolved BEFORE approval —
    // a missing executable is a 409 precondition refusal (never a
    // launch that fails), and NO operation is recorded.
    const executable =
      kind === 'directory' ? sandboxRoot : join(sandboxRoot, 'definitely-not-a-binary-xyz');
    runId = createRun(app, { cardId, projectId, goal: 'feature-2' }, DEPS).id;
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: {
          ...basePlan([]),
          commands: [
            {
              id: CMD_A,
              executable,
              arguments: [],
              workingDirectory: '.',
              purpose: 'test',
            },
          ],
        },
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    seedGrant({ executable, args: [], wd: '.' });

    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'cannot be resolved',
    );
    expect(listOperations(app, { runId })).toHaveLength(0);
  });

  it('records a FAILED operation when the launch itself fails', async () => {
    // A launch failure AFTER approval (the child errors at spawn):
    // a typed 500 + a FAILED durable operation (no silent loss). The
    // fake child emits 'error' deterministically (real pipe/spawn
    // timing is racy).
    cmdMockState.useFake = true;
    const child = makeFakeChild();
    // A child that never fully started carries NO pid: the child
    // identity record falls back to -1 (the ?? fallback side).
    (child as unknown as { pid: number | undefined }).pid = undefined;
    cmdMockState.fakeChild = child;
    try {
      seedPlan([{ id: CMD_A }]);
      seedGrant(CMD_A_DEF);
      const pending = executeApprovedCommand(makeCtx(), { commandId: CMD_A });
      // The operation is recorded (started) synchronously before the
      // gate's first await; now fail the child.
      const started = listOperations(app, { runId, status: 'started' });
      expect(started).toHaveLength(1);
      child.emit('error', new Error('spawn boom'));
      await expectStatusAsync(() => pending, 500, 'command launch failed');
      const operations = listOperations(app, { runId });
      expect(operations).toHaveLength(1);
      expect(operations[0]!.status).toBe('failed');
      const output = JSON.parse(operations[0]!.output ?? '{}') as { error?: string };
      expect(output.error).toContain('spawn boom');
    } finally {
      cmdMockState.useFake = false;
      cmdMockState.fakeChild = undefined;
    }
  });
});

/** Legacy unrestricted (no stored policy) still requires a recorded
 *  expansion review for the exact effective policy. */
function reviewUnrestricted(ctx: CommandGateContext): void {
  recordExpansionReview(
    ctx.app,
    ctx.runId,
    gateEffectiveAccess(ctx, 'unrestricted').policy,
    'owner',
    new Date('2026-12-07T12:00:00.000Z'),
  );
}

describe('executeApprovedCommand — unrestricted path', () => {
  it('requires the explicit per-call opt-in (a contained grant does not cover it)', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF, 'contained');
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A, unrestricted: true }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('requires a persisted risk acknowledgment', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF, 'unrestricted');
    const ctx = makeCtx();
    reviewUnrestricted(ctx);
    await expectStatusAsync(
      () => executeApprovedCommand(ctx, { commandId: CMD_A, unrestricted: true }),
      403,
      'risk acknowledgment',
    );
  });

  it('executes with opt-in + separate grant + persisted acknowledgment (no tree-kill needed)', async () => {
    seedPlan([{ id: CMD_A, args: ['-e', 'process.exit(0)'] }]);
    seedGrant(CMD_A_DEF, 'unrestricted');
    // Unrestricted works WITHOUT the tree-kill capability (spawn +
    // termination only) — the escape hatch where containment is
    // unavailable (M0-04: "exercise a separately granted unrestricted
    // path where supported").
    const ctx = makeCtx({
      capabilities: fakeCapabilities(['process.spawn', 'process.termination']),
    });
    reviewUnrestricted(ctx);
    const result = await executeApprovedCommand(ctx, {
      commandId: CMD_A,
      unrestricted: true,
      riskAcknowledgment: 'I understand unrestricted execution has no workspace containment',
    });
    expect(result.containment).toBe('unrestricted');
    expect(result.process.exitCode).toBe(0);

    // The acknowledgment is PERSISTED (auditable decision record bound
    // to the exact payload).
    const acknowledgments = app
      .statement<{ reason: string | null; effective_policy: string | null }>(
        "SELECT reason, effective_policy FROM run_decisions WHERE decision = 'accept-risk'",
      )
      .all();
    expect(acknowledgments).toHaveLength(1);
    expect(acknowledgments[0]!.reason).toContain('no workspace containment');
    expect(acknowledgments[0]!.effective_policy).toBe('unrestricted');
  });
});

describe('process adapter', () => {
  it('captures bounded output and releases ownership after completion', async () => {
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'console.log("hello output")'],
        cwd: workspaceRoot,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hello output');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.killed).toBe(false);
    // Ownership released after natural completion.
    expect(getOwnership(result.ownership.operationId)).toBeUndefined();
  });

  it('inherits NO ambient environment (credential isolation)', async () => {
    process.env.MYAPP_PARENT_ONLY = 'parent-value';
    try {
      const result = await runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        DEPS,
      );
      const childEnv = JSON.parse(result.stdout) as Record<string, string | undefined>;
      // The parent-only variable did NOT reach the child.
      expect(childEnv.MYAPP_PARENT_ONLY).toBeUndefined();
      // The allow-listed system environment DID (plus the C locale).
      expect(typeof childEnv.LC_ALL).toBe('string');
      expect(childEnv.LC_ALL).toBe('C');
      const hasPath =
        childEnv.PATH !== undefined ||
        childEnv.Path !== undefined ||
        childEnv.PATHEXT !== undefined;
      expect(hasPath).toBe(true);
    } finally {
      delete process.env.MYAPP_PARENT_ONLY;
    }
  });

  it('terminates the tree on output overflow (bounded)', async () => {
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'console.log("x".repeat(5000))'],
        cwd: workspaceRoot,
        maxOutputBytes: 100,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.stdoutTruncated).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(100);
  });

  it('terminates the tree on timeout', async () => {
    const started = Date.now();
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 30000)'],
        cwd: workspaceRoot,
        timeoutMs: 300,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    // Fast: the deadline terminated it, not the 30s sleeper.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('rejects when the executable cannot be spawned', async () => {
    await expect(
      runCommandProcess(
        {
          executable: join(sandboxRoot, 'definitely-not-a-binary-xyz'),
          args: [],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        DEPS,
      ),
    ).rejects.toThrow();
  });

  it('terminates through the held handle (verified ownership)', async () => {
    const operationId = randomUUID();
    const pending = runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 30000)'],
        cwd: workspaceRoot,
        ownershipId: operationId,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    // Ownership is registered synchronously at spawn.
    const ownership = getOwnership(operationId);
    expect(ownership).toBeDefined();
    expect(ownership?.serviceInstance).toBe('test-instance');

    expect(terminateCommand(operationId)).toBe(true);
    const result = await pending;
    expect(result.killed).toBe(true);
    // Unknown operations cannot be terminated (no raw pid kills).
    expect(terminateCommand(randomUUID())).toBe(false);
  });

  it('registerOwnership refuses a duplicate operation registration', () => {
    const operationId = randomUUID();
    const first = registerOwnership(operationId, { pid: 123 } as never, 'instance-a', 'now');
    expect(first.pid).toBe(123);
    expect(() =>
      registerOwnership(operationId, { pid: 456 } as never, 'instance-b', 'now'),
    ).toThrow(/already registered/);
  });

  it('minimalCommandEnv is allow-listed and credential-free', () => {
    process.env.MYAPP_PARENT_ONLY = 'parent-value';
    try {
      const env = minimalCommandEnv();
      expect(env.MYAPP_PARENT_ONLY).toBeUndefined();
      expect(env.LC_ALL).toBe('C');
    } finally {
      delete process.env.MYAPP_PARENT_ONLY;
    }
  });
});

describe('payload digest + containment status', () => {
  it('payloadDigest is deterministic and field-sensitive', () => {
    const base = {
      executable: 'git',
      arguments: ['status'],
      workingDirectory: '/w',
      effectivePolicy: 'contained' as const,
    };
    expect(payloadDigest(base)).toBe(payloadDigest({ ...base }));
    expect(payloadDigest(base)).not.toBe(
      payloadDigest({ ...base, arguments: ['status', '--verbose'] }),
    );
    expect(payloadDigest(base)).not.toBe(
      payloadDigest({ ...base, effectivePolicy: 'unrestricted' }),
    );
    expect(payloadDigest(base)).not.toBe(payloadDigest({ ...base, workingDirectory: '/x' }));
    expect(payloadDigest(base)).not.toBe(payloadDigest({ ...base, executable: 'hg' }));
  });

  it('containmentStatus reports the required set per mode', () => {
    const ctx = {
      capabilities: fakeCapabilities(['process.spawn', 'process.termination']),
      containmentAdapter: FAKE_ADAPTER,
    };
    const contained = containmentStatus(ctx, 'contained');
    expect(contained.available).toBe(false);
    // The three process capabilities PLUS the synthetic containment
    // adapter entry (F4 review #1) PLUS the four independent boundary
    // claims (filesystem isolation, network restriction, link
    // handling, write proof) — displayed availability matches launch.
    expect(contained.capabilities).toHaveLength(8);
    expect(contained.capabilities.map((entry) => entry.id)).toContain('process.containment');
    expect(contained.capabilities.map((entry) => entry.id)).toContain('write-proof');
    expect(contained.capabilities.find((entry) => entry.id === 'write-proof')?.status).toBe(
      'supported',
    );
    // FAKE_ADAPTER now claims filesystem isolation; the remaining
    // gap is descendant termination (no process.group-termination probe).
    expect(contained.reason).toContain('process.group-termination');
    expect(contained.reason).not.toContain('filesystem-isolation');
    const unrestricted = containmentStatus(ctx, 'unrestricted');
    expect(unrestricted.available).toBe(true);
    expect(unrestricted.capabilities).toHaveLength(2);
  });

  it('reports a capability MISSING from the report as unproven', () => {
    // A report whose results omit the tree-kill entry entirely: the
    // status falls back to 'unproven' (fail closed).
    const report: CapabilityReport = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [
        {
          id: 'process.spawn',
          category: 'process',
          status: 'supported',
          detail: 'test',
        },
        {
          id: 'process.termination',
          category: 'process',
          status: 'supported',
          detail: 'test',
        },
      ],
      isSupported: (id: string): boolean => id === 'process.spawn' || id === 'process.termination',
    };
    // No containment adapter in the context either (F4 review #1):
    // contained mode fails closed on BOTH counts.
    const status = containmentStatus({ capabilities: report }, 'contained');
    expect(status.available).toBe(false);
    expect(
      status.capabilities.find((entry) => entry.id === 'process.group-termination')?.status,
    ).toBe('unproven');
    expect(status.capabilities.find((entry) => entry.id === 'process.containment')?.status).toBe(
      'unsupported',
    );
  });
});

describe('gate — remaining refusal + reconciliation paths', () => {
  it('refuses grants binding a different executable or argument count', async () => {
    seedPlan([{ id: CMD_A }]);
    // Different executable.
    seedGrant({ executable: 'hg', args: CMD_A_DEF.args, wd: '.' });
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'do not bind the exact resolved payload',
    );
    // Different argument COUNT (length mismatch side).
    seedGrant({ ...CMD_A_DEF, args: ['-e'] });
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('refuses working directories outside the workspace or not directories', () => {
    // Traversal wd: not resolvable inside the workspace.
    seedPlan([{ id: CMD_A, wd: '../escape' }]);
    expectStatus(
      () => resolveCommandDisplay(makeCtx(), CMD_A),
      409,
      'not resolvable inside the run workspace',
    );
    // A FILE wd: not a directory.
    seedPlan([{ id: CMD_A, wd: 'file.txt' }]);
    expectStatus(() => resolveCommandDisplay(makeCtx(), CMD_A), 409, 'not a directory');
  });

  it('refuses an unknown run (display + execute)', async () => {
    expectStatus(() => resolveCommandDisplay(makeCtx({ runId: 999 }), CMD_A), 404);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx({ runId: 999 }), { commandId: CMD_A }),
      404,
    );
  });

  it('refuses an unknown command at execute time', async () => {
    seedPlan([{ id: CMD_A }]);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: randomUUID() }),
      409,
      'not in the CURRENT approved',
    );
  });

  it('shows the UNRESTRICTED access effects + a null purpose', () => {
    // A command WITHOUT a purpose: display purpose is null.
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: {
          ...basePlan([]),
          commands: [
            {
              id: CMD_A,
              executable: process.execPath,
              arguments: ['-e', 'process.exit(0)'],
              workingDirectory: '.',
            },
          ],
        },
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    const display = resolveCommandDisplay(makeCtx(), CMD_A, 'unrestricted');
    expect(display.purpose).toBeNull();
    expect(display.containment).toBe('unrestricted');
    const effects = display.accessEffects.join('\n');
    expect(effects).toContain('UNRESTRICTED: no workspace containment');
    expect(effects).toContain('tree-kill NOT guaranteed');
  });

  it('consumes the grant per launch (single-use) while the risk acknowledgment persists once', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF, 'unrestricted');
    const acknowledgment = 'I understand the risks';
    const ctx = makeCtx();
    reviewUnrestricted(ctx);
    const first = await executeApprovedCommand(ctx, {
      commandId: CMD_A,
      unrestricted: true,
      riskAcknowledgment: acknowledgment,
    });
    expect(first.process.exitCode).toBe(0);
    // F4 review #2 (P1): the SAME grant cannot authorize a second
    // launch — the single-use claim (migration v10) refuses it, and
    // the refused claim leaves NO orphaned operation behind.
    await expectStatusAsync(
      () =>
        executeApprovedCommand(makeCtx(), {
          commandId: CMD_A,
          unrestricted: true,
          riskAcknowledgment: acknowledgment,
        }),
      409,
      'SINGLE-USE',
    );
    expect(listOperations(app, { runId, status: 'intent' })).toHaveLength(0);
    expect(listOperations(app, { runId })).toHaveLength(1);
    // A FRESH grant authorizes the second launch; the risk
    // acknowledgment is persisted exactly ONCE (reused, not duplicated).
    seedGrant(CMD_A_DEF, 'unrestricted');
    const second = await executeApprovedCommand(makeCtx(), {
      commandId: CMD_A,
      unrestricted: true,
      riskAcknowledgment: acknowledgment,
    });
    expect(second.process.exitCode).toBe(0);
    // Exactly ONE acknowledgment record (the second run reused it).
    const rows = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM run_decisions WHERE decision = 'accept-risk'",
      )
      .get() as { n: number };
    expect(rows.n).toBe(1);
    // Two distinct command operations + two claims (one per grant).
    expect(
      listOperations(app, { runId }).filter((operation) => operation.kind === 'command'),
    ).toHaveLength(2);
    expect(listClaims(app)).toHaveLength(2);
  });

  it('records a TERMINATED operation when the command is killed mid-run', async () => {
    // A sleeper command; terminate it through the held handle WHILE the
    // gate awaits it -> reconciliationStatus 'terminated' + killed.
    seedPlan([{ id: CMD_A, args: ['-e', 'setTimeout(() => {}, 30000)'] }]);
    seedGrant({ ...CMD_A_DEF, args: ['-e', 'setTimeout(() => {}, 30000)'] });
    const pending = executeApprovedCommand(makeCtx(), { commandId: CMD_A });
    // The operation is recorded (started) + ownership registered
    // synchronously before the gate's first await.
    const started = listOperations(app, { runId, status: 'started' });
    expect(started).toHaveLength(1);
    expect(terminateCommand(started[0]!.id)).toBe(true);
    const result = await pending;
    expect(result.process.killed).toBe(true);
    expect(result.operation.status).toBe('completed');
    expect(result.operation.reconciliationStatus).toBe('terminated');
  });
});

describe('adapter — tree kill + stderr + chunked overflow', () => {
  it('killChildTree tolerates a child without a pid', () => {
    // The guard: no pid -> nothing to kill, no throw.
    expect(() => killChildTree({ pid: undefined } as never)).not.toThrow();
  });

  it('killChildTree falls back to the handle when the group kill fails', () => {
    // POSIX branch on any host (platform stubbed): kill(-pid) throws
    // (ESRCH for a nonexistent group) -> the handle kill is the
    // fallback.
    let handleKills = 0;
    const fake = {
      pid: 999_999,
      kill: (): boolean => {
        handleKills += 1;
        return true;
      },
    };
    withPlatformSync('linux', () => {
      killChildTree(fake as never);
    });
    expect(handleKills).toBe(1);
  });

  it('killChildTree uses taskkill on Windows (platform parity)', () => {
    // Coverage parity (F4 review): the Windows branch must execute on
    // every platform, not only on Windows. spawnSync('taskkill') on a
    // non-Windows host records an ENOENT result (no throw); the handle
    // kill remains the verified fallback.
    let handleKills = 0;
    const fake = {
      pid: 999_999,
      kill: (): boolean => {
        handleKills += 1;
        return true;
      },
    };
    withPlatformSync('win32', () => {
      killChildTree(fake as never);
    });
    expect(handleKills).toBe(1);
  });

  it('minimalCommandEnv uses the POSIX allow-list on POSIX platforms', () => {
    process.env.MYAPP_PARENT_ONLY = 'parent-value';
    try {
      const env = withPlatformSync('linux', () => minimalCommandEnv());
      expect(env.MYAPP_PARENT_ONLY).toBeUndefined();
      expect(env.LC_ALL).toBe('C');
    } finally {
      delete process.env.MYAPP_PARENT_ONLY;
    }
  });

  it('minimalCommandEnv uses the Windows allow-list on Windows platforms', () => {
    // Coverage parity (F4 review): the Windows branch must execute on
    // every platform. The allow-list carries the system32-root
    // variables when present; ambient parent variables never leak.
    process.env.MYAPP_PARENT_ONLY = 'parent-value';
    try {
      const env = withPlatformSync('win32', () => minimalCommandEnv());
      expect(env.MYAPP_PARENT_ONLY).toBeUndefined();
      expect(env.LC_ALL).toBe('C');
      expect(typeof env.PATH).toBe('string');
    } finally {
      delete process.env.MYAPP_PARENT_ONLY;
    }
  });

  it('captures stderr output', async () => {
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'console.error("err message")'],
        cwd: workspaceRoot,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.stderr).toContain('err message');
    expect(result.exitCode).toBe(0);
  });

  it('terminates the tree on stderr overflow', async () => {
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'console.error("x".repeat(5000))'],
        cwd: workspaceRoot,
        maxOutputBytes: 100,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.stderrTruncated).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.stderr.length).toBeLessThanOrEqual(100);
  });

  it('drops late chunks after an overflow termination', async () => {
    // A 200 KiB write arrives as multiple pipe chunks: the first
    // overflow-terminates; the LATE chunks must be dropped (the
    // early-return branch), not appended.
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'process.stdout.write("x".repeat(200 * 1024))'],
        cwd: workspaceRoot,
        maxOutputBytes: 100,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(100);
    expect(result.killed).toBe(true);
  });

  it('drops late STDOUT chunks deterministically (fake child)', async () => {
    // Deterministic version of the early-return branch: a fake child
    // emits an overflowing chunk, then a LATE chunk (must be dropped),
    // then exits.
    cmdMockState.useFake = true;
    const child = makeFakeChild();
    cmdMockState.fakeChild = child;
    try {
      const pending = runCommandProcess(
        {
          executable: process.execPath,
          args: [],
          cwd: workspaceRoot,
          maxOutputBytes: 100,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        DEPS,
      );
      child.stdout.emit('data', Buffer.from('a'.repeat(200))); // overflow
      child.stdout.emit('data', Buffer.from('b'.repeat(200))); // late -> dropped
      child.emit('exit', 0, null);
      const result = await pending;
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stdout.length).toBeLessThanOrEqual(100);
      expect(result.stdout.startsWith('aaa')).toBe(true);
      expect(result.killed).toBe(true);
    } finally {
      cmdMockState.useFake = false;
      cmdMockState.fakeChild = undefined;
    }
  });

  it('drops late STDERR chunks deterministically (fake child)', async () => {
    cmdMockState.useFake = true;
    const child = makeFakeChild();
    cmdMockState.fakeChild = child;
    try {
      const pending = runCommandProcess(
        {
          executable: process.execPath,
          args: [],
          cwd: workspaceRoot,
          maxOutputBytes: 100,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        DEPS,
      );
      child.stderr.emit('data', Buffer.from('e'.repeat(200))); // overflow
      child.stderr.emit('data', Buffer.from('f'.repeat(200))); // late -> dropped
      child.emit('exit', 0, null);
      const result = await pending;
      expect(result.stderrTruncated).toBe(true);
      expect(result.stderr.length).toBeLessThanOrEqual(100);
      expect(result.stderr.startsWith('eee')).toBe(true);
      expect(result.killed).toBe(true);
    } finally {
      cmdMockState.useFake = false;
      cmdMockState.fakeChild = undefined;
    }
  });

  it('defaults the clock when no deps are injected', async () => {
    // The deps.now fallback side (no injected clock): a real run
    // without a clock still completes. The suspended-start adapter is
    // required on Windows (F4 review #3 — launch fails closed without
    // it), so it is injected; the CLOCK is what stays un-injected.
    const result = await runCommandProcess(
      {
        executable: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: workspaceRoot,
        ownershipId: randomUUID(),
        serviceInstance: 'test-instance',
      },
      { suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER },
    );
    expect(result.exitCode).toBe(0);
    // The ownership record carries a real ISO timestamp (default clock).
    expect(new Date(result.ownership.launchedAt).toISOString()).toBe(result.ownership.launchedAt);
  });
});

// ---------------------------------------------------------------------------
// F4 review round — findings #1, #2, #3 (P1)
// ---------------------------------------------------------------------------

describe('command grants are single-use and bound (F4 review #2)', () => {
  it('refuses a second launch with the same grant (single-use claim)', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    const first = await executeApprovedCommand(makeCtx(), { commandId: CMD_A });
    expect(first.process.exitCode).toBe(0);
    // The SAME grant cannot authorize a second launch: the claim is a
    // PRIMARY-KEY insert (migration v10) — atomic at the database level.
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'SINGLE-USE',
    );
    // The refused claim left NO orphaned operation (atomic intent+claim).
    expect(listOperations(app, { runId })).toHaveLength(1);
    expect(listClaims(app)).toHaveLength(1);
  });

  it('binds the claim to the run, approved revision, resolved payload and operation', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    const result = await executeApprovedCommand(makeCtx(), { commandId: CMD_A });
    const claims = listClaims(app);
    expect(claims).toHaveLength(1);
    const claim = claims[0]!;
    expect(claim.runId).toBe(runId);
    expect(claim.operationId).toBe(result.operation.id);
    expect(claim.payloadDigest).toBe(
      payloadDigest({
        executable: resolveCommandExecutable(process.execPath, canonicalRoot),
        arguments: CMD_A_DEF.args,
        workingDirectory: canonicalRoot,
        effectivePolicy: 'contained',
      }),
    );
    const frozen = app
      .statement<{ id: number }>('SELECT id FROM plan_revisions WHERE frozen = 1')
      .get()!;
    expect(claim.planRevisionId).toBe(frozen.id);
    expect(getClaim(app, claim.decisionId)).toBeDefined();
  });

  it('invalidates the grant on a later denial; a re-grant after it is valid', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    // A later UNBOUND denial — a recorded "no" to command execution.
    recordDecision(
      app,
      { runId, kind: 'command', decision: 'deny', expectedRunVersion: 1, reason: 'stop' },
      DEPS,
    );
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'later',
    );
    // A re-grant AFTER the denial is fresh and valid.
    seedGrant(CMD_A_DEF);
    const result = await executeApprovedCommand(makeCtx(), { commandId: CMD_A });
    expect(result.process.exitCode).toBe(0);
  });

  it('refuses a payload-bound later denial', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    // A denial bound to the SAME payload invalidates the grant.
    recordDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'deny',
        expectedRunVersion: 1,
        reason: 'no',
        grant: {
          commandId: CMD_A,
          executable: process.execPath,
          arguments: CMD_A_DEF.args,
          workingDirectory: canonicalRoot,
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'later',
    );
  });

  it('refuses execution on a terminal run', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: 1 }, DEPS);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'terminal',
    );
    expect(listOperations(app, { runId })).toHaveLength(0);
  });
});

describe('grant command + revision binding (F4 review #2, P1)', () => {
  it('a grant recorded against an older revision never authorizes (revision binding)', async () => {
    // Revision 1 approved; the grant binds it...
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    // ...then a NEWER revision is approved (supersedes the plan; the
    // command is still planned). The grant (bound to revision 1) is
    // stale: the launch on the CURRENT approved revision is refused.
    seedPlan([{ id: CMD_A }]);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('a grant for one command never authorizes a DIFFERENT command with the SAME payload (command binding)', async () => {
    // CMD_C carries the SAME resolved payload as CMD_A (identical
    // executable/arguments/working directory/policy) — payload matching
    // alone cannot tell them apart; the command binding can.
    seedPlan([{ id: CMD_A }, { id: CMD_C }]);
    seedGrant(CMD_A_DEF); // binds CMD_A (the default binding)
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_C }),
      409,
      'do not bind the exact resolved payload',
    );
  });

  it('a command that exists only in an OLDER frozen revision is not executable', async () => {
    // Revision 1 planned CMD_A; revision 2 (the CURRENT approved
    // revision) does NOT — the older revision is superseded.
    seedPlan([{ id: CMD_A }]);
    seedPlan([]);
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      409,
      'not in the CURRENT approved',
    );
  });

  it('the claim recheck refuses a grant superseded by a later denial INSIDE the transaction', () => {
    seedPlan([{ id: CMD_A }]);
    const grantId = seedGrant(CMD_A_DEF);
    // A later UNBOUND denial (a recorded "no" — conservative).
    recordDecision(
      app,
      { runId, kind: 'command', decision: 'deny', expectedRunVersion: 1, reason: 'stop' },
      DEPS,
    );
    // A DIRECT claim (bypassing the gate's pre-transaction lookup) is
    // refused by the IN-TRANSACTION recheck — the lookup is a hint,
    // the claim is the enforcement.
    expect(() =>
      claimCommandGrant(app, {
        decisionId: grantId,
        operationId: randomUUID(),
        runId,
        planRevisionId: 1,
        targetPlanRevision: 1,
        commandId: CMD_A,
        executable: CMD_A_DEF.executable,
        arguments: CMD_A_DEF.args,
        workingDirectory: canonicalRoot,
        effectivePolicy: 'contained',
        payloadDigest: 'digest',
      }),
    ).toThrow(/later denial/);
    // Nothing was claimed.
    expect(getClaim(app, grantId)).toBeUndefined();
  });

  it('the claim recheck refuses a claim bound to a DIFFERENT command', () => {
    seedPlan([{ id: CMD_A }]);
    const grantId = seedGrant(CMD_A_DEF); // binds CMD_A
    expect(() =>
      claimCommandGrant(app, {
        decisionId: grantId,
        operationId: randomUUID(),
        runId,
        planRevisionId: 1,
        targetPlanRevision: 1,
        commandId: CMD_C, // WRONG command
        executable: CMD_A_DEF.executable,
        arguments: CMD_A_DEF.args,
        workingDirectory: canonicalRoot,
        effectivePolicy: 'contained',
        payloadDigest: 'digest',
      }),
    ).toThrow(/not a valid recorded grant/);
    expect(getClaim(app, grantId)).toBeUndefined();
  });

  it('the claim recheck refuses a claim on a TERMINAL run', () => {
    seedPlan([{ id: CMD_A }]);
    const grantId = seedGrant(CMD_A_DEF);
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: 1 }, DEPS);
    expect(() =>
      claimCommandGrant(app, {
        decisionId: grantId,
        operationId: randomUUID(),
        runId,
        planRevisionId: 1,
        targetPlanRevision: 1,
        commandId: CMD_A,
        executable: CMD_A_DEF.executable,
        arguments: CMD_A_DEF.args,
        workingDirectory: canonicalRoot,
        effectivePolicy: 'contained',
        payloadDigest: 'digest',
      }),
    ).toThrow(/not in an executable state/);
    expect(getClaim(app, grantId)).toBeUndefined();
  });
});

describe('executable resolution before approval (F4 review #2)', () => {
  it('resolves an absolute executable to itself', () => {
    expect(resolveCommandExecutable(process.execPath, workspaceRoot)).toBe(
      resolve(process.execPath),
    );
  });

  it('resolves a separator-bearing relative path against the working directory', () => {
    writeFileSync(join(workspaceRoot, 'rel-tool'), 'x');
    if (process.platform !== 'win32') {
      chmodSync(join(workspaceRoot, 'rel-tool'), 0o755);
    }
    // A separator-bearing relative path resolves against the working
    // directory (a bare name would search PATH instead — matching how
    // spawn resolves the executable).
    expect(resolveCommandExecutable('./rel-tool', workspaceRoot)).toBe(
      resolve(join(workspaceRoot, 'rel-tool')),
    );
  });

  it('resolves a bare name on PATH', () => {
    const binDir = mkdtempSync(join(tmpdir(), 'acc-bin-'));
    const name = 'acc-fixture-cmd';
    const fileName = process.platform === 'win32' ? `${name}.cmd` : name;
    const filePath = join(binDir, fileName);
    writeFileSync(filePath, process.platform === 'win32' ? '@exit 0\r\n' : '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') {
      chmodSync(filePath, 0o755);
    }
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${binDir}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
      const resolved = resolveCommandExecutable(name, workspaceRoot);
      const expected = resolve(filePath);
      // Windows: the filesystem is case-insensitive — the resolver may
      // return the PATHEXT-extension casing (.CMD vs the .cmd written).
      const normalize = (value: string): string =>
        process.platform === 'win32' ? value.toLowerCase() : value;
      expect(normalize(resolved)).toBe(normalize(expected));
    } finally {
      if (originalPath !== undefined) {
        process.env.PATH = originalPath;
      }
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('refuses an unresolvable or empty executable (409)', () => {
    expectStatus(
      () => resolveCommandExecutable('definitely-not-a-binary-xyz', workspaceRoot),
      409,
      'cannot be resolved',
    );
    expectStatus(() => resolveCommandExecutable('', workspaceRoot), 409, 'must not be empty');
  });

  it('does not search the working directory for a bare name when PATH is absent', () => {
    const name = 'acc-workspace-only-command';
    const executable = join(workspaceRoot, name);
    writeFileSync(executable, 'echo fixture', { mode: 0o755 });
    vi.stubEnv('PATH', undefined);
    if (process.platform !== 'win32') {
      vi.stubEnv('Path', undefined);
    }
    try {
      expectStatus(() => resolveCommandExecutable(name, workspaceRoot), 409, 'cannot be resolved');
      expect(resolveCommandExecutable(`./${name}`, workspaceRoot)).toBe(resolve(executable));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('display shows the resolved executable + the planned string', () => {
    seedPlan([{ id: CMD_A }]);
    const display = resolveCommandDisplay(makeCtx(), CMD_A);
    expect(display.executable).toBe(resolve(process.execPath));
    expect(display.plannedExecutable).toBe(process.execPath);
  });
});

describe('containment adapter fails closed (F4 review #1)', () => {
  it('refuses contained execution without a containment adapter', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    await expectStatusAsync(
      () =>
        executeApprovedCommand(makeCtx({ containmentAdapter: undefined }), { commandId: CMD_A }),
      409,
      'blocked by effective-access enforcement',
    );
    expect(listOperations(app, { runId })).toHaveLength(0);
  });

  it('refuses contained execution with an UNVERIFIED adapter', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF);
    const unverified: ContainmentAdapter = { ...FAKE_ADAPTER, verified: false };
    await expectStatusAsync(
      () =>
        executeApprovedCommand(makeCtx({ containmentAdapter: unverified }), { commandId: CMD_A }),
      409,
      'blocked by effective-access enforcement',
    );
  });

  it('the process adapter refuses a contained launch without a verified adapter', async () => {
    await expect(
      runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', 'process.exit(0)'],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
          mode: 'contained',
        },
        DEPS,
      ),
    ).rejects.toThrow(/VERIFIED OS-backed containment adapter/);
  });
});

describe('launch barrier + durable child identity (F4 review #3)', () => {
  it.skipIf(process.platform === 'win32')(
    'holds the child stopped until the durable identity is persisted (POSIX)',
    async () => {
      const marker = join(sandboxRoot, 'child-ran.txt');
      const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
      let markerDuringPersist = true;
      const result = await runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', script],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
          onChildSpawned: async () => {
            // The child is BLOCKED on the barrier pipe (it cannot have
            // exec'ed) while the identity persists.
            await new Promise((resolveSleep) => setTimeout(resolveSleep, 200));
            markerDuringPersist = existsSync(marker);
          },
        },
        DEPS,
      );
      expect(result.exitCode).toBe(0);
      // The child had NOT executed during the persist window...
      expect(markerDuringPersist).toBe(false);
      // ...and ran after the release.
      expect(existsSync(marker)).toBe(true);
    },
    20_000,
  );

  it('fails closed on Windows without a verified suspended-start adapter (F4 review #3)', async () => {
    // Windows has NO suspended-spawn primitive: launch is UNAVAILABLE
    // (fail closed) until a verified adapter exists — a direct spawn
    // would start the command before the durable identity is recorded.
    // The platform stub holds across the synchronous launch decision
    // (the adapter check runs before the first await).
    const promise = withPlatformSync('win32', () =>
      runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', 'process.exit(0)'],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        { now: DEPS.now }, // NO suspended-start adapter
      ),
    );
    await expect(promise).rejects.toThrow(/suspended-start adapter/);
  });

  it('Windows launch uses the verified suspended-start adapter (F4 review #3)', async () => {
    const marker = join(sandboxRoot, 'adapter-child-ran.txt');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
    const promise = withPlatformSync('win32', () =>
      runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', script],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        { now: DEPS.now, suspendedStartAdapter: FAKE_SUSPENDED_ADAPTER },
      ),
    );
    const result = await promise;
    expect(result.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it('fails closed when the child identity persist fails', async () => {
    const operationId = randomUUID();
    let spawned: ChildProcess | undefined;
    await expect(
      runCommandProcess(
        {
          executable: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000)'],
          cwd: workspaceRoot,
          ownershipId: operationId,
          serviceInstance: 'test-instance',
          onChildSpawned: (child): never => {
            spawned = child;
            throw new Error('persist refused');
          },
        },
        DEPS,
      ),
    ).rejects.toThrow('persist refused');
    // The fail-closed contract is that the child TREE WAS KILLED — wait
    // for the actual exit instead of only the kill request: on Windows a
    // dying child holds its CWD handle (workspaceRoot, inside the
    // sandbox) for a short load-dependent window, and the afterEach
    // cleanup raced it (EPERM). exitCode/signalCode cover the already-
    // reaped case (the exit event may have fired before this listener
    // attached).
    if (spawned?.exitCode === null && spawned?.signalCode === null) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('the killed child did not exit within 10s'));
        }, 10_000);
        spawned?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    // The ownership entry is released (the child tree was killed).
    expect(getOwnership(operationId)).toBeUndefined();
  });

  it('releaseBarrier guards: missing stdio / missing pipe / dead pipe (parity)', () => {
    // Direct guard testing (exported): every releaseBarrier guard runs
    // on EVERY platform (the POSIX path itself is platform-gated).
    // No stdio at all (fake children).
    expect(() => releaseBarrier({} as never)).not.toThrow();
    // stdio present but fd 3 missing / not a pipe / not writable.
    expect(() => releaseBarrier({ stdio: [null, null, null, null] } as never)).not.toThrow();
    expect(() => releaseBarrier({ stdio: [null, null, null, {}] } as never)).not.toThrow();
    // A dead pipe: the write throws (EPIPE) — swallowed (the exit path
    // owns a dead child).
    const deadPipe = {
      on: (): void => {},
      write: (): boolean => {
        throw new Error('write EPIPE');
      },
      end: (): void => {},
    };
    expect(() => releaseBarrier({ stdio: [null, null, null, deadPipe] } as never)).not.toThrow();
  });

  it('POSIX pipe-barrier path runs under the platform stub (parity)', async () => {
    // Coverage parity (F4 review): the POSIX barrier branch (spawn via
    // the barrier wrapper + the GO release) must execute on EVERY
    // platform. Fake mode: the mocked spawn returns a fake child
    // carrying a barrier-pipe double; the release writes GO to it. The
    // fake carries NO real pid — the ownership record falls back to -1.
    cmdMockState.useFake = true;
    const writes: string[] = [];
    const barrierPipe = {
      writable: true,
      on: (): void => {},
      write: (chunk: string): boolean => {
        writes.push(chunk);
        return true;
      },
      end: (): void => {},
    };
    const child = makeFakeChild();
    (child as unknown as { pid: number | undefined }).pid = undefined;
    (child as unknown as { stdio: unknown[] }).stdio = [
      null,
      new EventEmitter(),
      new EventEmitter(),
      barrierPipe,
    ];
    cmdMockState.fakeChild = child;
    try {
      const promise = withPlatformSync('linux', () =>
        runCommandProcess(
          {
            executable: process.execPath,
            args: ['-e', 'process.exit(0)'],
            cwd: workspaceRoot,
            ownershipId: randomUUID(),
            serviceInstance: 'test-instance',
          },
          DEPS,
        ),
      );
      // Let the barrier IIFE run (the release writes GO), then settle.
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
      expect(writes).toContain('go\n');
      child.emit('exit', 0, null);
      const result = await promise;
      expect(result.exitCode).toBe(0);
      expect(result.ownership.pid).toBe(-1);
    } finally {
      cmdMockState.useFake = false;
      cmdMockState.fakeChild = undefined;
    }
  });

  it('rejects a missing executable before spawn (ENOENT contract)', async () => {
    // The pre-spawn existence check keeps the direct-spawn contract: a
    // missing executable rejects (never a silent exit 127).
    const missing = join(sandboxRoot, 'definitely-not-a-binary-xyz');
    await expect(
      runCommandProcess(
        {
          executable: missing,
          args: [],
          cwd: workspaceRoot,
          ownershipId: randomUUID(),
          serviceInstance: 'test-instance',
        },
        DEPS,
      ),
    ).rejects.toThrow(/cannot start/);
  });

  it('recordOperationChildIdentity requires a started operation', () => {
    const operation = recordOperationIntent(app, {
      kind: 'command',
      runId,
      projectId,
    });
    expect(() =>
      recordOperationChildIdentity(app, operation.id, {
        pid: 4242,
        serviceInstance: 'test-instance',
        launchToken: 'token',
        verifiedAt: '2026-12-08T00:00:00.000Z',
      }),
    ).toThrow(/started operation/);
  });
});
