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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  recordDecision,
  savePlanRevision,
  supersedeDecision,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import type { CapabilityReport, CapabilityResult } from '../../src/server/capabilities/index.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import { getOperation, listOperations } from '../../src/server/workspace/operations.js';
import {
  containmentStatus,
  executeApprovedCommand,
  payloadDigest,
  resolveCommandDisplay,
  type CommandGateContext,
} from '../../src/server/commands/gate.js';
import {
  clearOwnershipRegistry,
  getOwnership,
  killChildTree,
  minimalCommandEnv,
  registerOwnership,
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

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

const CMD_A = randomUUID();
const CMD_B = randomUUID();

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

/** A fake capability report (tests inject support sets; the real probes
 *  are exercised by tests/unit/capabilities.test.ts). */
function fakeCapabilities(supportedIds: readonly string[] = PROCESS_CAPS): CapabilityReport {
  const ids = [...PROCESS_CAPS, 'fs.canonical-identity'];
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
): string {
  const decision = recordDecision(
    app,
    {
      runId,
      kind: 'command',
      decision: 'grant',
      expectedRunVersion: 1,
      reason: 'explicit approval',
      grant: {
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
  rmSync(sandboxRoot, { recursive: true, force: true });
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
    expect(effects).toContain('group kill');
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
    expectStatus(() => resolveCommandDisplay(makeCtx(), randomUUID()), 409, 'not in any approved');
    // An UNFROZEN revision does not approve anything.
    savePlanRevision(app, { runId, plan: basePlan([{ id: CMD_A }]) }, DEPS);
    expectStatus(() => resolveCommandDisplay(makeCtx(), CMD_A), 409, 'not in any approved');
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
    };
    expect(owner.kind).toBe('service_instance');
    expect(owner.serviceInstance).toBe('test-instance');
    expect(owner.launchToken).toMatch(/^[0-9a-f-]{36}$/);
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
      'unavailable on this platform',
    );
    // No operation was recorded (the gate refused BEFORE launch).
    expect(listOperations(app, { runId })).toHaveLength(0);
  });

  it('records a FAILED operation when the launch itself fails', async () => {
    // A planned command whose executable does not exist: the grant is
    // exact and the capabilities are fine, but the spawn fails (ENOENT)
    // -> a typed 500 + a FAILED durable operation (no silent loss).
    const missing = join(sandboxRoot, 'definitely-not-a-binary-xyz');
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
              executable: missing,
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
    seedGrant({ executable: missing, args: [], wd: '.' });

    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A }),
      500,
      'command launch failed',
    );
    const operations = listOperations(app, { runId });
    expect(operations).toHaveLength(1);
    expect(operations[0]!.status).toBe('failed');
  });
});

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
    await expectStatusAsync(
      () => executeApprovedCommand(makeCtx(), { commandId: CMD_A, unrestricted: true }),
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
    const ctx = { capabilities: fakeCapabilities(['process.spawn', 'process.termination']) };
    const contained = containmentStatus(ctx, 'contained');
    expect(contained.available).toBe(false);
    expect(contained.capabilities).toHaveLength(3);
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
    const status = containmentStatus({ capabilities: report }, 'contained');
    expect(status.available).toBe(false);
    expect(
      status.capabilities.find((entry) => entry.id === 'process.group-termination')?.status,
    ).toBe('unproven');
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
      'not in any approved',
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

  it('persists the risk acknowledgment ONCE (second unrestricted run reuses it)', async () => {
    seedPlan([{ id: CMD_A }]);
    seedGrant(CMD_A_DEF, 'unrestricted');
    const acknowledgment = 'I understand the risks';
    const first = await executeApprovedCommand(makeCtx(), {
      commandId: CMD_A,
      unrestricted: true,
      riskAcknowledgment: acknowledgment,
    });
    const second = await executeApprovedCommand(makeCtx(), {
      commandId: CMD_A,
      unrestricted: true,
      riskAcknowledgment: acknowledgment,
    });
    expect(first.process.exitCode).toBe(0);
    expect(second.process.exitCode).toBe(0);
    // Exactly ONE acknowledgment record (the second run reused it).
    const rows = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM run_decisions WHERE decision = 'accept-risk'",
      )
      .get() as { n: number };
    expect(rows.n).toBe(1);
    // Two distinct command operations were recorded.
    expect(
      listOperations(app, { runId }).filter((operation) => operation.kind === 'command'),
    ).toHaveLength(2);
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
          executable: 'ignored-in-fake-mode',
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
          executable: 'ignored-in-fake-mode',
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
    // without deps still completes.
    const result = await runCommandProcess({
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: workspaceRoot,
      ownershipId: randomUUID(),
      serviceInstance: 'test-instance',
    });
    expect(result.exitCode).toBe(0);
    // The ownership record carries a real ISO timestamp (default clock).
    expect(new Date(result.ownership.launchedAt).toISOString()).toBe(result.ownership.launchedAt);
  });
});
