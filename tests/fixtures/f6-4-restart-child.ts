/**
 * F6-4 P2 harness: the PRE-CRASH server process (run via tsx).
 *
 * Drives the PRODUCTION launch gate (`executeApprovedCommand`) with a
 * verified suspended-start adapter whose `release()` writes a release
 * marker. The gate persists intent + owner evidence, spawns the child
 * SUSPENDED, persists the durable child identity via `onChildSpawned`,
 * and only then calls `release()`. This fixture starts the gate call,
 * waits until the child identity is durable in the DB, writes a ready
 * marker, and stays alive — the test then SIGKILLs this owner while
 * the gated child is still unreleased (it has executed nothing).
 *
 * Usage: tsx tests/fixtures/f6-4-restart-child.ts <dbPath> <workspaceRoot> <readyMarkerPath>
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import {
  executeApprovedCommand,
  gateEffectiveAccess,
  resolveCommandDisplay,
  type CommandGateContext,
} from '../../src/server/commands/gate.js';
import { recordExpansionReview } from '../../src/server/access/store.js';
import type {
  ContainedLaunchRequest,
  SuspendedStartAdapter,
} from '../../src/server/commands/containment.js';
import type { CapabilityReport } from '../../src/server/capabilities/index.js';
import {
  freezePlanRevision,
  recordCommandApproval,
  recordDecision,
  savePlanRevision,
} from '../../src/server/runs/store.js';

const [dbPath, workspaceRoot, readyMarker] = process.argv.slice(2);
if (dbPath === undefined || workspaceRoot === undefined || readyMarker === undefined) {
  throw new Error('usage: f6-4-restart-child <dbPath> <workspaceRoot> <readyMarker>');
}

const releaseMarker = `${readyMarker}.release`;
const runningMarker = `${readyMarker}.running`;
const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');
const deps = { actor: 'f6-4-fixture', now: (): Date => FIXED_NOW };

mkdirSync(workspaceRoot, { recursive: true });
const app = openDatabase({ path: dbPath });
runMigrations(app, allMigrations);
app.exec('PRAGMA foreign_keys = OFF');
const projectId = (
  app
    .prepare(
      `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
       VALUES ('restart-project', ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
    )
    .run(workspaceRoot) as unknown as { lastInsertRowid: number }
).lastInsertRowid;
const cardId = (
  app
    .prepare(
      `INSERT INTO cards (project_id, area, title, status, revision, created_at, updated_at)
       VALUES (?, 'default', 'restart fixture', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(projectId) as unknown as { lastInsertRowid: number }
).lastInsertRowid;
const runId = (
  app
    .prepare(
      `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at)
       VALUES (?, ?, 'restart fixture goal', 'draft', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(cardId, projectId) as unknown as { lastInsertRowid: number }
).lastInsertRowid;

// Gated command: polls for the release marker, then proves it ran.
const childScript =
  `const fs=require('node:fs');` +
  `const iv=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(releaseMarker)})){` +
  `clearInterval(iv); fs.writeFileSync(${JSON.stringify(runningMarker)},'ok');` +
  `setInterval(()=>{},1000);} },50);`;
const commandArgs = ['-e', childScript];

const revision = savePlanRevision(
  app,
  {
    runId,
    plan: {
      goal: 'restart fixture',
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
      commands: [
        {
          id: 'cmd-restart-1',
          executable: process.execPath,
          arguments: commandArgs,
          workingDirectory: '.',
          purpose: 'F6-4 restart fixture gated child',
        },
      ],
    } as never,
  },
  deps,
);
freezePlanRevision(app, runId, revision.revision, deps);

// Exact-payload grant bound to the frozen revision (production gate input).
recordDecision(
  app,
  {
    runId,
    kind: 'command',
    decision: 'grant',
    expectedRunVersion: 1,
    reason: 'explicit approval',
    targetPlanRevision: revision.revision,
    grant: {
      commandId: 'cmd-restart-1',
      executable: process.execPath,
      arguments: commandArgs,
      workingDirectory: workspaceRoot,
      effectivePolicy: 'unrestricted',
    },
  },
  deps,
);

const capabilities: CapabilityReport = {
  platform: process.platform,
  arch: process.arch,
  probedAt: FIXED_NOW.toISOString(),
  results: ['process.spawn', 'process.termination'].map((id) => ({
    id,
    category: 'process' as const,
    status: 'supported' as const,
    detail: 'fixture',
  })),
  isSupported: (id: string): boolean => id === 'process.spawn' || id === 'process.termination',
};

// Suspended-start adapter: spawns the child but it cannot run the
// target until release() writes the release marker. The gate calls
// release() only after persisting the durable child identity.
let spawnedChild: ChildProcess | undefined;
const suspendedStartAdapter: SuspendedStartAdapter = {
  id: 'f6-4-fixture-suspended',
  verified: true,
  description: 'test double: marker-gated suspension',
  launchSuspended(request: ContainedLaunchRequest): {
    child: ChildProcess;
    release: () => void;
  } {
    const child = spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.unref();
    spawnedChild = child;
    return {
      child,
      release: (): void => {
        // The production gate calls release() ONLY AFTER it persisted the
        // durable child identity (onChildSpawned). Verify the identity
        // right here and signal readiness from inside the release hook —
        // this is the crash boundary the test kills through.
        const deadline = Date.now() + 10_000;
        let row: { id: string; owner_evidence: string | null } | undefined;
        while (Date.now() < deadline) {
          row = app
            .prepare(
              `SELECT id, owner_evidence FROM operations WHERE run_id = ? AND status = 'started'`,
            )
            .get(runId) as { id: string; owner_evidence: string | null } | undefined;
          if (row?.owner_evidence?.includes('"pid"')) {
            break;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        if (!row?.owner_evidence?.includes('"pid"')) {
          throw new Error('release entered before durable child identity was persisted');
        }
        writeFileSync(
          readyMarker,
          JSON.stringify({
            operationId: row.id,
            childPid: spawnedChild!.pid,
            runId,
            projectId,
            serverPid: process.pid,
            revision: revision.revision,
            releaseEntered: true,
          }),
          'utf8',
        );
        // Block until an authorization marker appears. The test
        // SIGKILLs this owner while release() is blocked, so the
        // gated child never executes the target in the crash case.
        while (!existsSync(releaseMarker)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        writeFileSync(`${releaseMarker}.consumed`, 'go', 'utf8');
      },
    };
  },
};

const ctx: CommandGateContext = {
  app,
  root: workspaceRoot,
  guard: createPathGuard(workspaceRoot),
  runId,
  actor: 'f6-4-fixture',
  now: (): Date => FIXED_NOW,
  serviceInstance: 'svc-restart',
  capabilities,
  suspendedStartAdapter,
};

// Pending approval evidence (revision-bound), as before the crash.
const display = resolveCommandDisplay(ctx, 'cmd-restart-1', 'unrestricted');
recordCommandApproval(
  app,
  { runId, commandId: 'cmd-restart-1', display, targetPlanRevision: revision.revision },
  deps,
);

// Unrestricted expansion requires a recorded review for the exact
// effective policy (the grant + acknowledgment do not substitute).
recordExpansionReview(
  app,
  runId,
  gateEffectiveAccess(ctx, 'unrestricted').policy,
  'f6-4-fixture',
  FIXED_NOW,
);

// Fire the production gate WITHOUT awaiting. The gate persists the
// durable child identity and then releases the child — the test kills
// the owner at that instant.
const launch = executeApprovedCommand(ctx, {
  commandId: 'cmd-restart-1',
  unrestricted: true,
  riskAcknowledgment: 'fixture acknowledges unrestricted risk',
});
launch.catch((err) => {
  process.stderr.write(`fixture gate rejected before release: ${String(err)}\n`);
});
if (process.platform !== 'win32') {
  // POSIX: production uses the pipe barrier (not the suspended-start
  // adapter), so release() never runs and cannot write the ready
  // marker. Signal readiness once the durable child identity exists:
  // the barrier is released immediately after the persist, so the
  // child is exec'd but still polling for the release marker (no
  // target effect yet) when the test kills this owner.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = app
      .prepare(`SELECT id, owner_evidence FROM operations WHERE run_id = ? AND status = 'started'`)
      .get(runId) as { id: string; owner_evidence: string | null } | undefined;
    if (row?.owner_evidence?.includes('"pid"')) {
      const evidence = JSON.parse(row.owner_evidence) as { child?: { pid?: number } };
      writeFileSync(
        readyMarker,
        JSON.stringify({
          operationId: row.id,
          childPid: evidence.child?.pid,
          runId,
          projectId,
          serverPid: process.pid,
          revision: revision.revision,
          releaseEntered: false,
        }),
        'utf8',
      );
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}
// Stay alive (the "server") until SIGKILLed by the test.
setInterval(() => {}, 1000);
