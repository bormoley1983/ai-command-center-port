/**
 * F6-4 P2 harness child (run via tsx by the restart test).
 *
 * Simulates the SERVER PROCESS at crash time: it opens a file-backed DB,
 * runs migrations, registers a project, spawns a benign gated child,
 * persists ownership (owner_evidence) BEFORE release, registers the
 * in-memory ownership handle, and records a pending approval bound to a
 * plan revision + payload digest. It then writes a ready marker and stays
 * alive until the test SIGKILLs it — the crash. The gated child is
 * spawned detached so it survives the crash as an orphan, exactly as a
 * real server crash would leave it.
 *
 * Usage: tsx tests/fixtures/f6-4-restart-child.ts <dbPath> <workspaceRoot> <readyMarkerPath>
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerOwnership } from '../../src/server/commands/process.js';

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

const gated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
  detached: true,
});
gated.unref();
const childPid = gated.pid ?? -1;
const operationId = randomUUID();
const ownerEvidence = JSON.stringify({
  kind: 'service_instance',
  serviceInstance: 'svc-restart',
  launchToken: 'tok-restart',
  serverPid: process.pid,
  child: {
    pid: childPid,
    serviceInstance: 'svc-restart',
    launchToken: 'tok-restart',
    verifiedAt: '2026-01-01T00:00:00.000Z',
  },
});
// Persist ownership BEFORE release (gated-launch contract), then register
// the in-memory handle — the only proof a live PID is ours.
app
  .prepare(
    `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence)
     VALUES (?, 'command', 1, ?, 'started', '2026-01-01T00:00:00.000Z', ?)`,
  )
  .run(operationId, projectId, ownerEvidence);
registerOwnership(operationId, gated, 'svc-restart', '2026-01-01T00:00:00.000Z');

// Pending approval bound to an exact plan revision + payload digest.
app
  .prepare(
    `INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at, target_plan_revision)
     VALUES (1, ?, 'pending', ?, '2026-01-01T00:00:00.000Z', 3)`,
  )
  .run(
    'cmd-restart-1',
    JSON.stringify({ commandId: 'cmd-restart-1', payloadDigest: 'digest-abc', policy: 'strict' }),
  );

writeFileSync(readyMarker, JSON.stringify({ operationId, childPid, projectId }), 'utf8');
// Stay alive (the "server") until SIGKILLed by the test.
setInterval(() => {}, 1000);
