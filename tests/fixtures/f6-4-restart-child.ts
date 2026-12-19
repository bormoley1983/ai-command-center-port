/**
 * F6-4 P2 harness: the PRE-CRASH server process (run via tsx).
 *
 * Exercises the production launch bookkeeping — not raw SQL inserts:
 * recordOperationIntent -> markOperationStarted (owner evidence) -> spawn
 * detached gated child -> recordOperationChildIdentity -> registerOwnership
 * (in-memory handle) -> recordCommandApproval (revision-bound). Then it
 * writes a ready marker and stays alive until the test SIGKILLs it.
 * The detached gated child survives the crash as an orphan, exactly as a
 * real server crash would leave it.
 *
 * Usage: tsx tests/fixtures/f6-4-restart-child.ts <dbPath> <workspaceRoot> <readyMarkerPath>
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerOwnership } from '../../src/server/commands/process.js';
import {
  recordOperationIntent,
  markOperationStarted,
  recordOperationChildIdentity,
} from '../../src/server/workspace/operations.js';
import { recordCommandApproval } from '../../src/server/runs/store.js';
import type { ResolvedCommandDisplay } from '../../src/server/commands/gate.js';

const [dbPath, workspaceRoot, readyMarker] = process.argv.slice(2);
if (dbPath === undefined || workspaceRoot === undefined || readyMarker === undefined) {
  throw new Error('usage: f6-4-restart-child <dbPath> <workspaceRoot> <readyMarker>');
}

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

const intent = recordOperationIntent(app, { kind: 'command', runId, projectId });
markOperationStarted(app, intent.id, {
  ownerEvidence: {
    kind: 'service_instance',
    serviceInstance: 'svc-restart',
    launchToken: 'tok-restart',
    serverPid: process.pid,
  },
});

// LAUNCH BARRIER: the gated child waits for a release marker before
// doing any work. Child identity is persisted + ownership registered
// FIRST; only then is the child released — the crash boundary this
// harness exercises is after persistence, before release completes.
const releaseMarker = `${readyMarker}.release`;
const runningMarker = `${readyMarker}.running`;
const gated = spawn(
  process.execPath,
  [
    '-e',
    `const fs=require('node:fs');const t=Date.now();
     const iv=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(releaseMarker)})){clearInterval(iv);
       fs.writeFileSync(${JSON.stringify(runningMarker)},'ok'); setInterval(()=>{},1000);} },50);`,
  ],
  { stdio: 'ignore', detached: true },
);
gated.unref();
const childPid = gated.pid ?? -1;
recordOperationChildIdentity(app, intent.id, {
  pid: childPid,
  serviceInstance: 'svc-restart',
  launchToken: 'tok-restart',
  verifiedAt: '2026-01-01T00:00:00.000Z',
});
registerOwnership(intent.id, gated, 'svc-restart', '2026-01-01T00:00:00.000Z');
writeFileSync(releaseMarker, 'go', 'utf8');
const releaseDeadline = Date.now() + 10_000;
while (!existsSync(runningMarker)) {
  if (Date.now() > releaseDeadline) {
    throw new Error('gated child did not acknowledge release');
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

const display: ResolvedCommandDisplay = {
  commandId: 'cmd-restart-1',
  executable: process.execPath,
  plannedExecutable: 'node',
  arguments: ['-e', 'setInterval(() => {}, 1000)'],
  workingDirectory: workspaceRoot,
  plannedWorkingDirectory: '.',
  purpose: 'F6-4 restart fixture gated child',
  containment: 'contained',
  accessEffects: [],
  containmentStatus: { mode: 'contained', available: false, reason: 'fixture', capabilities: [] },
};
recordCommandApproval(
  app,
  { runId, commandId: 'cmd-restart-1', display, targetPlanRevision: 3 },
  { actor: 'f6-4-fixture', now: () => new Date('2026-01-01T00:00:00.000Z') },
);

writeFileSync(
  readyMarker,
  JSON.stringify({ operationId: intent.id, childPid, runId, projectId, serverPid: process.pid }),
  'utf8',
);
// Stay alive (the "server") until SIGKILLed by the test.
setInterval(() => {}, 1000);
void join;
